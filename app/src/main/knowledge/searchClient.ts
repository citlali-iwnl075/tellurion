import type { KnowledgeProgress, KnowledgeRoot, KnowledgeSearchResult } from '../../shared/knowledge/types';
import { localPath } from './paths';
import type { SearchWorkerRequest } from './searchWorker';

/**
 * Main-process client for the knowledge search worker thread.
 *
 * - Each request has an id (caller-supplied or auto-generated).
 * - Any number of requests may be queued, but the worker runs one at a time.
 * - Each request has a timeout (default 60 s), started when the request is
 *   dispatched to the worker. On timeout or `cancel(id)` of the running
 *   request the worker is terminated and the next queued request starts a
 *   fresh worker.
 * - If the worker exits (or errors) unexpectedly, every request still
 *   waiting or running fails with `WORKER_EXIT`.
 * - `dispose()` terminates the worker and fails everything with `DISPOSED`;
 *   later calls return `DISPOSED` without creating a worker.
 *
 * The worker factory is injected (`createWorker`) so tests use a fake
 * EventEmitter and the Electron wiring stays outside this module.
 */

export const DEFAULT_SEARCH_TIMEOUT_MS = 60_000;

export type SearchClientErrorCode =
  | 'WORKER_EXIT'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'DISPOSED'
  | 'INVALID_REQUEST'
  | 'SEARCH_FAILED';

export type SearchClientResult =
  | { ok: true; data: KnowledgeSearchResult }
  | { ok: false; code: SearchClientErrorCode };

/** Minimal surface of a Node `Worker` (or an EventEmitter fake) used here. */
export interface SearchWorkerHandle {
  postMessage(message: unknown): void;
  /** Node returns a Promise; fakes may return anything. */
  terminate(): unknown;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface SearchRequestInput {
  roots: readonly KnowledgeRoot[];
  query: string;
  limit?: number;
  userDataPath: string;
}

export interface SearchCallOptions {
  /** Caller-chosen id, unique among in-flight requests; auto-generated when omitted. */
  id?: string;
  onProgress?: (progress: KnowledgeProgress) => void;
  /** Overrides the client default for this request (ms). */
  timeoutMs?: number;
}

export interface SearchClientOptions {
  createWorker: () => SearchWorkerHandle;
  /** Per-request default timeout in ms; default 60_000. */
  timeoutMs?: number;
}

export interface SearchClient {
  search(input: SearchRequestInput, options?: SearchCallOptions): Promise<SearchClientResult>;
  /** Cancel the running or a queued request. Returns false when the id is unknown. */
  cancel(id: string): boolean;
  /** Terminate the worker and fail everything that is still pending. Idempotent. */
  dispose(): void;
}

interface Pending {
  id: string;
  input: SearchRequestInput;
  onProgress?: (progress: KnowledgeProgress) => void;
  timeoutMs: number;
  resolve: (result: SearchClientResult) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function validTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function validInput(input: unknown): input is SearchRequestInput {
  if (!isRecord(input)) return false;
  if (typeof input.query !== 'string') return false;
  if (typeof input.userDataPath !== 'string' || !input.userDataPath.trim()) return false;
  // userDataPath is used for the cache folder directly; only local absolute paths.
  if (!localPath(input.userDataPath)) return false;
  if (!Array.isArray(input.roots)) return false;
  if (
    !input.roots.every(
      (root) =>
        isRecord(root) &&
        typeof root.pe_id === 'string' &&
        root.pe_id.length > 0 &&
        typeof root.dir === 'string' &&
        root.dir.length > 0 &&
        localPath(root.dir)
    )
  ) {
    return false;
  }
  if (
    input.limit !== undefined &&
    (typeof input.limit !== 'number' || !Number.isFinite(input.limit) || input.limit < 0)
  ) {
    return false;
  }
  return true;
}

function validResult(value: unknown): value is KnowledgeSearchResult {
  return isRecord(value) && Array.isArray(value.hits);
}

export function createSearchClient(options: SearchClientOptions): SearchClient {
  if (!options || typeof options.createWorker !== 'function') {
    throw new TypeError('createWorker is required');
  }
  const createWorker = options.createWorker;
  if (options.timeoutMs !== undefined && !validTimeout(options.timeoutMs)) {
    throw new RangeError('timeoutMs must be a positive finite number');
  }
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;

  let disposed = false;
  let worker: SearchWorkerHandle | null = null;
  let active: { pending: Pending; timer: ReturnType<typeof setTimeout> } | null = null;
  const queue: Pending[] = [];
  let seq = 0;

  function isInFlight(id: string): boolean {
    return (active?.pending.id === id) || queue.some((item) => item.id === id);
  }

  /** Terminate the current worker on purpose; its later exit/error events are ignored. */
  function stopWorker(): void {
    const current = worker;
    worker = null;
    if (!current) return;
    try {
      const result = current.terminate();
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch((): undefined => undefined);
      }
    } catch {
      /* A failing terminate must not break the client. */
    }
  }

  function settleActive(pending: Pending, result: SearchClientResult): void {
    if (active && active.pending === pending) {
      clearTimeout(active.timer);
      active = null;
    }
    pending.resolve(result);
  }

  /**
   * The worker exited or errored while it was the live one: fail everything in flight.
   * On `error` / `messageerror` the thread may still be alive, so terminate it first.
   */
  function handleWorkerDown(terminateFirst: boolean): void {
    if (terminateFirst) stopWorker();
    else worker = null;
    const running = active;
    active = null;
    if (running) {
      clearTimeout(running.timer);
      running.pending.resolve({ ok: false, code: 'WORKER_EXIT' });
    }
    for (const pending of queue.splice(0)) {
      pending.resolve({ ok: false, code: 'WORKER_EXIT' });
    }
  }

  function handleMessage(raw: unknown): void {
    if (!isRecord(raw) || typeof raw.id !== 'string') return;
    const message = raw as { id: string; type?: unknown; progress?: unknown; result?: unknown; code?: unknown };
    if (!active || active.pending.id !== message.id) return;
    const pending = active.pending;
    if (message.type === 'progress') {
      const progress = message.progress;
      if (isRecord(progress) && pending.onProgress) {
        try {
          pending.onProgress({ done: Number(progress.done) || 0, total: Number(progress.total) || 0 });
        } catch {
          /* A throwing progress listener must not break the request. */
        }
      }
      return;
    }
    if (message.type === 'result') {
      const result = message.result;
      if (validResult(result)) settleActive(pending, { ok: true, data: result });
      else settleActive(pending, { ok: false, code: 'SEARCH_FAILED' });
      pump();
      return;
    }
    if (message.type === 'error') {
      settleActive(pending, {
        ok: false,
        code: message.code === 'INVALID_REQUEST' ? 'INVALID_REQUEST' : 'SEARCH_FAILED',
      });
      pump();
    }
  }

  /** Create the worker for the next request; returns null when the factory throws. */
  function ensureWorker(): SearchWorkerHandle | null {
    if (worker) return worker;
    let created: SearchWorkerHandle;
    try {
      created = createWorker();
    } catch {
      return null;
    }
    worker = created;
    const live = (): boolean => worker === created;
    created.on('message', (message: unknown) => {
      if (live()) handleMessage(message);
    });
    created.on('exit', () => {
      if (live()) handleWorkerDown(false);
    });
    created.on('error', () => {
      if (live()) handleWorkerDown(true);
    });
    created.on('messageerror', () => {
      if (live()) handleWorkerDown(true);
    });
    return created;
  }

  function onTimeout(pending: Pending): void {
    if (!active || active.pending !== pending) return;
    clearTimeout(active.timer);
    active = null;
    stopWorker();
    pending.resolve({ ok: false, code: 'TIMEOUT' });
    pump();
  }

  function pump(): void {
    if (disposed || active) return;
    const next = queue.shift();
    if (!next) return;
    const target = ensureWorker();
    if (!target) {
      // The factory is failing: fail this request and everything queued behind it
      // in one go instead of retrying the factory once per queued request.
      next.resolve({ ok: false, code: 'WORKER_EXIT' });
      for (const pending of queue.splice(0)) {
        pending.resolve({ ok: false, code: 'WORKER_EXIT' });
      }
      return;
    }
    active = { pending: next, timer: setTimeout(() => onTimeout(next), next.timeoutMs) };
    const request: SearchWorkerRequest = {
      id: next.id,
      roots: next.input.roots.map((root) => ({ pe_id: root.pe_id, dir: root.dir })),
      query: next.input.query,
      limit: next.input.limit,
      userDataPath: next.input.userDataPath,
    };
    try {
      target.postMessage(request);
    } catch {
      // The worker refused the message: treat it as a dead worker for this request.
      if (active && active.pending === next) {
        clearTimeout(active.timer);
        active = null;
      }
      stopWorker();
      next.resolve({ ok: false, code: 'WORKER_EXIT' });
      pump();
    }
  }

  function search(input: SearchRequestInput, callOptions?: SearchCallOptions): Promise<SearchClientResult> {
    if (disposed) return Promise.resolve({ ok: false, code: 'DISPOSED' });
    const requestedId = callOptions?.id;
    if (!validInput(input)) return Promise.resolve({ ok: false, code: 'INVALID_REQUEST' });
    if (requestedId !== undefined && (typeof requestedId !== 'string' || requestedId.length === 0)) {
      return Promise.resolve({ ok: false, code: 'INVALID_REQUEST' });
    }
    const requestedTimeout = callOptions?.timeoutMs;
    if (requestedTimeout !== undefined && !validTimeout(requestedTimeout)) {
      return Promise.resolve({ ok: false, code: 'INVALID_REQUEST' });
    }
    let id = requestedId;
    if (id === undefined) {
      do {
        id = `search-${++seq}`;
      } while (isInFlight(id));
    } else if (isInFlight(id)) {
      return Promise.resolve({ ok: false, code: 'INVALID_REQUEST' });
    }
    const timeoutMs = requestedTimeout !== undefined ? requestedTimeout : defaultTimeoutMs;
    // Snapshot the input so later caller mutations cannot affect a queued request.
    const snapshot: SearchRequestInput = {
      roots: input.roots.map((root) => ({ pe_id: root.pe_id, dir: root.dir })),
      query: input.query,
      limit: input.limit,
      userDataPath: input.userDataPath,
    };
    const pending: Pending = {
      id,
      input: snapshot,
      onProgress: callOptions?.onProgress,
      timeoutMs,
      resolve: () => undefined,
    };
    const promise = new Promise<SearchClientResult>((resolve) => {
      pending.resolve = resolve;
    });
    queue.push(pending);
    pump();
    return promise;
  }

  function cancel(id: string): boolean {
    if (disposed || typeof id !== 'string' || !id) return false;
    if (active && active.pending.id === id) {
      const pending = active.pending;
      clearTimeout(active.timer);
      active = null;
      stopWorker();
      pending.resolve({ ok: false, code: 'CANCELLED' });
      pump();
      return true;
    }
    const index = queue.findIndex((item) => item.id === id);
    if (index < 0) return false;
    const [pending] = queue.splice(index, 1);
    pending.resolve({ ok: false, code: 'CANCELLED' });
    return true;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    stopWorker();
    const running = active;
    active = null;
    if (running) {
      clearTimeout(running.timer);
      running.pending.resolve({ ok: false, code: 'DISPOSED' });
    }
    for (const pending of queue.splice(0)) {
      pending.resolve({ ok: false, code: 'DISPOSED' });
    }
  }

  return { search, cancel, dispose };
}
