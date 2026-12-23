// S349: one shared DeepSeek balance for every place that used to say 按量计费
// (team list quota panel, quota hover card, home quota card, pet).
// Read once when the first view mounts, then every 30 minutes while something is showing it.
// The settings page "查看余额" button feeds the same store, so a manual check updates everywhere.
import { useSyncExternalStore, useEffect } from 'react';
import { providerBridge, type DeepseekBalance } from './providers';

export const BALANCE_REFRESH_MS = 30 * 60_000;

export interface BalanceSnapshot {
  /** "¥409.57", or "¥409.57 · $1.20" when both currencies hold money. */
  text: string;
  checkedAt: number;
}

let snapshot: BalanceSnapshot | null = null;
let inFlight: Promise<void> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let users = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function symbol(currency: string): string {
  if (currency === 'CNY') return '¥';
  if (currency === 'USD') return '$';
  return `${currency} `;
}

/** Drops zero balances unless every balance is zero, so "¥409.57 · $0.00" reads "¥409.57". */
export function balanceText(data: DeepseekBalance): string | null {
  const rows = data.balances.filter((b) => typeof b.total === 'string' && b.total.trim() !== '');
  if (!rows.length) return null;
  const nonZero = rows.filter((b) => Number(b.total) !== 0);
  const shown = nonZero.length ? nonZero : rows.slice(0, 1);
  const text = shown.map((b) => symbol(b.currency) + b.total).join(' · ');
  return text.length <= 96 ? text : null;
}

/** Feed a successful balance result (also used by the settings page manual check). */
export function noteDeepseekBalance(data: DeepseekBalance, now = Date.now()) {
  const text = balanceText(data);
  if (!text) return;
  snapshot = { text, checkedAt: now };
  emit();
}

export async function refreshDeepseekBalance(): Promise<void> {
  if (inFlight) return inFlight;
  const bridge = providerBridge();
  if (!bridge?.deepseekBalance) return;
  inFlight = (async () => {
    try {
      const result = await bridge.deepseekBalance!();
      if (result.ok) noteDeepseekBalance(result.data);
      // NO_KEY / network errors keep the last good value; nothing to show the first time.
    } catch {
      /* keep the last good value */
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * The latest DeepSeek balance, or null when there is no key / no successful read yet.
 * Pass `enabled = false` when the view has no DeepSeek partner, so no request is made.
 */
export function useDeepseekBalance(enabled = true): BalanceSnapshot | null {
  const value = useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
  useEffect(() => {
    if (!enabled) return;
    users += 1;
    if (users === 1) {
      if (!snapshot || Date.now() - snapshot.checkedAt >= BALANCE_REFRESH_MS) void refreshDeepseekBalance();
      timer = setInterval(() => void refreshDeepseekBalance(), BALANCE_REFRESH_MS);
    }
    return () => {
      users -= 1;
      if (users === 0 && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, [enabled]);
  return enabled ? value : null;
}

/** Tests only. */
export function resetDeepseekBalance() {
  snapshot = null;
  inFlight = null;
  if (timer) clearInterval(timer);
  timer = null;
  users = 0;
  emit();
}
