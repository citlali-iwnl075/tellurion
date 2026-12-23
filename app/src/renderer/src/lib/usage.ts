// Usage ledger maths for the Token page. Pure functions only, so batch 4 can feed real records
// (from the local service and data/prices) without touching the screen.

import type { ChannelKind } from '../../../../../protocol/index';

export type Currency = 'TWD' | 'CNY' | 'USD' | 'JPY';
export const CURRENCIES: Currency[] = ['TWD', 'CNY', 'USD', 'JPY'];

export interface Money {
  amount: number;
  currency: Currency;
}

/** Units of each currency per 1 USD. */
export type FxTable = Record<Currency, number>;

/** One partner's usage on one day in one project (projectId null = folder not mapped to a team/chat). */
export interface UsageRecord {
  /** Local date, YYYY-MM-DD. */
  day: string;
  partnerId: string;
  projectId: string | null;
  /** S267: where the row came from, so it can be grouped by the team's working folder. */
  teamId?: string | null;
  channelId?: string | null;
  channelKind?: ChannelKind | null;
  /** Name given to a local CLI log (see LocalUsageRow.project); only used when the row has no channel. */
  projectName?: string | null;
  input: number;
  output: number;
  cacheRead: number;
  /** Price of these tokens at the provider's public API rates (for API partners: the real charge). */
  valueUsd: number;
}

/** What the user actually pays for a subscription each month, in their own currency. */
export interface Subscription {
  partnerId: string;
  plan: string;
  paid: Money;
  /** Family plan / gifted: counted as value only, left out of the payback ratio. */
  shared?: boolean;
  /** S460: first day of the subscription (YYYY-MM-DD); its months are counted from this day. */
  since?: string;
}

/** One paid month of a subscription, both days included. */
export interface Cycle {
  from: string;
  to: string;
}

export function validDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map(Number) as [number, number, number];
  return y >= 2000 && dayKey(new Date(y, m - 1, d)) === v;
}

/**
 * S460: the paid month containing `today`, or the one `back` months earlier. A subscription from
 * the 31st renews on the last day of shorter months. Null = the subscription had not started.
 */
export function cycleOf(since: string, today: string, back = 0): Cycle | null {
  const [y, m, d] = since.split('-').map(Number) as [number, number, number];
  const start = (n: number) => new Date(y, m - 1 + n, Math.min(d, new Date(y, m + n, 0).getDate()));
  const [ty, tm] = today.split('-').map(Number) as [number, number];
  let index = (ty - y) * 12 + tm - m;
  if (dayKey(start(index)) > today) index--;
  index -= back;
  if (index < 0) return null;
  const next = start(index + 1);
  return { from: dayKey(start(index)), to: dayKey(new Date(next.getFullYear(), next.getMonth(), next.getDate() - 1)) };
}

export function convert(amount: number, from: Currency, to: Currency, fx: FxTable): number {
  if (from === to) return amount;
  return (amount / fx[from]) * fx[to];
}

export function tokensOf(r: Pick<UsageRecord, 'input' | 'output' | 'cacheRead'>): number {
  return r.input + r.output + r.cacheRead;
}

/** Share of input served from cache (0–1), or null when there was no input. */
export function cacheHitRate(records: UsageRecord[]): number | null {
  let cache = 0;
  let fresh = 0;
  for (const r of records) {
    cache += r.cacheRead;
    fresh += r.input;
  }
  return cache + fresh === 0 ? null : cache / (cache + fresh);
}

/** unset = a subscription partner whose plan the user hasn't picked yet (value shown, no ratio). */
export type PaybackTier = 'great' | 'paid-off' | 'below' | 'shared' | 'api' | 'unset';

export interface PartnerSummary {
  partnerId: string;
  tokens: number;
  /** Equivalent API value (subscription) or actual spend (API), in the display currency. */
  value: number;
  /** Monthly fee in the display currency; null for API partners. */
  paid: number | null;
  /** value ÷ paid; null when nothing was paid or the partner is pay-as-you-go. */
  ratio: number | null;
  tier: PaybackTier;
  subscription?: Subscription;
  /** The paid month these numbers cover; missing = the calendar month. Null = not subscribed yet. */
  cycle?: Cycle | null;
}

export interface UsageSummary {
  tokens: number;
  cacheHit: number | null;
  /** Subscriptions with a real fee: summed value and summed fee, never an average of ratios. */
  subscriptionValue: number;
  subscriptionPaid: number;
  ratio: number | null;
  /** Value received from shared/free subscriptions (not in the ratio). */
  sharedValue: number;
  apiSpend: number;
  partners: PartnerSummary[];
}

export function tierFor(ratio: number | null, sub: Subscription | undefined): PaybackTier {
  if (!sub) return 'api';
  if (sub.shared || ratio === null) return 'shared';
  if (ratio >= 3) return 'great';
  if (ratio >= 1) return 'paid-off';
  return 'below';
}

/**
 * Summarise one period. `apiPartnerIds` are pay-as-you-go partners whose value is real spend.
 * Fees are monthly; `records` hold one calendar month. A subscription with a start day is counted
 * over its own paid month instead, taken from `paidMonths` (every record, and which month to show).
 */
export function summarize(
  records: UsageRecord[],
  subscriptions: Subscription[],
  partnerIds: string[],
  apiPartnerIds: Set<string>,
  currency: Currency,
  fx: FxTable,
  paidMonths?: { records: UsageRecord[]; today: string; back: number },
): UsageSummary {
  const partners: PartnerSummary[] = partnerIds.map((partnerId) => {
    const known = apiPartnerIds.has(partnerId) ? undefined : subscriptions.find((s) => s.partnerId === partnerId);
    const cycle = known?.since && paidMonths ? cycleOf(known.since, paidMonths.today, paidMonths.back) : undefined;
    // Before its first day the fee does not apply: that month shows its value only.
    const subscription = cycle === null ? undefined : known;
    const own = cycle
      ? paidMonths!.records.filter((r) => r.partnerId === partnerId && r.day >= cycle.from && r.day <= cycle.to)
      : records.filter((r) => r.partnerId === partnerId);
    const tokens = own.reduce((s, r) => s + tokensOf(r), 0);
    const value = convert(
      own.reduce((s, r) => s + r.valueUsd, 0),
      'USD',
      currency,
      fx,
    );
    const paid = subscription ? convert(subscription.paid.amount, subscription.paid.currency, currency, fx) : null;
    const ratio = subscription && !subscription.shared && paid && paid > 0 ? value / paid : null;
    const tier = !apiPartnerIds.has(partnerId) && !subscription ? 'unset' : tierFor(ratio, subscription);
    return { partnerId, tokens, value, paid, ratio, tier, subscription, ...(cycle === undefined ? {} : { cycle }) };
  });

  let subscriptionValue = 0;
  let subscriptionPaid = 0;
  let sharedValue = 0;
  let apiSpend = 0;
  for (const p of partners) {
    if (p.tier === 'api') apiSpend += p.value;
    else if (p.tier === 'shared' || p.tier === 'unset') sharedValue += p.value;
    else {
      subscriptionValue += p.value;
      subscriptionPaid += p.paid ?? 0;
    }
  }

  return {
    // The page total stays on the calendar month, like the charts and projects below it.
    tokens: records.reduce((s, r) => (partnerIds.includes(r.partnerId) ? s + tokensOf(r) : s), 0),
    cacheHit: cacheHitRate(records.filter((r) => partnerIds.includes(r.partnerId))),
    subscriptionValue,
    subscriptionPaid,
    ratio: subscriptionPaid > 0 ? subscriptionValue / subscriptionPaid : null,
    sharedValue,
    apiSpend,
    partners,
  };
}

export interface DayTotal {
  day: string;
  tokens: number;
  valueUsd: number;
  byPartner: Record<string, number>;
}

/** Totals per day for every day in `days` (days with no records get zeros). */
export function dailyTotals(records: UsageRecord[], days: string[]): DayTotal[] {
  const map = new Map<string, DayTotal>(days.map((day) => [day, { day, tokens: 0, valueUsd: 0, byPartner: {} }]));
  for (const r of records) {
    const d = map.get(r.day);
    if (!d) continue;
    const n = tokensOf(r);
    d.tokens += n;
    d.valueUsd += r.valueUsd;
    d.byPartner[r.partnerId] = (d.byPartner[r.partnerId] ?? 0) + n;
  }
  return [...map.values()];
}

export interface ProjectTotal {
  projectId: string | null;
  tokens: number;
  valueUsd: number;
  partnerIds: string[];
}

export function projectTotals(
  records: UsageRecord[],
  projectOf: (record: UsageRecord) => string | null = (record) => record.projectId,
): ProjectTotal[] {
  const map = new Map<string | null, ProjectTotal>();
  for (const r of records) {
    const id = projectOf(r);
    const p = map.get(id) ?? { projectId: id, tokens: 0, valueUsd: 0, partnerIds: [] };
    p.tokens += tokensOf(r);
    p.valueUsd += r.valueUsd;
    if (!p.partnerIds.includes(r.partnerId)) p.partnerIds.push(r.partnerId);
    map.set(id, p);
  }
  // Unmapped records always go last so they never look like the "top project".
  return [...map.values()].sort((a, b) => (a.projectId === null ? 1 : b.projectId === null ? -1 : b.tokens - a.tokens));
}

// ── Dates (local time, YYYY-MM-DD) ──

export function dayKey(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** Every day of the month containing `month`, as YYYY-MM-DD. */
export function daysOfMonth(year: number, monthIndex: number): string[] {
  const count = new Date(year, monthIndex + 1, 0).getDate();
  return Array.from({ length: count }, (_, i) => dayKey(new Date(year, monthIndex, i + 1)));
}

export function lastDays(today: Date, n: number): string[] {
  return Array.from({ length: n }, (_, i) => dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (n - 1 - i))));
}

// ── Formatting ──

export function formatTokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(n));
}

/** Locale-aware currency text: zh-CN shows "NT$ 3,200", "¥1,200", "JP¥ 9,800", "US$ 12.50". */
export function formatMoney(amount: number, currency: Currency, locale: string): string {
  const small = Math.abs(amount) < 100 && currency !== 'JPY' && currency !== 'TWD';
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    currencyDisplay: 'symbol',
    minimumFractionDigits: small ? 2 : 0,
    maximumFractionDigits: small ? 2 : 0,
  }).format(amount);
}

export function formatRatio(ratio: number): string {
  return `${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}×`;
}
