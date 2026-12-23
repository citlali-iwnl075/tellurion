// Pricing helpers for API cost and subscription cost. Pure functions only:
// reads the shared data/prices/*.json files at build time, no React, no network.

import anthropicFile from '../../../../../data/prices/anthropic.json';
import openaiFile from '../../../../../data/prices/openai.json';
import googleFile from '../../../../../data/prices/google.json';
import deepseekFile from '../../../../../data/prices/deepseek.json';
import minimaxFile from '../../../../../data/prices/minimax.json';
import seedanceFile from '../../../../../data/prices/seedance.json';
import { convert, type Currency, type FxTable, type Money } from './usage';

export type PriceKind = 'api' | 'subscription';
export type PriceStatus = 'ok' | 'pending';
export type PriceWindow = 'all' | 'offpeak' | 'peak';

/** One price row inside an API item. Standard text models use the three input/output keys;
 *  video (Seedance) models use input_no_video / input_with_video instead. */
export interface TokenPrice {
  window: PriceWindow;
  input_cache_hit?: number | null;
  input_cache_miss?: number | null;
  output?: number | null;
  input_no_video?: number | null;
  input_with_video?: number | null;
}

export interface PeakHours {
  tz: string;
  /** "HH:MM-HH:MM" ranges, local time in `tz`. Start inclusive, end exclusive. */
  ranges: string[];
}

export interface PriceItem {
  provider: string;
  kind: PriceKind;
  currency: Currency;
  source: string | null;
  checked_at: string;
  status: PriceStatus;
  note?: string;
  // API items
  model?: string;
  aliases?: string[];
  unit?: string;
  prices?: TokenPrice[];
  peak_hours?: PeakHours;
  weekdays_only?: boolean;
  resolution?: string;
  // Subscription items
  plan?: string;
  monthly?: number | null;
  channel?: string;
  period?: string;
}

export interface PriceFile {
  provider: string;
  checked_at: string;
  notes?: string[];
  items: PriceItem[];
}

const FILES: PriceFile[] = [
  anthropicFile as unknown as PriceFile,
  openaiFile as unknown as PriceFile,
  googleFile as unknown as PriceFile,
  deepseekFile as unknown as PriceFile,
  minimaxFile as unknown as PriceFile,
  seedanceFile as unknown as PriceFile,
];

const ITEMS: PriceItem[] = FILES.flatMap((f) => f.items);

/** Fixed UTC offsets (minutes) for the time zones used by peak_hours.
 *  Only DeepSeek has time-of-day pricing and its tz is Asia/Shanghai (UTC+8, no DST). */
const TZ_OFFSET_MINUTES: Record<string, number> = {
  'Asia/Shanghai': 8 * 60,
};

function normalize(text: string): string {
  return text.trim().toLowerCase();
}

/** Find the ok API price entry for a provider + model (official name or UI alias, case-insensitive). */
export function apiRate(provider: string, model: string): PriceItem | null {
  const p = normalize(provider);
  const m = normalize(model);
  if (!m) return null;
  const candidates = ITEMS.filter(
    (it) => it.kind === 'api' && it.status === 'ok' && normalize(it.provider ?? '') === p,
  );
  // Official model name wins over aliases when both happen to match.
  const exact = candidates.find((it) => it.model != null && normalize(it.model) === m);
  if (exact) return exact;
  return (
    candidates.find(
      (it) => Array.isArray(it.aliases) && it.aliases.some((a) => typeof a === 'string' && normalize(a) === m),
    ) ?? null
  );
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((n) => Number(n));
  return h * 60 + m;
}

function isPeak(item: PriceItem, at: Date): boolean {
  const hours = item.peak_hours;
  if (!hours || !Array.isArray(hours.ranges) || hours.ranges.length === 0) return false;
  const offset = TZ_OFFSET_MINUTES[hours.tz] ?? 0;
  // Shift the instant to the tz's wall clock and read it with UTC getters, so the
  // machine's own time zone never affects the result.
  const local = new Date(at.getTime() + offset * 60_000);
  const day = local.getUTCDay(); // 0 = Sunday, 6 = Saturday
  if (item.weekdays_only && (day === 0 || day === 6)) return false;
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  return hours.ranges.some((range) => {
    const [start, end] = range.split('-');
    if (!start || !end) return false;
    return mins >= toMinutes(start) && mins < toMinutes(end);
  });
}

export interface ApiCostInput {
  provider: string;
  model: string;
  /** Uncached input tokens. */
  input: number;
  /** Cached (cache-hit) input tokens. */
  cacheRead: number;
  output: number;
  /** Only DeepSeek uses it (peak / offpeak window); other providers use window "all". */
  at: Date;
  /** Service-reported window (only DeepSeek has one). When given and the model has peak/offpeak
   *  prices, it picks the price row directly and `at` is ignored; when missing, `at` decides. */
  window?: 'peak' | 'offpeak';
  currency: Currency;
  fx: FxTable;
}

/** Cost of one API call in `currency`, or null when the model is unknown/pending or uses a
 *  shape this function cannot price (Seedance video models). All rates are per 1M tokens. */
export function apiCost(args: ApiCostInput): Money | null {
  const { provider, model, input, cacheRead, output, at, window: givenWindow, currency, fx } = args;
  const item = apiRate(provider, model);
  if (!item || !Array.isArray(item.prices) || item.prices.length === 0) return null;

  const timed = item.peak_hours != null && Array.isArray(item.peak_hours.ranges) && item.peak_hours.ranges.length > 0;
  let wanted: PriceWindow = 'all';
  if (timed) {
    if (givenWindow === 'peak' || givenWindow === 'offpeak') {
      // Trust the service-reported window (start-time Beijing time); `at` is irrelevant.
      wanted = givenWindow;
    } else {
      wanted = isPeak(item, at) ? 'peak' : 'offpeak';
    }
  }
  const price = item.prices.find((p) => p.window === wanted);
  if (!price) return null;

  // Video models (Seedance) carry input_no_video / input_with_video; never price them here.
  if (price.input_no_video !== undefined || price.input_with_video !== undefined) return null;

  const hit = price.input_cache_hit;
  const miss = price.input_cache_miss;
  const out = price.output;
  if (hit == null || miss == null || out == null) return null;

  const amount = (input * miss + cacheRead * hit + output * out) / 1_000_000;
  return { amount: convert(amount, item.currency, currency, fx), currency };
}

/** Monthly subscription fee in `currency`, or null when no ok entry matches.
 *  Exact plan match is preferred (then trimmed / case-insensitive); among matches we prefer
 *  an entry already priced in the requested currency, and the web channel over app stores. */
export function subscriptionPrice(provider: string, plan: string, currency: Currency, fx: FxTable): number | null {
  const p = normalize(provider);
  const wanted = plan.trim();
  const okSubs = ITEMS.filter(
    (it) =>
      it.kind === 'subscription' &&
      it.status === 'ok' &&
      normalize(it.provider ?? '') === p &&
      it.monthly != null,
  );

  let matches = okSubs.filter((it) => it.plan === plan);
  if (matches.length === 0) matches = okSubs.filter((it) => (it.plan ?? '').trim() === wanted);
  if (matches.length === 0) matches = okSubs.filter((it) => normalize(it.plan ?? '') === normalize(wanted));
  if (matches.length === 0) return null;

  const sameCurrency = matches.filter((it) => it.currency === currency);
  const pool = sameCurrency.length > 0 ? sameCurrency : matches;
  const chosen = pool.find((it) => it.channel === 'web') ?? pool[0];
  if (chosen.monthly == null) return null;
  return convert(chosen.monthly, chosen.currency, currency, fx);
}

/** Plan names a provider sells (checked entries only), in the order of the price file. */
export function subscriptionPlans(provider: string): string[] {
  const p = normalize(provider);
  const seen = new Set<string>();
  for (const it of ITEMS) {
    if (it.kind !== 'subscription' || it.status !== 'ok' || it.monthly == null || !it.plan) continue;
    if (normalize(it.provider ?? '') === p) seen.add(it.plan);
  }
  return [...seen];
}
