// S153 — pretend local CLI usage for the browser preview (?localDemo=1 / ?localDemo=scanning).
import type { LocalUsageData, LocalUsagePartner, LocalUsageRow } from '../../../shared/usageLocal/types';

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function sampleLocalUsage(now: Date, scanning = false): LocalUsageData {
  const day = (offset: number) => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset));
  const row = (
    partner: LocalUsagePartner,
    offset: number,
    model: string,
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite = 0,
    requests = 1,
  ): LocalUsageRow => ({ partner, day: day(offset), model, input, output, cacheRead, cacheWrite, requests });

  const rows: LocalUsageRow[] = [
    row('claude', 0, 'claude-opus-5-5', 9_400_000, 410_000, 7_800_000, 900_000, 42),
    row('claude', 1, 'claude-opus-5-5', 6_100_000, 280_000, 5_200_000, 600_000, 31),
    row('claude', 2, 'claude-sonnet-5-5', 2_200_000, 140_000, 1_500_000, 200_000, 12),
    row('codex', 0, 'gpt-6.3-astra', 12_500_000, 720_000, 10_100_000, 0, 55),
    row('codex', 1, 'gpt-6.3-astra', 7_300_000, 440_000, 5_900_000, 0, 28),
    row('codex', 3, 'gpt-5.1-codex', 3_100_000, 190_000, 2_400_000, 0, 14),
    row('gemini', 0, 'gemini-2.5-pro', 5_200_000, 230_000, 4_100_000, 0, 19),
    row('gemini', 2, 'gemini-3-pro', 2_800_000, 110_000, 1_900_000, 0, 9),
    row('deepseek', 0, 'deepseek-flash', 18_000_000, 950_000, 16_400_000, 0, 130),
    row('deepseek', 1, 'deepseek-v4-pro', 8_600_000, 420_000, 7_500_000, 0, 61),
    // A partner id the app does not know -> the 其他 bucket.
    row('agy' as LocalUsagePartner, 3, 'gemini-3-pro', 900_000, 40_000, 600_000, 0, 3),
  ];

  return {
    scanning,
    partial: scanning,
    updatedAt: now.getTime(),
    rows,
    totals: {
      input: rows.reduce((s, r) => s + r.input, 0),
      output: rows.reduce((s, r) => s + r.output, 0),
      cacheRead: rows.reduce((s, r) => s + r.cacheRead, 0),
      cacheWrite: rows.reduce((s, r) => s + r.cacheWrite, 0),
      requests: rows.reduce((s, r) => s + r.requests, 0),
    },
    skipped: { tooLarge: 0, unreadable: 0, pending: scanning ? 6 : 0 },
  };
}
