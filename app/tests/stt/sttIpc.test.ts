// @vitest-environment node
import { createHash } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
  destroySttIpc,
  registerSttIpc,
  resolveWhisperModelDir,
  sttAssetDir,
  STT_CHANNELS,
  STT_FILE_EXTENSIONS,
  STT_FILE_PROGRESS_CHANNEL,
  STT_MANIFEST,
  STT_MAX_AUDIO_BYTES,
  STT_MAX_TRANSCRIBE_FILE_BYTES,
  STT_MIN_AUDIO_BYTES,
  STT_MODEL,
  STT_MODEL_FILE,
  STT_MODEL_REPO,
  STT_PROGRESS_CHANNEL,
  type FileTranscribeResult,
  type SttFileSystem,
  type SttProgress,
  type SttStatus,
} from '../../src/main/stt/sttIpc';
import {
  FILE_PROGRESS_INTERVAL_MS,
  type FileTranscribeHost,
  type FileTranscribeHostOptions,
  type FileTranscribeProgress,
} from '../../src/main/stt/fileTranscribe';
import {
  whisperVenvDir,
  whisperVenvPython,
  type WhisperSetup,
  type WhisperSetupOptions,
} from '../../src/main/stt/whisperSetup';
import type {
  WhisperHost,
  WhisperHostOptions,
} from '../../src/main/stt/whisperHost';
import { STT_TRANSCRIBE_PROMPTS } from '../../src/main/stt/transcribePrompt';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      fake.handlers.set(channel, listener);
    },
  },
  app: {
    getPath: (name: string) => `C:\\electron\\${name}`,
    getAppPath: () => 'C:\\electron\\app',
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  // Only the exact window object passes — same rule as the real senderIs guard.
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

const USER_DATA = 'C:\\fake\\userData';
const APP_PATH = 'C:\\fake\\app';
const STT_DIR = join(USER_DATA, 'stt');
const LOCK_PATH = join(APP_PATH, 'src', 'main', 'stt', 'requirements.lock.txt');
const WORKER_PATH = join(APP_PATH, 'src', 'main', 'stt', 'whisper_worker.py');
const BASE_PYTHON = 'C:\\Python312\\python.exe';
const VENV_DIR = whisperVenvDir(USER_DATA);
const VENV_PYTHON = whisperVenvPython(VENV_DIR);
const INSTALLED_PATH = join(STT_DIR, 'installed.json');
const SETTINGS_PATH = join(STT_DIR, 'settings.json');
const TMP_DIR = join(STT_DIR, 'tmp');
const LOCK_TEXT = 'faster-whisper==1.2.1 --hash=sha256:deadbeef\n';
const LOCK_SHA = createHash('sha256').update(LOCK_TEXT, 'utf8').digest('hex');
const HOME_DIR = 'C:\\Users\\fake';
const MODEL_ROOT = 'D:\\huggingface\\hub';
const SNAPSHOT_REV = join(MODEL_ROOT, STT_MODEL_REPO, 'snapshots', 'rev1');
const MODEL_BIN = join(SNAPSHOT_REV, STT_MODEL_FILE);
const NOW = new Date('2026-12-16T01:02:03.000Z');
const MANIFEST = { packages: STT_MANIFEST.packages, totalMB: STT_MANIFEST.totalMB };

class FakeFs implements SttFileSystem {
  files = new Map<string, string | Uint8Array>();
  dirs = new Set<string>();
  unlinkCalls: string[] = [];
  mkdirCalls: string[] = [];
  unlinkError: Error | null = null;
  writeBytesError: Error | null = null;
  writeTextError: Error | null = null;
  statSizes = new Map<string, number>();
  statError: Error | null = null;

  existsSync(path: string): boolean {
    if (this.files.has(path) || this.dirs.has(path)) return true;
    // Parent directories exist implicitly in a real fs.
    const base = path.endsWith('\\') ? path : `${path}\\`;
    for (const key of this.files.keys()) if (key.startsWith(base)) return true;
    for (const key of this.dirs) if (key.startsWith(base)) return true;
    return false;
  }

  readFileSync(path: string): string {
    const value = this.files.get(path);
    if (typeof value !== 'string') throw new Error(`ENOENT: ${path}`);
    return value;
  }

  writeFileSync(path: string, data: string): void {
    if (this.writeTextError) throw this.writeTextError;
    this.files.set(path, data);
  }

  writeBytesSync(path: string, data: Uint8Array): void {
    if (this.writeBytesError) throw this.writeBytesError;
    this.files.set(path, data);
  }

  mkdirSync(path: string): void {
    this.mkdirCalls.push(path);
    this.dirs.add(path);
  }

  readdirSync(path: string): string[] {
    if (!this.dirs.has(path)) throw new Error(`ENOENT: ${path}`);
    const base = path.endsWith('\\') ? path : `${path}\\`;
    const names = new Set<string>();
    for (const key of [...this.files.keys(), ...this.dirs]) {
      if (!key.startsWith(base)) continue;
      const rest = key.slice(base.length);
      if (rest) names.add(rest.split('\\')[0]);
    }
    return [...names].sort();
  }

  unlinkSync(path: string): void {
    this.unlinkCalls.push(path);
    if (this.unlinkError) throw this.unlinkError;
    if (!this.files.delete(path)) throw new Error(`ENOENT: ${path}`);
  }

  statSizeSync(path: string): number {
    if (this.statError) throw this.statError;
    const overridden = this.statSizes.get(path);
    if (overridden !== undefined) return overridden;
    const value = this.files.get(path);
    if (value === undefined) throw new Error(`ENOENT: ${path}`);
    return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : value.byteLength;
  }
}

interface FakeWindow {
  sent: Array<{ channel: string; payload: unknown }>;
  destroyed: boolean;
  webContentsDestroyed: boolean;
  isDestroyed(): boolean;
  webContents: {
    send(channel: string, payload?: unknown): void;
    isDestroyed(): boolean;
  };
}

function makeWindow(): FakeWindow {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const win: FakeWindow = {
    sent,
    destroyed: false,
    webContentsDestroyed: false,
    isDestroyed: () => win.destroyed,
    webContents: {
      send: (channel, payload) => {
        sent.push({ channel, payload });
      },
      isDestroyed: () => win.webContentsDestroyed,
    },
  };
  return win;
}

const asWindow = (win: FakeWindow): BrowserWindow => win as unknown as BrowserWindow;

interface SetupRecord {
  options: WhisperSetupOptions;
  startCount: number;
  cancelCount: number;
  resolve(): void;
  reject(error: unknown): void;
  progress(progress: SttProgress): void;
}

function makeSetups(): {
  setups: SetupRecord[];
  createSetup: (options: WhisperSetupOptions) => WhisperSetup;
} {
  const setups: SetupRecord[] = [];
  const createSetup = (options: WhisperSetupOptions): WhisperSetup => {
    let resolveStart!: (value: unknown) => void;
    let rejectStart!: (error: unknown) => void;
    const pending = new Promise<unknown>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const record: SetupRecord = {
      options,
      startCount: 0,
      cancelCount: 0,
      resolve: () =>
        resolveStart({
          venvDir: VENV_DIR,
          pythonPath: VENV_PYTHON,
          basePythonVersion: '3.12',
          steps: [],
        }),
      reject: (error) => rejectStart(error),
      progress: (progress) => options.onProgress?.(progress),
    };
    const fakeSetup = {
      start: () => {
        record.startCount += 1;
        return pending;
      },
      cancel: () => {
        record.cancelCount += 1;
      },
      snapshot: () => ({ running: false, step: 0, stepNumber: 0, total: 4, spawns: 0 }),
    };
    setups.push(record);
    return fakeSetup as unknown as WhisperSetup;
  };
  return { setups, createSetup };
}

type HostMode = 'resolve' | 'reject' | 'abort' | 'defer';

interface HostRequest {
  audioPath: string;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
}

interface HostRecord {
  options: WhisperHostOptions;
  requests: HostRequest[];
  stopCount: number;
  resolve(text?: unknown): void;
  reject(error: unknown): void;
}

function makeHosts(config: {
  mode: HostMode;
  text: string;
  error: unknown;
  onRequest?: (request: HostRequest, fs: FakeFs) => void;
  fs: FakeFs;
}): {
  hosts: HostRecord[];
  createHost: (options: WhisperHostOptions) => WhisperHost;
} {
  const hosts: HostRecord[] = [];
  const createHost = (options: WhisperHostOptions): WhisperHost => {
    let resolveTranscribe: (text: unknown) => void = () => {};
    let rejectTranscribe: (error: unknown) => void = () => {};
    const record: HostRecord = {
      options,
      requests: [],
      stopCount: 0,
      resolve: (text = config.text) => resolveTranscribe(text),
      reject: (error) => rejectTranscribe(error),
    };
    const fakeHost = {
      transcribe: (request: HostRequest) => {
        record.requests.push(request);
        config.onRequest?.(request, config.fs);
        if (config.mode === 'resolve') {
          return Promise.resolve({ text: config.text, segments: [] });
        }
        if (config.mode === 'reject') {
          return Promise.reject(config.error);
        }
        if (config.mode === 'abort') {
          return new Promise((_resolve, reject) => {
            const abort = () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
            if (request.signal?.aborted) {
              abort();
              return;
            }
            request.signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return new Promise((resolve, reject) => {
          resolveTranscribe = (text) =>
            resolve({ text, segments: [] } as unknown as { text: string; segments: unknown[] });
          rejectTranscribe = reject;
        });
      },
      stop: () => {
        record.stopCount += 1;
      },
      snapshot: () => ({ running: false, busy: false, queued: 0, spawns: 0 }),
    };
    hosts.push(record);
    return fakeHost as unknown as WhisperHost;
  };
  return { hosts, createHost };
}

type FileHostMode = 'resolve' | 'reject' | 'defer';

interface FileHostRequest {
  path: string;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
  onProgress?: (progress: FileTranscribeProgress) => void;
}

interface FileHostRecord {
  options: FileTranscribeHostOptions;
  requests: FileHostRequest[];
  cancelCount: number;
  stopCount: number;
  resolve(overrides?: Partial<FileTranscribeResult>): void;
  reject(error: unknown): void;
  emitProgress(progress: FileTranscribeProgress): void;
}

function makeFileHosts(config: {
  mode: FileHostMode;
  error: unknown;
  onRequest?: (request: FileHostRequest) => void;
}): {
  fileHosts: FileHostRecord[];
  createFileHost: (options: FileTranscribeHostOptions) => FileTranscribeHost;
} {
  const fileHosts: FileHostRecord[] = [];
  const createFileHost = (options: FileTranscribeHostOptions): FileTranscribeHost => {
    let pendingResolve: ((result: FileTranscribeResult) => void) | null = null;
    let pendingReject: ((error: unknown) => void) | null = null;
    let lastRequest: FileHostRequest | null = null;
    let baseResult: FileTranscribeResult | null = null;

    const baseFor = (request: FileHostRequest): FileTranscribeResult => ({
      name: basename(request.path, extname(request.path)) || basename(request.path),
      language: 'zh',
      durationSec: 5.5,
      segments: [
        { start: 0, end: 2.25, text: '你好' },
        { start: 2.25, end: 5.5, text: '世界' },
      ],
    });
    const settleResolve = (result: FileTranscribeResult): void => {
      const resolve = pendingResolve;
      pendingResolve = null;
      pendingReject = null;
      resolve?.(result);
    };
    const settleReject = (error: unknown): void => {
      const reject = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      reject?.(error);
    };

    const record: FileHostRecord = {
      options,
      requests: [],
      cancelCount: 0,
      stopCount: 0,
      resolve: (overrides = {}) =>
        settleResolve({ ...(baseResult as FileTranscribeResult), ...overrides }),
      reject: settleReject,
      emitProgress: (progress) => lastRequest?.onProgress?.(progress),
    };

    const fakeHost: FileTranscribeHost = {
      transcribe: (request) => {
        record.requests.push(request);
        lastRequest = request;
        baseResult = baseFor(request);
        config.onRequest?.(request);
        if (config.mode === 'resolve') return Promise.resolve(baseResult);
        if (config.mode === 'reject') return Promise.reject(config.error);
        return new Promise<FileTranscribeResult>((resolve, reject) => {
          pendingResolve = resolve;
          pendingReject = reject;
          const abort = () => {
            settleReject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
          };
          if (request.signal?.aborted) {
            abort();
            return;
          }
          request.signal?.addEventListener('abort', abort, { once: true });
        });
      },
      cancel: () => {
        record.cancelCount += 1;
        if (pendingReject) {
          settleReject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
        }
      },
      stop: () => {
        record.stopCount += 1;
        if (pendingReject) {
          settleReject(Object.assign(new Error('stopped'), { code: 'STOPPED' }));
        }
      },
      snapshot: () => ({ running: false, busy: false, spawns: 0 }),
    };
    fileHosts.push(record);
    return fakeHost;
  };
  return { fileHosts, createFileHost };
}

type DialogResult = { canceled: boolean; filePaths: string[] };
type SaveDialogResult = { canceled: boolean; filePath?: string };

interface FakeDialog {
  calls: Array<{ win: unknown; options: unknown }>;
  result: DialogResult | Error;
  saveCalls: Array<{ win: unknown; options: unknown }>;
  saveResult: SaveDialogResult | Error;
  showOpenDialog(win: BrowserWindow, options: { properties: string[]; filters?: unknown }): Promise<DialogResult>;
  showSaveDialog(win: BrowserWindow, options: { defaultPath?: string; filters?: unknown }): Promise<SaveDialogResult>;
}

function makeDialog(): FakeDialog {
  const state: FakeDialog = {
    calls: [],
    result: { canceled: true, filePaths: [] },
    saveCalls: [],
    saveResult: { canceled: true, filePath: '' },
    showOpenDialog(win, options) {
      state.calls.push({ win, options });
      if (state.result instanceof Error) return Promise.reject(state.result);
      return Promise.resolve(state.result);
    },
    showSaveDialog(win, options) {
      state.saveCalls.push({ win, options });
      if (state.saveResult instanceof Error) return Promise.reject(state.saveResult);
      return Promise.resolve(state.saveResult);
    },
  };
  return state;
}

interface HarnessConfig {
  installed?: boolean;
  withModel?: boolean;
  modelDir?: string | (() => string | undefined) | null;
  env?: NodeJS.ProcessEnv;
  hostMode?: HostMode;
  hostError?: unknown;
  hostText?: string;
  now?: () => Date;
  noWindow?: boolean;
  dialogResult?: DialogResult | Error;
  saveResult?: SaveDialogResult | Error;
  onHostRequest?: (request: HostRequest, fs: FakeFs) => void;
  fileHostMode?: FileHostMode;
  fileHostError?: unknown;
  onFileHostRequest?: (request: FileHostRequest) => void;
}

function createHarness(config: HarnessConfig = {}) {
  const fs = new FakeFs();
  fs.dirs.add(TMP_DIR);
  fs.files.set(LOCK_PATH, LOCK_TEXT);
  if (config.installed !== false) {
    fs.dirs.add(join(VENV_DIR, 'Scripts'));
    fs.files.set(VENV_PYTHON, 'python-exe');
    fs.files.set(INSTALLED_PATH, JSON.stringify({ lockSha256: LOCK_SHA, verifiedAt: NOW.toISOString() }));
  }
  if (config.withModel !== false) {
    fs.dirs.add(join(MODEL_ROOT, STT_MODEL_REPO, 'snapshots'));
    fs.dirs.add(SNAPSHOT_REV);
    fs.files.set(MODEL_BIN, 'model');
  }

  const win = makeWindow();
  const setups = makeSetups();
  const dialogFake = makeDialog();
  if (config.dialogResult !== undefined) dialogFake.result = config.dialogResult;
  if (config.saveResult !== undefined) dialogFake.saveResult = config.saveResult;
  const hostHarness = makeHosts({
    mode: config.hostMode ?? 'resolve',
    text: config.hostText ?? '你好世界',
    error: config.hostError ?? Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' }),
    onRequest: config.onHostRequest,
    fs,
  });
  const fileHostHarness = makeFileHosts({
    mode: config.fileHostMode ?? 'resolve',
    error:
      config.fileHostError ?? Object.assign(new Error('boom'), { code: 'WORKER_ERROR' }),
    onRequest: config.onFileHostRequest,
  });

  let nameCounter = 0;
  const controller = registerSttIpc(config.noWindow ? () => null : () => asWindow(win), {
    userDataPath: USER_DATA,
    appPath: APP_PATH,
    requirementsPath: LOCK_PATH,
    workerPath: WORKER_PATH,
    basePythonPath: BASE_PYTHON,
    env: config.env ?? {},
    homeDir: HOME_DIR,
    modelDir: config.modelDir === null ? undefined : (config.modelDir ?? (() => MODEL_ROOT)),
    fs,
    dialog: dialogFake,
    createSetup: setups.createSetup,
    createHost: hostHarness.createHost,
    createFileHost: fileHostHarness.createFileHost,
    randomName: () => `clip${++nameCounter}`,
    now: config.now ?? (() => NOW),
  });
  return {
    fs,
    win,
    controller,
    setups: setups.setups,
    hosts: hostHarness.hosts,
    fileHosts: fileHostHarness.fileHosts,
    dialog: dialogFake,
  };
}

let harness: ReturnType<typeof createHarness> | null = null;

function boot(config: HarnessConfig = {}) {
  harness = createHarness(config);
  return harness;
}

const call = <T = unknown>(win: FakeWindow, channel: string, ...args: unknown[]): Promise<T> => {
  const handler = fake.handlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return Promise.resolve(handler(win, ...args) as T);
};

const statusOf = async (h: ReturnType<typeof createHarness>): Promise<SttStatus> => {
  const result = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.status);
  expect(result.ok).toBe(true);
  return result.data;
};

const audio = (size: number): Uint8Array => new Uint8Array(size).fill(7);

const transcribeAndWait = (h: ReturnType<typeof createHarness>, args?: unknown[]) =>
  call(h.win, STT_CHANNELS.transcribe, ...(args ?? [audio(2048), 'audio/webm', 'zh']));

beforeEach(() => {
  fake.handlers.clear();
});

afterEach(() => {
  destroySttIpc();
  harness = null;
});

describe('sttIpc: 来源检查与参数个数', () => {
  it('每个 channel 都由 senderIs 检查来源，外来事件一律 FORBIDDEN', async () => {
    const h = boot();
    const otherEvent = { sender: 'other-window' };
    const valid = audio(2048);
    const cases: Array<[string, unknown[]]> = [
      [STT_CHANNELS.status, []],
      [STT_CHANNELS.install, [true]],
      [STT_CHANNELS.cancelInstall, []],
      [STT_CHANNELS.transcribe, [valid, 'audio/webm', null]],
      [STT_CHANNELS.cancel, []],
    ];
    for (const [channel, args] of cases) {
      const handler = fake.handlers.get(channel);
      expect(handler).toBeTruthy();
      await expect(Promise.resolve(handler!(otherEvent, ...args))).resolves.toEqual({
        ok: false,
        code: 'FORBIDDEN',
      });
    }
    // No side effects from rejected calls.
    expect(h.setups).toHaveLength(0);
    expect(h.fs.unlinkCalls).toEqual([]);
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
    expect(h.win.sent).toEqual([]);
  });

  it('S403：悬浮指令条只能读状态、转写、取消，不能安装、下载或选文件', async () => {
    const main = {} as FakeWindow;
    const bar = {} as FakeWindow;
    registerSttIpc(() => asWindow(main), {
      userDataPath: USER_DATA, appPath: APP_PATH, requirementsPath: LOCK_PATH, workerPath: WORKER_PATH,
      basePythonPath: BASE_PYTHON, env: {}, fs: new FakeFs(), getSpeechWindow: () => asWindow(bar),
    });
    for (const channel of [STT_CHANNELS.status, STT_CHANNELS.transcribe, STT_CHANNELS.cancel]) {
      expect(await call(bar, channel)).not.toMatchObject({ code: 'FORBIDDEN' });
      expect(await call({} as FakeWindow, channel)).toMatchObject({ code: 'FORBIDDEN' });
    }
    const rest = Object.values(STT_CHANNELS).filter((c) => ![STT_CHANNELS.status, STT_CHANNELS.transcribe, STT_CHANNELS.cancel].includes(c as never));
    for (const channel of rest) expect(await call(bar, channel)).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('S406：手机录音走同一个转写，收 iPhone 的 mp4；电脑这边正忙时回 BUSY，可以中途取消', async () => {
    const h = boot({ hostMode: 'abort' });
    expect(h.controller.ready()).toBe(true);
    const stop = new AbortController();
    const first = h.controller.transcribe(audio(2048), 'audio/mp4', 'zh', 'zh-CN', stop.signal);
    expect(await h.controller.transcribe(audio(2048), 'audio/webm', 'zh', 'zh-CN', new AbortController().signal)).toEqual({ ok: false, code: 'BUSY' });
    stop.abort();
    expect((await first).ok).toBe(false);
    const late = AbortSignal.abort();
    expect(await h.controller.transcribe(audio(2048), 'audio/mp4', 'zh', 'zh-CN', late)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(boot({ modelDir: null }).controller.ready()).toBe(false);
  });

  it('主视窗为 null 时全部 FORBIDDEN', async () => {
    const h = boot({ noWindow: true });
    await expect(call(h.win, STT_CHANNELS.status)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    await expect(call(h.win, STT_CHANNELS.install, true)).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(h.setups).toHaveLength(0);
  });

  it('参数个数严格：status/cancelInstall/cancel 不收参数，install 只收 1 个，transcribe 只收 3 个', async () => {
    const h = boot();
    await expect(call(h.win, STT_CHANNELS.status, 1)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call(h.win, STT_CHANNELS.cancelInstall, 1)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.cancel, 1)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call(h.win, STT_CHANNELS.install)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call(h.win, STT_CHANNELS.install, true, true)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.install, 'true')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.install, 1)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null, 'extra'),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(h.setups).toHaveLength(0);
  });
});

describe('sttIpc: stt:status 与 installed.json 判定', () => {
  it('尚未安装 → not-installed，附带 model 与 manifest', async () => {
    const h = boot({ installed: false });
    await expect(statusOf(h)).resolves.toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('python.exe 存在且 installed.json 的 lock sha256 相符 → ready', async () => {
    const h = boot();
    await expect(statusOf(h)).resolves.toEqual({ state: 'ready', modelFound: true, model: STT_MODEL, manifest: MANIFEST });
  });

  it('只有 python.exe、没有 installed.json → not-installed', async () => {
    const h = boot();
    h.fs.files.delete(INSTALLED_PATH);
    expect((await statusOf(h)).state).toBe('not-installed');
  });

  it('installed.json 损坏或缺少字段 → not-installed', async () => {
    const h = boot();
    h.fs.files.set(INSTALLED_PATH, '{not json');
    expect((await statusOf(h)).state).toBe('not-installed');
    h.fs.files.set(INSTALLED_PATH, JSON.stringify({ lockSha256: LOCK_SHA }));
    expect((await statusOf(h)).state).toBe('not-installed');
  });

  it('lock 档内容变了（sha256 不符）→ not-installed', async () => {
    const h = boot();
    h.fs.files.set(
      INSTALLED_PATH,
      JSON.stringify({ lockSha256: 'f'.repeat(64), verifiedAt: NOW.toISOString() }),
    );
    expect((await statusOf(h)).state).toBe('not-installed');
    h.fs.files.set(LOCK_PATH, 'faster-whisper==9.9.9 --hash=sha256:changed\n');
    h.fs.files.set(INSTALLED_PATH, JSON.stringify({ lockSha256: LOCK_SHA, verifiedAt: NOW.toISOString() }));
    expect((await statusOf(h)).state).toBe('not-installed');
  });

  it('installed.json 相符但 venv python.exe 不见了 → not-installed', async () => {
    const h = boot();
    h.fs.files.delete(VENV_PYTHON);
    expect((await statusOf(h)).state).toBe('not-installed');
  });
});

describe('sttIpc: stt:install（需同意）与进度推送', () => {
  it('approved !== true 一律不呼叫 whisperSetup.start()', async () => {
    const h = boot({ installed: false });
    await expect(call(h.win, STT_CHANNELS.install, false)).resolves.toEqual({
      ok: false,
      code: 'NOT_APPROVED',
    });
    expect(h.setups).toHaveLength(0);
    await expect(statusOf(h)).resolves.toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    expect(h.win.sent).toEqual([]);
  });

  it('approved === true 才建立 setup 并开始，传 approved: true 与绝对路径', async () => {
    const h = boot({ installed: false });
    const result = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.install, true);
    expect(result).toEqual({
      ok: true,
      data: { state: 'installing', modelFound: true, model: STT_MODEL, manifest: MANIFEST },
    });
    expect(h.setups).toHaveLength(1);
    const setup = h.setups[0];
    expect(setup.startCount).toBe(1);
    expect(setup.options.approved).toBe(true);
    expect(setup.options.userDataPath).toBe(USER_DATA);
    expect(setup.options.basePythonPath).toBe(BASE_PYTHON);
    expect(setup.options.requirementsPath).toBe(LOCK_PATH);
    await expect(statusOf(h)).resolves.toEqual({
      state: 'installing',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('安装中再次 install(true) 不重复起 setup，直接回当前状态', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    const second = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.install, true);
    expect(second.ok).toBe(true);
    expect(second.data.state).toBe('installing');
    expect(h.setups).toHaveLength(1);
    expect(h.setups[0].startCount).toBe(1);
  });

  it('进度用 stt:progress 推完整 SttStatus（含 progress 与 manifest）', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    const setup = h.setups[0];
    setup.progress({ step: 1, total: 4, name: 'python' });
    setup.progress({ step: 3, total: 4, name: 'install' });
    expect(h.win.sent).toEqual([
      {
        channel: STT_PROGRESS_CHANNEL,
        payload: {
          state: 'installing',
          progress: { step: 1, total: 4, name: 'python' },
          modelFound: true,
          model: STT_MODEL,
          manifest: MANIFEST,
        },
      },
      {
        channel: STT_PROGRESS_CHANNEL,
        payload: {
          state: 'installing',
          progress: { step: 3, total: 4, name: 'install' },
          modelFound: true,
          model: STT_MODEL,
          manifest: MANIFEST,
        },
      },
    ]);
    await expect(statusOf(h)).resolves.toEqual({
      state: 'installing',
      progress: { step: 3, total: 4, name: 'install' },
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('安装成功：写 installed.json（lock sha256 + 时间）、推 ready', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    const setup = h.setups[0];
    // whisperSetup creates the venv python before resolving.
    h.fs.dirs.add(join(VENV_DIR, 'Scripts'));
    h.fs.files.set(VENV_PYTHON, 'python-exe');
    setup.progress({ step: 4, total: 4, name: 'verify' });
    setup.resolve();
    await vi.waitFor(async () => {
      expect((await statusOf(h)).state).toBe('ready');
    });
    const record = JSON.parse(h.fs.files.get(INSTALLED_PATH) as string);
    expect(record.lockSha256).toBe(LOCK_SHA);
    expect(record.verifiedAt).toBe(NOW.toISOString());
    const last = h.win.sent[h.win.sent.length - 1];
    expect(last.channel).toBe(STT_PROGRESS_CHANNEL);
    expect(last.payload).toEqual({ state: 'ready', modelFound: true, model: STT_MODEL, manifest: MANIFEST });
  });

  it('setup.start() resolve 但 python.exe 不存在 → error STEP_FAILED，不写 installed.json', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    h.setups[0].resolve();
    await vi.waitFor(async () => {
      expect(await statusOf(h)).toEqual({
        state: 'error',
        error: 'STEP_FAILED',
        modelFound: true,
        model: STT_MODEL,
        manifest: MANIFEST,
      });
    });
    expect(h.fs.files.has(INSTALLED_PATH)).toBe(false);
  });

  it('setup 失败：错误码映射到 status.error 并推送 error 状态', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    h.setups[0].reject({ code: 'PYTHON_VERSION' });
    await vi.waitFor(async () => {
      expect(await statusOf(h)).toEqual({
        state: 'error',
        error: 'PYTHON_VERSION',
        modelFound: true,
        model: STT_MODEL,
        manifest: MANIFEST,
      });
    });
    expect(h.win.sent[h.win.sent.length - 1].payload).toEqual({
      state: 'error',
      error: 'PYTHON_VERSION',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('未知错误一律归为 STEP_FAILED，且错误后可以重新开始安装', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    h.setups[0].reject(new Error('boom'));
    await vi.waitFor(async () => {
      expect((await statusOf(h)).state).toBe('error');
    });
    expect((await statusOf(h)).error).toBe('STEP_FAILED');
    const retry = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.install, true);
    expect(retry.ok).toBe(true);
    expect(retry.data.state).toBe('installing');
    expect(h.setups).toHaveLength(2);
    expect(h.setups[1].startCount).toBe(1);
  });

  it('已安装（ready）后 install(true) 不再呼叫 setup', async () => {
    const h = boot();
    const result = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.install, true);
    expect(result.data.state).toBe('ready');
    expect(h.setups).toHaveLength(0);
  });

  it('setup 直接以 CANCELLED 拒绝 → 回到 not-installed，不进入 error', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    h.setups[0].reject({ code: 'CANCELLED' });
    await vi.waitFor(async () => {
      expect((await statusOf(h)).state).toBe('not-installed');
    });
    expect(h.win.sent[h.win.sent.length - 1].payload).toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('cancelInstall 取消：呼叫 setup.cancel()，状态回 not-installed，迟到的进度/拒绝都被忽略', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    const setup = h.setups[0];
    setup.progress({ step: 2, total: 4, name: 'venv' });
    const before = h.win.sent.length;
    await expect(call(h.win, STT_CHANNELS.cancelInstall)).resolves.toEqual({ ok: true, data: null });
    expect(setup.cancelCount).toBe(1);
    expect(h.win.sent.length).toBe(before + 1);
    expect(h.win.sent[h.win.sent.length - 1].payload).toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    // Late callbacks from the cancelled attempt are ignored.
    setup.progress({ step: 3, total: 4, name: 'install' });
    setup.reject({ code: 'CANCELLED' });
    await Promise.resolve();
    expect(h.win.sent.length).toBe(before + 1);
    await expect(statusOf(h)).resolves.toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('没有安装进行时 cancelInstall 也回 { ok: true, data: null }', async () => {
    const h = boot({ installed: false });
    await expect(call(h.win, STT_CHANNELS.cancelInstall)).resolves.toEqual({ ok: true, data: null });
    expect(h.win.sent).toEqual([]);
  });

  it('主视窗已销毁时不再推送 stt:progress', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    h.win.destroyed = true;
    h.win.webContentsDestroyed = true;
    h.setups[0].progress({ step: 1, total: 4, name: 'python' });
    h.setups[0].reject({ code: 'STEP_FAILED' });
    await Promise.resolve();
    expect(h.win.sent).toEqual([]);
  });
});

describe('sttIpc: stt:transcribe 参数、大小与错误码', () => {
  it('未安装 → NOT_INSTALLED（不写暂存档）', async () => {
    const h = boot({ installed: false, withModel: false });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'NOT_INSTALLED' });
    expect(h.fs.mkdirCalls).toEqual([]);
    expect(h.fs.unlinkCalls).toEqual([]);
  });

  it('已安装但 HF 快取找不到 model.bin → MODEL_MISSING', async () => {
    const h = boot({ withModel: false });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'MODEL_MISSING' });
    expect(h.fs.mkdirCalls).toEqual([]);
  });

  it('audio 必须是 Uint8Array', async () => {
    const h = boot();
    await expect(
      call(h.win, STT_CHANNELS.transcribe, 'not-audio', 'audio/webm', null),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048).buffer, 'audio/webm', null),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
  });

  it('mime 只收 audio/webm、audio/ogg、audio/wav（允许 ;codecs=opus 参数）', async () => {
    const h = boot();
    for (const bad of ['audio/mpeg', 'video/webm', 'audio/flac', 'audio/webm2', '', 123, null]) {
      await expect(call(h.win, STT_CHANNELS.transcribe, audio(2048), bad, null)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm;codecs=opus', null),
    ).resolves.toEqual({
      ok: true,
      data: { text: '你好世界' },
    });
    expect(h.fs.unlinkCalls).toEqual([join(TMP_DIR, 'clip1.webm')]);
  });

  it('language 只能是 null 或语言代码字符串', async () => {
    const h = boot();
    for (const bad of [42, '', 'zh ', 'zh zh', 'english', 'z', true, undefined]) {
      await expect(
        call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', bad),
      ).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh-CN'),
    ).resolves.toEqual({
      ok: true,
      data: { text: '你好世界' },
    });
  });

  it('大小限制：1 KB～25 MB（含边界）', async () => {
    const h = boot();
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(STT_MIN_AUDIO_BYTES - 1), 'audio/webm', null),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, new Uint8Array(0), 'audio/webm', null),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(STT_MAX_AUDIO_BYTES + 1), 'audio/webm', null),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(STT_MIN_AUDIO_BYTES), 'audio/webm', null),
    ).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(STT_MAX_AUDIO_BYTES), 'audio/wav', null),
    ).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
  });
});

describe('sttIpc: 暂存档、转写流程与 BUSY', () => {
  it('写到 <userData>/stt/tmp/<随机名>.<副档名>，结束（成功）后删除暂存档', async () => {
    const captured: Array<{ path: string; size: number; ext: string }> = [];
    const h = boot({
      onHostRequest: (request, fs) => {
        const written = fs.files.get(request.audioPath);
        captured.push({
          path: request.audioPath,
          size: written instanceof Uint8Array ? written.byteLength : -1,
          ext: request.audioPath.slice(request.audioPath.lastIndexOf('.') + 1),
        });
      },
    });
    const clip = audio(4096);
    await expect(call(h.win, STT_CHANNELS.transcribe, clip, 'audio/webm', 'zh')).resolves.toEqual({
      ok: true,
      data: { text: '你好世界' },
    });
    expect(captured).toEqual([{ path: join(TMP_DIR, 'clip1.webm'), size: 4096, ext: 'webm' }]);
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0].options).toEqual(
      expect.objectContaining({
        pythonPath: VENV_PYTHON,
        workerPath: WORKER_PATH,
        modelPath: SNAPSHOT_REV,
      }),
    );
    expect(h.hosts[0].requests).toHaveLength(1);
    expect(h.hosts[0].requests[0].audioPath).toBe(join(TMP_DIR, 'clip1.webm'));
    expect(h.hosts[0].requests[0].language).toBe('zh');
    expect(h.hosts[0].requests[0].signal).toBeInstanceOf(AbortSignal);
    // Temp file is gone after completion.
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
    expect(h.fs.unlinkCalls).toEqual([join(TMP_DIR, 'clip1.webm')]);
    expect(h.fs.mkdirCalls).toContain(TMP_DIR);
  });

  it('副档名随 mime 变化（ogg/wav），language=null 时不传 language', async () => {
    const h = boot();
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/ogg', null),
    ).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/wav', 'en'),
    ).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    const requests = h.hosts[0].requests;
    expect(requests[0].audioPath).toBe(join(TMP_DIR, 'clip1.ogg'));
    expect('language' in requests[0]).toBe(false);
    expect(requests[1].audioPath).toBe(join(TMP_DIR, 'clip2.wav'));
    expect(requests[1].language).toBe('en');
    expect(h.fs.unlinkCalls).toEqual([join(TMP_DIR, 'clip1.ogg'), join(TMP_DIR, 'clip2.wav')]);
  });

  it('转写失败（TIMEOUT）回错误码且暂存档仍被删除，之后可再次转写', async () => {
    const h = boot({
      hostMode: 'reject',
      hostError: Object.assign(new Error('timeout'), { code: 'TIMEOUT' }),
    });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'TIMEOUT' });
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
    expect(h.fs.unlinkCalls).toEqual([join(TMP_DIR, 'clip1.webm')]);
    await expect(statusOf(h)).resolves.toEqual({ state: 'ready', modelFound: true, model: STT_MODEL, manifest: MANIFEST });
  });

  it('host 抛出未知错误 → WORKER_ERROR，暂存档仍被删除', async () => {
    const h = boot({ hostMode: 'reject', hostError: new Error('boom') });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'WORKER_ERROR' });
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
  });

  it('host 回传的 text 不是字符串 → WORKER_ERROR，暂存档仍被删除', async () => {
    const h = boot({ hostMode: 'defer' });
    const pending = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    await vi.waitFor(() => expect(h.hosts[0].requests).toHaveLength(1));
    h.hosts[0].resolve(123);
    await expect(pending).resolves.toEqual({ ok: false, code: 'WORKER_ERROR' });
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
  });

  it('写暂存档失败 → WORKER_ERROR，忙状态释放', async () => {
    const h = boot();
    h.fs.writeBytesError = new Error('disk full');
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'WORKER_ERROR' });
    expect(h.hosts).toHaveLength(0);
    h.fs.writeBytesError = null;
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
  });

  it('删除暂存档失败不会改变成功结果（吞掉 unlink 错误）', async () => {
    const h = boot();
    h.fs.unlinkError = new Error('EBUSY');
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.fs.unlinkCalls).toEqual([join(TMP_DIR, 'clip1.webm')]);
  });

  it('同时只跑一个：第二个合法请求回 BUSY，第一个结束后恢复', async () => {
    const h = boot({ hostMode: 'defer' });
    const first = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    await vi.waitFor(() => expect(h.hosts[0].requests).toHaveLength(1));
    const second = await call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    expect(second).toEqual({ ok: false, code: 'BUSY' });
    expect(h.hosts[0].requests).toHaveLength(1);
    // Only the first temp file exists while busy.
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(true);
    expect(h.fs.files.has(join(TMP_DIR, 'clip2.webm'))).toBe(false);
    h.hosts[0].resolve('第一段');
    await expect(first).resolves.toEqual({ ok: true, data: { text: '第一段' } });
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
    // Busy flag is released: a new request is accepted.
    const third = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    await vi.waitFor(() => expect(h.hosts[0].requests).toHaveLength(2));
    h.hosts[0].resolve('第二段');
    await expect(third).resolves.toEqual({ ok: true, data: { text: '第二段' } });
  });

  it('BUSY 检查在参数校验之后：忙时非法参数仍回 INVALID', async () => {
    const h = boot({ hostMode: 'defer' });
    const first = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    await vi.waitFor(() => expect(h.hosts[0].requests).toHaveLength(1));
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/mpeg', null),
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    h.hosts[0].resolve('ok');
    await expect(first).resolves.toEqual({ ok: true, data: { text: 'ok' } });
  });

  it('stt:cancel 取消转写：host 收到 abort，回 CANCELLED，暂存档被删除', async () => {
    const h = boot({ hostMode: 'abort' });
    const pending = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    await vi.waitFor(() => expect(h.hosts[0].requests).toHaveLength(1));
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(true);
    const signal = h.hosts[0].requests[0].signal!;
    expect(signal.aborted).toBe(false);
    await expect(call(h.win, STT_CHANNELS.cancel)).resolves.toEqual({ ok: true, data: null });
    expect(signal.aborted).toBe(true);
    await expect(pending).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
    expect(h.fs.unlinkCalls).toEqual([join(TMP_DIR, 'clip1.webm')]);
  });

  it('没有转写进行时 stt:cancel 也回 { ok: true, data: null }', async () => {
    const h = boot();
    await expect(call(h.win, STT_CHANNELS.cancel)).resolves.toEqual({ ok: true, data: null });
  });

  it('模型目录由设定项 modelDir 覆盖：HF 快取为空也能找到', async () => {
    const h = boot({ env: { HF_HUB_CACHE: 'E:\\empty-cache' }, modelDir: MODEL_ROOT });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts[0].options.modelPath).toBe(SNAPSHOT_REV);
  });

  it('未传 modelDir 设定时走 HF_HUB_CACHE 环境变量', async () => {
    const h = boot({ modelDir: null, env: { HF_HUB_CACHE: MODEL_ROOT } });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts[0].options.modelPath).toBe(SNAPSHOT_REV);
  });
});

describe('sttIpc: 主视窗关闭时的清理（shutdown / destroySttIpc）', () => {
  it('shutdown 取消进行中的安装（setup.cancel），状态回到 not-installed', async () => {
    const h = boot({ installed: false });
    await call(h.win, STT_CHANNELS.install, true);
    h.controller.shutdown();
    expect(h.setups[0].cancelCount).toBe(1);
    await expect(statusOf(h)).resolves.toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    // A rejection arriving after shutdown is ignored.
    h.setups[0].reject({ code: 'PYTHON_VERSION' });
    await Promise.resolve();
    await expect(statusOf(h)).resolves.toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
  });

  it('shutdown 中断进行中的转写并关掉 Whisper 子进程，暂存档被删除', async () => {
    const h = boot({ hostMode: 'abort' });
    const pending = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', null);
    await vi.waitFor(() => expect(h.hosts[0].requests).toHaveLength(1));
    h.controller.shutdown();
    expect(h.hosts[0].stopCount).toBe(1);
    await expect(pending).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.fs.files.has(join(TMP_DIR, 'clip1.webm'))).toBe(false);
  });

  it('shutdown 关掉空闲的 Whisper 子进程；下次转写重新建立 host', async () => {
    const h = boot();
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts).toHaveLength(1);
    h.controller.shutdown();
    expect(h.hosts[0].stopCount).toBe(1);
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts).toHaveLength(2);
    expect(h.hosts[1].stopCount).toBe(0);
  });

  it('同一 host 配置复用子进程，不重复建立', async () => {
    const h = boot();
    await transcribeAndWait(h);
    await transcribeAndWait(h);
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0].requests).toHaveLength(2);
  });

  it('destroySttIpc 使用最近注册的 controller 做清理（供 main/index.ts 关闭主视窗时呼叫）', async () => {
    const h = boot();
    await transcribeAndWait(h);
    destroySttIpc();
    expect(h.hosts[0].stopCount).toBe(1);
  });

  it('重复 shutdown 是幂等的', async () => {
    const h = boot();
    await transcribeAndWait(h);
    h.controller.shutdown();
    h.controller.shutdown();
    expect(h.hosts[0].stopCount).toBe(1);
  });
});

describe('sttIpc: resolveWhisperModelDir（HF 快取规则）', () => {
  const makeFs = (root: string, revs: Array<{ rev: string; model: boolean }>) => {
    const fs = new FakeFs();
    const snapshots = join(root, STT_MODEL_REPO, 'snapshots');
    fs.dirs.add(snapshots);
    for (const rev of revs) {
      const dir = join(snapshots, rev.rev);
      fs.dirs.add(dir);
      if (rev.model) fs.files.set(join(dir, STT_MODEL_FILE), 'model');
    }
    return fs;
  };

  it('预设用 %USERPROFILE%\\.cache\\huggingface\\hub', () => {
    const root = join(HOME_DIR, '.cache', 'huggingface', 'hub');
    const fs = makeFs(root, [{ rev: 'abc', model: true }]);
    expect(resolveWhisperModelDir({ fs, env: { USERPROFILE: HOME_DIR } })).toBe(
      join(root, STT_MODEL_REPO, 'snapshots', 'abc'),
    );
    expect(resolveWhisperModelDir({ fs, env: {}, homeDir: HOME_DIR })).toBe(
      join(root, STT_MODEL_REPO, 'snapshots', 'abc'),
    );
  });

  it('HF_HOME → <HF_HOME>/hub', () => {
    const root = join('E:\\hf-home', 'hub');
    const fs = makeFs(root, [{ rev: 'r1', model: true }]);
    expect(resolveWhisperModelDir({ fs, env: { HF_HOME: 'E:\\hf-home' } })).toBe(
      join(root, STT_MODEL_REPO, 'snapshots', 'r1'),
    );
  });

  it('HF_HUB_CACHE 优先于 HF_HOME', () => {
    const hub = 'E:\\hub-cache';
    const fs = makeFs(hub, [{ rev: 'r2', model: true }]);
    const fsHome = makeFs(join('E:\\hf-home', 'hub'), [{ rev: 'r3', model: true }]);
    for (const [key, value] of fsHome.files) fs.files.set(key, value);
    for (const dir of fsHome.dirs) fs.dirs.add(dir);
    expect(
      resolveWhisperModelDir({ fs, env: { HF_HUB_CACHE: hub, HF_HOME: 'E:\\hf-home' } }),
    ).toBe(join(hub, STT_MODEL_REPO, 'snapshots', 'r2'));
  });

  it('环境变数为空字串时视为未设', () => {
    const root = join(HOME_DIR, '.cache', 'huggingface', 'hub');
    const fs = makeFs(root, [{ rev: 'x', model: true }]);
    expect(
      resolveWhisperModelDir({
        fs,
        env: { HF_HUB_CACHE: '', HF_HOME: '   ', USERPROFILE: HOME_DIR },
      }),
    ).toBe(join(root, STT_MODEL_REPO, 'snapshots', 'x'));
  });

  it('设定项 modelDir 覆盖环境变数；设定项里找不到不回退 HF 快取', () => {
    const override = 'D:\\huggingface\\hub';
    const envRoot = 'E:\\hub-cache';
    const fs = makeFs(override, [{ rev: 'ov', model: true }]);
    const envFs = makeFs(envRoot, [{ rev: 'ev', model: true }]);
    for (const [key, value] of envFs.files) fs.files.set(key, value);
    for (const dir of envFs.dirs) fs.dirs.add(dir);
    expect(
      resolveWhisperModelDir({ fs, env: { HF_HUB_CACHE: envRoot }, modelDir: override }),
    ).toBe(join(override, STT_MODEL_REPO, 'snapshots', 'ov'));
    const empty = new FakeFs();
    const emptyOverride = 'F:\\no-model-here';
    empty.dirs.add(join(emptyOverride, STT_MODEL_REPO, 'snapshots'));
    expect(
      resolveWhisperModelDir({ fs: empty, env: { HF_HUB_CACHE: envRoot }, modelDir: emptyOverride }),
    ).toBeNull();
  });

  it('多个 snapshot 时跳过没有 model.bin 的，找出有的那个', () => {
    const root = 'D:\\cache';
    const fs = makeFs(root, [
      { rev: 'aaa', model: false },
      { rev: 'bbb', model: true },
      { rev: 'ccc', model: false },
    ]);
    expect(resolveWhisperModelDir({ fs, env: { HF_HUB_CACHE: root } })).toBe(
      join(root, STT_MODEL_REPO, 'snapshots', 'bbb'),
    );
  });

  it('快取目录或 snapshots 不存在 → null', () => {
    const fs = new FakeFs();
    expect(resolveWhisperModelDir({ fs, env: { HF_HUB_CACHE: 'D:\\nope' } })).toBeNull();
    fs.dirs.add(join('D:\\nope', STT_MODEL_REPO, 'snapshots'));
    expect(resolveWhisperModelDir({ fs, env: { HF_HUB_CACHE: 'D:\\nope' } })).toBeNull();
  });
});

describe('sttIpc: S25 modelFound 与模型目录优先序', () => {
  const plantModel = (fs: FakeFs, root: string): string => {
    const snapshots = join(root, STT_MODEL_REPO, 'snapshots');
    const snapshot = join(snapshots, 'rev1');
    fs.dirs.add(snapshots);
    fs.dirs.add(snapshot);
    fs.files.set(join(snapshot, STT_MODEL_FILE), 'model');
    return snapshot;
  };

  it('每次 currentStatus 都用 resolveWhisperModelDir 只读计算 modelFound，随档案变化', async () => {
    const h = boot();
    await expect(statusOf(h)).resolves.toEqual({
      state: 'ready',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    h.fs.files.delete(MODEL_BIN);
    await expect(statusOf(h)).resolves.toEqual({
      state: 'ready',
      modelFound: false,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    h.fs.files.set(MODEL_BIN, 'model');
    expect((await statusOf(h)).modelFound).toBe(true);
  });

  it('未安装/安装中/错误状态的 SttStatus 也都带 modelFound', async () => {
    const h = boot({ installed: false });
    await expect(statusOf(h)).resolves.toEqual({
      state: 'not-installed',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    const h2 = boot({ installed: false, withModel: false });
    await expect(statusOf(h2)).resolves.toEqual({
      state: 'not-installed',
      modelFound: false,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    await call(h2.win, STT_CHANNELS.install, true);
    h2.setups[0].progress({ step: 1, total: 4, name: 'python' });
    expect(h2.win.sent[0].payload).toEqual({
      state: 'installing',
      progress: { step: 1, total: 4, name: 'python' },
      modelFound: false,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    h2.setups[0].reject({ code: 'STEP_FAILED' });
    await vi.waitFor(async () => {
      expect(await statusOf(h2)).toEqual({
        state: 'error',
        error: 'STEP_FAILED',
        modelFound: false,
        model: STT_MODEL,
        manifest: MANIFEST,
      });
    });
  });

  it('优先序：options.modelDir 压过 settings.json 与环境变数（找不到也不回退）', async () => {
    const optRoot = 'F:\\opt-root';
    const h = boot({
      modelDir: optRoot,
      env: { HF_HUB_CACHE: MODEL_ROOT, HF_HOME: 'D:\\hf-home' },
    });
    h.fs.files.set(SETTINGS_PATH, JSON.stringify({ modelDir: MODEL_ROOT }));
    // MODEL_ROOT 里明明有 model.bin，但 options.modelDir 指向没有模型的 F:\opt-root。
    await expect(statusOf(h)).resolves.toEqual({
      state: 'ready',
      modelFound: false,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    const snap = plantModel(h.fs, optRoot);
    expect((await statusOf(h)).modelFound).toBe(true);
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts[0].options.modelPath).toBe(snap);
  });

  it('优先序：settings.json 的 modelDir 压过 HF_HUB_CACHE / HF_HOME', async () => {
    const settingsRoot = 'F:\\settings-root';
    const h = boot({ modelDir: null, env: { HF_HUB_CACHE: MODEL_ROOT, HF_HOME: 'D:\\hf-home' } });
    // 未写 settings.json 时走 HF_HUB_CACHE（MODEL_ROOT 有模型）。
    expect((await statusOf(h)).modelFound).toBe(true);
    const snap = plantModel(h.fs, settingsRoot);
    h.fs.files.set(SETTINGS_PATH, JSON.stringify({ modelDir: settingsRoot }));
    await expect(statusOf(h)).resolves.toEqual({
      state: 'ready',
      modelFound: true,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts[0].options.modelPath).toBe(snap);
  });

  it('settings.json 坏掉/不存在/字段无效一律当没设，回退 HF_HUB_CACHE', async () => {
    const h = boot({ modelDir: null, env: { HF_HUB_CACHE: MODEL_ROOT } });
    const found = { state: 'ready', modelFound: true, model: STT_MODEL, manifest: MANIFEST };
    await expect(statusOf(h)).resolves.toEqual(found);
    const brokenValues = [
      '{not json',
      'null',
      '[]',
      '"D:\\\\x"',
      JSON.stringify({ modelDir: 42 }),
      JSON.stringify({ modelDir: '   ' }),
      JSON.stringify({ other: 1 }),
    ];
    for (const broken of brokenValues) {
      h.fs.files.set(SETTINGS_PATH, broken);
      await expect(statusOf(h)).resolves.toEqual(found);
    }
  });

  it('settings.json 有效但指向没有 model.bin 的目录 → modelFound false（不回退环境）', async () => {
    const h = boot({ modelDir: null, env: { HF_HUB_CACHE: MODEL_ROOT } });
    h.fs.files.set(SETTINGS_PATH, JSON.stringify({ modelDir: 'Z:\\missing-hub' }));
    await expect(statusOf(h)).resolves.toEqual({
      state: 'ready',
      modelFound: false,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'MODEL_MISSING' });
  });

  it('settings 未设且无 HF_HUB_CACHE 时走 HF_HOME/hub', async () => {
    const hfHome = 'E:\\hf-home';
    const h = boot({ modelDir: null, env: { HF_HOME: hfHome } });
    h.fs.files.set(SETTINGS_PATH, '{broken');
    expect((await statusOf(h)).modelFound).toBe(false);
    const snap = plantModel(h.fs, join(hfHome, 'hub'));
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts[0].options.modelPath).toBe(snap);
  });
});

describe('sttIpc: S25 stt:pickModelDir', () => {
  const PARENT_DIR = 'D:\\huggingface';
  const REPO_DIR = join(MODEL_ROOT, STT_MODEL_REPO);

  it('来源不符 FORBIDDEN、带参数 INVALID、主视窗 null FORBIDDEN，都不开对话框', async () => {
    const h = boot({ modelDir: null });
    const handler = fake.handlers.get(STT_CHANNELS.pickModelDir)!;
    expect(handler).toBeTruthy();
    await expect(Promise.resolve(handler({ other: true }))).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    await expect(call(h.win, STT_CHANNELS.pickModelDir, 'x')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(h.dialog.calls).toHaveLength(0);
    expect(h.fs.files.has(SETTINGS_PATH)).toBe(false);
    expect(h.win.sent).toEqual([]);
    const h2 = boot({ modelDir: null, noWindow: true });
    await expect(call(h2.win, STT_CHANNELS.pickModelDir)).resolves.toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(h2.dialog.calls).toHaveLength(0);
  });

  it('三种层级都认出并换算成 hub 根：hub 根 / 上一层（含 hub/）/ models--… 本身', async () => {
    const picks = [MODEL_ROOT, PARENT_DIR, REPO_DIR, `${MODEL_ROOT}\\`, `${REPO_DIR}\\`];
    for (const pick of picks) {
      const h = boot({ modelDir: null, dialogResult: { canceled: false, filePaths: [pick] } });
      await expect(statusOf(h)).resolves.toEqual({
        state: 'ready',
        modelFound: false,
        model: STT_MODEL,
        manifest: MANIFEST,
      });
      const res = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.pickModelDir);
      expect(res).toEqual({
        ok: true,
        data: { state: 'ready', modelFound: true, model: STT_MODEL, manifest: MANIFEST },
      });
      expect(JSON.parse(h.fs.files.get(SETTINGS_PATH) as string)).toEqual({ modelDir: MODEL_ROOT });
      expect(h.dialog.calls).toHaveLength(1);
      expect(h.dialog.calls[0].win).toBe(h.win);
      expect(h.dialog.calls[0].options).toEqual({ properties: ['openDirectory'] });
      expect(h.win.sent[h.win.sent.length - 1]).toEqual({
        channel: STT_PROGRESS_CHANNEL,
        payload: res.data,
      });
      await expect(statusOf(h)).resolves.toEqual(res.data);
      destroySttIpc();
    }
  });

  it('选完记住后：没 options.modelDir 也能找到模型并转写', async () => {
    const h = boot({ modelDir: null, dialogResult: { canceled: false, filePaths: [PARENT_DIR] } });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: false, code: 'MODEL_MISSING' });
    await call(h.win, STT_CHANNELS.pickModelDir);
    await expect(transcribeAndWait(h)).resolves.toEqual({
      ok: true,
      data: { text: '你好世界' },
    });
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0].options.modelPath).toBe(SNAPSHOT_REV);
  });

  it('取消选资料夹 → CANCELLED，不改既有 settings.json、不推送', async () => {
    const h = boot({
      modelDir: null,
      installed: false,
      dialogResult: { canceled: true, filePaths: [] },
    });
    h.fs.files.set(SETTINGS_PATH, JSON.stringify({ modelDir: 'E:\\keep-me' }));
    await expect(call(h.win, STT_CHANNELS.pickModelDir)).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });
    expect(JSON.parse(h.fs.files.get(SETTINGS_PATH) as string)).toEqual({ modelDir: 'E:\\keep-me' });
    expect(h.win.sent).toEqual([]);
    // canceled=false 但 filePaths 空 → 也算取消
    h.dialog.result = { canceled: false, filePaths: [] };
    await expect(call(h.win, STT_CHANNELS.pickModelDir)).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });
    // 对话框抛错 → 也算取消
    h.dialog.result = new Error('dialog failed');
    await expect(call(h.win, STT_CHANNELS.pickModelDir)).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });
    expect(JSON.parse(h.fs.files.get(SETTINGS_PATH) as string)).toEqual({ modelDir: 'E:\\keep-me' });
    expect(h.win.sent).toEqual([]);
  });

  it('选了但没有 model.bin（空目录 / 只有 repo 没有快照 / 快照没有 model.bin）→ MODEL_MISSING，不存设定', async () => {
    const cases: Array<(fs: FakeFs) => string> = [
      (fs) => {
        fs.dirs.add('D:\\empty-dir');
        return 'D:\\empty-dir';
      },
      (fs) => {
        const hub = 'E:\\badhub';
        fs.dirs.add(join(hub, STT_MODEL_REPO));
        return hub;
      },
      (fs) => {
        const hub = 'E:\\badhub2';
        const snapshots = join(hub, STT_MODEL_REPO, 'snapshots');
        const snapshot = join(snapshots, 'rev1');
        fs.dirs.add(snapshots);
        fs.dirs.add(snapshot);
        fs.files.set(join(snapshot, 'config.json'), '{}');
        return join(hub, STT_MODEL_REPO);
      },
    ];
    for (const pick of cases) {
      const h = boot({ modelDir: null, installed: false });
      const selected = pick(h.fs);
      h.dialog.result = { canceled: false, filePaths: [selected] };
      await expect(call(h.win, STT_CHANNELS.pickModelDir)).resolves.toEqual({
        ok: false,
        code: 'MODEL_MISSING',
      });
      expect(h.fs.files.has(SETTINGS_PATH)).toBe(false);
      expect(h.win.sent).toEqual([]);
      destroySttIpc();
    }
  });

  it('写 settings.json 失败 → STEP_FAILED，不推送', async () => {
    const h = boot({ modelDir: null, dialogResult: { canceled: false, filePaths: [MODEL_ROOT] } });
    h.fs.writeTextError = new Error('disk full');
    await expect(call(h.win, STT_CHANNELS.pickModelDir)).resolves.toEqual({
      ok: false,
      code: 'STEP_FAILED',
    });
    expect(h.fs.files.has(SETTINGS_PATH)).toBe(false);
    expect(h.win.sent).toEqual([]);
  });

  it('再选一次会覆盖旧 settings.json，modelFound 改指向新目录', async () => {
    const newRoot = 'F:\\new\\hub';
    const h = boot({ modelDir: null, dialogResult: { canceled: false, filePaths: [newRoot] } });
    h.fs.files.set(SETTINGS_PATH, JSON.stringify({ modelDir: 'E:\\old-hub' }));
    await expect(statusOf(h)).resolves.toEqual({
      state: 'ready',
      modelFound: false,
      model: STT_MODEL,
      manifest: MANIFEST,
    });
    const snapshots = join(newRoot, STT_MODEL_REPO, 'snapshots');
    const snapshot = join(snapshots, 'rev1');
    h.fs.dirs.add(snapshots);
    h.fs.dirs.add(snapshot);
    h.fs.files.set(join(snapshot, STT_MODEL_FILE), 'model');
    const res = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.pickModelDir);
    expect(res.data.modelFound).toBe(true);
    expect(JSON.parse(h.fs.files.get(SETTINGS_PATH) as string)).toEqual({ modelDir: newRoot });
    await expect(transcribeAndWait(h)).resolves.toEqual({ ok: true, data: { text: '你好世界' } });
    expect(h.hosts[0].options.modelPath).toBe(snapshot);
  });
});

describe('sttIpc: S42 sttAssetDir 与打包后的 resources 路径', () => {
  it('sttAssetDir：开发时用 appPath/src/main/stt，打包后用 resourcesPath/src/main/stt', () => {
    const appPath = 'C:\\fake\\app';
    const resourcesPath = 'C:\\fake\\resources';
    expect(sttAssetDir({ isPackaged: false, appPath, resourcesPath })).toBe(join(appPath, 'src', 'main', 'stt'));
    expect(sttAssetDir({ isPackaged: true, appPath, resourcesPath })).toBe(
      join(resourcesPath, 'src', 'main', 'stt')
    );
    // Packaged must ignore appPath (which points at app.asar).
    expect(sttAssetDir({ isPackaged: true, appPath: 'C:\\fake\\app.asar', resourcesPath })).toBe(
      join(resourcesPath, 'src', 'main', 'stt')
    );
  });

  it('isPackaged=true 时安装与转写都用 resourcesPath 下的 lock／worker，不碰 appPath', async () => {
    const RESOURCES = 'C:\\fake\\resources';
    const PACK_APP = 'C:\\fake\\app.asar';
    const PACK_LOCK = join(RESOURCES, 'src', 'main', 'stt', 'requirements.lock.txt');
    const PACK_WORKER = join(RESOURCES, 'src', 'main', 'stt', 'whisper_worker.py');
    const fs = new FakeFs();
    fs.files.set(PACK_LOCK, LOCK_TEXT);
    fs.dirs.add(join(MODEL_ROOT, STT_MODEL_REPO, 'snapshots'));
    fs.dirs.add(SNAPSHOT_REV);
    fs.files.set(MODEL_BIN, 'model');
    const win = makeWindow();
    const setupHarness = makeSetups();
    const hostHarness = makeHosts({ mode: 'resolve', text: '打包好', error: new Error('unused'), fs });

    registerSttIpc(() => asWindow(win), {
      userDataPath: USER_DATA,
      isPackaged: true,
      appPath: PACK_APP,
      resourcesPath: RESOURCES,
      basePythonPath: BASE_PYTHON,
      env: {},
      homeDir: HOME_DIR,
      modelDir: () => MODEL_ROOT,
      fs,
      createSetup: setupHarness.createSetup,
      createHost: hostHarness.createHost,
      randomName: () => 'clip1',
      now: () => NOW,
    });
    const status = async (): Promise<SttStatus> =>
      (await call<{ ok: true; data: SttStatus }>(win, STT_CHANNELS.status)).data;

    // Nothing at the dev (appPath) location: the lock file only exists under resources.
    const install = await call<{ ok: true; data: SttStatus }>(win, STT_CHANNELS.install, true);
    expect(install.ok).toBe(true);
    expect(setupHarness.setups).toHaveLength(1);
    expect(setupHarness.setups[0].options.requirementsPath).toBe(PACK_LOCK);
    expect(setupHarness.setups[0].options.requirementsPath.startsWith(PACK_APP)).toBe(false);
    expect(setupHarness.setups[0].options.userDataPath).toBe(USER_DATA);

    // Finish the install without touching real Python.
    fs.dirs.add(join(VENV_DIR, 'Scripts'));
    fs.files.set(VENV_PYTHON, 'python-exe');
    setupHarness.setups[0].progress({ step: 4, total: 4, name: 'verify' });
    setupHarness.setups[0].resolve();
    await vi.waitFor(async () => {
      expect((await status()).state).toBe('ready');
    });

    await expect(
      call(win, STT_CHANNELS.transcribe, new Uint8Array(2048).fill(7), 'audio/webm', null)
    ).resolves.toEqual({ ok: true, data: { text: '打包好' } });
    expect(hostHarness.hosts).toHaveLength(1);
    expect(hostHarness.hosts[0].options.workerPath).toBe(PACK_WORKER);
    expect(hostHarness.hosts[0].options.workerPath.startsWith(PACK_APP)).toBe(false);
    expect(hostHarness.hosts[0].options.modelPath).toBe(SNAPSHOT_REV);
  });

  it('开发模式（默认）仍用 appPath 下的 lock／worker', async () => {
    const fs = new FakeFs();
    fs.files.set(LOCK_PATH, LOCK_TEXT);
    fs.dirs.add(join(MODEL_ROOT, STT_MODEL_REPO, 'snapshots'));
    fs.dirs.add(SNAPSHOT_REV);
    fs.files.set(MODEL_BIN, 'model');
    const win = makeWindow();
    const setupHarness = makeSetups();
    const hostHarness = makeHosts({ mode: 'resolve', text: '开发', error: new Error('unused'), fs });
    registerSttIpc(() => asWindow(win), {
      userDataPath: USER_DATA,
      appPath: APP_PATH,
      isPackaged: false,
      resourcesPath: 'C:\\fake\\resources',
      basePythonPath: BASE_PYTHON,
      env: {},
      homeDir: HOME_DIR,
      modelDir: () => MODEL_ROOT,
      fs,
      createSetup: setupHarness.createSetup,
      createHost: hostHarness.createHost,
      randomName: () => 'clip1',
      now: () => NOW,
    });

    await call(win, STT_CHANNELS.install, true);
    expect(setupHarness.setups[0].options.requirementsPath).toBe(LOCK_PATH);
    fs.dirs.add(join(VENV_DIR, 'Scripts'));
    fs.files.set(VENV_PYTHON, 'python-exe');
    setupHarness.setups[0].resolve();
    await vi.waitFor(async () => {
      const s = await call<{ ok: true; data: SttStatus }>(win, STT_CHANNELS.status);
      expect(s.data.state).toBe('ready');
    });
    await call(win, STT_CHANNELS.transcribe, new Uint8Array(2048).fill(7), 'audio/webm', null);
    expect(hostHarness.hosts[0].options.workerPath).toBe(WORKER_PATH);
  });
});

const MEDIA_PATH = join(USER_DATA, 'media', '会议 录音.mp3');

const plantMedia = (fs: FakeFs, path: string, size = 2048): void => {
  fs.files.set(path, new Uint8Array(size).fill(3));
};

const fileDialog = (path: string): DialogResult => ({ canceled: false, filePaths: [path] });

const progressEvents = (win: FakeWindow): unknown[] =>
  win.sent
    .filter((entry) => entry.channel === STT_FILE_PROGRESS_CHANNEL)
    .map((entry) => entry.payload);

describe('sttIpc: stt:transcribeFile 选档与错误码', () => {
  it('新 channel 来源检查与参数个数（transcribeFile/cancelFile/saveTranscript/lastTranscript）', async () => {
    const h = boot();
    for (const [channel, args] of [
      [STT_CHANNELS.transcribeFile, [1]],
      [STT_CHANNELS.cancelFile, [1]],
      [STT_CHANNELS.lastTranscript, [1]],
      [STT_CHANNELS.saveTranscript, []],
      [STT_CHANNELS.saveTranscript, ['txt', 'extra']],
    ] as Array<[string, unknown[]]>) {
      await expect(call(h.win, channel, ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    const otherEvent = { sender: 'other-window' };
    for (const channel of [
      STT_CHANNELS.transcribeFile,
      STT_CHANNELS.cancelFile,
      STT_CHANNELS.saveTranscript,
      STT_CHANNELS.lastTranscript,
    ]) {
      const handler = fake.handlers.get(channel);
      expect(handler).toBeTruthy();
      await expect(Promise.resolve(handler!(otherEvent))).resolves.toEqual({
        ok: false,
        code: 'FORBIDDEN',
      });
    }
    expect(h.dialog.calls).toHaveLength(0);
    expect(h.fileHosts).toHaveLength(0);
  });

  it('主进程开选档框（openFile + 白名单扩展名），取消或对话框异常回 CANCELLED', async () => {
    const h = boot({ dialogResult: { canceled: true, filePaths: [] } });
    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });
    expect(h.dialog.calls).toHaveLength(1);
    expect(h.dialog.calls[0].win).toBe(h.win);
    expect(h.dialog.calls[0].options).toEqual({
      properties: ['openFile'],
      filters: [{ name: 'Audio / Video', extensions: [...STT_FILE_EXTENSIONS] }],
    });
    expect(STT_FILE_EXTENSIONS).toEqual([
      'mp3',
      'm4a',
      'wav',
      'flac',
      'ogg',
      'opus',
      'webm',
      'mp4',
      'mov',
      'mkv',
    ]);

    h.dialog.result = new Error('dialog crashed');
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });
    expect(h.fileHosts).toHaveLength(0);
  });

  it('非白名单副档名、stat 失败回 INVALID；大小写不敏感', async () => {
    const h = boot({ dialogResult: fileDialog(join(USER_DATA, 'media', 'notes.txt')) });
    plantMedia(h.fs, join(USER_DATA, 'media', 'notes.txt'));
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });

    h.dialog.result = fileDialog(join(USER_DATA, 'media', 'missing.mp3'));
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });

    h.fs.statError = new Error('EACCES');
    h.dialog.result = fileDialog(MEDIA_PATH);
    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(h.fileHosts).toHaveLength(0);

    h.fs.statError = null;
    const upperPath = join(USER_DATA, 'media', 'VIDEO.MKV');
    plantMedia(h.fs, upperPath);
    h.dialog.result = fileDialog(upperPath);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toMatchObject({ ok: true });
    expect(h.fileHosts).toHaveLength(1);
    expect(h.fileHosts[0].requests[0].path).toBe(upperPath);
  });

  it('超过 2 GB 回 TOO_LARGE，刚好 2 GB 可转写', async () => {
    const h = boot({ dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    h.fs.statSizes.set(MEDIA_PATH, STT_MAX_TRANSCRIBE_FILE_BYTES + 1);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'TOO_LARGE',
    });
    expect(h.fileHosts).toHaveLength(0);

    h.fs.statSizes.set(MEDIA_PATH, STT_MAX_TRANSCRIBE_FILE_BYTES);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toMatchObject({ ok: true });
    expect(h.fileHosts).toHaveLength(1);
  });

  it('未安装回 NOT_INSTALLED、找不到模型回 MODEL_MISSING，都不开选档框', async () => {
    const h = boot({ installed: false, dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'NOT_INSTALLED',
    });
    expect(h.dialog.calls).toHaveLength(0);

    destroySttIpc();
    const h2 = boot({ withModel: false, dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h2.fs, MEDIA_PATH);
    await expect(call(h2.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'MODEL_MISSING',
    });
    expect(h2.dialog.calls).toHaveLength(0);
    expect(h.fileHosts).toHaveLength(0);
    expect(h2.fileHosts).toHaveLength(0);
  });

  it('成功转写回 {name, language, durationSec, segments}，并留着最后一次结果', async () => {
    const h = boot({ dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.lastTranscript)).resolves.toEqual({
      ok: true,
      data: null,
    });

    const result = await call<{ ok: true; data: FileTranscribeResult }>(
      h.win,
      STT_CHANNELS.transcribeFile
    );
    expect(result).toEqual({
      ok: true,
      data: {
        name: '会议 录音',
        language: 'zh',
        durationSec: 5.5,
        segments: [
          { start: 0, end: 2.25, text: '你好' },
          { start: 2.25, end: 5.5, text: '世界' },
        ],
      },
    });
    expect(h.fileHosts).toHaveLength(1);
    const options = h.fileHosts[0].options;
    expect(options.pythonPath).toBe(VENV_PYTHON);
    expect(options.workerPath).toBe(WORKER_PATH);
    expect(options.modelPath).toBe(SNAPSHOT_REV);
    expect(typeof options.spawn).toBe('function');
    const request = h.fileHosts[0].requests[0];
    expect(request.path).toBe(MEDIA_PATH);
    expect(request.language).toBeUndefined();
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(typeof request.onProgress).toBe('function');
    await expect(call(h.win, STT_CHANNELS.lastTranscript)).resolves.toEqual(result);
  });

  it('文件 host 错误码透传，未知错误归 WORKER_ERROR，不合法结果回 WORKER_ERROR', async () => {
    const h = boot({
      fileHostMode: 'reject',
      fileHostError: Object.assign(new Error('slow'), { code: 'TIMEOUT' }),
      dialogResult: fileDialog(MEDIA_PATH),
    });
    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'TIMEOUT',
    });

    destroySttIpc();
    const h2 = boot({
      fileHostMode: 'reject',
      fileHostError: new Error('weird'),
      dialogResult: fileDialog(MEDIA_PATH),
    });
    plantMedia(h2.fs, MEDIA_PATH);
    await expect(call(h2.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'WORKER_ERROR',
    });

    destroySttIpc();
    const h3 = boot({ fileHostMode: 'defer', dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h3.fs, MEDIA_PATH);
    const pending = call<{ ok: boolean; code?: string }>(h3.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h3.fileHosts).toHaveLength(1));
    h3.fileHosts[0].resolve({ durationSec: -1 });
    await expect(pending).resolves.toEqual({ ok: false, code: 'WORKER_ERROR' });
    await expect(call(h3.win, STT_CHANNELS.lastTranscript)).resolves.toEqual({
      ok: true,
      data: null,
    });
  });
});

describe('sttIpc: 文件转写 BUSY、取消与关闭', () => {
  it('麦克风转写进行中，transcribeFile 回 BUSY 且不开选档框', async () => {
    const h = boot({ hostMode: 'defer', dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    const mic = call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh');
    await vi.waitFor(() => expect(h.hosts).toHaveLength(1));
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'BUSY',
    });
    expect(h.dialog.calls).toHaveLength(0);
    expect(h.fileHosts).toHaveLength(0);

    h.hosts[0].resolve('好');
    await expect(mic).resolves.toEqual({ ok: true, data: { text: '好' } });
  });

  it('档案转写进行中，另一个 transcribeFile 与麦克风 transcribe 都回 BUSY', async () => {
    const h = boot({ fileHostMode: 'defer', dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    const first = call<{ ok: boolean }>(h.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(1));

    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'BUSY',
    });
    expect(h.dialog.calls).toHaveLength(1);
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh')
    ).resolves.toEqual({ ok: false, code: 'BUSY' });

    h.fileHosts[0].resolve();
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it('cancelFile 停掉这次工作（kill 信号 + host.cancel），取消后再转一次可以', async () => {
    const h = boot({ fileHostMode: 'defer', dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    const first = call<{ ok: boolean; code?: string }>(h.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(1));

    await expect(call(h.win, STT_CHANNELS.cancelFile, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.cancelFile)).resolves.toEqual({
      ok: true,
      data: null,
    });
    await expect(first).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.fileHosts[0].requests[0].signal?.aborted).toBe(true);
    expect(h.fileHosts[0].cancelCount).toBe(1);
    await expect(call(h.win, STT_CHANNELS.lastTranscript)).resolves.toEqual({
      ok: true,
      data: null,
    });

    const secondPath = join(USER_DATA, 'media', '第二段.m4a');
    plantMedia(h.fs, secondPath);
    h.dialog.result = fileDialog(secondPath);
    const second = call<{ ok: boolean; data?: FileTranscribeResult }>(
      h.win,
      STT_CHANNELS.transcribeFile
    );
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(2));
    expect(h.fileHosts[1].requests[0].path).toBe(secondPath);
    h.fileHosts[1].resolve({ language: 'en', durationSec: 1, segments: [] });
    await expect(second).resolves.toEqual({
      ok: true,
      data: { name: '第二段', language: 'en', durationSec: 1, segments: [] },
    });

    // 没有进行中的工作时 cancelFile 也是 ok。
    await expect(call(h.win, STT_CHANNELS.cancelFile)).resolves.toEqual({
      ok: true,
      data: null,
    });
  });

  it('shutdown 中止进行中的档案转写，之后不再接受新工作', async () => {
    const h = boot({ fileHostMode: 'defer', dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    const pending = call<{ ok: boolean; code?: string }>(h.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(1));
    h.controller.shutdown();
    await expect(pending).resolves.toEqual({ ok: false, code: 'CANCELLED' });
    expect(h.fileHosts[0].requests[0].signal?.aborted).toBe(true);
    expect(h.fileHosts[0].cancelCount).toBe(1);

    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });
    expect(h.dialog.calls).toHaveLength(1);
  });
});

describe('sttIpc: 文件转写进度事件与节流', () => {
  it('stt:fileProgress 约每 300 ms 一次，完成后补送最后进度', async () => {
    let clock = 1_000_000;
    const h = boot({
      fileHostMode: 'defer',
      dialogResult: fileDialog(MEDIA_PATH),
      now: () => new Date(clock),
    });
    plantMedia(h.fs, MEDIA_PATH);
    const pending = call<{ ok: boolean }>(h.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(1));
    const host = h.fileHosts[0];

    host.emitProgress({ done: 1, total: 10, segments: 1 });
    expect(progressEvents(h.win)).toEqual([{ done: 1, total: 10, segments: 1 }]);

    clock += FILE_PROGRESS_INTERVAL_MS - 200;
    host.emitProgress({ done: 2, total: 10, segments: 2 });
    clock += 199;
    host.emitProgress({ done: 3, total: 10, segments: 3 });
    expect(progressEvents(h.win)).toHaveLength(1);

    clock += 1; // t0 + FILE_PROGRESS_INTERVAL_MS
    host.emitProgress({ done: 4, total: 10, segments: 4 });
    expect(progressEvents(h.win)).toEqual([
      { done: 1, total: 10, segments: 1 },
      { done: 4, total: 10, segments: 4 },
    ]);

    clock += 150;
    host.emitProgress({ done: 5, total: 10, segments: 5 });
    expect(progressEvents(h.win)).toHaveLength(2);

    host.resolve({ durationSec: 10, segments: [] });
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(progressEvents(h.win)).toEqual([
      { done: 1, total: 10, segments: 1 },
      { done: 4, total: 10, segments: 4 },
      { done: 5, total: 10, segments: 5 },
    ]);
  });

  it('主视窗销毁后不再推送 fileProgress，也不抛错', async () => {
    let clock = 5_000;
    const h = boot({
      fileHostMode: 'defer',
      dialogResult: fileDialog(MEDIA_PATH),
      now: () => new Date(clock),
    });
    plantMedia(h.fs, MEDIA_PATH);
    const pending = call<{ ok: boolean }>(h.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(1));

    h.win.destroyed = true;
    h.fileHosts[0].emitProgress({ done: 1, total: 2, segments: 1 });
    expect(progressEvents(h.win)).toEqual([]);

    clock += 500;
    h.win.destroyed = false;
    h.win.webContentsDestroyed = true;
    h.fileHosts[0].emitProgress({ done: 2, total: 2, segments: 2 });
    expect(progressEvents(h.win)).toEqual([]);

    h.fileHosts[0].resolve({});
    await expect(pending).resolves.toMatchObject({ ok: true });
  });
});

describe('sttIpc: stt:saveTranscript txt/srt', () => {
  it('没有结果回 NOTHING；format 参数严格检查', async () => {
    const h = boot({ dialogResult: fileDialog(MEDIA_PATH) });
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'txt')).resolves.toEqual({
      ok: false,
      code: 'NOTHING',
    });
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'srt')).resolves.toEqual({
      ok: false,
      code: 'NOTHING',
    });
    expect(h.dialog.saveCalls).toHaveLength(0);

    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toMatchObject({ ok: true });
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'json')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'TXT')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 1)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(call(h.win, STT_CHANNELS.saveTranscript, null)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(h.dialog.saveCalls).toHaveLength(0);
  });

  it('txt/srt 预设档名、时间格式（超过 1 小时、毫秒进位）与写出内容', async () => {
    const h = boot({ fileHostMode: 'defer', dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    const pending = call<{ ok: boolean }>(h.win, STT_CHANNELS.transcribeFile);
    await vi.waitFor(() => expect(h.fileHosts).toHaveLength(1));
    h.fileHosts[0].resolve({
      name: '会议 录音',
      language: 'zh',
      durationSec: 3723.456,
      segments: [
        { start: 0, end: 1.0004, text: '第一段' },
        { start: 59.9996, end: 3723.456, text: ' 第二段 ' },
      ],
    });
    await expect(pending).resolves.toMatchObject({ ok: true });

    const txtTarget = join(USER_DATA, 'out', '会议 录音.txt');
    h.dialog.saveResult = { canceled: false, filePath: txtTarget };
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'txt')).resolves.toEqual({
      ok: true,
      data: { path: txtTarget },
    });
    expect(h.dialog.saveCalls).toHaveLength(1);
    expect(h.dialog.saveCalls[0].win).toBe(h.win);
    expect(h.dialog.saveCalls[0].options).toEqual({
      defaultPath: join(dirname(MEDIA_PATH), '会议 录音.txt'),
      filters: [{ name: 'Plain text', extensions: ['txt'] }],
    });
    expect(h.fs.files.get(txtTarget)).toBe('第一段\n第二段\n');

    const srtTarget = join(USER_DATA, 'out', '会议 录音.srt');
    h.dialog.saveResult = { canceled: false, filePath: srtTarget };
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'srt')).resolves.toEqual({
      ok: true,
      data: { path: srtTarget },
    });
    expect(h.dialog.saveCalls).toHaveLength(2);
    expect(h.dialog.saveCalls[1].options).toEqual({
      defaultPath: join(dirname(MEDIA_PATH), '会议 录音.srt'),
      filters: [{ name: 'SubRip subtitle', extensions: ['srt'] }],
    });
    expect(h.fs.files.get(srtTarget)).toBe(
      [
        '1',
        '00:00:00,000 --> 00:00:01,000',
        '第一段',
        '',
        '2',
        '00:01:00,000 --> 01:02:03,456',
        '第二段',
        '',
      ].join('\n')
    );
  });

  it('存档取消／对话框异常回 CANCELLED，写入失败回 WRITE_FAILED', async () => {
    const h = boot({ dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toMatchObject({ ok: true });

    h.dialog.saveResult = { canceled: true, filePath: '' };
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'txt')).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });

    h.dialog.saveResult = new Error('dialog crashed');
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'srt')).resolves.toEqual({
      ok: false,
      code: 'CANCELLED',
    });

    const target = join(USER_DATA, 'out', 'fail.txt');
    h.fs.writeTextError = new Error('disk full');
    h.dialog.saveResult = { canceled: false, filePath: target };
    await expect(call(h.win, STT_CHANNELS.saveTranscript, 'txt')).resolves.toEqual({
      ok: false,
      code: 'WRITE_FAILED',
    });
    expect(h.fs.files.has(target)).toBe(false);
  });
});

describe('sttIpc: S210 locale 白名单与 initial_prompt', () => {
  it('transcribeFile：locale 只收 zh-CN/zh-TW/en/ja，非法值 INVALID 且不弹选档框', async () => {
    const h = boot({ dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);
    for (const bad of ['zh-cn', 'zh-tw', 'zh', 'ZH-CN', ' zh-CN', 'zh-CN ', 'fr', '', null, 42, {}, ['zh-CN']]) {
      await expect(call(h.win, STT_CHANNELS.transcribeFile, bad)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    await expect(call(h.win, STT_CHANNELS.transcribeFile, 'zh-CN', 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(h.dialog.calls).toHaveLength(0);
    expect(h.fileHosts).toHaveLength(0);
  });

  it('transcribeFile：zh-CN 传简体提示、zh-TW 传繁体提示，en/ja 与旧 0 参调用不传 prompt', async () => {
    const h = boot({ dialogResult: fileDialog(MEDIA_PATH) });
    plantMedia(h.fs, MEDIA_PATH);

    await expect(call(h.win, STT_CHANNELS.transcribeFile, 'zh-CN')).resolves.toMatchObject({ ok: true });
    await expect(call(h.win, STT_CHANNELS.transcribeFile, 'zh-TW')).resolves.toMatchObject({ ok: true });
    await expect(call(h.win, STT_CHANNELS.transcribeFile, 'en')).resolves.toMatchObject({ ok: true });
    await expect(call(h.win, STT_CHANNELS.transcribeFile, 'ja')).resolves.toMatchObject({ ok: true });
    await expect(call(h.win, STT_CHANNELS.transcribeFile)).resolves.toMatchObject({ ok: true });

    expect(h.fileHosts).toHaveLength(5);
    expect(h.fileHosts[0].requests[0].prompt).toBe(STT_TRANSCRIBE_PROMPTS['zh-CN']);
    expect(h.fileHosts[1].requests[0].prompt).toBe(STT_TRANSCRIBE_PROMPTS['zh-TW']);
    expect(h.fileHosts[2].requests[0]).not.toHaveProperty('prompt');
    expect(h.fileHosts[3].requests[0]).not.toHaveProperty('prompt');
    expect(h.fileHosts[4].requests[0]).not.toHaveProperty('prompt');
  });

  it('录音 transcribe：第 4 参 locale 白名单，zh-CN/zh-TW 传 prompt，en/ja 与旧 3 参调用不传', async () => {
    const h = boot();

    for (const bad of ['zh-cn', 'zh-tw', 'zh', 'ZH-CN', 'fr', '', null, 42, {}, ['zh-CN']]) {
      await expect(
        call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh', bad)
      ).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh', 'zh-CN', 'extra')
    ).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(h.hosts).toHaveLength(0);

    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh', 'zh-CN')
    ).resolves.toMatchObject({ ok: true });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh', 'zh-TW')
    ).resolves.toMatchObject({ ok: true });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh', 'en')
    ).resolves.toMatchObject({ ok: true });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh', 'ja')
    ).resolves.toMatchObject({ ok: true });
    await expect(
      call(h.win, STT_CHANNELS.transcribe, audio(2048), 'audio/webm', 'zh')
    ).resolves.toMatchObject({ ok: true });

    expect(h.hosts).toHaveLength(1);
    const requests = h.hosts[0].requests;
    expect(requests).toHaveLength(5);
    expect(requests[0].prompt).toBe(STT_TRANSCRIBE_PROMPTS['zh-CN']);
    expect(requests[0].language).toBe('zh');
    expect(requests[1].prompt).toBe(STT_TRANSCRIBE_PROMPTS['zh-TW']);
    expect(requests[2]).not.toHaveProperty('prompt');
    expect(requests[3]).not.toHaveProperty('prompt');
    expect(requests[4]).not.toHaveProperty('prompt');
  });
});
