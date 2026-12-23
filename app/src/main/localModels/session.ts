import type { Engine } from '../../shared/localModels';
import type { Runtime } from './runtime';
import type { Binaries } from './installed';

type Settings = {
  check(): Promise<Binaries>;
  make(exit: () => void, binaries: Binaries): Runtime;
  canDictateOnGpu?(): Promise<boolean>;
  choose(): Promise<Engine>;
  changed(engine: Engine): void;
  file: string;
};

export class Session {
  private life = new AbortController();
  private runtime?: Runtime;
  private loading?: Promise<Runtime>;
  private timer?: NodeJS.Timeout;
  private users = 0;
  private speech?: Promise<string>;
  constructor(private options: Settings) {}

  // Only serialize allocations. Once a text model is loaded its VRAM is already
  // reflected in the driver's free count and generation may overlap dictation.
  private pending = Promise.resolve();
  private allocate<T>(fn: () => Promise<T>) {
    const task = this.pending.then(fn);
    this.pending = task.then(() => {}, () => {});
    return task;
  }
  private async launch(test: boolean, signal: AbortSignal) {
    const binaries = await this.options.check();
    const preferred = await this.options.choose();
    for (const engine of new Set<Engine>([preferred, 'cpu'])) {
      signal.throwIfAborted();
      const rt = this.options.make(() => {
        if (this.runtime === rt) this.runtime = undefined;
      }, binaries);
      try {
        if (test) await rt.start(engine, this.options.file, signal);
        else await rt.startText(engine, this.options.file, signal, false);
        signal.throwIfAborted();
        if (!rt.alive()) throw Error('ENGINE');
        this.options.changed(engine);
        if (!test) this.runtime = rt;
        return rt;
      } catch (err) {
        if (!test) await rt.stop();
        signal.throwIfAborted();
        if (err instanceof Error && err.message === 'SPEECH') throw Error('ENGINE');
      } finally {
        if (test) await rt.stop();
      }
    }
    throw Error('ENGINE');
  }
  async validate() { await this.options.check(); }
  async selfTest(signal: AbortSignal) { await this.launch(true, signal); }

  async chat(...args: Parameters<Runtime['chat']>) {
    const signal = this.life.signal;
    signal.throwIfAborted();
    args[2].throwIfAborted();
    clearTimeout(this.timer);
    this.users++;
    try {
      const rt = this.runtime ?? await (this.loading ??= this.allocate(() => this.launch(false, signal))
        .finally(() => { this.loading = undefined; }));
      signal.throwIfAborted();
      args[2].throwIfAborted();
      const answer = await rt.chat(...args);
      signal.throwIfAborted();
      return answer;
    } finally {
      if (--this.users === 0 && this.runtime && !signal.aborted) {
        this.timer = setTimeout(() => { void this.release(); }, 300000);
        this.timer.unref?.();
      }
    }
  }
  // Never start a server or extend its idle timer for a notification.
  async polish(text:string,signal:AbortSignal) {
    const rt=this.runtime;
    if (!rt?.alive() || this.users || this.loading || this.speech) return '';
    return rt.chat([{role:'system',content:'从两种等义通知中选更自然的一句。只输出原句，不增删任何事实。'},
      {role:'user',content:text}],96,signal);
  }
  async transcribe(wav: Buffer, signal: AbortSignal) {
    if (this.speech) throw Error('BUSY');
    const deadline = AbortSignal.any([signal, this.life.signal]);
    const run = async () => {
      deadline.throwIfAborted();
      const binaries = await this.options.check();
      deadline.throwIfAborted();
      const rt = this.options.make(() => {}, binaries);
      try {
        const text = await rt.transcribe(wav, deadline, await this.options.canDictateOnGpu?.());
        deadline.throwIfAborted();
        return text;
      } finally { await rt.stop(); }
    };
    this.speech = this.allocate(run);
    try { return await this.speech; } finally { this.speech = undefined; }
  }
  private async release() {
    const rt = this.runtime;
    this.runtime = undefined;
    await rt?.stop();
  }
  async stop() {
    this.life.abort();
    clearTimeout(this.timer);
    await Promise.allSettled([this.loading, this.speech, this.release()]);
  }
}
