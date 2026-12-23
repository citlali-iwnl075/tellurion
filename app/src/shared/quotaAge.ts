// Time comes from the underlying observation, never the last successful poll.
export const QUOTA_STALE_AFTER_MS = 15 * 60_000;
export function quotaVisible(at: number, now: number): boolean {
  return Number.isSafeInteger(at) && at > 0 && at <= now + 60_000 && now - at < 60 * 60_000;
}
