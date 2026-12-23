// S153 — merge the local CLI usage (useLocalUsage / main-process scanner) into the
// Token page's UsageRecord list, priced with the same data/prices table as the
// service's own usage.
//
// Local rows have no channel, so every record gets projectId null. A row whose log has a
// project name keeps it in projectName; the rest show as 未分项目 on the Projects tab. The local
// `partner` values (claude / codex / gemini / deepseek) are existing partner ids;
// anything else is bucketed into a synthetic 'other' partner.

import type { LocalUsageData } from '../../../shared/usageLocal/types';
import type { Partner } from '@/mock/data';
import { apiCost, apiRate } from './prices';
import type { FxTable, UsageRecord } from './usage';
import { offPeakAt } from './usageRows';

export const OTHER_PARTNER_ID = 'other';

/** Overview source switch: everything, Tellurion's own runs only, or local CLI records only. */
export type UsageSource = 'all' | 'app' | 'cli';

export interface LocalUsageMerge {
  records: UsageRecord[];
  /** Local rows with tokens that could not be priced (model missing from the price table, unknown partner...). */
  unpricedRows: Array<{ day: string; partnerId: string }>;
  /** Local DeepSeek rows priced at the off-peak fallback (the ledger has no peak/off-peak window). */
  estimatedRows: Array<{ day: string; partnerId: string }>;
  /** True when at least one row's partner had no matching partner and went to 'other'. */
  hasOther: boolean;
}

/** Map a local row's partner to a partner id; unknown ones go to 'other'. */
export function localPartnerId(partner: string, knownIds: ReadonlySet<string>): string {
  return knownIds.has(partner) ? partner : OTHER_PARTNER_ID;
}

const EMPTY: LocalUsageMerge = { records: [], unpricedRows: [], estimatedRows: [], hasOther: false };

export function localUsageRecords(
  data: LocalUsageData | null,
  partners: Partner[],
  fx: FxTable,
): LocalUsageMerge {
  if (!data || data.rows.length === 0) return EMPTY;

  const byId = new Map(partners.map((p) => [p.id, p]));
  const records: UsageRecord[] = [];
  const unpricedRows: LocalUsageMerge['unpricedRows'] = [];
  const estimatedRows: LocalUsageMerge['estimatedRows'] = [];
  let hasOther = false;

  for (const row of data.rows) {
    const raw = String(row.partner);
    const match = byId.get(raw);
    const partnerId = match ? raw : OTHER_PARTNER_ID;
    if (!match) hasOther = true;

    const rawInput = Math.max(0, row.input);
    const output = Math.max(0, row.output);
    const cacheRead = Math.max(0, row.cacheRead);
    // row.input includes cacheRead + cacheWrite. Keep cacheWrite inside the uncached
    // input: the price table has no separate cache-write column, so it is charged at
    // the miss price, and tokens stay equal to row.input + row.output.
    const input = Math.max(0, rawInput - cacheRead);
    const tokens = input + cacheRead + output;
    if (tokens <= 0) continue;

    const provider = match ? match.provider : null;
    const model = row.model || null;
    let valueUsd = 0;
    let priced = false;
    if (provider !== null && model !== null) {
      const cost = apiCost({
        provider,
        model,
        input,
        cacheRead,
        output,
        at: offPeakAt(row.day),
        // The local ledger only keeps day totals, so DeepSeek rows have no window
        // and fall back to the off-peak price (same as window-less service rows).
        window: undefined,
        currency: 'USD',
        fx,
      });
      if (cost !== null) {
        valueUsd = cost.amount;
        priced = true;
      }
    }

    if (!priced) {
      unpricedRows.push({ day: row.day, partnerId });
    } else if (provider !== null && model !== null && apiRate(provider, model)?.peak_hours != null) {
      estimatedRows.push({ day: row.day, partnerId });
    }

    records.push({ day: row.day, partnerId, projectId: null, ...(row.project ? { projectName: row.project } : {}), input, output, cacheRead, valueUsd });
  }

  return { records, unpricedRows, estimatedRows, hasOther };
}

/** Synthetic partner used when local rows have a partner id the app does not know. */
export function otherPartner(name: string): Partner {
  return {
    id: OTHER_PARTNER_ID,
    nickname: name,
    product: '',
    provider: 'custom',
    connection: 'api',
    device: '',
    model: '',
    models: [],
    effort: 'low',
    efforts: [],
    status: 'idle',
    quota: { kind: 'week', usedPercent: null },
    color: '#8b93a1',
    initial: '·',
  };
}
