import { parentPort } from 'node:worker_threads';
import type {
  KnowledgeProgress,
  KnowledgeRoot,
  KnowledgeSearchResult,
} from '../../shared/knowledge/types';
import { createKnowledgeIndex } from './index';
import { localPath } from './paths';

/**
 * Worker-thread entry for knowledge search.
 *
 * Protocol (plain objects, structured-clone safe):
 *   in : { id, roots, query, limit?, userDataPath }
 *   out: { id, type: 'progress', progress: { done, total } }
 *        { id, type: 'result', result: KnowledgeSearchResult }
 *        { id, type: 'error', code: 'INVALID_REQUEST' | 'SEARCH_FAILED' }
 *
 * The request carries everything the search needs so the worker keeps no
 * state between requests. `parentPort` is only wired when this module is
 * actually loaded as a worker thread; importing it from the main process
 * (for the types, or for tests) is a no-op.
 *
 * Bundling note (not wired yet): electron-vite exposes the worker entry via
 *   import createSearchWorker from './searchWorker?nodeWorker';
 *   const worker = createSearchWorker({ workerData: ... });
 * or `import workerPath from './searchWorker?modulePath'` + `new Worker(workerPath)`.
 */

export interface SearchWorkerRequest {
  id: string;
  roots: KnowledgeRoot[];
  query: string;
  limit?: number;
  userDataPath: string;
}

export type SearchWorkerErrorCode = 'INVALID_REQUEST' | 'SEARCH_FAILED';

export type SearchWorkerMessage =
  | { id: string; type: 'progress'; progress: KnowledgeProgress }
  | { id: string; type: 'result'; result: KnowledgeSearchResult }
  | { id: string; type: 'error'; code: SearchWorkerErrorCode };

export type SearchWorkerPost = (message: SearchWorkerMessage) => void;

export interface SearchWorkerPort {
  on(event: 'message', listener: (value: unknown) => void): unknown;
  postMessage(message: unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function validRoot(value: unknown): value is KnowledgeRoot {
  return (
    isRecord(value) &&
    typeof value.pe_id === 'string' &&
    value.pe_id.length > 0 &&
    typeof value.dir === 'string' &&
    value.dir.length > 0 &&
    localPath(value.dir)
  );
}

/** Strictly validate the request; an invalid one gets an INVALID_REQUEST reply. */
export function parseSearchWorkerRequest(
  raw: unknown
): { ok: true; value: SearchWorkerRequest } | { ok: false; id: string } {
  const id = isRecord(raw) && typeof raw.id === 'string' ? raw.id : '';
  if (
    !isRecord(raw) ||
    typeof raw.id !== 'string' ||
    raw.id.length === 0 ||
    typeof raw.query !== 'string' ||
    typeof raw.userDataPath !== 'string' ||
    raw.userDataPath.trim().length === 0 ||
    !localPath(raw.userDataPath) ||
    !Array.isArray(raw.roots) ||
    !raw.roots.every(validRoot) ||
    (raw.limit !== undefined &&
      (typeof raw.limit !== 'number' || !Number.isFinite(raw.limit) || raw.limit < 0))
  ) {
    return { ok: false, id };
  }
  return {
    ok: true,
    value: {
      id: raw.id,
      roots: raw.roots.map((root) => ({ ...root })),
      query: raw.query,
      limit: raw.limit as number | undefined,
      userDataPath: raw.userDataPath,
    },
  };
}

/**
 * Run one search request and post progress / result / error through `post`.
 * Never rejects: any failure (bad request, unreadable root, ...) becomes an
 * error message so the client always settles.
 */
export async function runSearchRequest(raw: unknown, post: SearchWorkerPost): Promise<void> {
  // A broken port must never turn into an unhandled rejection inside the worker.
  const safePost: SearchWorkerPost = (message) => {
    try {
      post(message);
    } catch {
      /* port closed or message not cloneable: drop it */
    }
  };
  const parsed = parseSearchWorkerRequest(raw);
  if (!parsed.ok) {
    safePost({ id: parsed.id, type: 'error', code: 'INVALID_REQUEST' });
    return;
  }
  const request = parsed.value;
  try {
    const index = createKnowledgeIndex({ userDataPath: request.userDataPath });
    const result = await index.search(request.roots, request.query, request.limit, (progress) => {
      safePost({ id: request.id, type: 'progress', progress: { ...progress } });
    });
    safePost({ id: request.id, type: 'result', result });
  } catch {
    safePost({ id: request.id, type: 'error', code: 'SEARCH_FAILED' });
  }
}

/** Wire a worker port so every incoming message runs one search request. */
export function attachSearchWorker(port: SearchWorkerPort): void {
  port.on('message', (raw: unknown) => {
    void runSearchRequest(raw, (message) => {
      try {
        port.postMessage(message);
      } catch {
        /* port closed mid-request */
      }
    });
  });
}

if (parentPort) {
  attachSearchWorker(parentPort as unknown as SearchWorkerPort);
}
