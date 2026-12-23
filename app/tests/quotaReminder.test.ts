// S143 (F2): the soft quota reminder shown next to the composer. Pure decision: who goes over 90%
// in their 5-hour or 7-day window; no data / pay-as-you-go / stale observation → no reminder.
import { describe, expect, it } from 'vitest';
import type { QuotaWindow } from '@/mock/data';
import { QUOTA_REMIND_AT, quotaReminderFor, type QuotaReminderTarget } from '@/lib/quotaReminder';

const target = (id: string, name: string, quota?: QuotaWindow | null): QuotaReminderTarget => ({ id, name, quota });
const h5 = (usedPercent: number | null, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({ kind: 'h5', usedPercent, ...extra });
const week = (usedPercent: number | null, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({ kind: 'week', usedPercent, ...extra });

describe('quotaReminderFor (S143)', () => {
  it('reminds at 90% or more on either the 5-hour or the 7-day window', () => {
    expect(QUOTA_REMIND_AT).toBe(90);
    expect(quotaReminderFor([target('claude', '小克', h5(90))])).toEqual({
      partnerId: 'claude',
      name: '小克',
      kind: 'h5',
      usedPercent: 90,
    });
    expect(quotaReminderFor([target('codex', '龙娘', week(97))])).toEqual({
      partnerId: 'codex',
      name: '龙娘',
      kind: 'week',
      usedPercent: 97,
    });
    expect(quotaReminderFor([target('claude', '小克', h5(100))])?.usedPercent).toBe(100);
  });

  it('nothing below 90%', () => {
    expect(quotaReminderFor([target('claude', '小克', h5(89))])).toBeNull();
    expect(quotaReminderFor([target('codex', '龙娘', week(52))])).toBeNull();
  });

  it('rounds to whole percent and clamps to 0..100', () => {
    expect(quotaReminderFor([target('claude', '小克', h5(89.4))])).toBeNull();
    expect(quotaReminderFor([target('claude', '小克', h5(89.5))])?.usedPercent).toBe(90);
    expect(quotaReminderFor([target('claude', '小克', h5(140))])?.usedPercent).toBe(100);
    expect(quotaReminderFor([target('claude', '小克', h5(-5))])).toBeNull();
  });

  it('no data at all → no reminder (pay as you go, null, missing quota)', () => {
    expect(quotaReminderFor([])).toBeNull();
    expect(quotaReminderFor([target('deepseek', '小鲸鱼', { kind: 'metered', usedPercent: null })])).toBeNull();
    // A metered partner with a stray number is still not a window we remind about.
    expect(quotaReminderFor([target('deepseek', '小鲸鱼', { kind: 'metered', usedPercent: 99 })])).toBeNull();
    expect(quotaReminderFor([target('claude', '小克', h5(null))])).toBeNull();
    expect(quotaReminderFor([target('claude', '小克', undefined)])).toBeNull();
    expect(quotaReminderFor([target('claude', '小克', null)])).toBeNull();
    expect(quotaReminderFor([target('claude', '小克', h5(Number.NaN))])).toBeNull();
  });

  it('a stale observation → no reminder', () => {
    expect(quotaReminderFor([target('claude', '小克', h5(95, { staleMinutes: 16 }))])).toBeNull();
    expect(quotaReminderFor([target('codex', '龙娘', week(99, { staleMinutes: 1 }))])).toBeNull();
    // Zero or absent staleMinutes means fresh.
    expect(quotaReminderFor([target('claude', '小克', h5(95, { staleMinutes: 0 }))])?.usedPercent).toBe(95);
    expect(quotaReminderFor([target('claude', '小克', h5(95))])?.usedPercent).toBe(95);
  });

  it('picks the first recipient over the line, in send order, and skips the others', () => {
    const targets = [
      target('claude', '小克', h5(34)),
      target('codex', '龙娘', week(92)),
      target('gemini', '哈基米', week(95)),
      target('deepseek', '小鲸鱼', { kind: 'metered', usedPercent: null }),
    ];
    expect(quotaReminderFor(targets)?.partnerId).toBe('codex');
    expect(quotaReminderFor([targets[0]!, targets[3]!])).toBeNull();
  });
});
