// S401: DeepSeek 余额对账（纯函数，方便测试）。
//
// 把「余额实际少了多少」和「Tellurion 按高峰／低谷价算出来的金额」放在一起比：
// - 终点＝最新一笔快照；起点＝最近一次充值（同币种余额变多）之后的第一笔同币种快照，
//   最多往回 30 天（再早就不比了）；中间换过币种就从换币种之后重新起算；
// - 画面传进来的用量记录不一定涵盖这 30 天：记录能涵盖的最早当地日为下限
//   （recordsFrom，没给就看 records / unpricedRows 里最早的当地日；一笔记录都没有就不设限）；
// - 起点和终点至少跨过一个当地午夜才比，落在同一个当地日就回 same-day（明天再看），
//   不沿用 one-snapshot；
// - 减少量 = 起点余额 − 终点余额；对照 [起点时间, 终点时间) 内 Tellurion 计价的用量
//   （按日汇总，时段两端那两天整日计入，宁可少提示）；
// - 最新一笔余额变多当作充值，从那一刻重新起算（不比对，也不提示）；
// - 换过币种后只剩最新一笔、快照不足、时段内有未定价用量、不认识的币种 → 还不能比，不硬算；
// - 差额（余额减少 − Tellurion 计价）同时超过绝对门槛与比例门槛才提示
//   「可能有用量在 Tellurion 外面」。绝对门槛：人民币 1 元、美元 0.2 美元；比例门槛 20%。

import { CURRENCIES, convert, type Currency, type FxTable } from './usage';

/** 差额的绝对门槛（人民币元）。 */
export const RECONCILE_ABS_CNY = 1;
/** 差额的绝对门槛（美元）。 */
export const RECONCILE_ABS_USD = 0.2;
/** 差额的比例门槛（占「余额实际减少」的比例，0.2 = 20%）。 */
export const RECONCILE_RATIO = 0.2;
/** 最多往回比几天（起点不会比终点早超过 30 天）。 */
export const RECONCILE_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const RECONCILE_WINDOW_MS = RECONCILE_WINDOW_DAYS * DAY_MS;

/** 一笔余额快照：只有时间、币种、余额。 */
export interface BalancePoint {
  /** 毫秒时间戳。 */
  at: number;
  /** 币种，例如 CNY / USD。 */
  currency: string;
  /** 余额。 */
  total: number;
}

/** 计价用量只需要「哪一天」和「折合多少美元」。 */
export type PricedUsageDay = {
  /** 当地日期，YYYY-MM-DD。 */
  day: string;
  valueUsd: number;
};

export type ReconcileInput = {
  snapshots: readonly BalancePoint[];
  /** Tellurion 里 DeepSeek 的计价用量（已按日汇总）。 */
  records: readonly PricedUsageDay[];
  /** 时段内还没定价的用量（只要日期；有就还不能比）。 */
  unpricedRows?: readonly { day: string }[];
  /**
   * 画面传进来的用量记录能涵盖的最早当地日（YYYY-MM-DD）。
   * 记录涵盖不到 30 天时，对比起点不会早于这一天的 00:00；没给就看 records / unpricedRows 里最早的当地日。
   */
  recordsFrom?: string;
  fx: FxTable;
};

export type NotComparableReason =
  | 'no-snapshots'
  | 'one-snapshot'
  | 'currency-mismatch'
  | 'unpriced-usage'
  | 'unsupported-currency'
  | 'same-day';

export type ReconcileResult =
  | { kind: 'not-comparable'; reason: 'no-snapshots' }
  | { kind: 'not-comparable'; reason: 'one-snapshot'; currency: string }
  | {
      kind: 'not-comparable';
      reason: 'currency-mismatch';
      currency: string;
      previousCurrency: string;
      since: number;
      until: number;
    }
  | {
      kind: 'not-comparable';
      reason: 'unpriced-usage';
      currency: string;
      since: number;
      until: number;
      unpriced: number;
    }
  | {
      kind: 'not-comparable';
      reason: 'unsupported-currency';
      currency: string;
      since: number;
      until: number;
    }
  | {
      kind: 'not-comparable';
      reason: 'same-day';
      currency: string;
      since: number;
      until: number;
    }
  | { kind: 'recharge'; currency: string; since: number; until: number; increase: number }
  | {
      kind: 'compared';
      currency: string;
      since: number;
      until: number;
      /** 余额实际减少（快照币种）。 */
      decrease: number;
      /** Tellurion 计价（快照币种）。 */
      tellurion: number;
      /** 差额 = 余额减少 − Tellurion 计价。 */
      excess: number;
      /** 是否达到提示门槛。 */
      warn: boolean;
    };

const CURRENCY_RE = /^[A-Z]{3,8}$/;
const SUPPORTED: ReadonlySet<string> = new Set(CURRENCIES);

function cleanPoints(snapshots: readonly BalancePoint[]): BalancePoint[] {
  const out: BalancePoint[] = [];
  if (!Array.isArray(snapshots)) return out;
  for (const raw of snapshots) {
    if (!raw || typeof raw !== 'object') continue;
    const { at, currency, total } = raw as unknown as Record<string, unknown>;
    if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) continue;
    if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) continue;
    if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) continue;
    out.push({ at, currency, total });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

/** 同一笔快照里有好几个币种时，用余额最大的那个来比（平手取第一个）。 */
function pickPrimary(points: readonly BalancePoint[]): BalancePoint {
  let best = points[0];
  for (const p of points) {
    if (p.total > best.total) best = p;
  }
  return best;
}

/** 当地日期 YYYY-MM-DD → [当天 00:00, 隔天 00:00) 的毫秒时间戳。看不懂就 null。 */
function dayRange(day: string): [number, number] | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const start = new Date(y, mo - 1, d, 0, 0, 0, 0);
  if (start.getFullYear() !== y || start.getMonth() !== mo - 1 || start.getDate() !== d) return null;
  const end = new Date(y, mo - 1, d + 1, 0, 0, 0, 0);
  return [start.getTime(), end.getTime()];
}

/** 当地日与时段 [since, until) 有重叠就算在时段内（按日汇总，没法拆到小时）。 */
function dayOverlaps(day: string, since: number, until: number): boolean {
  const range = dayRange(day);
  if (!range) return false;
  return range[0] < until && range[1] > since;
}

function countUnpriced(rows: readonly { day: string }[] | undefined, since: number, until: number): number {
  if (!rows) return 0;
  let n = 0;
  for (const row of rows) {
    if (row && typeof row.day === 'string' && dayOverlaps(row.day, since, until)) n++;
  }
  return n;
}

/** 两个时间戳是不是落在同一个当地日。 */
function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

/** 用量记录能涵盖的最早当地日 00:00（毫秒）。recordsFrom 优先；一笔记录都没有就 null（不设下限）。 */
function coverageFloor(input: ReconcileInput): number | null {
  if (typeof input.recordsFrom === 'string') {
    const range = dayRange(input.recordsFrom);
    if (range) return range[0];
  }
  let best: number | null = null;
  const consider = (day: unknown) => {
    if (typeof day !== 'string') return;
    const range = dayRange(day);
    if (range && (best === null || range[0] < best)) best = range[0];
  };
  if (Array.isArray(input.records)) for (const r of input.records) consider(r && r.day);
  if (Array.isArray(input.unpricedRows)) for (const r of input.unpricedRows) consider(r && r.day);
  return best;
}

export function reconcileDeepseekBalance(input: ReconcileInput): ReconcileResult {
  const points = cleanPoints(input.snapshots);
  if (points.length === 0) return { kind: 'not-comparable', reason: 'no-snapshots' };

  // 按时间分组（同一时间可以有好几个币种）。
  const groups: { at: number; points: BalancePoint[] }[] = [];
  for (const p of points) {
    const last = groups[groups.length - 1];
    if (last && last.at === p.at) last.points.push(p);
    else groups.push({ at: p.at, points: [p] });
  }

  const lastIdx = groups.length - 1;
  const latest = groups[lastIdx];
  const current = pickPrimary(latest.points);
  const currency = current.currency;
  if (groups.length < 2) return { kind: 'not-comparable', reason: 'one-snapshot', currency };

  // 从最新一笔往前找同一币种的连续一段；中间换过币种就从换币种之后重新起算。
  const totalOf = (g: { at: number; points: BalancePoint[] }): number | null => {
    const p = g.points.find((x) => x.currency === currency);
    return p ? p.total : null;
  };
  let runStart = lastIdx;
  let boundaryPrev: { at: number; currency: string } | null = null;
  for (let i = lastIdx - 1; i >= 0; i--) {
    if (totalOf(groups[i]) === null) {
      boundaryPrev = { at: groups[i].at, currency: pickPrimary(groups[i].points).currency };
      break;
    }
    runStart = i;
  }
  if (boundaryPrev && runStart === lastIdx) {
    // 换过币种之后只剩最新这一笔，没法比。
    return {
      kind: 'not-comparable',
      reason: 'currency-mismatch',
      currency,
      previousCurrency: boundaryPrev.currency,
      since: boundaryPrev.at,
      until: latest.at,
    };
  }

  // 起点＝最近一次充值（往前看余额变多）之后的第一笔同币种快照。
  let startIdx = runStart;
  for (let i = lastIdx; i > runStart; i--) {
    const cur = totalOf(groups[i]) as number;
    const prev = totalOf(groups[i - 1]) as number;
    if (cur > prev) {
      if (i === lastIdx) {
        // 最新一笔就是变多：当作充值，从这一刻重新起算，所以不比对也不提示。
        return { kind: 'recharge', currency, since: groups[i - 1].at, until: groups[i].at, increase: cur - prev };
      }
      startIdx = i;
      break;
    }
  }

  // 最多往回 30 天；用量记录涵盖不到的日期也不当起点。
  const until = latest.at;
  let floor = until - RECONCILE_WINDOW_MS;
  const covered = coverageFloor(input);
  if (covered !== null && covered > floor) floor = covered;
  while (startIdx < lastIdx && groups[startIdx].at < floor) startIdx++;
  if (startIdx === lastIdx) return { kind: 'not-comparable', reason: 'one-snapshot', currency };

  const since = groups[startIdx].at;
  if (sameLocalDay(since, until)) {
    // 还没跨过当地午夜：用量按日汇总对不上，明天再看。
    return { kind: 'not-comparable', reason: 'same-day', currency, since, until };
  }

  const decrease = (totalOf(groups[startIdx]) as number) - current.total;

  const unpriced = countUnpriced(input.unpricedRows, since, until);
  if (unpriced > 0) {
    return { kind: 'not-comparable', reason: 'unpriced-usage', currency, since, until, unpriced };
  }

  if (!SUPPORTED.has(currency)) {
    return { kind: 'not-comparable', reason: 'unsupported-currency', currency, since, until };
  }

  let tellurion = 0;
  for (const r of input.records) {
    if (!r || typeof r.day !== 'string' || typeof r.valueUsd !== 'number' || !Number.isFinite(r.valueUsd)) continue;
    if (!dayOverlaps(r.day, since, until)) continue;
    tellurion += convert(r.valueUsd, 'USD', currency as Currency, input.fx);
  }

  const excess = decrease - tellurion;
  const abs = currency === 'USD' ? RECONCILE_ABS_USD : RECONCILE_ABS_CNY;
  const warn = excess > abs && decrease > 0 && excess > RECONCILE_RATIO * decrease;
  return { kind: 'compared', currency, since, until, decrease, tellurion, excess, warn };
}
