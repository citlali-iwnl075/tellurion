// @vitest-environment node
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import {
  destroySttIpc,
  registerSttIpc,
  STT_CHANNELS,
  STT_MODEL_PROGRESS_CHANNEL,
  STT_PROGRESS_CHANNEL,
  type SttFileSystem,
  type SttModelDownloadStatus,
  type SttStatus,
} from '../../src/main/stt/sttIpc';
import {
  MODEL_FILES,
  MODEL_REPO_DIR,
  MODEL_REVISION,
  MODEL_TOTAL_BYTES,
  modelCacheRoot,
  modelSnapshotDir,
  type ModelDownloadProgress,
  type ModelDownloadResult,
  type ModelDownloader,
  type ModelDownloaderOptions,
} from '../../src/main/stt/modelDownload';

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
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

const USER_DATA = 'C:\\fake\\userData';
const APP_PATH = 'C:\\fake\\app';
const STT_DIR = join(USER_DATA, 'stt');
const LOCK_PATH = join(APP_PATH, 'src', 'main', 'stt', 'requirements.lock.txt');
const WORKER_PATH = join(APP_PATH, 'src', 'main', 'stt', 'whisper_worker.py');
const BASE_PYTHON = 'C:\\Python312\\python.exe';
const SETTINGS_PATH = join(STT_DIR, 'settings.json');
const TMP_DIR = join(STT_DIR, 'tmp');
const LOCK_TEXT = 'faster-whisper==1.2.1 --hash=sha256:deadbeef\n';
const HOME_DIR = 'C:\\Users\\fake';
const CACHE_ROOT = modelCacheRoot(USER_DATA);
const SNAPSHOT_DIR = modelSnapshotDir(USER_DATA);
const MODEL_BIN_LOCAL = join(SNAPSHOT_DIR, 'model.bin');

class FakeFs implements SttFileSystem {
  files = new Map<string, string | Uint8Array>();
  dirs = new Set<string>();
  writeTextError: Error | null = null;

  existsSync(path: string): boolean {
    if (this.files.has(path) || this.dirs.has(path)) return true;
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
    this.files.set(path, data);
  }

  mkdirSync(path: string): void {
    this.dirs.add(path);
  }

  readdirSync(path: string): string[] {
    const base = path.endsWith('\\') ? path : `${path}\\`;
    const names = new Set<string>();
    for (const key of [...this.files.keys(), ...this.dirs]) {
      if (!key.startsWith(base)) continue;
      const rest = key.slice(base.length);
      if (rest) names.add(rest.split('\\')[0]);
    }
    if (names.size === 0 && !this.dirs.has(path)) throw new Error(`ENOENT: ${path}`);
    return [...names].sort();
  }

  unlinkSync(path: string): void {
    if (!this.files.delete(path)) throw new Error(`ENOENT: ${path}`);
  }

  statSizeSync(path: string): number {
    const value = this.files.get(path);
    if (value === undefined) throw new Error(`ENOENT: ${path}`);
    return typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : value.byteLength;
  }
}

interface FakeWindow {
  sent: Array<{ channel: string; payload: unknown }>;
  destroyed: boolean;
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload?: unknown): void; isDestroyed(): boolean };
}

function makeWindow(): FakeWindow {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const win: FakeWindow = {
    sent,
    destroyed: false,
    isDestroyed: () => win.destroyed,
    webContents: {
      send: (channel, payload) => {
        sent.push({ channel, payload });
      },
      isDestroyed: () => win.destroyed,
    },
  };
  return win;
}

const asWindow = (win: FakeWindow): BrowserWindow => win as unknown as BrowserWindow;

interface DownloaderRecord {
  options: ModelDownloaderOptions;
  startCount: number;
  cancelCount: number;
  settle(result: ModelDownloadResult): void;
  progress(progress: ModelDownloadProgress): void;
}

function makeDownloaders(): {
  downloaders: DownloaderRecord[];
  create: (options: ModelDownloaderOptions) => ModelDownloader;
} {
  const downloaders: DownloaderRecord[] = [];
  const create = (options: ModelDownloaderOptions): ModelDownloader => {
    let settle: ((result: ModelDownloadResult) => void) | null = null;
    const record: DownloaderRecord = {
      options,
      startCount: 0,
      cancelCount: 0,
      settle: (result) => settle?.(result),
      progress: (progress) => options.onProgress?.(progress),
    };
    const fakeDownloader = {
      start: () => {
        record.startCount += 1;
        return new Promise<ModelDownloadResult>((resolve) => {
          settle = resolve;
        });
      },
      cancel: () => {
        record.cancelCount += 1;
      },
      snapshot: () => ({ state: 'idle' as const }),
    };
    downloaders.push(record);
    return fakeDownloader as unknown as ModelDownloader;
  };
  return { downloaders, create };
}

interface HarnessConfig {
  noWindow?: boolean;
  withLocalModel?: boolean;
  installed?: boolean;
}

function createHarness(config: HarnessConfig = {}) {
  const fs = new FakeFs();
  fs.dirs.add(TMP_DIR);
  fs.files.set(LOCK_PATH, LOCK_TEXT);
  if (config.installed !== false) {
    const lockSha = createHash('sha256').update(LOCK_TEXT, 'utf8').digest('hex');
    const venvDir = join(STT_DIR, 'venv');
    fs.dirs.add(join(venvDir, 'Scripts'));
    fs.files.set(join(venvDir, 'Scripts', 'python.exe'), 'python-exe');
    fs.files.set(join(STT_DIR, 'installed.json'), JSON.stringify({ lockSha256: lockSha, verifiedAt: 'now' }));
  }
  if (config.withLocalModel) {
    fs.dirs.add(SNAPSHOT_DIR);
    fs.files.set(MODEL_BIN_LOCAL, 'model');
    fs.files.set(SETTINGS_PATH, `${JSON.stringify({ modelDir: CACHE_ROOT }, null, 2)}\n`);
  }
  const win = makeWindow();
  const downloaders = makeDownloaders();
  const controller = registerSttIpc(config.noWindow ? () => null : () => asWindow(win), {
    userDataPath: USER_DATA,
    appPath: APP_PATH,
    requirementsPath: LOCK_PATH,
    workerPath: WORKER_PATH,
    basePythonPath: BASE_PYTHON,
    env: {},
    homeDir: HOME_DIR,
    fs,
    createModelDownloader: downloaders.create,
  });
  return { fs, win, controller, downloaders: downloaders.downloaders };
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

const modelStatusOf = async (h: ReturnType<typeof createHarness>): Promise<SttModelDownloadStatus> => {
  const result = await call<{ ok: true; data: SttModelDownloadStatus }>(h.win, STT_CHANNELS.modelStatus);
  expect(result.ok).toBe(true);
  return result.data;
};

const statusOf = async (h: ReturnType<typeof createHarness>): Promise<SttStatus> => {
  const result = await call<{ ok: true; data: SttStatus }>(h.win, STT_CHANNELS.status);
  expect(result.ok).toBe(true);
  return result.data;
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const idleStatus = (): SttModelDownloadStatus => ({
  state: 'idle',
  bytes: 0,
  totalBytes: MODEL_TOTAL_BYTES,
  file: null,
  error: null,
  dir: null,
});

beforeEach(() => {
  fake.handlers.clear();
});

afterEach(() => {
  destroySttIpc();
  harness = null;
});

describe('sttIpc: 模型下载 channel 来源与参数检查', () => {
  it('外来事件一律 FORBIDDEN，且不会建立下载器', async () => {
    const h = boot();
    const other = { sender: 'other-window' };
    for (const channel of [STT_CHANNELS.modelStatus, STT_CHANNELS.downloadModel, STT_CHANNELS.cancelDownloadModel]) {
      const handler = fake.handlers.get(channel);
      expect(handler).toBeTruthy();
      await expect(Promise.resolve(handler!(other))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    expect(h.downloaders).toHaveLength(0);
    expect(h.win.sent).toEqual([]);
  });

  it('主视窗为 null 时全部 FORBIDDEN', async () => {
    const h = boot({ noWindow: true });
    for (const channel of [STT_CHANNELS.modelStatus, STT_CHANNELS.downloadModel, STT_CHANNELS.cancelDownloadModel]) {
      await expect(call(h.win, channel)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    expect(h.downloaders).toHaveLength(0);
  });

  it('三个 channel 都不收参数，多传一律 INVALID', async () => {
    const h = boot();
    for (const channel of [STT_CHANNELS.modelStatus, STT_CHANNELS.downloadModel, STT_CHANNELS.cancelDownloadModel]) {
      await expect(call(h.win, channel, 1)).resolves.toEqual({ ok: false, code: 'INVALID' });
      await expect(call(h.win, channel, null)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(h.downloaders).toHaveLength(0);
    expect(h.win.sent).toEqual([]);
  });
});

describe('sttIpc: 模型下载状态与完成流程', () => {
  it('初始状态是 idle，totalBytes 是模型四个档的总和', async () => {
    const h = boot();
    await expect(modelStatusOf(h)).resolves.toEqual(idleStatus());
    expect(MODEL_TOTAL_BYTES).toBe(MODEL_FILES.reduce((n, f) => n + f.size, 0));
  });

  it('downloadModel 立刻回 downloading、建立下载器并推 stt:modelProgress', async () => {
    const h = boot();
    const result = await call<{ ok: true; data: SttModelDownloadStatus }>(h.win, STT_CHANNELS.downloadModel);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ state: 'downloading', bytes: 0, error: null, dir: null });
    expect(h.downloaders).toHaveLength(1);
    expect(h.downloaders[0].startCount).toBe(1);
    expect(h.downloaders[0].options.userDataPath).toBe(USER_DATA);
    expect(h.win.sent).toEqual([
      {
        channel: STT_MODEL_PROGRESS_CHANNEL,
        payload: { state: 'downloading', bytes: 0, totalBytes: MODEL_TOTAL_BYTES, file: null, error: null, dir: null },
      },
    ]);
  });

  it('下载进度经 onProgress 更新并推送', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    const downloader = h.downloaders[0];
    downloader.progress({ bytes: 1000, totalBytes: MODEL_TOTAL_BYTES, file: 'config.json' });
    downloader.progress({ bytes: 2000, totalBytes: MODEL_TOTAL_BYTES, file: 'model.bin' });
    await expect(modelStatusOf(h)).resolves.toEqual({
      state: 'downloading',
      bytes: 2000,
      totalBytes: MODEL_TOTAL_BYTES,
      file: 'model.bin',
      error: null,
      dir: null,
    });
    expect(h.win.sent.filter((s) => s.channel === STT_MODEL_PROGRESS_CHANNEL).at(-1)).toEqual({
      channel: STT_MODEL_PROGRESS_CHANNEL,
      payload: {
        state: 'downloading',
        bytes: 2000,
        totalBytes: MODEL_TOTAL_BYTES,
        file: 'model.bin',
        error: null,
        dir: null,
      },
    });
  });

  it('下载中再次 downloadModel 不重起下载器，直接回当前状态', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    h.downloaders[0].progress({ bytes: 500, totalBytes: MODEL_TOTAL_BYTES, file: 'model.bin' });
    const second = await call<{ ok: true; data: SttModelDownloadStatus }>(h.win, STT_CHANNELS.downloadModel);
    expect(second.ok).toBe(true);
    expect(second.data).toMatchObject({ state: 'downloading', bytes: 500, file: 'model.bin' });
    expect(h.downloaders).toHaveLength(1);
    expect(h.downloaders[0].startCount).toBe(1);
  });

  it('完成后把 settings.json.modelDir 写成 App 资料夹里的 hub 根，并推 status（modelFound 变 true）', async () => {
    const h = boot();
    await expect(statusOf(h)).resolves.toMatchObject({ modelFound: false });
    await call(h.win, STT_CHANNELS.downloadModel);
    // The real downloader writes the snapshot under <userData>/stt/models; fake fs mirrors that.
    h.fs.dirs.add(SNAPSHOT_DIR);
    h.fs.files.set(MODEL_BIN_LOCAL, 'model');
    h.downloaders[0].settle({
      ok: true,
      data: { modelDir: CACHE_ROOT, snapshotDir: SNAPSHOT_DIR, bytes: MODEL_TOTAL_BYTES },
    });
    await flush();
    expect(CACHE_ROOT).toBe(join(USER_DATA, 'stt', 'models'));
    expect(SNAPSHOT_DIR).toBe(join(CACHE_ROOT, MODEL_REPO_DIR, 'snapshots', MODEL_REVISION));
    expect(h.fs.readFileSync(SETTINGS_PATH)).toBe(`${JSON.stringify({ modelDir: CACHE_ROOT }, null, 2)}\n`);
    await expect(modelStatusOf(h)).resolves.toEqual({
      state: 'done',
      bytes: MODEL_TOTAL_BYTES,
      totalBytes: MODEL_TOTAL_BYTES,
      file: null,
      error: null,
      dir: CACHE_ROOT,
    });
    const lastModel = h.win.sent.filter((s) => s.channel === STT_MODEL_PROGRESS_CHANNEL).at(-1);
    expect(lastModel?.payload).toMatchObject({ state: 'done', dir: CACHE_ROOT });
    const lastStatus = h.win.sent.filter((s) => s.channel === STT_PROGRESS_CHANNEL).at(-1);
    expect(lastStatus?.payload).toMatchObject({ modelFound: true });
    await expect(statusOf(h)).resolves.toMatchObject({ modelFound: true });
  });

  it('完成但 settings.json 写失败 → error STORAGE，不推 status', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    h.fs.writeTextError = new Error('disk full');
    h.downloaders[0].settle({
      ok: true,
      data: { modelDir: CACHE_ROOT, snapshotDir: SNAPSHOT_DIR, bytes: MODEL_TOTAL_BYTES },
    });
    await flush();
    await expect(modelStatusOf(h)).resolves.toMatchObject({ state: 'error', error: 'STORAGE' });
    expect(h.win.sent.some((s) => s.channel === STT_PROGRESS_CHANNEL)).toBe(false);
  });

  it('失败 → error + 错误码，可重试再开始', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    h.downloaders[0].settle({ ok: false, code: 'NETWORK' });
    await flush();
    await expect(modelStatusOf(h)).resolves.toEqual({
      state: 'error',
      bytes: 0,
      totalBytes: MODEL_TOTAL_BYTES,
      file: null,
      error: 'NETWORK',
      dir: null,
    });
    await expect(statusOf(h)).resolves.toMatchObject({ modelFound: false });
    expect(h.fs.files.has(SETTINGS_PATH)).toBe(false);

    const retry = await call<{ ok: true; data: SttModelDownloadStatus }>(h.win, STT_CHANNELS.downloadModel);
    expect(retry.ok).toBe(true);
    expect(retry.data.state).toBe('downloading');
    expect(h.downloaders[0].startCount).toBe(2);
    h.downloaders[0].settle({ ok: false, code: 'HASH_MISMATCH' });
    await flush();
    await expect(modelStatusOf(h)).resolves.toMatchObject({ state: 'error', error: 'HASH_MISMATCH' });
  });

  it('未知错误码一律收敛成 STORAGE', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    h.downloaders[0].settle({ ok: false, code: 'WEIRD' as never });
    await flush();
    await expect(modelStatusOf(h)).resolves.toMatchObject({ state: 'error', error: 'STORAGE' });
  });

  it('取消：cancelDownloadModel 呼叫下载器 cancel，下载器回 CANCELLED 后状态回 idle', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    await expect(call(h.win, STT_CHANNELS.cancelDownloadModel)).resolves.toEqual({ ok: true, data: null });
    expect(h.downloaders[0].cancelCount).toBe(1);
    h.downloaders[0].settle({ ok: false, code: 'CANCELLED' });
    await flush();
    await expect(modelStatusOf(h)).resolves.toEqual(idleStatus());
    const lastModel = h.win.sent.filter((s) => s.channel === STT_MODEL_PROGRESS_CHANNEL).at(-1);
    expect(lastModel?.payload).toEqual(idleStatus());
  });

  it('没在下载时 cancelDownloadModel 是安全 no-op', async () => {
    const h = boot();
    await expect(call(h.win, STT_CHANNELS.cancelDownloadModel)).resolves.toEqual({ ok: true, data: null });
    expect(h.downloaders).toHaveLength(0);
    await expect(modelStatusOf(h)).resolves.toEqual(idleStatus());
  });

  it('shutdown 会取消进行中的下载，并忽略迟到的结果', async () => {
    const h = boot();
    await call(h.win, STT_CHANNELS.downloadModel);
    h.controller.shutdown();
    expect(h.downloaders[0].cancelCount).toBe(1);
    const sentBefore = h.win.sent.length;
    // A late result arriving after shutdown must not write settings.json or push anything.
    h.fs.dirs.add(SNAPSHOT_DIR);
    h.fs.files.set(MODEL_BIN_LOCAL, 'model');
    h.downloaders[0].settle({
      ok: true,
      data: { modelDir: CACHE_ROOT, snapshotDir: SNAPSHOT_DIR, bytes: MODEL_TOTAL_BYTES },
    });
    await flush();
    expect(h.fs.files.has(SETTINGS_PATH)).toBe(false);
    expect(h.win.sent.length).toBe(sentBefore);
  });

  it('已在本机找到模型时状态仍是 idle（不自己开始下载）', async () => {
    const h = boot({ withLocalModel: true });
    await expect(statusOf(h)).resolves.toMatchObject({ modelFound: true });
    await expect(modelStatusOf(h)).resolves.toEqual(idleStatus());
    expect(h.downloaders).toHaveLength(0);
  });
});
