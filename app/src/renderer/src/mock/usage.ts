// Sample usage ledger for the batch-1 Token page. Deterministic (seeded), so screenshots and tests are stable.
// Batch 2 replaces this with records from the local service.

import { dayKey, type FxTable, type Subscription, type UsageRecord } from '@/lib/usage';
import type { UsageRow } from '../../../../../protocol/index';
import { PARTNERS } from '@/mock/data';

/** Placeholder rates (units per 1 USD). Batch 4 lets the user edit them. */
export const SAMPLE_FX: FxTable = { USD: 1, TWD: 32, CNY: 7.2, JPY: 150 };

export const SAMPLE_SUBSCRIPTIONS: Subscription[] = [
  { partnerId: 'claude', plan: '示例方案 A', paid: { amount: 500, currency: 'TWD' } },
  { partnerId: 'codex', plan: '示例方案 B', paid: { amount: 800, currency: 'TWD' } },
  { partnerId: 'gemini', plan: '示例方案 C', paid: { amount: 0, currency: 'TWD' } },
];

/** Pay-as-you-go services that are not partners (video generation etc.), in USD for the current month. */
export const SAMPLE_API_EXTRAS = [
  { id: 'seedance', name: 'Seedance', uses: 2, spendUsd: 3.1 },
  { id: 'minimax', name: 'MiniMax', uses: 1, spendUsd: 1.4 },
];

// Price per million tokens in USD: [input, output, cache read]. Rough public rates, for the mock only.
const RATES: Record<string, [number, number, number]> = {
  claude: [5, 25, 0.5],
  codex: [2.5, 15, 0.25],
  gemini: [2, 12, 0.2],
  deepseek: [0.3, 0.9, 0.01],
};

// Average tokens per active day.
const DAILY: Record<string, number> = { claude: 9_000_000, codex: 14_000_000, gemini: 2_500_000, deepseek: 2_000_000 };

const PROJECT_WEIGHTS: [string | null, number][] = [
  ['tellurion', 0.45],
  ['physics', 0.2],
  ['budget', 0.25],
  [null, 0.1],
];

function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `days` days of records ending today (inclusive). */
export function sampleUsage(today: Date, days = 75): UsageRecord[] {
  const rand = mulberry32(20261217);
  const out: UsageRecord[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const day = dayKey(date);
    const weekend = date.getDay() === 0 || date.getDay() === 6;
    for (const partnerId of Object.keys(DAILY)) {
      // Some partners rest on some days, so the calendar has gaps.
      if (rand() < (weekend ? 0.35 : 0.12)) continue;
      const scale = (i === 0 ? 0.45 : 1) * (0.35 + rand() * 1.3);
      const total = DAILY[partnerId]! * scale;
      const [rIn, rOut, rCache] = RATES[partnerId]!;
      for (const [projectId, weight] of PROJECT_WEIGHTS) {
        if (rand() < 0.3) continue;
        const t = total * weight;
        const cacheRead = Math.round(t * 0.6);
        const input = Math.round(t * 0.3);
        const output = Math.round(t * 0.1);
        out.push({
          day,
          partnerId,
          projectId,
          input,
          output,
          cacheRead,
          valueUsd: (input * rIn + output * rOut + cacheRead * rCache) / 1e6,
        });
      }
    }
  }
  return out;
}

/** The same sample as the service would report it (GET /v1/usage/daily): one row per partner
 *  per day, `input` including the cache reads. Used by the browser preview's in-memory service. */
export function sampleUsageRows(today: Date, days = 75): UsageRow[] {
  const byKey = new Map<string, UsageRow>();
  for (const r of sampleUsage(today, days)) {
    const key = `${r.day}|${r.partnerId}`;
    const row = byKey.get(key) ?? {
      partnerId: r.partnerId,
      teamId: 'tellurion',
      channelId: 'tellurion',
      channelKind: 'team',
      day: r.day,
      model: PARTNERS.find((p) => p.id === r.partnerId)?.model ?? null,
      billing: r.partnerId === 'deepseek' ? 'api' : 'subscription',
      input: 0,
      output: 0,
      cacheRead: 0,
      runs: 0,
    };
    row.input = (row.input ?? 0) + r.input + r.cacheRead;
    row.output = (row.output ?? 0) + r.output;
    row.cacheRead = (row.cacheRead ?? 0) + r.cacheRead;
    row.runs += 1;
    byKey.set(key, row);
  }
  return [...byKey.values()];
}
