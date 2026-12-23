// Convert the service's daily usage rows (GET /v1/usage/daily) into the Token page's
// UsageRecord shape, pricing each row with data/prices via apiCost.
//
// `window` is the service-reported Beijing-time window at the moment a run started
// (only DeepSeek has one; other partners and old rows without it give null). When it is
// present it picks the price row directly. A DeepSeek row with no window is still priced
// with the old fallback — 03:00 Beijing time that day (UTC+8, always off-peak) — and is
// counted in `estimated` / `estimatedRows` as an estimate ("待估").

import type { UsageRow } from '../../../../../protocol/index';
import { apiCost, apiRate } from './prices';
import type { FxTable, UsageRecord } from './usage';

export interface RowsToRecords {
  records: UsageRecord[];
  /** 有 token 但算不出价格的行数（模型未知、pending、model 为 null、provider 查不到） */
  unpriced: number;
  /** 缺 window 的 DeepSeek 有 token 行数（按当天北京 03:00 低谷价估） */
  estimated: number;
  /** 计入 unpriced 的行（day + partnerId），供用量页按月份和伙伴筛选 */
  unpricedRows: Array<{ day: string; partnerId: string }>;
  /** 计入 estimated 的行（day + partnerId），供用量页按月份和伙伴筛选 */
  estimatedRows: Array<{ day: string; partnerId: string }>;
}

/** 当天北京时间 03:00 的瞬间（Asia/Shanghai 固定 UTC+8，不依赖电脑时区）。 */
export function offPeakAt(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 3 - 8, 0));
}

/**
 * One output record per input row (order kept, rows never merged). Rows whose input, output
 * and cacheRead are all null are skipped. The service's `input` already includes `cacheRead`,
 * so the record's uncached `input` is `max(0, input - cacheRead)`. `projectId` comes from
 * `row.teamId` (missing/null -> null).
 */
export function recordsFromRows(
  rows: UsageRow[],
  providerOf: (partnerId: string) => string | null,
  fx: FxTable,
): RowsToRecords {
  const records: UsageRecord[] = [];
  const unpricedRows: RowsToRecords['unpricedRows'] = [];
  const estimatedRows: RowsToRecords['estimatedRows'] = [];
  let unpriced = 0;
  let estimated = 0;

  for (const row of rows) {
    if (row.input === null && row.output === null && row.cacheRead === null) continue;

    const rawInput = row.input ?? 0;
    const output = row.output ?? 0;
    const cacheRead = row.cacheRead ?? 0;
    const input = Math.max(0, rawInput - cacheRead);
    const tokens = input + cacheRead + output;

    // The service stamps the brand at the time of use, so renaming the brand or deleting the partner
    // does not reprice old rows.
    const provider = row.provider ?? providerOf(row.partnerId);
    // 有峰谷价的型号（目前只有 DeepSeek）且这一行没带 window → 按低谷价估算。
    const missingWindow = row.window == null;
    const hasPeakPricing =
      provider !== null && row.model !== null && apiRate(provider, row.model)?.peak_hours != null;

    let valueUsd = 0;
    let priced = false;
    if (provider !== null && row.model !== null) {
      const cost = apiCost({
        provider,
        model: row.model,
        input,
        cacheRead,
        output,
        at: offPeakAt(row.day),
        window: row.window ?? undefined,
        currency: 'USD',
        fx,
      });
      if (cost !== null) {
        valueUsd = cost.amount;
        priced = true;
      }
    }

    if (!priced && tokens > 0) {
      unpriced += 1;
      unpricedRows.push({ day: row.day, partnerId: row.partnerId });
    }
    if (priced && tokens > 0 && missingWindow && hasPeakPricing) {
      estimated += 1;
      estimatedRows.push({ day: row.day, partnerId: row.partnerId });
    }

    records.push({
      day: row.day,
      partnerId: row.partnerId,
      // Team channels and direct chats share their team_id, so the channel id is what tells
      // them apart. Old rows without a channel id keep the team-level grouping.
      projectId: row.channelId || row.teamId || null,
      // S267: keep the channel fields so the Token page can group by the team's working folder.
      teamId: row.teamId ?? null,
      channelId: row.channelId ?? null,
      channelKind: row.channelKind ?? null,
      input,
      output,
      cacheRead,
      valueUsd,
    });
  }

  return { records, unpriced, estimated, unpricedRows, estimatedRows };
}
