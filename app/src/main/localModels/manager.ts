import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, statfs, realpath, unlink, copyFile, lstat } from 'node:fs/promises';
import { join, resolve, parse } from 'node:path';
import { randomUUID } from 'node:crypto';
import { totalmem } from 'node:os';
import type { ModelError, ModelId, LocalState, Engine } from '../../shared/localModels';
import { catalog, engines, speech, turbo, assets, recommend, type Asset } from './catalog';
import { acquire, size, valid } from './download';
import { Runtime, freeVram } from './runtime';
import { Session } from './session';
import { unpack, checkInstall, discard, type Binaries, type Install } from './installed';

// Cache the small CPU fallback during the explicit install. A later driver failure
// must not require a second download or network access on app startup.
const engineFiles = (which: Engine) => which === 'cpu' ? engines.cpu : [...engines[which], ...engines.cpu];
const speechFiles = (cuda: boolean) => cuda ? [...speech, ...turbo] : speech;
const sum = (list: Asset[]) => list.reduce((n, a) => n + a.bytes, 0);
const codes = ['UNSUPPORTED', 'SPACE', 'NETWORK', 'CHECKSUM', 'STORAGE', 'ENGINE', 'BUSY', 'INVALID'];
export const codeOf = (e: unknown): ModelError => e instanceof Error && codes.includes(e.message) ? e.message as ModelError : 'STORAGE';
const reserve = 2 * 1024 ** 3;
async function space(dir: string) {
  const stat = await statfs(dir);
  return stat.bavail * stat.bsize;
}
type Saved = { directory: string; active?: ModelId; engine?: Engine; paused?: boolean; install?: Install; turbo?: boolean; };
export class Manager {
  private runtime?: Session;
  private install?: Install;
  private hasTurbo = false;
  private installedEngine?: Engine;
  private job?: Promise<void>;
  private controller?: AbortController;
  private preferred: Engine;
  private state: LocalState;
  constructor(private config: string, dir: string, hardware: Pick<LocalState, 'gpu' | 'vramBytes' | 'engine'>,
    private notify: (state: LocalState) => void, private make = (folder: string, exit: () => void, bins: Binaries) => new Runtime(folder, exit, bins),
    private available = freeVram, private cache = { unpack, checkInstall, discard }) {
    this.preferred = hardware.engine;
    this.state = { ...hardware, directory: dir, ramBytes: totalmem(), freeBytes: 0, phase: 'idle', downloadedBytes: 0, totalBytes: 0, models: [] };
  }
  private root() { return this.state.directory; }
  private async guard() {
    const root = this.root();
    await mkdir(root, { recursive: true });
    if ((await lstat(root)).isSymbolicLink() || resolve(await realpath(root)).toLowerCase() !== resolve(root).toLowerCase()) throw Error('STORAGE');
  }
  private async persist(data: Saved) {
    const tmp = this.config + '.' + randomUUID();
    await writeFile(tmp, JSON.stringify(data), { flag: 'wx' });
    await rename(tmp, this.config);
  }
  async init() {
    if (existsSync(this.config)) {
      const saved: Saved = JSON.parse(await readFile(this.config, 'utf8'));
      if (!/^[a-z]:[\\/]/i.test(saved.directory) || !/[\\/]Tellurion-Models-[a-f0-9-]{36}$/i.test(saved.directory)) throw Error('STORAGE');
      this.state.directory = saved.directory;
      if (saved.engine && Object.hasOwn(engines, saved.engine)) this.state.engine = saved.engine;
      if (saved.active && catalog.some(m => m.id === saved.active)) {
        this.state.active = saved.active;
        this.hasTurbo = saved.turbo === true;
        if (saved.paused) {
          this.install = saved.install;
          this.state.phase = 'paused';
        } else if (saved.install) {
          this.install = saved.install;
          const engine = this.state.engine;
          this.installedEngine = engine;
          const model = catalog.find(m => m.id === saved.active)!;
          try {
            const session = this.session(model.asset, engine, saved.install);
            await session.validate();
            this.runtime = session;
            this.emit({ phase: 'ready' });
          } catch (err) {
            this.emit({ phase: 'error', error: codeOf(err) });
          }
        } else this.download(saved.active, false); // one-time upgrade of verified archives
      }
    }
  }
  async status(): Promise<LocalState> {
    const s = { ...this.state };
    const parent = existsSync(s.directory) ? s.directory : parse(s.directory).root;
    s.freeBytes = await space(parent).catch(() => 0);
    const suggested = recommend();
    s.models = await Promise.all(catalog.map(async m => {
      const list = [...speechFiles(this.preferred === 'cuda'), ...engineFiles(this.preferred), m.asset];
      const files = await Promise.all(list.map(async a => (await size(join(s.directory, a.file))) === a.bytes
        ? a.bytes : Math.min(a.bytes, await size(join(s.directory, a.file + '.part')))));
      return {
        id: m.id, name: m.name, source: m.source, recommended: m === suggested, installed: await size(join(s.directory, m.asset.file)) === m.asset.bytes,
        downloadBytes: sum(list) - files.reduce((a, b) => a + b, 0)
      };
    }));
    return s;
  }
  private seq = 0;
  private emit(update: Partial<LocalState>) {
    Object.assign(this.state, update);
    const seq = ++this.seq;
    void this.status().then(s => { if (seq === this.seq) this.notify(s); }).catch(() => { });
  }
  private session(asset: Asset, engine: Engine, install: Install) {
    const dir = this.root();
    const files = [asset, ...speechFiles(this.hasTurbo), ...engineFiles(engine)];
    const session = new Session({
      file: asset.file,
      check: async () => {
        try {
          await this.guard();
          return await this.cache.checkInstall(dir, install, files, engine);
        } catch (err) {
          if (this.runtime === session) {
            this.emit({ phase: 'error', error: codeOf(err) });
            void this.stop();
          }
          throw err;
        }
      },
      choose: async () => {
        if (engine === 'cpu' || engine !== this.preferred) return 'cpu';
        const free = await this.available(engine).catch(() => 0);
        return free >= asset.bytes + 2 * 1024 ** 3 ? engine : 'cpu';
      },
      canDictateOnGpu: async () => this.hasTurbo && this.preferred === 'cuda' &&
        (await this.available('cuda').catch(() => 0)) >= 2 * 1024 ** 3,
      make: (exit, bins) => this.make(dir, exit, bins),
      changed: which => this.emit({ engine: which }),
    });
    return session;
  }
  private async stop() {
    const rt = this.runtime; this.runtime = undefined;
    await rt?.stop();
  }
  async close() {
    this.controller?.abort();
    await this.job;
    await this.stop();
  }
  async cancel() { if (this.controller) { this.controller.abort(); await this.job; } }
  private exclusive(work: () => Promise<void>) {
    if (this.job) throw Error('BUSY');
    this.job = work().catch(async e => {
      await this.stop();
      if (this.controller?.signal.aborted) this.emit({ phase: 'paused', error: undefined });
      else this.emit({ phase: 'error', error: codeOf(e) });
    }).finally(() => { this.job = undefined; this.controller = undefined; });
    return this.job;
  }
  download(id: ModelId, online = true) {
    const model = catalog.find(m => m.id === id);
    if (!model) throw Error('INVALID');
    void this.exclusive(async () => {
      const ctrl = this.controller = new AbortController();
      const signal = ctrl.signal;
      const dir = this.root();
      const engine = online ? this.preferred : this.state.engine;
      this.emit({ phase: 'verifying', active: id, error: undefined, engine, downloadedBytes: 0, totalBytes: 0 });
      await this.stop();
      await this.guard();
      if (online) this.hasTurbo = engine === 'cuda';
      if (online) await this.persist({ directory: dir, active: id, engine, turbo: this.hasTurbo, paused: true, install: this.install });
      let done = 0, last = 0;
      const prepare = async (list: Asset[]) => {
        const total = done + sum(list);
        this.emit({ totalBytes: total });
        let needed = reserve + (this.hasTurbo ? 1500 * 1024 ** 2 : 0);
        for (const a of list) {
          const existing = await size(join(dir, a.file));
          if (existing !== a.bytes) {
            const partial = await size(join(dir, a.file + '.part'));
            needed += a.bytes - (partial <= a.bytes ? partial : 0);
          }
        }
        if (await space(dir) < needed) throw Error('SPACE');
        for (const a of list) {
          await acquire(dir, a, signal, (n, checking) => {
            if (!checking && Date.now() - last < 300) return;
            last = Date.now();
            this.emit({ phase: checking ? 'verifying' : 'downloading', downloadedBytes: done + n });
          }, online);
          done += a.bytes;
        }
      };
      const files = [model.asset, ...speechFiles(this.hasTurbo), ...engineFiles(engine)];
      await prepare(files);
      signal.throwIfAborted();
      this.emit({ phase: 'starting' });
      const install = await this.cache.unpack(dir, files, engine, signal);
      const previous = this.install;
      try {
        const session = this.session(model.asset, engine, install);
        if (online) await session.selfTest(signal);
        else await session.validate();
        signal.throwIfAborted();
        await this.persist({ directory: dir, active: id, engine, turbo: this.hasTurbo, install });
        this.install = install;
        this.installedEngine = engine;
        this.runtime = session;
        await this.cache.discard(dir, previous);
        this.emit({ phase: 'ready', downloadedBytes: done });
      } catch (err) {
        await this.cache.discard(dir, install);
        throw err;
      }
    });
  }
  async remove(id: ModelId) {
    const model = catalog.find(m => m.id === id);
    if (!model) throw Error('INVALID');
    await this.exclusive(async () => {
      await this.guard();
      if (this.state.active === id) {
        await this.stop();
        await this.persist({ directory: this.root() });
        await this.cache.discard(this.root(), this.install);
        this.install = undefined;
        this.emit({ phase: 'idle', active: undefined, error: undefined, downloadedBytes: 0, totalBytes: 0 });
      }
      const remaining = catalog.some(m => m.id !== id && ['', '.part'].some(end => existsSync(join(this.root(), m.asset.file + end))));
      for (const a of remaining ? [model.asset] : assets) for (const end of ['', '.part']) {
        const f = join(this.root(), a.file + end);
        if (existsSync(f)) { await size(f); await unlink(f); }
      }
      this.emit({});
    });
  }
  async move(parent: string) {
    if (!/^[a-z]:[\\/]/i.test(parent)) throw Error('STORAGE');
    const { active, phase } = this.state;
    const engine = this.installedEngine ?? this.state.engine;
    if (resolve(parent).toLowerCase() === resolve(this.root()).toLowerCase()) throw Error('INVALID');
    await this.exclusive(async () => {
      const directory = join(await realpath(parent), 'Tellurion-Models-' + randomUUID());
      const old = this.root();
      if (existsSync(old)) await this.guard();
      this.emit({ phase: 'moving', error: undefined });
      await this.stop();
      const files: string[] = [];
      let total = 0;
      for (const a of assets) for (const end of ['', '.part']) {
        const name = a.file + end, bytes = await size(join(old, name));
        if (bytes) { files.push(name); total += bytes; }
      }
      if (await space(parent) < total + reserve + (this.hasTurbo ? 1500 * 1024 ** 2 : 0)) throw Error('SPACE');
      await mkdir(directory);
      const copied: string[] = [];
      try {
        for (const name of files) {
          await copyFile(join(old, name), join(directory, name), 1);
          copied.push(name);
          const a = assets.find(item => item.file === name);
          if (a && !await valid(join(directory, name), a, new AbortController().signal)) throw Error('CHECKSUM');
        }
        await this.persist({ directory, active, engine, turbo: this.hasTurbo, paused: phase !== 'ready' });
      } catch (error) {
        for (const name of copied) await unlink(join(directory, name)).catch(() => { });
        throw error;
      }
      await this.cache.discard(old, this.install);
      this.install = undefined;
      this.state.engine = engine;
      this.state.directory = directory;
      for (const name of files) await unlink(join(old, name));
      this.emit({ phase: active ? 'paused' : 'idle' });
    });
    if (active && phase === 'ready' && this.state.phase === 'paused') this.download(active, false);
  }
  current() { return this.state.phase === 'ready' ? this.runtime : undefined; }
}
