/**
 * S270 (#107): 本机 Whisper 模型的下载器。
 *
 * 只把模型文件写进 App 自己的资料夹 `<userData>/stt/models/`（hub 根），
 * 快照放在 `<userData>/stt/models/models--Systran--faster-whisper-small/snapshots/<rev>/`，
 * 下载成功后由 sttIpc 把 settings.json 的 modelDir 指向这个 hub 根，
 * 现有的 resolveWhisperModelDir 就能直接找到 model.bin。
 *
 * fetch 可以注入（测试一律假下载，不联网）。
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from '../fsRetry';

export const MODEL_NAME = 'faster-whisper small';
export const MODEL_REPO_ID = 'Systran/faster-whisper-small';
export const MODEL_REPO_DIR = 'models--Systran--faster-whisper-small';
export const MODEL_REVISION = '536b0662742c02347bc0e980a01041f333bce120';
export const MODEL_SOURCE_URL = 'https://huggingface.co/Systran/faster-whisper-small';
export const MODEL_BASE_URL = 'https://huggingface.co';

export interface ModelFileSpec {
  name: string;
  size: number;
  sha256: string;
}

/** The four files faster-whisper reads from a snapshot folder (sizes / sha256 pinned). */
export const MODEL_FILES: readonly ModelFileSpec[] = [
  { name: 'config.json', size: 2370, sha256: 'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828' },
  {
    name: 'model.bin',
    size: 483546902,
    sha256: '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671',
  },
  { name: 'tokenizer.json', size: 2203239, sha256: 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab' },
  { name: 'vocabulary.txt', size: 459861, sha256: '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913' },
];

export const MODEL_TOTAL_BYTES = 483546902 + 2370 + 2203239 + 459861; // 486,212,372
export const MODEL_TOTAL_MB = Math.round(MODEL_TOTAL_BYTES / (1024 * 1024)); // 464

export type ModelDownloadErrorCode =
  | 'CANCELLED'
  | 'BUSY'
  | 'NETWORK'
  | 'HTTP'
  | 'SIZE_MISMATCH'
  | 'HASH_MISMATCH'
  | 'STORAGE';

export const MODEL_DOWNLOAD_ERROR_CODES: readonly ModelDownloadErrorCode[] = [
  'CANCELLED',
  'BUSY',
  'NETWORK',
  'HTTP',
  'SIZE_MISMATCH',
  'HASH_MISMATCH',
  'STORAGE',
];

export interface ModelDownloadProgress {
  bytes: number;
  totalBytes: number;
  file: string;
}

export type ModelDownloadState =
  | { state: 'idle' }
  | { state: 'downloading'; bytes: number; totalBytes: number; file: string }
  | { state: 'error'; code: ModelDownloadErrorCode }
  | { state: 'done'; dir: string; bytes: number };

export type ModelDownloadResult =
  | { ok: true; data: { modelDir: string; snapshotDir: string; bytes: number } }
  | { ok: false; code: ModelDownloadErrorCode };

/** Minimal fetch surface so tests can pass a fake and main/renderer typings stay apart. */
export interface ModelFetchResponse {
  ok: boolean;
  status: number;
  body?: {
    getReader?: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?: () => Promise<unknown>;
    };
  } | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}
export type ModelFetch = (
  url: string,
  init: { signal: AbortSignal; redirect: 'follow' },
) => Promise<ModelFetchResponse>;

export interface ModelDownloaderOptions {
  userDataPath: string;
  fetchImpl?: ModelFetch;
  files?: readonly ModelFileSpec[];
  revision?: string;
  baseUrl?: string;
  onProgress?: (progress: ModelDownloadProgress) => void;
}

export interface ModelDownloader {
  start(): Promise<ModelDownloadResult>;
  cancel(): void;
  snapshot(): ModelDownloadState;
}

/** Hub cache root under the app's own userData folder. */
export function modelCacheRoot(userDataPath: string): string {
  return join(userDataPath, 'stt', 'models');
}

export function modelSnapshotDir(userDataPath: string, revision: string = MODEL_REVISION): string {
  return join(modelCacheRoot(userDataPath), MODEL_REPO_DIR, 'snapshots', revision);
}

const defaultFetch: ModelFetch = (url, init) => {
  const fn = (globalThis as { fetch?: unknown }).fetch;
  if (typeof fn !== 'function') return Promise.reject(new Error('fetch unavailable'));
  return (fn as unknown as ModelFetch)(url, init);
};

class DownloadError extends Error {
  readonly code: ModelDownloadErrorCode;
  constructor(code: ModelDownloadErrorCode) {
    super(code);
    this.code = code;
  }
}

class CancelError extends Error {
  constructor() {
    super('CANCELLED');
  }
}

function sha256File(path: string): string | null {
  try {
    const hash = createHash('sha256');
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        hash.update(buf.subarray(0, n));
      }
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

function verifyExisting(path: string, spec: ModelFileSpec): boolean {
  try {
    if (!existsSync(path)) return false;
    const st = statSync(path);
    if (!st.isFile() || st.size !== spec.size) return false;
    const digest = sha256File(path);
    return digest !== null && digest === spec.sha256.toLowerCase();
  } catch {
    return false;
  }
}

export function createModelDownloader(options: ModelDownloaderOptions): ModelDownloader {
  const {
    userDataPath,
    fetchImpl = defaultFetch,
    files = MODEL_FILES,
    revision = MODEL_REVISION,
    baseUrl = MODEL_BASE_URL,
    onProgress,
  } = options;
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const modelDir = modelCacheRoot(userDataPath);
  const snapshotDir = modelSnapshotDir(userDataPath, revision);
  const totalBytes = files.reduce((n, f) => n + f.size, 0);

  let state: ModelDownloadState = { state: 'idle' };
  let controller: AbortController | null = null;
  let running: Promise<ModelDownloadResult> | null = null;

  const cleanup = (): void => {
    try {
      rmSync(snapshotDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  };

  const execute = async (ctrl: AbortController): Promise<ModelDownloadResult> => {
    let bytes = 0;
    let lastEmit = 0;
    const step = Math.max(1, Math.floor(totalBytes / 100));
    const emit = (file: string, force = false): void => {
      if (!force && bytes - lastEmit < step) return;
      lastEmit = bytes;
      state = { state: 'downloading', bytes, totalBytes, file };
      onProgress?.({ bytes, totalBytes, file });
    };
    const aborted = (): boolean => ctrl.signal.aborted;
    let rejectAbort: ((err: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    // Keep the abort promise handled even when no race is waiting on it.
    void abortPromise.catch(() => undefined);
    const onAbort = (): void => rejectAbort?.(new CancelError());
    ctrl.signal.addEventListener('abort', onAbort, { once: true });
    let activeReader: { cancel?: () => Promise<unknown> } | null = null;

    try {
      try {
        mkdirSync(snapshotDir, { recursive: true });
      } catch {
        throw new DownloadError('STORAGE');
      }

      const allPresent = files.length > 0 && files.every((f) => verifyExisting(join(snapshotDir, f.name), f));
      if (allPresent) {
        bytes = totalBytes;
        state = { state: 'done', dir: modelDir, bytes };
        return { ok: true, data: { modelDir, snapshotDir, bytes } };
      }
      // Start from a clean folder so a half-finished previous run never mixes with new files.
      cleanup();
      try {
        mkdirSync(snapshotDir, { recursive: true });
      } catch {
        throw new DownloadError('STORAGE');
      }

      for (const file of files) {
        if (aborted()) throw new CancelError();
        emit(file.name, true);
        const dest = join(snapshotDir, file.name);
        const part = `${dest}.part`;
        const url = `${cleanBase}/${MODEL_REPO_ID}/resolve/${revision}/${encodeURIComponent(file.name)}`;
        let res: ModelFetchResponse;
        try {
          res = await Promise.race([fetchImpl(url, { signal: ctrl.signal, redirect: 'follow' }), abortPromise]);
        } catch (err) {
          if (aborted() || err instanceof CancelError) throw new CancelError();
          throw new DownloadError('NETWORK');
        }
        if (!res || !res.ok) throw new DownloadError('HTTP');

        let fd: number;
        try {
          fd = openSync(part, 'w');
        } catch {
          throw new DownloadError('STORAGE');
        }
        try {
          const hash = createHash('sha256');
          let written = 0;
          const reader = res.body?.getReader?.();
          if (reader) {
            activeReader = reader;
            for (;;) {
              let chunk: { done: boolean; value?: Uint8Array };
              try {
                chunk = await Promise.race([reader.read(), abortPromise]);
              } catch (err) {
                if (aborted() || err instanceof CancelError) throw new CancelError();
                throw new DownloadError('NETWORK');
              }
              if (chunk.done) break;
              const value = chunk.value;
              if (!value || value.byteLength === 0) continue;
              if (aborted()) throw new CancelError();
              writeSync(fd, value);
              hash.update(value);
              written += value.byteLength;
              bytes += value.byteLength;
              emit(file.name);
            }
            activeReader = null;
          } else if (typeof res.arrayBuffer === 'function') {
            let buf: ArrayBuffer;
            try {
              buf = await Promise.race([res.arrayBuffer(), abortPromise]);
            } catch (err) {
              if (aborted() || err instanceof CancelError) throw new CancelError();
              throw new DownloadError('NETWORK');
            }
            const value = new Uint8Array(buf);
            writeSync(fd, value);
            hash.update(value);
            written += value.byteLength;
            bytes += value.byteLength;
            emit(file.name, true);
          } else {
            throw new DownloadError('NETWORK');
          }
          if (aborted()) throw new CancelError();
          if (written !== file.size) throw new DownloadError('SIZE_MISMATCH');
          if (file.sha256 && hash.digest('hex') !== file.sha256.toLowerCase()) throw new DownloadError('HASH_MISMATCH');
        } finally {
          try {
            closeSync(fd);
          } catch {
            /* ignore */
          }
        }
        try {
          await renameWithRetry({ rename: async (from, to) => renameSync(from, to) }, part, dest);
        } catch {
          throw new DownloadError('STORAGE');
        }
        emit(file.name, true);
      }

      state = { state: 'done', dir: modelDir, bytes };
      return { ok: true, data: { modelDir, snapshotDir, bytes } };
    } catch (err) {
      try {
        void activeReader?.cancel?.()?.catch?.(() => undefined);
      } catch {
        /* ignore */
      }
      cleanup();
      if (err instanceof DownloadError) {
        state = { state: 'error', code: err.code };
        return { ok: false, code: err.code };
      }
      if (err instanceof CancelError || aborted()) {
        state = { state: 'idle' };
        return { ok: false, code: 'CANCELLED' };
      }
      state = { state: 'error', code: 'STORAGE' };
      return { ok: false, code: 'STORAGE' };
    } finally {
      ctrl.signal.removeEventListener('abort', onAbort);
      controller = null;
      running = null;
    }
  };

  return {
    start(): Promise<ModelDownloadResult> {
      if (running) return Promise.resolve({ ok: false, code: 'BUSY' });
      const ctrl = new AbortController();
      controller = ctrl;
      state = { state: 'downloading', bytes: 0, totalBytes, file: files[0]?.name ?? '' };
      const promise = execute(ctrl);
      running = promise;
      return promise;
    },
    cancel(): void {
      controller?.abort();
    },
    snapshot(): ModelDownloadState {
      return state;
    },
  };
}
