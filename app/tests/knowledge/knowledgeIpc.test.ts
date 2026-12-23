// @vitest-environment node
import { EventEmitter } from 'node:events';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
  },
  app: { getPath: () => 'C:\\unused-user-data' },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import {
  destroyKnowledgeIpc,
  KNOWLEDGE_CHANNELS,
  MAX_QUERY_LENGTH,
  MAX_ROOT_ID_LENGTH,
  MAX_SEARCH_LIMIT,
  registerKnowledgeIpc,
  type KnowledgeDialog,
  type KnowledgeIpcController,
} from '../../src/main/knowledge/knowledgeIpc';
import { createKnowledgeRoots, type KnowledgeRootsStore } from '../../src/main/knowledge/rootsStore';
import type { SearchWorkerHandle } from '../../src/main/knowledge/searchClient';
import type { SearchWorkerRequest } from '../../src/main/knowledge/searchWorker';

// The fake sender is the main window itself (senderIs compares identity) and
// carries a sender.id so cancelSearch can track searches per window.
const MAIN_WIN = { id: 1, sender: { id: 7 } } as unknown as BrowserWindow;
const OTHER_WIN = { id: 2, sender: { id: 8 } } as unknown as BrowserWindow;

function call(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return handler!(event, ...args);
}

class FakeWorker extends EventEmitter {
  posted: SearchWorkerRequest[] = [];
  terminateCount = 0;

  postMessage(message: SearchWorkerRequest): void {
    this.posted.push(message);
  }

  terminate(): Promise<number> {
    this.terminateCount += 1;
    return Promise.resolve(0);
  }
}

const created: string[] = [];
const controllers: KnowledgeIpcController[] = [];

async function makeTemp(label = 'ki'): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), `tellurion-${label}-`));
  created.push(dir);
  return dir;
}

interface Env {
  userData: string;
  root: string;
  store: KnowledgeRootsStore;
  workers: FakeWorker[];
  dialog: { showOpenDialog: ReturnType<typeof vi.fn> };
  controller: KnowledgeIpcController;
}

async function makeEnv(options: { roots?: number } = {}): Promise<Env> {
  const userData = await makeTemp('ud');
  const root = await makeTemp('root');
  const store = createKnowledgeRoots({ userDataPath: userData });
  const count = options.roots ?? 1;
  for (let i = 0; i < count; i += 1) {
    const dir = join(root, `root-${i}`);
    await fsp.mkdir(dir);
    const added = await store.add(dir);
    expect(added.ok).toBe(true);
  }
  const workers: FakeWorker[] = [];
  const dialog = { showOpenDialog: vi.fn() };
  const controller = registerKnowledgeIpc(() => MAIN_WIN, {
    userDataPath: userData,
    store,
    dialog: dialog as unknown as KnowledgeDialog,
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as SearchWorkerHandle;
    },
  });
  controllers.push(controller);
  return { userData, root, store, workers, dialog, controller };
}

function replyResult(worker: FakeWorker, id: string, hits: unknown[] = [], skipped: unknown[] = []): void {
  worker.emit('message', { id, type: 'result', result: { hits, skipped } });
}

beforeEach(() => {
  fake.handlers.clear();
});

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  destroyKnowledgeIpc();
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('knowledge IPC registration', () => {
  it('registers exactly the seven knowledge channels', () => {
    const store = { list: vi.fn(), add: vi.fn(), remove: vi.fn() } as unknown as KnowledgeRootsStore;
    registerKnowledgeIpc(() => MAIN_WIN, { store });
    expect([...fake.handlers.keys()].sort()).toEqual([
      'knowledge:addRoot',
      'knowledge:cancelSearch',
      'knowledge:listFiles',
      'knowledge:removeRoot',
      'knowledge:roots',
      'knowledge:search',
      'knowledge:searchFiles',
    ]);
    expect(KNOWLEDGE_CHANNELS).toEqual({
      roots: 'knowledge:roots',
      addRoot: 'knowledge:addRoot',
      removeRoot: 'knowledge:removeRoot',
      search: 'knowledge:search',
      cancelSearch: 'knowledge:cancelSearch',
      searchFiles: 'knowledge:searchFiles',
      listFiles: 'knowledge:listFiles',
    });
  });

  it('rejects any sender that is not the main window with FORBIDDEN', async () => {
    const env = await makeEnv();
    env.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\x'] });
    for (const [channel, args] of [
      ['knowledge:roots', []],
      ['knowledge:addRoot', []],
      ['knowledge:removeRoot', ['id']],
      ['knowledge:search', ['hello', 5]],
      ['knowledge:cancelSearch', []],
      ['knowledge:searchFiles', ['hello', 5]],
      ['knowledge:listFiles', ['id', '', 0, 20]],
    ] as const) {
      expect(await call(channel, OTHER_WIN, ...args)).toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    expect(await call('knowledge:roots', null)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(env.dialog.showOpenDialog).not.toHaveBeenCalled();
    expect(env.workers).toHaveLength(0);
  });
});

describe('knowledge:roots', () => {
  it('returns the stored roots for the main window', async () => {
    const env = await makeEnv({ roots: 2 });
    const result = (await call('knowledge:roots', MAIN_WIN)) as { ok: true; data: { dir: string }[] };
    expect(result.ok).toBe(true);
    expect(result.data).toHaveLength(2);
    expect(result.data[0].dir).toBe(await fsp.realpath(join(env.root, 'root-0')));
  });

  it('rejects arguments and passes CORRUPT through', async () => {
    const userData = await makeTemp('ud-corrupt');
    await fsp.mkdir(join(userData, 'knowledge'), { recursive: true });
    await fsp.writeFile(join(userData, 'knowledge', 'roots.json'), 'not json');
    const store = createKnowledgeRoots({ userDataPath: userData });
    registerKnowledgeIpc(() => MAIN_WIN, { store });

    expect(await call('knowledge:roots', MAIN_WIN, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:roots', MAIN_WIN)).toEqual({ ok: false, code: 'CORRUPT' });
  });
});

describe('knowledge:addRoot', () => {
  it('opens the main-process folder picker and returns CANCELLED when dismissed', async () => {
    const env = await makeEnv({ roots: 0 });
    env.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await call('knowledge:addRoot', MAIN_WIN)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(env.dialog.showOpenDialog).toHaveBeenCalledWith(MAIN_WIN, { properties: ['openDirectory'] });

    env.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [] });
    expect(await call('knowledge:addRoot', MAIN_WIN)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(await call('knowledge:roots', MAIN_WIN)).toEqual({ ok: true, data: [] });
  });

  it('rejects a renderer-supplied path argument', async () => {
    const env = await makeEnv({ roots: 0 });
    expect(await call('knowledge:addRoot', MAIN_WIN, 'C:\\evil')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:addRoot', MAIN_WIN, undefined)).toEqual({ ok: false, code: 'INVALID' });
    expect(env.dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  it('adds the picked folder through the roots store', async () => {
    const env = await makeEnv({ roots: 0 });
    const picked = join(env.root, 'picked');
    await fsp.mkdir(picked);
    env.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [picked] });

    const added = (await call('knowledge:addRoot', MAIN_WIN)) as {
      ok: true;
      data: { id: string; dir: string; name: string };
    };
    expect(added.ok).toBe(true);
    expect(added.data.dir).toBe(await fsp.realpath(picked));
    expect(added.data.name).toBe('picked');

    // Selecting the same folder again returns the original entry.
    env.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [picked] });
    const again = (await call('knowledge:addRoot', MAIN_WIN)) as { ok: true; data: { id: string } };
    expect(again.data.id).toBe(added.data.id);

    const listed = (await call('knowledge:roots', MAIN_WIN)) as { ok: true; data: unknown[] };
    expect(listed.data).toHaveLength(1);
  });

  it('passes roots-store validation failures through (a file is not a folder)', async () => {
    const env = await makeEnv({ roots: 0 });
    const file = join(env.root, 'not-a-folder.txt');
    await fsp.writeFile(file, 'x');
    env.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [file] });
    expect(await call('knowledge:addRoot', MAIN_WIN)).toEqual({ ok: false, code: 'INVALID_PATH' });
  });

  it('maps a throwing dialog to DIALOG_FAILED', async () => {
    const env = await makeEnv({ roots: 0 });
    env.dialog.showOpenDialog.mockRejectedValueOnce(new Error('dialog crashed'));
    expect(await call('knowledge:addRoot', MAIN_WIN)).toEqual({ ok: false, code: 'DIALOG_FAILED' });
  });
});

describe('knowledge:removeRoot', () => {
  it('removes an existing root and reports NOT_FOUND for an unknown id', async () => {
    await makeEnv({ roots: 1 });
    const listed = (await call('knowledge:roots', MAIN_WIN)) as { ok: true; data: { id: string }[] };
    const id = listed.data[0].id;

    expect(await call('knowledge:removeRoot', MAIN_WIN, id)).toEqual({ ok: true, data: { id, removed: true } });
    expect(await call('knowledge:removeRoot', MAIN_WIN, id)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await call('knowledge:roots', MAIN_WIN)).toEqual({ ok: true, data: [] });
  });

  it('rejects wrong argument counts, non-strings and oversized ids', async () => {
    await makeEnv({ roots: 1 });
    expect(await call('knowledge:removeRoot', MAIN_WIN)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:removeRoot', MAIN_WIN, 'a', 'b')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:removeRoot', MAIN_WIN, 42)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:removeRoot', MAIN_WIN, '')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:removeRoot', MAIN_WIN, 'x'.repeat(MAX_ROOT_ID_LENGTH + 1))).toEqual({
      ok: false,
      code: 'INVALID',
    });
  });
});

describe('knowledge:search', () => {
  it('returns NO_ROOTS when no folder has been added (and creates no worker)', async () => {
    const env = await makeEnv({ roots: 0 });
    expect(await call('knowledge:search', MAIN_WIN, 'hello', 5)).toEqual({ ok: false, code: 'NO_ROOTS' });
    expect(env.workers).toHaveLength(0);
  });

  it('rejects wrong argument counts and out-of-range query/limit', async () => {
    const env = await makeEnv();
    const badCalls: unknown[][] = [
      [],
      ['hello'],
      ['hello', 5, 'extra'],
      ['', 5],
      ['x'.repeat(MAX_QUERY_LENGTH + 1), 5],
      [42, 5],
      [null, 5],
      ['hello', 0],
      ['hello', MAX_SEARCH_LIMIT + 1],
      ['hello', 1.5],
      ['hello', '5'],
      ['hello', null],
      ['hello', Number.NaN],
    ];
    for (const args of badCalls) {
      expect(await call('knowledge:search', MAIN_WIN, ...args), JSON.stringify(args)).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(env.workers).toHaveLength(0);
  });

  it('accepts the boundary query length and limits', async () => {
    const env = await makeEnv();
    const pending = call('knowledge:search', MAIN_WIN, 'x'.repeat(MAX_QUERY_LENGTH), MAX_SEARCH_LIMIT) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0]?.posted).toHaveLength(1));
    replyResult(env.workers[0], env.workers[0].posted[0].id);
    expect(await pending).toEqual({ ok: true, data: { hits: [], skipped: 0, skippedReasons: {} } });

    const second = call('knowledge:search', MAIN_WIN, 'y', 1) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0].posted).toHaveLength(2));
    replyResult(env.workers[0], env.workers[0].posted[1].id);
    expect(await second).toEqual({ ok: true, data: { hits: [], skipped: 0, skippedReasons: {} } });
  });

  it('sends the stored roots through the search worker and returns hits plus the skipped count', async () => {
    const env = await makeEnv({ roots: 2 });
    const listed = (await call('knowledge:roots', MAIN_WIN)) as { ok: true; data: { id: string; dir: string }[] };
    const hits = [
      { pe_id: listed.data[0].id, relative_path: 'a.txt', name: 'a.txt', snippet: 'hello', score: 2 },
    ];
    const skipped = [
      { pe_id: listed.data[0].id, relative_path: 'b.bin', reason: 'pdf-encrypted' },
      { pe_id: listed.data[1].id, relative_path: 'c.bin', reason: 'pdf-no-text' },
    ];

    const pending = call('knowledge:search', MAIN_WIN, 'hello', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers).toHaveLength(1));
    const worker = env.workers[0];
    await vi.waitFor(() => expect(worker.posted).toHaveLength(1));
    const request = worker.posted[0];
    expect(request.id).toMatch(/^knowledge-\d+$/);
    expect(request.query).toBe('hello');
    expect(request.limit).toBe(5);
    expect(request.userDataPath).toBe(env.userData);
    expect(request.roots).toEqual([
      { pe_id: listed.data[0].id, dir: listed.data[0].dir },
      { pe_id: listed.data[1].id, dir: listed.data[1].dir },
    ]);

    replyResult(worker, request.id, hits, skipped);
    expect(await pending).toEqual({ ok: true, data: { hits, skipped: 2, skippedReasons: { 'pdf-encrypted': 1, 'pdf-no-text': 1 } } });
  });

  it('passes worker error codes through (SEARCH_FAILED, TIMEOUT) and recovers on the next search', async () => {
    const env = await makeEnv();
    const failed = call('knowledge:search', MAIN_WIN, 'hello', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0]?.posted).toHaveLength(1));
    env.workers[0].emit('message', { id: env.workers[0].posted[0].id, type: 'error', code: 'SEARCH_FAILED' });
    expect(await failed).toEqual({ ok: false, code: 'SEARCH_FAILED' });

    const next = call('knowledge:search', MAIN_WIN, 'hello', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0].posted).toHaveLength(2));
    replyResult(env.workers[0], env.workers[0].posted[1].id);
    expect(await next).toEqual({ ok: true, data: { hits: [], skipped: 0, skippedReasons: {} } });
    expect(env.workers).toHaveLength(1);
  });

  it('passes store errors through (CORRUPT) without starting a search', async () => {
    const userData = await makeTemp('ud-corrupt');
    await fsp.mkdir(join(userData, 'knowledge'), { recursive: true });
    await fsp.writeFile(join(userData, 'knowledge', 'roots.json'), '{broken');
    const store = createKnowledgeRoots({ userDataPath: userData });
    const workers: FakeWorker[] = [];
    registerKnowledgeIpc(() => MAIN_WIN, {
      store,
      createWorker: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker as unknown as SearchWorkerHandle;
      },
    });
    expect(await call('knowledge:search', MAIN_WIN, 'hello', 5)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(workers).toHaveLength(0);
  });
});

describe('knowledge:cancelSearch', () => {
  it('cancels the searches started by the main window and returns CANCELLED to them', async () => {
    const env = await makeEnv();
    const first = call('knowledge:search', MAIN_WIN, 'one', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0]?.posted).toHaveLength(1));
    const second = call('knowledge:search', MAIN_WIN, 'two', 5) as Promise<unknown>;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(await call('knowledge:cancelSearch', MAIN_WIN)).toEqual({ ok: true, data: { cancelled: true } });
    expect(await first).toEqual({ ok: false, code: 'CANCELLED' });
    expect(await second).toEqual({ ok: false, code: 'CANCELLED' });
    expect(env.workers[0].terminateCount).toBe(1);

    // Nothing in flight now.
    expect(await call('knowledge:cancelSearch', MAIN_WIN)).toEqual({ ok: true, data: { cancelled: false } });
  });

  it('rejects arguments and non-main-window callers', async () => {
    await makeEnv();
    expect(await call('knowledge:cancelSearch', MAIN_WIN, 'x')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:cancelSearch', OTHER_WIN)).toEqual({ ok: false, code: 'FORBIDDEN' });
  });
});

describe('knowledge IPC dispose', () => {
  it('terminates the worker, fails in-flight and later searches with DISPOSED, keeps roots working', async () => {
    const env = await makeEnv();
    const pending = call('knowledge:search', MAIN_WIN, 'hello', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0]?.posted).toHaveLength(1));

    env.controller.dispose();
    expect(env.workers[0].terminateCount).toBe(1);
    expect(await pending).toEqual({ ok: false, code: 'DISPOSED' });

    expect(await call('knowledge:search', MAIN_WIN, 'hello', 5)).toEqual({ ok: false, code: 'DISPOSED' });
    expect(await call('knowledge:cancelSearch', MAIN_WIN)).toEqual({ ok: false, code: 'DISPOSED' });
    expect(env.workers).toHaveLength(1);

    // Roots remain readable after the search client is gone.
    const listed = (await call('knowledge:roots', MAIN_WIN)) as { ok: true; data: unknown[] };
    expect(listed.data).toHaveLength(1);
  });

  it('dispose is idempotent and a fresh registration works afterwards', async () => {
    const env = await makeEnv();
    env.controller.dispose();
    env.controller.dispose();
    expect(env.workers).toHaveLength(0);

    fake.handlers.clear();
    const store = createKnowledgeRoots({ userDataPath: env.userData });
    registerKnowledgeIpc(() => MAIN_WIN, {
      store,
      createWorker: () => {
        const worker = new FakeWorker();
        env.workers.push(worker);
        return worker as unknown as SearchWorkerHandle;
      },
    });
    const pending = call('knowledge:search', MAIN_WIN, 'hello', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0]?.posted).toHaveLength(1));
    replyResult(env.workers[0], env.workers[0].posted[0].id);
    expect(await pending).toEqual({ ok: true, data: { hits: [], skipped: 0, skippedReasons: {} } });
  });

  it('destroyKnowledgeIpc disposes the active registration', async () => {
    const env = await makeEnv();
    destroyKnowledgeIpc();
    expect(await call('knowledge:search', MAIN_WIN, 'hello', 5)).toEqual({ ok: false, code: 'DISPOSED' });
    expect(env.workers).toHaveLength(0);
  });
});

describe('knowledge:searchFiles / knowledge:listFiles', () => {
  it('validates arguments and returns NO_ROOTS without folders', async () => {
    const env = await makeEnv({ roots: 0 });
    expect(await call('knowledge:searchFiles', MAIN_WIN, 'hello', 5)).toEqual({ ok: false, code: 'NO_ROOTS' });
    expect(await call('knowledge:searchFiles', MAIN_WIN)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:searchFiles', MAIN_WIN, '', 5)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:searchFiles', MAIN_WIN, 'hello', 0)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:searchFiles', MAIN_WIN, 'hello', MAX_SEARCH_LIMIT + 1)).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(env.workers).toHaveLength(0);

    await makeEnv({ roots: 1 });
    const rootId = ((await call('knowledge:roots', MAIN_WIN)) as { ok: true; data: { id: string }[] }).data[0]!.id;
    expect(await call('knowledge:listFiles', MAIN_WIN, rootId, '', 0, 10, 'extra')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await call('knowledge:listFiles', MAIN_WIN, 42, '', 0, 10)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:listFiles', MAIN_WIN, rootId, '', -1, 10)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:listFiles', MAIN_WIN, rootId, '', 0, 0)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call('knowledge:listFiles', MAIN_WIN, 'missing', '', 0, 10)).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
  });

  it('lists a root, searches names and rejects out-of-root paths', async () => {
    await makeEnv({ roots: 1 });
    const root = ((await call('knowledge:roots', MAIN_WIN)) as {
      ok: true;
      data: { id: string; dir: string }[];
    }).data[0]!;
    await fsp.writeFile(join(root.dir, 'note.txt'), 'hello');

    const listed = (await call('knowledge:listFiles', MAIN_WIN, root.id, '', 0, 10)) as {
      ok: true;
      data: { items: { relative_path: string; size: number; indexed: boolean }[]; total: number };
    };
    expect(listed.ok).toBe(true);
    expect(listed.data.total).toBe(1);
    expect(listed.data.items[0]).toMatchObject({ relative_path: 'note.txt', size: 5, indexed: false });

    expect(await call('knowledge:listFiles', MAIN_WIN, root.id, '../outside', 0, 10)).toEqual({
      ok: false,
      code: 'OUTSIDE_ROOT',
    });
    expect(await call('knowledge:searchFiles', MAIN_WIN, 'note', 5)).toEqual({
      ok: true,
      data: { items: [], total: 0 },
    });
    expect(await call('knowledge:searchFiles', OTHER_WIN, 'note', 5)).toEqual({ ok: false, code: 'FORBIDDEN' });
  });
});

describe('knowledge IPC sender isolation', () => {
  it('does not let another sender cancel the main window search', async () => {
    const env = await makeEnv();
    const pending = call('knowledge:search', MAIN_WIN, 'hello', 5) as Promise<unknown>;
    await vi.waitFor(() => expect(env.workers[0]?.posted).toHaveLength(1));
    expect(await call('knowledge:cancelSearch', OTHER_WIN)).toEqual({ ok: false, code: 'FORBIDDEN' });
    replyResult(env.workers[0], env.workers[0].posted[0].id);
    expect(await pending).toEqual({ ok: true, data: { hits: [], skipped: 0, skippedReasons: {} } });
    expect(env.workers[0].terminateCount).toBe(0);
  });
});
