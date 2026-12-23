// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSearchClient,
  DEFAULT_SEARCH_TIMEOUT_MS,
  type SearchClientResult,
  type SearchRequestInput,
} from '../../src/main/knowledge/searchClient';
import {
  attachSearchWorker,
  parseSearchWorkerRequest,
  runSearchRequest,
  type SearchWorkerMessage,
  type SearchWorkerRequest,
} from '../../src/main/knowledge/searchWorker';

const created: string[] = [];

async function makeTemp(label = 'ks'): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), `tellurion-${label}-`));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

class FakeWorker extends EventEmitter {
  posted: SearchWorkerRequest[] = [];
  terminateCount = 0;
  postError: Error | null = null;

  postMessage(message: SearchWorkerRequest): void {
    if (this.postError) throw this.postError;
    this.posted.push(message);
  }

  terminate(): Promise<number> {
    this.terminateCount += 1;
    return Promise.resolve(0);
  }
}

function makeClient(options: { timeoutMs?: number; failFirstFactory?: boolean } = {}) {
  const workers: FakeWorker[] = [];
  let failNext = options.failFirstFactory === true;
  const client = createSearchClient({
    timeoutMs: options.timeoutMs,
    createWorker: () => {
      if (failNext) {
        failNext = false;
        throw new Error('cannot spawn');
      }
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  return { client, workers };
}

const INPUT: SearchRequestInput = {
  roots: [{ pe_id: 'p1', dir: '/tmp/knowledge-root' }],
  query: 'hello',
  limit: 5,
  userDataPath: '/tmp/knowledge-ud',
};

function result(worker: FakeWorker, id: string, hits = 0): void {
  worker.emit('message', {
    id,
    type: 'result',
    result: {
      hits: Array.from({ length: hits }, (_, index) => ({
        pe_id: 'p1',
        relative_path: `f${index}.txt`,
        name: `f${index}.txt`,
        snippet: 'hello',
        score: 1,
      })),
    },
  });
}

describe('search client', () => {
  it('queues requests and runs them one at a time on a single worker', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    const b = client.search(INPUT, { id: 'b' });
    const c = client.search(INPUT, { id: 'c' });

    expect(workers).toHaveLength(1);
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a']);
    expect(workers[0].posted[0]).toEqual({
      id: 'a',
      roots: [{ pe_id: 'p1', dir: '/tmp/knowledge-root' }],
      query: 'hello',
      limit: 5,
      userDataPath: '/tmp/knowledge-ud',
    });

    result(workers[0], 'a', 2);
    expect(await a).toEqual({ ok: true, data: { hits: expect.any(Array) } });
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a', 'b']);

    // Messages for a request that is not active are ignored.
    result(workers[0], 'zzz');
    result(workers[0], 'c');

    result(workers[0], 'b');
    const rb = await b;
    expect(rb.ok && rb.data.hits).toHaveLength(0);
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a', 'b', 'c']);

    result(workers[0], 'c', 1);
    const rc = await c;
    expect(rc.ok && rc.data.hits).toHaveLength(1);

    expect(workers).toHaveLength(1);
    expect(workers[0].terminateCount).toBe(0);
  });

  it('auto-generates unique ids and rejects a duplicate in-flight id', async () => {
    const { client, workers } = makeClient();
    const first = client.search(INPUT);
    const second = client.search(INPUT);
    expect(workers[0].posted.map((request) => request.id)).toEqual(['search-1']);
    expect(await client.search(INPUT, { id: 'search-1' })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    result(workers[0], 'search-1');
    await first;
    expect(workers[0].posted.map((request) => request.id)).toEqual(['search-1', 'search-2']);
    result(workers[0], 'search-2');
    await second;
  });

  it('forwards progress for the active request only', async () => {
    const { client, workers } = makeClient();
    const seen: string[] = [];
    const pending = client.search(INPUT, {
      id: 'progress-1',
      onProgress: (progress) => seen.push(`${progress.done}/${progress.total}`),
    });
    const quiet = client.search(INPUT, { id: 'progress-2' });

    workers[0].emit('message', { id: 'progress-2', type: 'progress', progress: { done: 9, total: 9 } });
    workers[0].emit('message', { id: 'progress-1', type: 'progress', progress: { done: 1, total: 3 } });
    workers[0].emit('message', { id: 'progress-1', type: 'progress', progress: { done: 2, total: 3 } });
    expect(seen).toEqual(['1/3', '2/3']);

    result(workers[0], 'progress-1');
    await pending;
    result(workers[0], 'progress-2');
    await quiet;
    expect(seen).toEqual(['1/3', '2/3']);
  });

  it('a throwing progress listener does not break the request', async () => {
    const { client, workers } = makeClient();
    const pending = client.search(INPUT, {
      id: 'p',
      onProgress: () => {
        throw new Error('listener bug');
      },
    });
    workers[0].emit('message', { id: 'p', type: 'progress', progress: { done: 1, total: 2 } });
    result(workers[0], 'p');
    expect((await pending).ok).toBe(true);
  });

  it('times out the running request, terminates its worker and starts a fresh worker for the next one', async () => {
    const { client, workers } = makeClient();
    const slow = client.search(INPUT, { id: 'slow', timeoutMs: 25 });
    const next = client.search(INPUT, { id: 'next', timeoutMs: 5000 });

    expect(await slow).toEqual({ ok: false, code: 'TIMEOUT' });
    expect(workers).toHaveLength(2);
    expect(workers[0].terminateCount).toBe(1);
    expect(workers[1].posted.map((request) => request.id)).toEqual(['next']);

    // The terminated worker's late exit/error events must not affect the new worker.
    workers[0].emit('exit', 1);
    workers[0].emit('error', new Error('late'));
    result(workers[1], 'next');
    expect(await next).toEqual({ ok: true, data: { hits: [] } });
    expect(workers[1].terminateCount).toBe(0);
  });

  it('uses a 60 second default timeout when none is given', async () => {
    expect(DEFAULT_SEARCH_TIMEOUT_MS).toBe(60_000);
    vi.useFakeTimers();
    const { client, workers } = makeClient();
    let settled: SearchClientResult | undefined;
    const pending = client.search(INPUT, { id: 'd' }).then((value) => {
      settled = value;
      return value;
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_SEARCH_TIMEOUT_MS - 1);
    expect(settled).toBeUndefined();
    expect(workers[0].terminateCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, code: 'TIMEOUT' });
    expect(workers[0].terminateCount).toBe(1);
  });

  it('cancel() stops the active request, terminates the worker and continues with the queue', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    const b = client.search(INPUT, { id: 'b' });

    expect(client.cancel('a')).toBe(true);
    expect(await a).toEqual({ ok: false, code: 'CANCELLED' });
    expect(workers[0].terminateCount).toBe(1);
    expect(workers).toHaveLength(2);
    expect(workers[1].posted.map((request) => request.id)).toEqual(['b']);

    result(workers[1], 'b');
    expect(await b).toEqual({ ok: true, data: { hits: [] } });
    // A late exit from the cancelled worker is ignored.
    workers[0].emit('exit', 0);
    expect(client.cancel('a')).toBe(false);
  });

  it('cancel() of a queued request resolves it without touching the running worker', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    const b = client.search(INPUT, { id: 'b' });
    const c = client.search(INPUT, { id: 'c' });

    expect(client.cancel('c')).toBe(true);
    expect(await c).toEqual({ ok: false, code: 'CANCELLED' });
    expect(workers).toHaveLength(1);
    expect(workers[0].terminateCount).toBe(0);
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a']);

    expect(client.cancel('b')).toBe(true);
    expect(await b).toEqual({ ok: false, code: 'CANCELLED' });

    expect(client.cancel('unknown')).toBe(false);
    expect(client.cancel('')).toBe(false);

    result(workers[0], 'a');
    expect(await a).toEqual({ ok: true, data: { hits: [] } });
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a']);
  });

  it('worker exit fails every in-flight request with WORKER_EXIT and a later request gets a new worker', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    const b = client.search(INPUT, { id: 'b' });
    const c = client.search(INPUT, { id: 'c' });

    workers[0].emit('exit', 1);
    expect(await a).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(await b).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(await c).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(workers[0].terminateCount).toBe(0);

    // The old worker's exit event is stale now; a later exit is a no-op.
    workers[0].emit('exit', 1);
    expect(client.cancel('a')).toBe(false);

    const d = client.search(INPUT, { id: 'd' });
    expect(workers).toHaveLength(2);
    result(workers[1], 'd', 1);
    const rd = await d;
    expect(rd.ok && rd.data.hits).toHaveLength(1);
  });

  it('worker error event terminates the thread and fails every in-flight request with WORKER_EXIT', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    const b = client.search(INPUT, { id: 'b' });
    workers[0].emit('error', new Error('crash'));
    expect(workers[0].terminateCount).toBe(1);
    expect(await a).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(await b).toEqual({ ok: false, code: 'WORKER_EXIT' });
    // The exit that follows a real worker error is stale and must not terminate twice.
    workers[0].emit('exit', 1);
    expect(workers[0].terminateCount).toBe(1);
    const c = client.search(INPUT, { id: 'c' });
    expect(workers).toHaveLength(2);
    result(workers[1], 'c');
    expect((await c).ok).toBe(true);
  });

  it('worker messageerror also terminates the thread and settles in-flight requests', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    workers[0].emit('messageerror', new Error('cannot clone'));
    expect(workers[0].terminateCount).toBe(1);
    expect(await a).toEqual({ ok: false, code: 'WORKER_EXIT' });
    const b = client.search(INPUT, { id: 'b' });
    expect(workers).toHaveLength(2);
    result(workers[1], 'b');
    expect((await b).ok).toBe(true);
  });

  it('a queued request does not time out while waiting; its timeout starts when dispatched', async () => {
    vi.useFakeTimers();
    const { client, workers } = makeClient();
    // A may run for 40 ms; B is queued with a 30 ms timeout that must not start yet.
    const a = client.search(INPUT, { id: 'a', timeoutMs: 40 });
    const b = client.search(INPUT, { id: 'b', timeoutMs: 30 });
    let bSettled: SearchClientResult | undefined;
    const tracked = b.then((value) => {
      bSettled = value;
      return value;
    });

    await vi.advanceTimersByTimeAsync(20);
    result(workers[0], 'a');
    expect((await a).ok).toBe(true);
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a', 'b']);

    // B has now been running 20 ms; still pending at 29 ms, and a result at 20 ms succeeds
    // even though the request has been in the client for 40 ms (> its 30 ms timeout).
    await vi.advanceTimersByTimeAsync(29);
    expect(bSettled).toBeUndefined();
    expect(workers[0].terminateCount).toBe(0);
    result(workers[0], 'b', 1);
    const rb = await tracked;
    expect(rb.ok && rb.data.hits).toHaveLength(1);
    expect(workers).toHaveLength(1);
  });

  it('a dispatched request times out exactly timeoutMs after dispatch', async () => {
    vi.useFakeTimers();
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a', timeoutMs: 100 });
    const b = client.search(INPUT, { id: 'b', timeoutMs: 30 });
    let bSettled: SearchClientResult | undefined;
    const tracked = b.then((value) => {
      bSettled = value;
      return value;
    });

    await vi.advanceTimersByTimeAsync(50);
    result(workers[0], 'a');
    await a;
    expect(workers[0].posted.map((request) => request.id)).toEqual(['a', 'b']);

    await vi.advanceTimersByTimeAsync(29);
    expect(bSettled).toBeUndefined();
    expect(workers[0].terminateCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(await tracked).toEqual({ ok: false, code: 'TIMEOUT' });
    expect(workers[0].terminateCount).toBe(1);
    // Nothing else is queued, so no replacement worker is created yet.
    expect(workers).toHaveLength(1);
  });

  it('maps worker error replies to client error codes and keeps the worker alive', async () => {
    const { client, workers } = makeClient();
    const failed = client.search(INPUT, { id: 'f' });
    workers[0].emit('message', { id: 'f', type: 'error', code: 'SEARCH_FAILED' });
    expect(await failed).toEqual({ ok: false, code: 'SEARCH_FAILED' });

    const invalid = client.search(INPUT, { id: 'i' });
    workers[0].emit('message', { id: 'i', type: 'error', code: 'INVALID_REQUEST' });
    expect(await invalid).toEqual({ ok: false, code: 'INVALID_REQUEST' });

    const unknown = client.search(INPUT, { id: 'u' });
    workers[0].emit('message', { id: 'u', type: 'error', code: 'SOMETHING_ELSE' });
    expect(await unknown).toEqual({ ok: false, code: 'SEARCH_FAILED' });

    // A result message without a hits array is treated as a failure.
    const broken = client.search(INPUT, { id: 'g' });
    workers[0].emit('message', { id: 'g', type: 'result', result: {} });
    expect(await broken).toEqual({ ok: false, code: 'SEARCH_FAILED' });

    const after = client.search(INPUT, { id: 'after' });
    expect(workers).toHaveLength(1);
    result(workers[0], 'after');
    expect((await after).ok).toBe(true);
  });

  it('rejects invalid input and invalid ids without creating a worker', async () => {
    const { client, workers } = makeClient();
    expect(await client.search({ ...INPUT, query: 42 as unknown as string })).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    expect(await client.search({ ...INPUT, userDataPath: '  ' })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(await client.search({ ...INPUT, roots: [{ pe_id: '', dir: '/x' }] })).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    expect(await client.search({ ...INPUT, limit: -1 })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(await client.search(null as unknown as SearchRequestInput)).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    expect(await client.search(INPUT, { id: '' })).toEqual({ ok: false, code: 'INVALID_REQUEST' });

    // Invalid timeouts are rejected instead of silently falling back to 60 s.
    expect(await client.search(INPUT, { id: 't0', timeoutMs: 0 })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(await client.search(INPUT, { id: 't1', timeoutMs: -5 })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(await client.search(INPUT, { id: 't2', timeoutMs: Number.NaN })).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });
    expect(await client.search(INPUT, { id: 't3', timeoutMs: Number.POSITIVE_INFINITY })).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
    });

    // userDataPath / root.dir must be local absolute paths (rootPath / localPath rules).
    for (const badDataPath of ['../escape', 'relative/ud', '\\\\host\\share\\ud', 'C:\\ud\0x']) {
      expect(await client.search({ ...INPUT, userDataPath: badDataPath }, { id: 'bad-ud' })).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
    }
    for (const badDir of ['../escape', 'relative/dir', '\\\\host\\share\\dir', 'C:\\dir\0x']) {
      expect(await client.search({ ...INPUT, roots: [{ pe_id: 'p', dir: badDir }] }, { id: 'bad-dir' })).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
      });
    }
    expect(workers).toHaveLength(0);
  });

  it('fails with WORKER_EXIT when the factory or postMessage throws, then recovers', async () => {
    const { client, workers } = makeClient({ failFirstFactory: true });
    expect(await client.search(INPUT, { id: 'a' })).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(workers).toHaveLength(0);

    const b = client.search(INPUT, { id: 'b' });
    expect(workers).toHaveLength(1);
    workers[0].postError = new Error('channel closed');
    const c = client.search(INPUT, { id: 'c' });
    result(workers[0], 'b');
    expect((await b).ok).toBe(true);
    expect(await c).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(workers[0].terminateCount).toBe(1);

    const d = client.search(INPUT, { id: 'd' });
    expect(workers).toHaveLength(2);
    result(workers[1], 'd');
    expect((await d).ok).toBe(true);
  });

  it('dispose() terminates the worker, fails everything in flight and refuses later calls', async () => {
    const { client, workers } = makeClient();
    const a = client.search(INPUT, { id: 'a' });
    const b = client.search(INPUT, { id: 'b' });

    client.dispose();
    expect(workers[0].terminateCount).toBe(1);
    expect(await a).toEqual({ ok: false, code: 'DISPOSED' });
    expect(await b).toEqual({ ok: false, code: 'DISPOSED' });

    // Idempotent, and late worker events are ignored.
    client.dispose();
    workers[0].emit('exit', 0);
    workers[0].emit('message', { id: 'a', type: 'result', result: { hits: [] } });
    expect(workers[0].terminateCount).toBe(1);

    expect(await client.search(INPUT, { id: 'after' })).toEqual({ ok: false, code: 'DISPOSED' });
    expect(client.cancel('after')).toBe(false);
    expect(workers).toHaveLength(1);
  });

  it('dispose() before any work does not create a worker', async () => {
    const { client, workers } = makeClient();
    client.dispose();
    expect(workers).toHaveLength(0);
    expect(await client.search(INPUT)).toEqual({ ok: false, code: 'DISPOSED' });
    expect(workers).toHaveLength(0);
  });

  it('a failing factory after a timeout fails the request and the whole queue in one go', async () => {
    let attempts = 0;
    const workers: FakeWorker[] = [];
    const client = createSearchClient({
      createWorker: () => {
        attempts += 1;
        if (attempts > 1) throw new Error('cannot spawn');
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
    });
    const a = client.search(INPUT, { id: 'a', timeoutMs: 15 });
    const b = client.search(INPUT, { id: 'b' });
    const c = client.search(INPUT, { id: 'c' });
    expect(await a).toEqual({ ok: false, code: 'TIMEOUT' });
    expect(await b).toEqual({ ok: false, code: 'WORKER_EXIT' });
    expect(await c).toEqual({ ok: false, code: 'WORKER_EXIT' });
    // First attempt created the worker for A; the failed retry for B served B and C together.
    expect(attempts).toBe(2);
    expect(workers).toHaveLength(1);
    expect(workers[0].terminateCount).toBe(1);
  });

  it('requires a createWorker factory', () => {
    expect(() => createSearchClient({} as never)).toThrow(TypeError);
  });

  it('rejects an invalid default timeoutMs instead of silently using 60 s', () => {
    let created = 0;
    const factory = () => {
      created += 1;
      return new FakeWorker();
    };
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => createSearchClient({ createWorker: factory, timeoutMs: bad })).toThrow(RangeError);
    }
    expect(created).toBe(0);
    const ok = createSearchClient({ createWorker: factory, timeoutMs: 1000 });
    ok.dispose();
  });
});

describe('search worker handler', () => {
  it('validates requests and replies INVALID_REQUEST with the request id when known', async () => {
    const posted: SearchWorkerMessage[] = [];
    await runSearchRequest(null, (message) => posted.push(message));
    await runSearchRequest({ id: 'bad', roots: 'nope', query: 'x', userDataPath: '/tmp' }, (message) =>
      posted.push(message)
    );
    await runSearchRequest(
      { id: 'bad-2', roots: [{ pe_id: 'p', dir: '/tmp' }], query: 'x', limit: 'ten', userDataPath: '/tmp' },
      (message) => posted.push(message)
    );
    expect(posted).toEqual([
      { id: '', type: 'error', code: 'INVALID_REQUEST' },
      { id: 'bad', type: 'error', code: 'INVALID_REQUEST' },
      { id: 'bad-2', type: 'error', code: 'INVALID_REQUEST' },
    ]);
    expect(parseSearchWorkerRequest({ id: 'ok', roots: [], query: '', userDataPath: '/tmp' }).ok).toBe(true);

    // userDataPath and root.dir must be local absolute paths.
    const badPaths = ['../escape', 'relative', '\\\\host\\share', '/tmp/a\0b'];
    for (const bad of badPaths) {
      expect(parseSearchWorkerRequest({ id: 'x', roots: [], query: 'q', userDataPath: bad }).ok).toBe(false);
      expect(
        parseSearchWorkerRequest({ id: 'x', roots: [{ pe_id: 'p', dir: bad }], query: 'q', userDataPath: '/tmp' }).ok
      ).toBe(false);
    }
  });

  it('runs a real search against a temporary folder and posts progress then the result', async () => {
    const userData = await makeTemp('ud');
    const root = await makeTemp('root');
    await fsp.writeFile(join(root, 'notes.txt'), 'alpha beta\nhello knowledge world\n');
    const posted: SearchWorkerMessage[] = [];
    await runSearchRequest(
      { id: 'real', roots: [{ pe_id: 'p1', dir: root }], query: 'hello', limit: 5, userDataPath: userData },
      (message) => posted.push(message)
    );

    const progress = posted.filter((message) => message.type === 'progress');
    expect(progress.length).toBeGreaterThan(0);
    for (const message of progress) {
      expect(message.id).toBe('real');
      if (message.type === 'progress') {
        expect(typeof message.progress.done).toBe('number');
        expect(typeof message.progress.total).toBe('number');
      }
    }
    const last = posted[posted.length - 1];
    expect(last.type).toBe('result');
    if (last.type !== 'result') return;
    expect(last.id).toBe('real');
    expect(last.result.hits.length).toBeGreaterThan(0);
    expect(last.result.hits[0].pe_id).toBe('p1');
    expect(last.result.hits[0].relative_path).toBe('notes.txt');
  });

  it('replies SEARCH_FAILED when the search throws (unreadable root)', async () => {
    const userData = await makeTemp('ud');
    const posted: SearchWorkerMessage[] = [];
    await runSearchRequest(
      {
        id: 'fail',
        roots: [{ pe_id: 'p1', dir: join(userData, 'does-not-exist') }],
        query: 'hello',
        userDataPath: userData,
      },
      (message) => posted.push(message)
    );
    expect(posted[posted.length - 1]).toEqual({ id: 'fail', type: 'error', code: 'SEARCH_FAILED' });
  });

  it('attachSearchWorker handles messages coming from a worker port', async () => {
    const userData = await makeTemp('ud');
    let listener: ((value: unknown) => void) | undefined;
    const posted: SearchWorkerMessage[] = [];
    attachSearchWorker({
      on: (_event, handler) => {
        listener = handler;
        return undefined;
      },
      postMessage: (message) => posted.push(message as SearchWorkerMessage),
    });
    expect(listener).toBeTypeOf('function');
    listener?.({ id: 'port', roots: [], query: 'hello', userDataPath: userData });
    await vi.waitFor(() => expect(posted.some((message) => message.type === 'result')).toBe(true));
    const done = posted.find((message) => message.type === 'result');
    expect(done?.id).toBe('port');
  });
});
