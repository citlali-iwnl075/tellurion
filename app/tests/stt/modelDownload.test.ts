// @vitest-environment node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createModelDownloader,
  MODEL_BASE_URL,
  MODEL_FILES,
  MODEL_REPO_DIR,
  MODEL_REPO_ID,
  MODEL_REVISION,
  MODEL_SOURCE_URL,
  MODEL_TOTAL_BYTES,
  MODEL_TOTAL_MB,
  modelCacheRoot,
  modelSnapshotDir,
  type ModelDownloadProgress,
  type ModelFetch,
  type ModelFetchResponse,
  type ModelFileSpec,
} from '../../src/main/stt/modelDownload';

const REV = 'rev-test';

let tempRoot = '';
let userData = '';

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'tellurion-s270-'));
  userData = join(tempRoot, 'userData');
});

afterEach(() => {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

function makeFixtures(entries: Array<[string, string]>): {
  files: ModelFileSpec[];
  payloads: Map<string, Uint8Array>;
  totalBytes: number;
} {
  const files: ModelFileSpec[] = [];
  const payloads = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, 'utf8');
    payloads.set(name, data);
    files.push({ name, size: data.byteLength, sha256: sha256(data) });
    totalBytes += data.byteLength;
  }
  return { files, payloads, totalBytes };
}

const DEFAULT_FIXTURES = () =>
  makeFixtures([
    ['config.json', '{"model":"fixture"}'],
    ['model.bin', 'FAKE-MODEL-BYTES-0123456789-ABCDEFGHIJ'],
    ['tokenizer.json', '{"tok":1}'],
    ['vocabulary.txt', 'hello\nworld\n'],
  ]);

interface FakeBodyOptions {
  chunkSize?: number;
  /** After this many reads, wait until the fetch signal aborts, then reject with AbortError. */
  blockAtRead?: number;
  onRead?: (count: number) => void;
}

function fakeBody(payload: Uint8Array, signal: AbortSignal, opts: FakeBodyOptions = {}) {
  const chunkSize = opts.chunkSize ?? 4;
  let offset = 0;
  let reads = 0;
  return {
    getReader() {
      return {
        cancel: async () => undefined,
        read: async () => {
          reads += 1;
          opts.onRead?.(reads);
          if (opts.blockAtRead !== undefined && reads >= opts.blockAtRead) {
            await new Promise<never>((_, reject) => {
              if (signal.aborted) {
                reject(new DOMException('Aborted', 'AbortError'));
                return;
              }
              signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
            });
          }
          if (offset >= payload.byteLength) return { done: true, value: undefined };
          const next = payload.subarray(offset, Math.min(payload.byteLength, offset + chunkSize));
          offset += next.byteLength;
          return { done: false, value: new Uint8Array(next) };
        },
      };
    },
  };
}

type FileHandler = (init: { signal: AbortSignal; redirect: 'follow' }) => ModelFetchResponse | Promise<ModelFetchResponse>;

function makeFetch(handlers: Record<string, FileHandler>): { impl: ModelFetch; calls: string[] } {
  const calls: string[] = [];
  const impl: ModelFetch = async (url, init) => {
    calls.push(url);
    const name = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
    const handler = handlers[name];
    if (!handler) return { ok: false, status: 404, body: null };
    return handler(init);
  };
  return { impl, calls };
}

function serveFixtures(
  fixtures: { payloads: Map<string, Uint8Array> },
  opts: { chunkSize?: number; blockAtReadByName?: Record<string, number>; onRead?: (name: string, count: number) => void } = {}
): { impl: ModelFetch; calls: string[] } {
  const handlers: Record<string, FileHandler> = {};
  for (const [name, payload] of fixtures.payloads) {
    handlers[name] = (init) => ({
      ok: true,
      status: 200,
      body: fakeBody(payload, init.signal, {
        chunkSize: opts.chunkSize ?? 4,
        blockAtRead: opts.blockAtReadByName?.[name],
        onRead: (n) => opts.onRead?.(name, n),
      }),
    });
  }
  return makeFetch(handlers);
}

const urlFor = (name: string) => `${MODEL_BASE_URL}/${MODEL_REPO_ID}/resolve/${REV}/${name}`;

describe('modelDownload: 常量与路径', () => {
  it('清单四个档都在 App 的 userData 底下，大小与来源正确', () => {
    expect(MODEL_FILES.map((f) => f.name)).toEqual(['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt']);
    expect(MODEL_TOTAL_BYTES).toBe(486212372);
    expect(MODEL_FILES.reduce((n, f) => n + f.size, 0)).toBe(MODEL_TOTAL_BYTES);
    expect(MODEL_TOTAL_MB).toBe(464);
    expect(MODEL_SOURCE_URL).toBe('https://huggingface.co/Systran/faster-whisper-small');
    expect(modelCacheRoot('C:\\u')).toBe(join('C:\\u', 'stt', 'models'));
    expect(modelSnapshotDir('C:\\u', REV)).toBe(
      join('C:\\u', 'stt', 'models', MODEL_REPO_DIR, 'snapshots', REV)
    );
    expect(MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('modelDownload: 成功下载（假 fetch，不联网）', () => {
  it('四个档流式写入快照目录、校验 sha256、回 modelDir 与进度', async () => {
    const fixtures = DEFAULT_FIXTURES();
    const fetch = serveFixtures(fixtures);
    const progress: ModelDownloadProgress[] = [];
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
      onProgress: (p) => progress.push(p),
    });
    expect(downloader.snapshot()).toEqual({ state: 'idle' });

    const result = await downloader.start();
    const modelDir = join(userData, 'stt', 'models');
    const snapshotDir = join(modelDir, MODEL_REPO_DIR, 'snapshots', REV);
    expect(result).toEqual({
      ok: true,
      data: { modelDir, snapshotDir, bytes: fixtures.totalBytes },
    });
    expect(downloader.snapshot()).toEqual({ state: 'done', dir: modelDir, bytes: fixtures.totalBytes });

    // Everything lives inside the app's own userData folder.
    expect(result.ok && result.data.modelDir.startsWith(userData)).toBe(true);
    for (const file of fixtures.files) {
      const dest = join(snapshotDir, file.name);
      expect(existsSync(dest)).toBe(true);
      expect(readFileSync(dest).equals(fixtures.payloads.get(file.name)!)).toBe(true);
      expect(existsSync(`${dest}.part`)).toBe(false);
    }

    // Fetched the pinned revision for each file, in order, with redirect follow + abort signal.
    expect(fetch.calls).toEqual(fixtures.files.map((f) => urlFor(f.name)));
    expect(fixtures.payloads.size).toBe(4);

    // Progress: starts at 0 with the first file, ends at totalBytes, never goes backwards.
    expect(progress.length).toBeGreaterThanOrEqual(4);
    expect(progress[0]).toEqual({
      bytes: 0,
      totalBytes: fixtures.totalBytes,
      file: 'config.json',
    });
    expect(progress.at(-1)).toEqual({
      bytes: fixtures.totalBytes,
      totalBytes: fixtures.totalBytes,
      file: 'vocabulary.txt',
    });
    for (let i = 1; i < progress.length; i += 1) {
      expect(progress[i].bytes).toBeGreaterThanOrEqual(progress[i - 1].bytes);
      expect(progress[i].totalBytes).toBe(fixtures.totalBytes);
    }
  });

  it('快照目录里已有校验通过的同名档时直接跳过、不再 fetch', async () => {
    const fixtures = DEFAULT_FIXTURES();
    const snapshotDir = modelSnapshotDir(userData, REV);
    mkdirSync(snapshotDir, { recursive: true });
    for (const [name, data] of fixtures.payloads) writeFileSync(join(snapshotDir, name), data);
    const fetch = serveFixtures(fixtures);
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    const result = await downloader.start();
    expect(result.ok).toBe(true);
    expect(fetch.calls).toEqual([]);
    expect(downloader.snapshot()).toEqual({
      state: 'done',
      dir: join(userData, 'stt', 'models'),
      bytes: fixtures.totalBytes,
    });
  });

  it('arrayBuffer 回退（没有 body reader）也能下载', async () => {
    const fixtures = DEFAULT_FIXTURES();
    const handlers: Record<string, FileHandler> = {};
    for (const [name, payload] of fixtures.payloads) {
      handlers[name] = () => ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength) as ArrayBuffer,
      });
    }
    const fetch = makeFetch(handlers);
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    const result = await downloader.start();
    expect(result.ok).toBe(true);
    for (const file of fixtures.files) {
      const dest = join(modelSnapshotDir(userData, REV), file.name);
      expect(readFileSync(dest).equals(fixtures.payloads.get(file.name)!)).toBe(true);
    }
  });
});

describe('modelDownload: 取消', () => {
  it('读到一半取消 → CANCELLED、状态回 idle、清掉半成品', async () => {
    const fixtures = DEFAULT_FIXTURES();
    let onFirstChunk!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      onFirstChunk = resolve;
    });
    const fetch = serveFixtures(fixtures, {
      chunkSize: 4,
      blockAtReadByName: { 'config.json': 2 },
      onRead: (name, n) => {
        if (name === 'config.json' && n === 2) onFirstChunk();
      },
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    const pending = downloader.start();
    await firstChunk;
    await new Promise((r) => setTimeout(r, 10));
    expect(downloader.snapshot().state).toBe('downloading');
    downloader.cancel();
    const result = await pending;
    expect(result).toEqual({ ok: false, code: 'CANCELLED' });
    expect(downloader.snapshot()).toEqual({ state: 'idle' });
    const snapshotDir = modelSnapshotDir(userData, REV);
    expect(existsSync(snapshotDir)).toBe(false);
    expect(existsSync(join(snapshotDir, 'config.json.part'))).toBe(false);
  });

  it('取消后可以重新下载并成功', async () => {
    const fixtures = DEFAULT_FIXTURES();
    let onFirstChunk!: () => void;
    const firstChunk = new Promise<void>((resolve) => {
      onFirstChunk = resolve;
    });
    const blocked = serveFixtures(fixtures, {
      blockAtReadByName: { 'config.json': 2 },
      onRead: (name, n) => {
        if (name === 'config.json' && n === 2) onFirstChunk();
      },
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: blocked.impl,
      files: fixtures.files,
      revision: REV,
    });
    const first = downloader.start();
    await firstChunk;
    await new Promise((r) => setTimeout(r, 10));
    downloader.cancel();
    await expect(first).resolves.toEqual({ ok: false, code: 'CANCELLED' });

    const good = serveFixtures(fixtures);
    const second = createModelDownloader({
      userDataPath: userData,
      fetchImpl: good.impl,
      files: fixtures.files,
      revision: REV,
    });
    await expect(second.start()).resolves.toMatchObject({ ok: true });
  });
});

describe('modelDownload: 失败与重试', () => {
  it('fetch 抛错（网络）→ NETWORK，清掉半成品', async () => {
    const fixtures = DEFAULT_FIXTURES();
    const fetch = makeFetch({
      'config.json': () => {
        throw new Error('ECONNRESET');
      },
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'NETWORK' });
    expect(downloader.snapshot()).toEqual({ state: 'error', code: 'NETWORK' });
    expect(existsSync(modelSnapshotDir(userData, REV))).toBe(false);
  });

  it('读流中断 → NETWORK', async () => {
    const fixtures = DEFAULT_FIXTURES();
    const fetch = makeFetch({
      'config.json': (init) => ({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: async () => {
              if (init.signal.aborted) throw new Error('unexpected abort');
              throw new Error('stream reset');
            },
          }),
        },
      }),
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'NETWORK' });
    expect(downloader.snapshot()).toEqual({ state: 'error', code: 'NETWORK' });
  });

  it('HTTP 非 2xx → HTTP', async () => {
    const fixtures = DEFAULT_FIXTURES();
    const fetch = makeFetch({
      'config.json': () => ({ ok: false, status: 404, body: null }),
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'HTTP' });
    expect(downloader.snapshot()).toEqual({ state: 'error', code: 'HTTP' });
    expect(existsSync(modelSnapshotDir(userData, REV))).toBe(false);
  });

  it('大小不符 → SIZE_MISMATCH', async () => {
    const data = Buffer.from('short', 'utf8');
    const files: ModelFileSpec[] = [
      { name: 'config.json', size: 100, sha256: sha256(data) },
    ];
    const fetch = makeFetch({
      'config.json': (init) => ({
        ok: true,
        status: 200,
        body: fakeBody(data, init.signal),
      }),
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'SIZE_MISMATCH' });
    expect(downloader.snapshot()).toEqual({ state: 'error', code: 'SIZE_MISMATCH' });
    expect(existsSync(modelSnapshotDir(userData, REV))).toBe(false);
  });

  it('sha256 不符 → HASH_MISMATCH', async () => {
    const data = Buffer.from('exact-bytes', 'utf8');
    const files: ModelFileSpec[] = [
      { name: 'config.json', size: data.byteLength, sha256: '0'.repeat(64) },
    ];
    const fetch = makeFetch({
      'config.json': (init) => ({
        ok: true,
        status: 200,
        body: fakeBody(data, init.signal),
      }),
    });
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'HASH_MISMATCH' });
    expect(downloader.snapshot()).toEqual({ state: 'error', code: 'HASH_MISMATCH' });
    expect(existsSync(modelSnapshotDir(userData, REV))).toBe(false);
  });

  it('写不了档（userData 下 stt 被档案卡住）→ STORAGE', async () => {
    const fixtures = DEFAULT_FIXTURES();
    mkdirSync(userData, { recursive: true });
    writeFileSync(join(userData, 'stt'), 'not a folder');
    const fetch = serveFixtures(fixtures);
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'STORAGE' });
    expect(downloader.snapshot()).toEqual({ state: 'error', code: 'STORAGE' });
    expect(fetch.calls).toEqual([]);
  });

  it('失败后可以重试，第二次成功', async () => {
    const fixtures = DEFAULT_FIXTURES();
    let attempt = 0;
    const handlers: Record<string, FileHandler> = {};
    for (const [name, payload] of fixtures.payloads) {
      handlers[name] = (init) => {
        if (name === 'model.bin' && attempt === 0) return { ok: false, status: 503, body: null };
        return { ok: true, status: 200, body: fakeBody(payload, init.signal) };
      };
    }
    const fetch = makeFetch(handlers);
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: fetch.impl,
      files: fixtures.files,
      revision: REV,
    });
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'HTTP' });
    attempt = 1;
    await expect(downloader.start()).resolves.toMatchObject({ ok: true });
    expect(downloader.snapshot()).toMatchObject({ state: 'done' });
    for (const file of fixtures.files) {
      expect(existsSync(join(modelSnapshotDir(userData, REV), file.name))).toBe(true);
    }
  });

  it('下载中再 start() → BUSY，不影响进行中的那一次', async () => {
    const fixtures = DEFAULT_FIXTURES();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sentConfig = false;
    const cleanFetch: ModelFetch = async (url) => {
      const name = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
      const payload = fixtures.payloads.get(name)!;
      return {
        ok: true,
        status: 200,
        body: {
          getReader: () => {
            let done = false;
            return {
              read: async () => {
                if (name === 'config.json' && !sentConfig) {
                  sentConfig = true;
                  await gate;
                }
                if (done) return { done: true, value: undefined };
                done = true;
                return { done: false, value: new Uint8Array(payload) };
              },
            };
          },
        },
      };
    };
    const downloader = createModelDownloader({
      userDataPath: userData,
      fetchImpl: cleanFetch,
      files: fixtures.files,
      revision: REV,
    });
    const pending = downloader.start();
    await expect(downloader.start()).resolves.toEqual({ ok: false, code: 'BUSY' });
    release();
    await expect(pending).resolves.toMatchObject({ ok: true });
  });
});
