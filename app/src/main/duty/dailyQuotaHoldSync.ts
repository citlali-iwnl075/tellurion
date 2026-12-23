/**
 * S402 step 2 (app half): push the daily-limit hold list to the service.
 *
 * Contract with the service:
 *   POST /v1/internal/partner-daily-holds
 *   body: { holds: [{ partnerId, until }] }   // `until` = UTC ms of the next local 00:00
 *
 * Every request carries the complete list; `{ holds: [] }` releases everybody.
 * Only partners whose status is `reached` are listed — `near`, `unknown` and `normal`
 * never are (see `dailyQuotaHolds` in shared/quota/dailyQuota.ts).
 *
 * When the list is sent:
 *   - when it changes (any store result: read / observe / setLimit),
 *   - when the service (re)connects (`connect(client)`),
 *   - when local midnight passes (yesterday's holds expire → empty list).
 * A failed send is NOT retried on a timer: it waits for the next store update, reconnect or
 * midnight. A 404 means the service does not have the endpoint yet, so it is swallowed
 * quietly (and remembered as delivered so a quiet 404 is not repeated on every update).
 *
 * The module is pure apart from the injected store/client/schedule so it can be tested
 * with a fake client (see tests/quota/dailyQuotaHoldSync.test.ts).
 */
import {
  dailyQuotaHolds,
  nextLocalMidnight,
  type DailyQuotaHold,
  type DailyQuotaResult,
  type DailyQuotaView,
} from '../../shared/quota/dailyQuota';
import type { DailyQuotaStore } from './dailyQuotaSettings';
import type { LocalClient } from '../../../../protocol/local.mjs';

export const PARTNER_DAILY_HOLDS_PATH = '/v1/internal/partner-daily-holds' as const;

/**
 * S402: protocol/local.d.mts now declares `POST /v1/internal/partner-daily-holds`, so the
 * service client is used with its real type — no loose cast. Tests pass a fake client cast
 * to this type.
 */
export type DailyQuotaHoldClient = Pick<LocalClient, 'request'>;

export interface DailyQuotaHoldSyncOptions {
  store: Pick<DailyQuotaStore, 'read' | 'subscribe'>;
  now?: () => number;
  /** One-shot timer for the next local midnight; defaults to an unref'd setTimeout. */
  schedule?: (fn: () => void, delayMs: number) => () => void;
}

export interface DailyQuotaHoldSync {
  /** Service became ready with `client`: send the full list (and refresh views first if needed). */
  connect(client: DailyQuotaHoldClient): void;
  /** Service stopped: forget what was delivered so the next `connect` sends everything again. */
  disconnect(): void;
  /** Stop listening to the store and cancel the midnight timer. */
  dispose(): void;
}

function defaultSchedule(fn: () => void, delayMs: number): () => void {
  const timer = setTimeout(fn, delayMs) as unknown as { unref?: () => void };
  if (typeof timer?.unref === 'function') timer.unref();
  return () => clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
}

function holdsKey(holds: readonly DailyQuotaHold[]): string {
  return JSON.stringify(holds);
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { status?: unknown }).status === 404
  );
}

export function createDailyQuotaHoldSync(options: DailyQuotaHoldSyncOptions): DailyQuotaHoldSync {
  const store = options.store;
  const now = options.now ?? (() => Date.now());
  const schedule = options.schedule ?? defaultSchedule;

  let views: Record<string, DailyQuotaView> | null = null;
  let client: DailyQuotaHoldClient | null = null;
  /** Key of the last list the current client accepted (or quietly 404'd). Null = not synced yet. */
  let deliveredKey: string | null = null;
  let running = false;
  let again = false;
  let alive = true;
  let cancelMidnight: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;

  function holdsNow(): DailyQuotaHold[] {
    return dailyQuotaHolds(views, now());
  }

  function armMidnight(): void {
    if (!alive) return;
    cancelMidnight?.();
    cancelMidnight = null;
    const t = now();
    const delay = Math.max(1000, nextLocalMidnight(t) - t);
    cancelMidnight = schedule(onMidnight, delay);
  }

  function readStore(): Promise<DailyQuotaResult> {
    return Promise.resolve()
      .then(() => store.read())
      .catch(() => ({ ok: false, code: 'STORAGE' }) as DailyQuotaResult);
  }

  function onMidnight(): void {
    cancelMidnight = null;
    if (!alive) return;
    armMidnight();
    // Yesterday's views drop out through the day check, so the list becomes empty.
    trigger();
    // Refresh from disk; the result arrives through subscribe → applyResult.
    void readStore();
  }

  function applyResult(result: DailyQuotaResult): void {
    if (!alive) return;
    if (result.ok) views = result.data.views;
    armMidnight();
    trigger();
  }

  async function sendOnce(): Promise<void> {
    const target = client;
    if (!target) return;
    const holds = holdsNow();
    const key = holdsKey(holds);
    if (key === deliveredKey) return;
    try {
      await target.request(PARTNER_DAILY_HOLDS_PATH, 'POST', { holds });
    } catch (err) {
      if (isNotFound(err) && client === target) {
        // Endpoint not deployed yet: stay quiet, and do not repeat the 404 on every update.
        deliveredKey = key;
      }
      // Any other failure: wait for the next update / reconnect / midnight.
      return;
    }
    if (client === target) deliveredKey = key;
  }

  function trigger(): void {
    if (!alive || !client) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    void (async () => {
      try {
        do {
          again = false;
          await sendOnce();
        } while (again && alive && client);
      } finally {
        running = false;
      }
    })();
  }

  function refresh(): void {
    // The result arrives through subscribe → applyResult (the store notifies on every read,
    // including error results). Calling applyResult here too would double-trigger a failed send.
    void readStore();
  }

  unsubscribe = store.subscribe((result) => applyResult(result));
  armMidnight();

  return {
    connect(next: DailyQuotaHoldClient) {
      if (!alive) return;
      client = next;
      deliveredKey = null;
      // Refresh views from disk; the read result arrives through subscribe → applyResult → send
      // (a local file read — the full list goes out right away, and only once).
      refresh();
    },
    disconnect() {
      client = null;
      deliveredKey = null;
    },
    dispose() {
      if (!alive) return;
      alive = false;
      client = null;
      deliveredKey = null;
      unsubscribe?.();
      unsubscribe = null;
      cancelMidnight?.();
      cancelMidnight = null;
    },
  };
}
