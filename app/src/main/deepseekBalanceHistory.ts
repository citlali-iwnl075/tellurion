// S401: DeepSeek 余额快照的存档（userData 下独立 JSON）。
//
// 只存「时间、币种、余额」，金钥不进档案也不进日志。
// 两次快照之间至少隔 10 分钟（MIN_BALANCE_GAP_MS）；每天自动记一次用 DAILY_BALANCE_GAP_MS 判断；
// 最多保留最近 400 笔（MAX_BALANCE_POINTS）；写入走「暂存档 → rename」，不会写一半。

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import { renameWithRetry } from './fsRetry';

export const BALANCE_HISTORY_VERSION = 1;
/** 两笔快照之间至少隔 10 分钟。 */
export const MIN_BALANCE_GAP_MS = 10 * 60_000;
/** 每天自动记一次：距上一笔满 24 小时才算到期。 */
export const DAILY_BALANCE_GAP_MS = 24 * 60 * 60_000;
/** 最多保留最近 400 笔快照。 */
export const MAX_BALANCE_POINTS = 400;

/** 一笔余额快照：只有时间、币种、余额。 */
export interface BalancePoint {
  at: number;
  currency: string;
  total: number;
}

export type RecordBalanceResult =
  | { recorded: true; points: BalancePoint[] }
  | { recorded: false; reason: 'TOO_SOON' | 'INVALID' | 'STORAGE' };

/** DeepSeek 余额接口里的单项（total 可能是字符串）。 */
export interface RawBalance {
  currency: string;
  total: string | number;
}

export interface BalanceHistory {
  read(): Promise<BalancePoint[]>;
  record(balances: readonly RawBalance[], at?: number): Promise<RecordBalanceResult>;
  /** 清空全部快照（换了 DeepSeek 金钥时用；跟 record 排队）。 */
  clear(): Promise<void>;
  /** 距上一笔满 24 小时（或还没有任何快照）就到期。 */
  dueForDaily(at?: number): Promise<boolean>;
}

export interface BalanceHistoryOptions {
  file: string;
  now?: () => number;
}

const CURRENCY_RE = /^[A-Z]{3,8}$/;
const RENAME_FS = { rename: (from: string, to: string) => fs.rename(from, to) };

function validPoint(raw: unknown): BalancePoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.at !== 'number' || !Number.isFinite(p.at) || p.at < 0) return null;
  if (typeof p.currency !== 'string' || !CURRENCY_RE.test(p.currency)) return null;
  if (typeof p.total !== 'number' || !Number.isFinite(p.total) || p.total < 0) return null;
  return { at: p.at, currency: p.currency, total: p.total };
}

/** 解析存档文字；坏掉（不是 JSON、版本不对、任何一笔不合格式）就当空的，不抛错、不硬读。 */
export function parseBalanceHistory(text: string): BalancePoint[] {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object') return [];
    const doc = raw as Record<string, unknown>;
    if (doc.version !== BALANCE_HISTORY_VERSION || !Array.isArray(doc.snapshots)) return [];
    const out: BalancePoint[] = [];
    for (const item of doc.snapshots) {
      const point = validPoint(item);
      if (!point) return [];
      out.push(point);
    }
    out.sort((a, b) => a.at - b.at);
    return out.slice(-MAX_BALANCE_POINTS);
  } catch {
    return [];
  }
}

/** 只留合法项目，并且只取 currency / total 两个栏位（多余的东西丢掉，不会写进档案）。 */
function cleanBalances(balances: readonly RawBalance[]): { currency: string; total: number }[] {
  const out: { currency: string; total: number }[] = [];
  if (!Array.isArray(balances)) return out;
  for (const raw of balances) {
    if (!raw || typeof raw !== 'object') continue;
    const { currency, total } = raw as unknown as Record<string, unknown>;
    if (typeof currency !== 'string') continue;
    const code = currency.trim().toUpperCase();
    if (!CURRENCY_RE.test(code)) continue;
    const value = typeof total === 'number' ? total : typeof total === 'string' && total.trim() !== '' ? Number(total.trim()) : Number.NaN;
    if (!Number.isFinite(value) || value < 0) continue;
    out.push({ currency: code, total: Math.round(value * 1e6) / 1e6 });
  }
  return out;
}

export function createBalanceHistory(options: BalanceHistoryOptions): BalanceHistory {
  const now = options.now ?? (() => Date.now());
  // 同一时间的多次 record 排队跑，避免互相盖掉。
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = chain.then(run, run);
    chain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const read = async (): Promise<BalancePoint[]> => {
    try {
      return parseBalanceHistory(await fs.readFile(options.file, 'utf8'));
    } catch {
      return [];
    }
  };

  const writeDoc = async (snapshots: BalancePoint[]): Promise<boolean> => {
    const doc = { version: BALANCE_HISTORY_VERSION, snapshots };
    const tmp = `${options.file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      await fs.mkdir(dirname(options.file), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(doc), 'utf8');
      await renameWithRetry(RENAME_FS, tmp, options.file);
      return true;
    } catch {
      await fs.unlink(tmp).catch(() => undefined);
      return false;
    }
  };

  const record = (balances: readonly RawBalance[], at?: number): Promise<RecordBalanceResult> =>
    serial(async () => {
      const when = at ?? now();
      if (!Number.isFinite(when) || when < 0) return { recorded: false, reason: 'INVALID' };
      const clean = cleanBalances(balances);
      if (clean.length === 0) return { recorded: false, reason: 'INVALID' };

      const points = await read();
      const last = points[points.length - 1];
      if (last && when - last.at < MIN_BALANCE_GAP_MS) return { recorded: false, reason: 'TOO_SOON' };

      const snapshots: BalancePoint[] = [
        ...points,
        ...clean.map((b) => ({ at: when, currency: b.currency, total: b.total })),
      ]
        .sort((a, b) => a.at - b.at)
        .slice(-MAX_BALANCE_POINTS);

      if (!(await writeDoc(snapshots))) return { recorded: false, reason: 'STORAGE' };
      return { recorded: true, points: snapshots };
    });

  /**
   * 换 DeepSeek 金钥（换成不同的值或被删掉）时清空全部快照，从头重新起算。
   * 跟 record 排在同一个队里：清空之后紧跟着的读写不会互相盖掉。写档失败就保持原样（下次换钥再清）。
   */
  const clear = (): Promise<void> =>
    serial(async () => {
      await writeDoc([]);
    });

  const dueForDaily = async (at?: number): Promise<boolean> => {
    const when = at ?? now();
    const points = await read();
    const last = points[points.length - 1];
    return !last || when - last.at >= DAILY_BALANCE_GAP_MS;
  };

  return { read, record, clear, dueForDaily };
}
