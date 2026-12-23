import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join, dirname } from 'node:path';
import { mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Binaries } from './installed';
import { speech, turbo, type Asset } from './catalog';
import type { Engine } from '../../shared/localModels';

const run = promisify(execFile);
const win = process.env.SystemRoot ?? 'C:\\Windows';
// On Windows NVML initialization fails without ProgramFiles, even with an absolute nvidia-smi path.
const env = { ProgramFiles: process.env.ProgramFiles, SystemRoot: win, WINDIR: win, PATH: join(win, 'System32'), TEMP: process.env.TEMP, TMP: process.env.TMP };
const opts = { env, windowsHide: true, timeout: 120000, maxBuffer: 256 * 1024 };
export async function detect(gpus: string[]) {
  try {
    const { stdout } = await run(join(win, 'System32', 'nvidia-smi.exe'), ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], { ...opts, timeout: 4000 });
    const [gpu, mb] = stdout.split(/\r?\n/)[0].split(',');
    if (Number(mb) > 0) return { gpu, vramBytes: Number(mb) * 1024 ** 2, engine: 'cuda' as const };
  } catch { /* no CUDA driver */ }
  const gpu = gpus.find(s => s && !/Microsoft Basic|SwiftShader/i.test(s));
  return { gpu: gpu ?? '', vramBytes: 0, engine: gpu ? 'vulkan' as const : 'cpu' as const };
}
async function port(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      s.close(() => addr && typeof addr === 'object' ? resolve(addr.port) : reject(Error('ENGINE')));
    });
  });
}
export async function freeVram(engine: Engine) {
  if (engine !== 'cuda') return 0;
  try {
    const { stdout } = await run(join(win, 'System32', 'nvidia-smi.exe'),
      ['--id=0', '--query-gpu=memory.free', '--format=csv,noheader,nounits'], { ...opts, timeout: 4000 });
    if (/^\d+$/.test(stdout.trim())) return Number(stdout.trim()) * 1024 ** 2;
  } catch { /* Unknown capacity: use CPU. */ }
  return 0;
}
export function pcm(wav: Buffer) {
  const tag = (i: number) => wav.toString('latin1', i, i + 4);
  if (wav.length < 46 || wav.length > 964096 || tag(0) !== 'RIFF' ||
    wav.readUInt32LE(4) !== wav.length - 8 || tag(8) !== 'WAVE') return false;
  let format = false, data = false, i = 12;
  for (let n = 0; i + 8 <= wav.length && n < 64; n++) {
    const kind = tag(i), bytes = wav.readUInt32LE(i + 4);
    i += 8;
    if (bytes > wav.length - i) return false;
    if (kind === 'fmt ') {
      if (format || !(bytes === 16 || (bytes === 18 && wav.readUInt16LE(i + 16) === 0)) ||
        wav.readUInt16LE(i) !== 1 || wav.readUInt16LE(i + 2) !== 1 || wav.readUInt32LE(i + 4) !== 16000 ||
        wav.readUInt32LE(i + 8) !== 32000 || wav.readUInt16LE(i + 12) !== 2 || wav.readUInt16LE(i + 14) !== 16) return false;
      format = true;
    } else if (kind === 'data') {
      if (!format || data || !bytes || bytes > 960000 || bytes % 2) return false;
      data = true;
    }
    i += bytes + bytes % 2;
  }
  return data && i === wav.length;
}
function silence() {
  const b = Buffer.alloc(32044);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(32000, 40);
  return b;
}
// Only extract pinned, verified archives into a fresh directory at installation.
export async function extract(dir: string, folder: string, zips: Asset[], exe: string, signal: AbortSignal) {
  await mkdir(folder);
  for (const zip of zips) await run(join(win, 'System32', 'tar.exe'), ['-xf', join(dir, zip.file), '-C', folder], { ...opts, signal });
  const paths = await readdir(folder, { recursive: true });
  const item = paths.find(p => p === exe || p.endsWith('\\' + exe));
  if (!item) throw Error('ENGINE');
  return join(folder, item);
}
export class Runtime {
  private readonly key = randomBytes(32).toString('hex');
  private base = '';
  private speechExe = '';
  private child?: ChildProcess;
  private life = new AbortController();
  private listening = false;
  constructor(private dir: string, private onExit: () => void, private binaries: Binaries) {
    this.speechExe = binaries.speech ?? '';
  }
  async start(engine: Engine, file: string, signal: AbortSignal) {
    try { await this.transcribe(silence(), signal); } catch { throw Error('SPEECH'); }
    await this.startText(engine, file, signal);
  }
  async startText(engine: Engine, file: string, signal: AbortSignal, selfTest = true) {
    const exe = this.binaries[engine];
    if (!exe) throw Error('ENGINE');
    const n = await port();
    this.base = 'http://127.0.0.1:' + n;
    signal.throwIfAborted();
    const child = this.child = spawn(exe, ['-m', join(this.dir, file), '--host', '127.0.0.1', '--port', String(n),
      '--api-key', this.key, '-c', '4096', '-np', '1', '-ngl', engine === 'cpu' ? '0' : '99', '--jinja', '--no-webui'],
      { env, cwd: dirname(exe), stdio: 'ignore', windowsHide: true, shell: false });
    const gone = () => { if (this.child === child) { this.child = undefined; this.life.abort(); this.onExit(); } };
    child.once('error', gone); child.once('exit', gone);
    const deadline = AbortSignal.any([signal, this.life.signal, AbortSignal.timeout(150000)]);
    for (; ;) {
      deadline.throwIfAborted();
      try {
        const res = await this.request('/health', undefined, deadline);
        if (res.status === 'ok') break;
      } catch { /* server not ready */ }
      await delay(300, undefined, { signal: deadline });
    }
    if (!selfTest) return;
    const text = await this.chat([{ role: 'user', content: 'Reply OK' }], 16, deadline);
    if (!text || !this.child) throw Error('ENGINE');
  }
  private async request(path: string, body: unknown, signal: AbortSignal) {
    const res = await fetch(this.base + path, {
      signal, redirect: 'error', headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined
    });
    if (!res.ok) { await res.body?.cancel(); throw Error('ENGINE'); }
    return res.json();
  }
  async chat(messages: { role: string; content: string; }[], max_tokens: number, signal: AbortSignal) {
    const r = await this.request('/v1/chat/completions', { messages, max_tokens, temperature: 0, chat_template_kwargs: { enable_thinking: false } },
      AbortSignal.any([signal, this.life.signal, AbortSignal.timeout(90000)]));
    const choice = r.choices?.[0];
    const text = String(choice?.message?.content ?? '').trim();
    return completeAnswer(text, choice?.finish_reason === 'length', max_tokens === 180 ? 200 : 16000);
  }
  async transcribe(wav: Buffer, signal: AbortSignal, gpu = false) {
    if (!pcm(wav) || this.listening) throw Error('INVALID');
    this.listening = true;
    const file = join(this.dir, randomBytes(16).toString('hex') + '.wav');
    let written = false;
    try {
      await writeFile(file, wav, { flag: 'wx' });
      written = true;
      const deadline = AbortSignal.any([signal, this.life.signal]);
      return await dictate(gpu && !!this.binaries.turbo, deadline, async cuda => {
        const exe = cuda ? this.binaries.turbo! : this.speechExe;
        const model = cuda ? turbo[1] : speech[1];
        const args = ['-m', join(this.dir, model.file), '-f', file, '-l', 'zh', '-nt',
          ...(cuda ? [] : ['-ng'])];
        const { stdout, stderr } = await run(exe, args, { ...opts, cwd: dirname(exe),
          signal: cuda ? AbortSignal.any([deadline, AbortSignal.timeout(15000)]) : deadline });
        if (cuda && !stderr.includes('using CUDA0 backend')) throw Error('ENGINE');
        return stdout.trim().slice(0, 4096);
      });
    } finally { this.listening = false; if (written) await rm(file, { force: true }); }
  }
  alive() { return !!this.child && !this.life.signal.aborted; }
  async stop() {
    const child = this.child;
    this.child = undefined;
    this.life.abort();
    if (child && child.exitCode === null) {
      await new Promise<void>(resolve => { child.once('exit', () => resolve()); if (!child.kill()) resolve(); });
    }
  }
}

export function completeAnswer(text: string, truncated: boolean, limit: number) {
  if (!truncated && text.length <= limit) return text;
  let end = 0;
  for (const match of text.matchAll(/[。！？!?][”’」』）"]*|[.](?=\s|$)/g)) {
    const next = match.index + match[0].length;
    if (next > limit) break;
    end = next;
  }
  return text.slice(0, end);
}

export async function dictate(gpu: boolean, signal: AbortSignal, runOnce: (cuda: boolean) => Promise<string>) {
  signal.throwIfAborted();
  if (gpu) {
    try { return await runOnce(true); }
    catch { signal.throwIfAborted(); }
  }
  return runOnce(false);
}
