import { describe, expect, it } from 'vitest';
import {
  convert,
  cycleOf,
  validDay,
  dailyTotals,
  daysOfMonth,
  formatTokens,
  projectTotals,
  summarize,
  type FxTable,
  type Subscription,
  type UsageRecord,
} from '@/lib/usage';
import { heatLevel } from '@/screens/usage/CalendarTab';
import { defaultCurrency } from '@/screens/UsageScreen';
import { sampleUsage } from '@/mock/usage';

const FX: FxTable = { USD: 1, TWD: 32, CNY: 7.2, JPY: 150 };

function rec(partnerId: string, valueUsd: number, extra: Partial<UsageRecord> = {}): UsageRecord {
  return { day: '2026-12-10', partnerId, projectId: 'p', input: 100, output: 50, cacheRead: 300, valueUsd, ...extra };
}

describe('S460 paid months count from the subscription day', () => {
  it('starts on that day, renews a month later and steps back by whole paid months', () => {
    expect(cycleOf('2026-12-18', '2026-12-22')).toEqual({ from: '2026-12-18', to: '2027-01-17' });
    expect(cycleOf('2026-10-25', '2026-12-22')).toEqual({ from: '2026-11-25', to: '2026-12-24' });
    expect(cycleOf('2026-10-25', '2026-12-22', 1)).toEqual({ from: '2026-10-25', to: '2026-11-24' });
    expect(cycleOf('2026-10-25', '2026-12-22', 2)).toBeNull();
    expect(cycleOf('2026-12-18', '2027-01-18')).toEqual({ from: '2027-01-18', to: '2027-02-17' });
  });

  it('uses the last day of short months for the 31st, without gaps', () => {
    expect(cycleOf('2027-01-31', '2027-02-27')).toEqual({ from: '2027-01-31', to: '2027-02-27' });
    expect(cycleOf('2027-01-31', '2027-02-28')).toEqual({ from: '2027-02-28', to: '2027-03-30' });
    expect(cycleOf('2027-01-31', '2027-03-31')).toEqual({ from: '2027-03-31', to: '2027-04-29' });
    expect([validDay('2027-02-30'), validDay('2027-02-28'), validDay('')]).toEqual([false, true, false]);
  });

  it('counts each partner over its own paid month; the page total keeps the calendar month', () => {
    const subs: Subscription[] = [
      { partnerId: 'a', plan: 'A', paid: { amount: 20, currency: 'USD' }, since: '2026-12-18' },
      { partnerId: 'b', plan: 'B', paid: { amount: 10, currency: 'USD' }, since: '2026-10-25' },
    ];
    const all = [
      rec('a', 90, { day: '2026-12-17' }), rec('a', 40, { day: '2026-12-18' }),
      rec('b', 5, { day: '2026-11-24' }), rec('b', 15, { day: '2026-11-25' }), rec('b', 5),
    ];
    const month = (m: string) => all.filter((r) => r.day.startsWith(m));
    const dec = summarize(month('2026-12'), subs, ['a', 'b'], new Set(), 'USD', FX, { records: all, today: '2026-12-22', back: 0 });
    expect(dec.partners.map((p) => p.ratio)).toEqual([2, 2]);
    expect(dec.tokens).toBe(450 * 3);
    const nov = summarize(month('2026-11'), subs, ['a', 'b'], new Set(), 'USD', FX, { records: all, today: '2026-12-22', back: 1 });
    expect(nov.partners[0]).toMatchObject({ cycle: null, tier: 'unset', ratio: null });
    expect(nov.partners[1]!.value).toBe(5);
    expect(nov.subscriptionPaid).toBe(10);
  });
});

describe('summarize', () => {
  const subs: Subscription[] = [
    { partnerId: 'a', plan: 'A', paid: { amount: 100, currency: 'USD' } },
    { partnerId: 'b', plan: 'B', paid: { amount: 10, currency: 'USD' } },
    { partnerId: 'g', plan: 'G', paid: { amount: 0, currency: 'USD' }, shared: true },
  ];

  it('uses summed value ÷ summed fees, not the average of each ratio', () => {
    // a: 200 / 100 = 2×, b: 100 / 10 = 10×. Average would be 6×; the right answer is 300 / 110.
    const s = summarize([rec('a', 200), rec('b', 100)], subs, ['a', 'b'], new Set(), 'USD', FX);
    expect(s.ratio).toBeCloseTo(300 / 110, 6);
    expect(s.partners.find((p) => p.partnerId === 'a')!.ratio).toBeCloseTo(2);
    expect(s.partners.find((p) => p.partnerId === 'b')!.ratio).toBeCloseTo(10);
  });

  it('keeps shared subscriptions and API spend out of the ratio', () => {
    const s = summarize([rec('a', 200), rec('g', 999), rec('d', 7)], subs, ['a', 'g', 'd'], new Set(['d']), 'USD', FX);
    expect(s.ratio).toBeCloseTo(2);
    expect(s.sharedValue).toBeCloseTo(999);
    expect(s.apiSpend).toBeCloseTo(7);
    expect(s.partners.find((p) => p.partnerId === 'g')!.tier).toBe('shared');
    expect(s.partners.find((p) => p.partnerId === 'd')!.tier).toBe('api');
  });

  it('converts fees and value into the display currency before dividing', () => {
    const twd: Subscription[] = [{ partnerId: 'a', plan: 'A', paid: { amount: 3200, currency: 'TWD' } }];
    const s = summarize([rec('a', 400)], twd, ['a'], new Set(), 'JPY', FX);
    expect(s.subscriptionPaid).toBeCloseTo(15000); // 3200 TWD = 100 USD = 15000 JPY
    expect(s.subscriptionValue).toBeCloseTo(60000);
    expect(s.ratio).toBeCloseTo(4);
  });

  it('has no ratio when nothing was paid', () => {
    const s = summarize([rec('d', 5)], subs, ['d'], new Set(['d']), 'USD', FX);
    expect(s.ratio).toBeNull();
  });

  it('tiers: ≥3× great, ≥1× paid off, below 1× below', () => {
    const s = summarize([rec('a', 300), rec('b', 5)], subs, ['a', 'b'], new Set(), 'USD', FX);
    expect(s.partners.find((p) => p.partnerId === 'a')!.tier).toBe('great');
    expect(s.partners.find((p) => p.partnerId === 'b')!.tier).toBe('below');
  });
});

describe('helpers', () => {
  it('converts through USD', () => {
    expect(convert(72, 'CNY', 'TWD', FX)).toBeCloseTo(320);
  });

  it('puts unmapped records last even when they are the biggest', () => {
    const rows = projectTotals([rec('a', 1, { projectId: null, input: 1e9 }), rec('a', 1, { projectId: 'x' })]);
    expect(rows.map((r) => r.projectId)).toEqual(['x', null]);
  });

  it('fills empty days with zeros', () => {
    const days = dailyTotals([rec('a', 1)], ['2026-12-09', '2026-12-10']);
    expect(days[0]!.tokens).toBe(0);
    expect(days[1]!.tokens).toBe(450);
    expect(days[1]!.byPartner.a).toBe(450);
  });

  it('lists every day of a month', () => {
    expect(daysOfMonth(2026, 1)).toHaveLength(28);
    expect(daysOfMonth(2026, 11).at(-1)).toBe('2026-12-31');
  });

  it('formats token counts', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(68_400_000)).toBe('68.4M');
    expect(formatTokens(1_250_000_000)).toBe('1.3B');
  });

  it('heat levels', () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(1, 100)).toBe(1);
    expect(heatLevel(100, 100)).toBe(4);
  });

  it('picks the default currency from the region, not the UI language', () => {
    expect(defaultCurrency('zh-TW')).toBe('TWD');
    expect(defaultCurrency('zh-CN')).toBe('CNY');
    expect(defaultCurrency('ja-JP')).toBe('JPY');
    expect(defaultCurrency('en-US')).toBe('USD');
  });

  it('sample data is stable for the same day', () => {
    const today = new Date(2026, 11, 17);
    expect(sampleUsage(today)).toEqual(sampleUsage(today));
  });
});
