/**
 * S402: renderer-side store/bridge for per-partner daily quota limits + today's used view.
 *
 * The main process owns the limits and the day start points (`main/duty/dailyQuotaSettings.ts`);
 * this module only caches the latest snapshot from `window.tellurion.dailyQuota` and pushes
 * the weekly quota readings of each service pulse to `observe`.
 */
import { useEffect, useSyncExternalStore } from 'react';
import {
  weeklyReadingsOf,
  type DailyQuotaBridge,
  type DailyQuotaResult,
  type DailyQuotaSnapshot,
  type WeeklyQuotaRow,
} from '../../../shared/quota/dailyQuota';

const EMPTY: DailyQuotaSnapshot = { limits: {}, starts: {}, views: {} };
/** Refresh cadence so stale numbers flip to 未知 / 00:00 rollover shows up without a new pulse. */
export const DAILY_QUOTA_REFRESH_MS = 60_000;

let override: DailyQuotaBridge | null | undefined;
let snapshot: DailyQuotaSnapshot = EMPTY;
let loading: Promise<void> | null = null;
let lastObservedKey = '';
let started = false;
const listeners = new Set<() => void>();

export function dailyQuotaBridge(): DailyQuotaBridge | undefined {
  if (override !== undefined) return override ?? undefined;
  return typeof window === 'undefined' ? undefined : window.tellurion?.dailyQuota;
}

/** Test seam: inject a fake bridge, or `null` to disable the bridge, `undefined` for `window.tellurion`. */
export function setDailyQuotaBridge(bridge: DailyQuotaBridge | null | undefined): void {
  override = bridge;
  snapshot = EMPTY;
  loading = null;
  lastObservedKey = '';
  started = false;
  listeners.forEach((listener) => listener());
}

function emit(next: DailyQuotaSnapshot): void {
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-read the snapshot from main (current time, staleness and day rollover are applied there). */
export async function refreshDailyQuota(): Promise<void> {
  const bridge = dailyQuotaBridge();
  if (!bridge) return;
  if (loading) return loading;
  loading = (async () => {
    try {
      const result = await bridge.read();
      if (result.ok) emit(result.data);
    } catch {
      // keep the last snapshot; main is the source of truth
    }
  })();
  try {
    await loading;
  } finally {
    loading = null;
  }
}

/** Report the weekly readings of a fresh pulse to main; identical readings are skipped. */
export async function syncDailyQuota(rows: readonly WeeklyQuotaRow[] | null | undefined): Promise<void> {
  const bridge = dailyQuotaBridge();
  if (!bridge) return;
  const readings = weeklyReadingsOf(rows ?? []);
  if (readings.length === 0) return;
  const key = JSON.stringify(readings);
  if (key === lastObservedKey) return;
  try {
    const result = await bridge.observe(readings);
    if (result.ok) {
      lastObservedKey = key;
      emit(result.data);
    }
  } catch {
    // keep the last snapshot; the next pulse retries
  }
}

/** Save one partner's daily limit (`null` = off). */
export async function setDailyLimit(partnerId: string, limit: number | null): Promise<DailyQuotaResult> {
  const bridge = dailyQuotaBridge();
  if (!bridge) return { ok: false, code: 'FORBIDDEN' };
  try {
    const result = await bridge.setLimit(partnerId, limit);
    if (result.ok) emit(result.data);
    return result;
  } catch {
    return { ok: false, code: 'STORAGE' };
  }
}

export function useDailyQuota(): DailyQuotaSnapshot {
  const snap = useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
  useEffect(() => {
    void refreshDailyQuota();
  }, []);
  return snap;
}

/**
 * Called once from the renderer entry (`main.tsx`). Subscribes to the service pulse so every
 * weekly quota reading is reported to main, refreshes periodically, and is a no-op in a
 * plain browser (no `window.tellurion`).
 */
export function startDailyQuota(): void {
  if (started) return;
  if (!dailyQuotaBridge()) return;
  started = true;
  const tellurion = typeof window === 'undefined' ? undefined : window.tellurion;
  if (tellurion?.onPulse) {
    tellurion.onPulse((pulse) => {
      void syncDailyQuota(pulse?.quota ?? []);
    });
  }
  if (tellurion?.pulse) {
    void tellurion
      .pulse()
      .then((pulse) => {
        if (pulse) return syncDailyQuota(pulse.quota ?? []);
      })
      .catch(() => {
        // ignore: next pulse will retry
      });
  }
  void refreshDailyQuota();
  if (typeof setInterval === 'function') {
    const timer = setInterval(() => {
      void refreshDailyQuota();
    }, DAILY_QUOTA_REFRESH_MS);
    // Node (Electron main-like environments / tests): do not hold the process open for the timer.
    (timer as unknown as { unref?: () => void }).unref?.();
  }
}
