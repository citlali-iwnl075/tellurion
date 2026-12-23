import type { RevisionQueue } from '../../shared/revisions/types';

/**
 * In-process per-key (per-file store folder) FIFO queue.
 *
 * Tasks submitted under the same key run strictly one after another, in
 * submission order; the next task only starts after the previous one settled,
 * whether it resolved or rejected. Tasks under different keys run
 * concurrently. A key is removed from the map as soon as its tail settles and
 * no newer task has taken its place, so the map stays bounded by the number
 * of files with work in flight.
 *
 * This is NOT a cross-process lock: it only serialises callers sharing this
 * queue instance (one revision store inside one Electron main process).
 */
export function createRevisionQueue(): RevisionQueue {
  const tails = new Map<string, Promise<void>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(task);
      // Swallow the outcome for the chain so one failure never blocks the next task.
      const tail = result.then(
        () => undefined,
        () => undefined
      );
      tails.set(key, tail);
      void tail.then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      return result;
    },
    size() {
      return tails.size;
    },
  };
}
