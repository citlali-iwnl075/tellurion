import createSearchWorker from './searchWorker?nodeWorker';
import type { SearchWorkerHandle } from './searchClient';

/**
 * Real worker-thread factory for the knowledge search (electron-vite `?nodeWorker`).
 *
 * Kept in its own module so `knowledgeIpc.ts` can load it lazily: vitest never
 * resolves the `?nodeWorker` query because tests inject a fake `createWorker`.
 */
export function createKnowledgeSearchWorker(): SearchWorkerHandle {
  return createSearchWorker({}) as unknown as SearchWorkerHandle;
}
