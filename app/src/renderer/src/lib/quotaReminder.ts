// S143 (F2): a soft quota reminder next to the team composer.
// When one of the partners a message is going to has used 90% or more of their 5-hour or 7-day
// window, show one quiet line — and still let the message go out. No number (pay as you go, or
// nothing observed yet) and a stale observation never produce a reminder.
import type { QuotaWindow } from '@/mock/data';

/** At or above this many percent used, remind. */
export const QUOTA_REMIND_AT = 90;

/** Only these windows have a percentage worth reminding about ('metered' is pay as you go). */
export type QuotaReminderKind = 'h5' | 'week';

export interface QuotaReminder {
  partnerId: string;
  name: string;
  kind: QuotaReminderKind;
  /** Rounded, clamped to 0..100. */
  usedPercent: number;
}

export interface QuotaReminderTarget {
  id: string;
  name: string;
  /** The partner's own window as the service last observed it; null/undefined when unknown. */
  quota?: QuotaWindow | null;
}

function reminderOf(partnerId: string, name: string, quota: QuotaWindow | null | undefined): QuotaReminder | null {
  if (!quota) return null;
  if (quota.kind !== 'h5' && quota.kind !== 'week') return null;
  if (quota.usedPercent === null || typeof quota.usedPercent !== 'number' || !Number.isFinite(quota.usedPercent)) return null;
  // A number the service saw a while ago is not trustworthy enough to nudge on.
  if (quota.staleMinutes !== undefined && quota.staleMinutes > 0) return null;
  const usedPercent = Math.round(Math.min(100, Math.max(0, quota.usedPercent)));
  if (usedPercent < QUOTA_REMIND_AT) return null;
  return { partnerId, name, kind: quota.kind, usedPercent };
}

/**
 * The first recipient (in send order) whose 5-hour or 7-day window is at 90% or more; null when
 * nobody is, or when the data is missing or stale. Never blocks anything — the caller only shows it.
 */
export function quotaReminderFor(targets: ReadonlyArray<QuotaReminderTarget>): QuotaReminder | null {
  for (const target of targets) {
    const hit = reminderOf(target.id, target.name, target.quota);
    if (hit) return hit;
  }
  return null;
}
