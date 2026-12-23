// @vitest-environment node
// S153 — local CLI usage rows -> Token page UsageRecord[] (priced with the same table).
import { describe, expect, it } from 'vitest';
import { localPartnerId, localUsageRecords, otherPartner, OTHER_PARTNER_ID } from '@/lib/localUsageMerge';
import { PARTNERS } from '@/mock/data';
import { apiCost } from '@/lib/prices';
import { offPeakAt } from '@/lib/usageRows';
import { tokensOf, type FxTable } from '@/lib/usage';
import type { LocalUsageData, LocalUsagePartner, LocalUsageRow } from '../src/shared/usageLocal/types';

// All 1:1 so the expected USD amounts are read straight from the USD price rows.
const fx: FxTable = { TWD: 1, CNY: 1, USD: 1, JPY: 1 };

const row = (
  partner: LocalUsagePartner,
  day: string,
  model: string,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
  requests = 1,
): LocalUsageRow => ({ partner, day, model, input, output, cacheRead, cacheWrite, requests });

const dataOf = (rows: LocalUsageRow[]): LocalUsageData => ({
  scanning: false,
  partial: false,
  updatedAt: 1_000,
  rows,
  totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 },
  skipped: { tooLarge: 0, unreadable: 0, pending: 0 },
});

describe('localUsageRecords', () => {
  it('maps the four local partners to their ids and prices them with the same table', () => {
    const data = dataOf([
      // claude-opus-5-5: miss $4 / hit $0.2 / output $20 per 1M.
      // 1M input = 300K uncached + 100K cacheWrite + 600K cacheRead.
      row('claude', '2026-12-10', 'claude-opus-5-5', 1_000_000, 200_000, 600_000, 100_000, 4),
      // gpt-6-luna: miss $0.1 / hit $0.01 / output $0.5.
      row('codex', '2026-12-10', 'gpt-6-luna', 2_000_000, 1_000_000, 0, 0, 2),
      // gemini-4-neon: miss $3 / hit $0.15 / output $15.
      row('gemini', '2026-12-11', 'gemini-4-neon', 500_000, 100_000, 300_000, 0, 3),
      // deepseek-flash off-peak (the ledger has day totals only; the first CNY row applies):
      // miss ¥1 / hit ¥0.02 / output ¥4 per 1M (fx is 1:1 in this test).
      row('deepseek', '2026-12-11', 'deepseek-flash', 4_000_000, 500_000, 3_500_000, 0, 12),
    ]);
    const out = localUsageRecords(data, PARTNERS, fx);
    expect(out.hasOther).toBe(false);
    expect(out.records.map((r) => [r.partnerId, r.day, r.input, r.cacheRead, r.output])).toEqual([
      ['claude', '2026-12-10', 400_000, 600_000, 200_000],
      ['codex', '2026-12-10', 2_000_000, 0, 1_000_000],
      ['gemini', '2026-12-11', 200_000, 300_000, 100_000],
      ['deepseek', '2026-12-11', 500_000, 3_500_000, 500_000],
    ]);
    // cacheWrite stays inside the uncached input: tokens = row.input + row.output.
    expect(out.records.map(tokensOf)).toEqual([1_200_000, 3_000_000, 600_000, 4_500_000]);
    expect(out.records.every((r) => r.projectId === null)).toBe(true);

    const value = (r: (typeof out.records)[number]) => r.valueUsd;
    // 0.4M * 4 + 0.6M * 0.2 + 0.2M * 20 = 1.72 USD per 1M-ish: (1.6 + 0.12 + 4) = 5.72
    expect(value(out.records[0]!)).toBeCloseTo(5.72, 10);
    expect(value(out.records[1]!)).toBeCloseTo(0.7, 10);
    expect(value(out.records[2]!)).toBeCloseTo(2.145, 10);
    // (0.5M * 1 + 3.5M * 0.02 + 0.5M * 4) = 0.5 + 0.07 + 2.0 = 2.57
    expect(value(out.records[3]!)).toBeCloseTo(2.57, 10);
    // Same call the service rows use (off-peak fallback for DeepSeek rows without a window).
    const probe = apiCost({
      provider: 'deepseek',
      model: 'deepseek-flash',
      input: 500_000,
      cacheRead: 3_500_000,
      output: 500_000,
      at: offPeakAt('2026-12-11'),
      currency: 'USD',
      fx,
    });
    expect(value(out.records[3]!)).toBeCloseTo(probe!.amount, 12);

    expect(out.unpricedRows).toEqual([]);
    expect(out.estimatedRows).toEqual([{ day: '2026-12-11', partnerId: 'deepseek' }]);
  });

  it('keeps tokens but no value for models missing from the price table', () => {
    const out = localUsageRecords(
      dataOf([
        row('claude', '2026-12-10', 'claude-sonnet-4-5-20250929', 1_000, 200, 500, 0, 1),
        row('gemini', '2026-12-10', 'unknown', 300, 50, 0, 0, 1),
        row('codex', '2026-12-10', 'gpt-6.3-astra', 100_000, 10_000, 0, 0, 1),
      ]),
      PARTNERS,
      fx,
    );
    expect(out.records).toHaveLength(3);
    expect(out.records[0]!.valueUsd).toBe(0);
    expect(tokensOf(out.records[0]!)).toBe(1_200);
    expect(out.records[1]!.valueUsd).toBe(0);
    expect(tokensOf(out.records[1]!)).toBe(350);
    // gpt-6.3-astra: miss $8 / output $40. 0.1M * 8 + 0.01M * 40 = 1.2
    expect(out.records[2]!.valueUsd).toBeCloseTo(0.1 * 8 + 0.01 * 40, 10);
    expect(out.unpricedRows).toEqual([
      { day: '2026-12-10', partnerId: 'claude' },
      { day: '2026-12-10', partnerId: 'gemini' },
    ]);
    expect(out.estimatedRows).toEqual([]);
  });

  it('buckets partner ids the app does not know into other and leaves them unpriced', () => {
    const known = new Set(PARTNERS.map((p) => p.id));
    expect(localPartnerId('claude', known)).toBe('claude');
    expect(localPartnerId('gemini', known)).toBe('gemini');
    expect(localPartnerId('agy', known)).toBe(OTHER_PARTNER_ID);

    const out = localUsageRecords(
      dataOf([row('agy' as LocalUsagePartner, '2026-12-10', 'claude-opus-5-5', 1_000, 100, 0, 0, 1)]),
      PARTNERS,
      fx,
    );
    expect(out.hasOther).toBe(true);
    expect(out.records).toEqual([
      { day: '2026-12-10', partnerId: OTHER_PARTNER_ID, projectId: null, input: 1_000, output: 100, cacheRead: 0, valueUsd: 0 },
    ]);
    expect(out.unpricedRows).toEqual([{ day: '2026-12-10', partnerId: OTHER_PARTNER_ID }]);

    // Without the partner in the list even a known name goes to other (and is unpriced).
    const onlyCodex = localUsageRecords(dataOf([row('claude', '2026-12-10', 'claude-opus-5-5', 1_000, 100)]), [PARTNERS[1]!], fx);
    expect(onlyCodex.hasOther).toBe(true);
    expect(onlyCodex.records[0]!.partnerId).toBe(OTHER_PARTNER_ID);
    expect(onlyCodex.records[0]!.valueUsd).toBe(0);

    const other = otherPartner('其他');
    expect(other.id).toBe(OTHER_PARTNER_ID);
    expect(other.nickname).toBe('其他');
    expect(other.connection).toBe('api');
    expect(other.provider).toBe('custom');
    expect(other.product).toBe('');
  });

  it('skips zero-token rows and returns an empty merge for missing data', () => {
    expect(localUsageRecords(null, PARTNERS, fx)).toEqual({ records: [], unpricedRows: [], estimatedRows: [], hasOther: false });
    const out = localUsageRecords(
      dataOf([
        row('claude', '2026-12-10', 'claude-opus-5-5', 0, 0, 0, 0, 0),
        row('claude', '2026-12-10', 'claude-opus-5-5', 0, 1_000, 0, 0, 1),
      ]),
      PARTNERS,
      fx,
    );
    expect(out.records).toHaveLength(1);
    expect(out.records[0]!).toMatchObject({ input: 0, output: 1_000, cacheRead: 0 });
    expect(out.records[0]!.valueUsd).toBeCloseTo(0.02, 10);
  });
});
