// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DAILY_NEAR_MARGIN,
  WEEKLY_READING_MAX_AGE_MS,
  WEEKLY_WINDOW_MINUTES,
  evaluateDailyQuota,
  isValidDailyLimit,
  localDayKey,
  localHm,
  localMidnight,
  parseDailyLimitInput,
  weeklyReadingOf,
  weeklyReadingsOf,
  type DailyQuotaAccountStart,
  type DailyQuotaPartnerState,
  type WeeklyQuotaReading,
  type WeeklyQuotaRow,
} from '../../src/shared/quota/dailyQuota';

/** Local wall-clock time → epoch ms. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s).getTime();

const NO_RESET = at(2026, 12, 29, 0, 0, 0);

const accountStart = (overrides: Partial<DailyQuotaAccountStart> = {}): DailyQuotaAccountStart => ({
  day: '2026-12-22',
  accountKey: 'acct-A',
  baseline: 20,
  carry: 0,
  lastUsed: 20,
  lastObservedAt: at(2026, 12, 22, 0, 0, 10),
  lastResetsAt: NO_RESET,
  baseAt: at(2026, 12, 22, 0, 0, 0),
  fromMidnight: true,
  ...overrides,
});

/** Per-partner state with a single account (the active one). */
const startOfDay = (overrides: Partial<DailyQuotaAccountStart> = {}): DailyQuotaPartnerState => {
  const key = overrides.accountKey ?? 'acct-A';
  return {
    accounts: { [key]: accountStart({ ...overrides, accountKey: key }) },
    active: { accountKey: key, since: 0 },
  };
};

/** Account start stored for `key` (test helper). */
const acct = (state: DailyQuotaPartnerState | null, key = 'acct-A'): DailyQuotaAccountStart | undefined =>
  state?.accounts[key];

const reading = (usedPercent: number | null, observedAt: number | null, resetsAt: number | null = NO_RESET): WeeklyQuotaReading => ({
  usedPercent,
  observedAt,
  resetsAt,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(2026, 12, 22, 0, 0, 20));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('evaluateDailyQuota — 正常 / 接近上限 / 到上限', () => {
  it('从 00:00 起算：今天已用 = 现在的周额度 % − 今天起点', () => {
    const first = evaluateDailyQuota({
      now: Date.now(),
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(20, at(2026, 12, 22, 0, 0, 10)),
      state: null,
    });
    expect(acct(first.state)).toMatchObject({ day: '2026-12-22', baseline: 20, carry: 0, fromMidnight: true });
    expect(first.view).toMatchObject({ status: 'normal', used: 0, limit: 80, remaining: 80, since: null });

    const later = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(later);
    const second = evaluateDailyQuota({
      now: later,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(45, at(2026, 12, 22, 9, 59, 0)),
      state: first.state,
    });
    expect(second.view).toEqual({
      status: 'normal',
      used: 25,
      limit: 80,
      remaining: 55,
      since: null,
      day: '2026-12-22',
    });
  });

  it(`接近上限：剩 ${DAILY_NEAR_MARGIN} 个百分点以内 → near；剩 3 个百分点仍是 normal`, () => {
    const now = at(2026, 12, 22, 12, 0, 0);
    vi.setSystemTime(now);
    const state = startOfDay();

    const threeLeft = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: reading(97, now - 1000), state });
    expect(threeLeft.view).toMatchObject({ status: 'normal', used: 77, remaining: 3 });

    const twoLeft = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: reading(98, now - 1000), state });
    expect(twoLeft.view).toMatchObject({ status: 'near', used: 78, remaining: 2 });

    const oneLeft = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: reading(99, now - 1000), state });
    expect(oneLeft.view).toMatchObject({ status: 'near', used: 79, remaining: 1 });
  });

  it('到上限：今天已用 >= 上限 → reached（超过上限也照实显示）', () => {
    const now = at(2026, 12, 22, 12, 0, 0);
    vi.setSystemTime(now);
    const state = startOfDay();

    const exactly = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: reading(100, now - 1000), state });
    expect(exactly.view).toMatchObject({ status: 'reached', used: 80, remaining: 0 });

    const over = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: reading(105, now - 1000), state });
    expect(over.view).toMatchObject({ status: 'reached', used: 85, remaining: -5 });
  });
});

describe('evaluateDailyQuota — 周额度中途重置（数字变小）', () => {
  it('重置前用掉的加上重置后的；之后再涨也继续累计', () => {
    const state = startOfDay();
    const t1 = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(t1);
    const r1 = evaluateDailyQuota({ now: t1, limit: 80, accountKey: 'acct-A', reading: reading(45, t1), state });
    expect(r1.view).toMatchObject({ used: 25, status: 'normal' });

    // 14:00 周额度重置：读数从 45 掉到 3
    const t2 = at(2026, 12, 22, 14, 0, 0);
    vi.setSystemTime(t2);
    const r2 = evaluateDailyQuota({ now: t2, limit: 80, accountKey: 'acct-A', reading: reading(3, t2), state: r1.state });
    expect(acct(r2.state)).toMatchObject({ baseline: 0, carry: 25, lastUsed: 3 });
    expect(r2.view).toMatchObject({ status: 'normal', used: 28, remaining: 52 });

    // 15:00 重置后又涨到 10 → 25 + 10 = 35
    const t3 = at(2026, 12, 22, 15, 0, 0);
    vi.setSystemTime(t3);
    const r3 = evaluateDailyQuota({ now: t3, limit: 80, accountKey: 'acct-A', reading: reading(10, t3), state: r2.state });
    expect(r3.view).toMatchObject({ status: 'normal', used: 35, remaining: 45 });

    // 16:00 又重置一次：25 + 10 = 35 已用，重置后 2 → 37
    const t4 = at(2026, 12, 22, 16, 0, 0);
    vi.setSystemTime(t4);
    const r4 = evaluateDailyQuota({ now: t4, limit: 80, accountKey: 'acct-A', reading: reading(2, t4), state: r3.state });
    expect(r4.view).toMatchObject({ used: 37 });
    expect(acct(r4.state)).toMatchObject({ carry: 35, baseline: 0, lastUsed: 2 });
  });

  it('重置后一路用到上限也会进 reached', () => {
    const state = startOfDay({ carry: 25, baseline: 0, lastUsed: 3 });
    const now = at(2026, 12, 22, 18, 0, 0);
    vi.setSystemTime(now);
    const res = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: reading(55, now - 1000), state });
    expect(res.view).toMatchObject({ status: 'reached', used: 80, remaining: 0 });
  });
});

describe('evaluateDailyQuota — 当天第一次读到数字时已经过了 00:00', () => {
  it('以第一次读到的当起点，并标明「从 HH:MM 起算」', () => {
    const firstAt = at(2026, 12, 22, 9, 30, 0);
    vi.setSystemTime(firstAt);
    const first = evaluateDailyQuota({
      now: firstAt,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(22, firstAt),
      state: null,
    });
    expect(acct(first.state)).toMatchObject({ baseline: 22, baseAt: firstAt, fromMidnight: false });
    expect(first.view).toEqual({
      status: 'normal',
      used: 0,
      limit: 80,
      remaining: 80,
      since: '09:30',
      day: '2026-12-22',
    });

    const later = at(2026, 12, 22, 11, 0, 0);
    vi.setSystemTime(later);
    const second = evaluateDailyQuota({
      now: later,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(30, later),
      state: first.state,
    });
    expect(second.view).toMatchObject({ used: 8, since: '09:30' });
    expect(acct(second.state)?.fromMidnight).toBe(false);
  });

  it('00:00 后第一分钟内读到仍算从 00:00 起算（不显示从 HH:MM）', () => {
    const firstAt = at(2026, 12, 22, 0, 0, 25);
    vi.setSystemTime(firstAt);
    const res = evaluateDailyQuota({
      now: firstAt,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(18, firstAt),
      state: null,
    });
    expect(acct(res.state)).toMatchObject({ baseline: 18, fromMidnight: true, baseAt: at(2026, 12, 22, 0, 0, 0) });
    expect(res.view?.since).toBeNull();
  });

  it('跨日：昨天 23:58 的新鲜读数当 00:00 起点；新的一天用量从 0 重新算', () => {
    const yesterday: DailyQuotaPartnerState = {
      accounts: {
        'acct-A': accountStart({
          day: '2026-12-21',
          baseline: 30,
          lastUsed: 40,
          lastObservedAt: at(2026, 12, 21, 23, 58, 0),
          baseAt: at(2026, 12, 21, 0, 0, 0),
        }),
      },
      active: { accountKey: 'acct-A', since: 0 },
    };
    const now = at(2026, 12, 22, 0, 2, 0);
    vi.setSystemTime(now);
    const res = evaluateDailyQuota({
      now,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(40, at(2026, 12, 21, 23, 58, 0)),
      state: yesterday,
    });
    expect(acct(res.state)).toMatchObject({
      day: '2026-12-22',
      baseline: 40,
      carry: 0,
      fromMidnight: true,
      baseAt: at(2026, 12, 22, 0, 0, 0),
    });
    // yesterday's entry was replaced, not accumulated next to it
    expect(Object.keys(res.state?.accounts ?? {})).toEqual(['acct-A']);
    expect(res.view).toMatchObject({ status: 'normal', used: 0, since: null });

    const later = at(2026, 12, 22, 0, 30, 0);
    vi.setSystemTime(later);
    const next = evaluateDailyQuota({
      now: later,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(42, later),
      state: res.state,
    });
    expect(next.view).toMatchObject({ used: 2 });
  });
});

describe('evaluateDailyQuota — 数字过期或没有：显示未知', () => {
  it('超过 15 分钟没有新读数 → unknown，used 为 null（不是 0，也不是正常/充裕）', () => {
    const freshState = startOfDay({
      baseline: 20,
      lastUsed: 45,
      lastObservedAt: at(2026, 12, 22, 10, 0, 0),
    });
    const within = at(2026, 12, 22, 10, 14, 0);
    vi.setSystemTime(within);
    const fresh = evaluateDailyQuota({
      now: within,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(45, at(2026, 12, 22, 10, 0, 0)),
      state: freshState,
    });
    expect(fresh.view).toMatchObject({ status: 'normal', used: 25 });

    const staleAt = at(2026, 12, 22, 10, 0, 0) + WEEKLY_READING_MAX_AGE_MS + 1000;
    vi.setSystemTime(staleAt);
    const stale = evaluateDailyQuota({
      now: staleAt,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(45, at(2026, 12, 22, 10, 0, 0)),
      state: fresh.state,
    });
    expect(stale.view).toEqual({
      status: 'unknown',
      used: null,
      limit: 80,
      remaining: null,
      since: null,
      day: '2026-12-22',
    });
    expect(stale.view?.used).not.toBe(0);
    expect(stale.view?.status).not.toBe('normal');
    // the stored start is not rewritten by a stale reading
    expect(stale.state).toEqual(fresh.state);
  });

  it('周额度窗口的 resetsAt 已过 → 读数过期 → unknown', () => {
    const now = at(2026, 12, 22, 11, 0, 0);
    vi.setSystemTime(now);
    const res = evaluateDailyQuota({
      now,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(30, now - 60_000, at(2026, 12, 22, 10, 30, 0)),
      state: null,
    });
    expect(res.view).toMatchObject({ status: 'unknown', used: null, remaining: null });
    expect(res.state).toBeNull();
  });

  it('完全没有数字 → unknown（不是 0）', () => {
    const now = at(2026, 12, 22, 8, 0, 0);
    vi.setSystemTime(now);
    const res = evaluateDailyQuota({ now, limit: 50, accountKey: 'acct-A', reading: null, state: null });
    expect(res.state).toBeNull();
    expect(res.view).toEqual({
      status: 'unknown',
      used: null,
      limit: 50,
      remaining: null,
      since: null,
      day: '2026-12-22',
    });
  });

  it('有起点但今天已经没有新鲜数字 → unknown', () => {
    const state = startOfDay({ lastUsed: 45, lastObservedAt: at(2026, 12, 22, 10, 0, 0) });
    const now = at(2026, 12, 22, 12, 0, 0);
    vi.setSystemTime(now);
    const res = evaluateDailyQuota({ now, limit: 80, accountKey: 'acct-A', reading: null, state });
    expect(res.view).toMatchObject({ status: 'unknown', used: null, remaining: null });
  });
});

describe('evaluateDailyQuota — 换账号', () => {
  it('新账号重新记起点，不混用旧账号的用量；同一天切回旧账号接着算', () => {
    const stateA = startOfDay({
      accountKey: 'acct-A',
      baseline: 20,
      lastUsed: 45,
      lastObservedAt: at(2026, 12, 22, 10, 0, 0),
    });
    const now = at(2026, 12, 22, 11, 0, 0);
    vi.setSystemTime(now);
    const switched = evaluateDailyQuota({
      now,
      limit: 80,
      accountKey: 'acct-B',
      reading: reading(12, now),
      state: stateA,
    });
    expect(switched.state?.active).toEqual({ accountKey: 'acct-B', since: now });
    expect(acct(switched.state, 'acct-B')).toMatchObject({
      day: '2026-12-22',
      accountKey: 'acct-B',
      baseline: 12,
      carry: 0,
      lastUsed: 12,
      fromMidnight: false,
      baseAt: now,
    });
    // A's start is kept, untouched, for a same-day switch back
    expect(acct(switched.state, 'acct-A')).toEqual(acct(stateA));
    expect(switched.view).toEqual({
      status: 'normal',
      used: 0,
      limit: 80,
      remaining: 80,
      since: '11:00',
      day: '2026-12-22',
    });

    const later = at(2026, 12, 22, 12, 0, 0);
    vi.setSystemTime(later);
    const next = evaluateDailyQuota({
      now: later,
      limit: 80,
      accountKey: 'acct-B',
      reading: reading(20, later),
      state: switched.state,
    });
    expect(next.view).toMatchObject({ used: 8, since: '11:00' });

    // 切回 A：接着 A 当天早上的起点算（不因换账号清零）
    const back = evaluateDailyQuota({
      now: later,
      limit: 80,
      accountKey: 'acct-A',
      reading: reading(50, later),
      state: next.state,
    });
    expect(back.state?.active).toEqual({ accountKey: 'acct-A', since: later });
    expect(acct(back.state, 'acct-A')).toMatchObject({ baseline: 20, carry: 0, lastUsed: 50 });
    expect(back.view).toMatchObject({ status: 'normal', used: 30, since: null });
  });

  it('换账号后只有切换前的旧读数 → 还不知道新账号今天从多少开始 → unknown，等新读数', () => {
    const stateA = startOfDay({
      accountKey: 'acct-A',
      baseline: 20,
      lastUsed: 45,
      lastObservedAt: at(2026, 12, 21, 23, 59, 0),
    });
    const now = at(2026, 12, 22, 0, 5, 0);
    vi.setSystemTime(now);
    const res = evaluateDailyQuota({
      now,
      limit: 80,
      accountKey: 'acct-B',
      reading: reading(45, at(2026, 12, 21, 23, 59, 0)),
      state: stateA,
    });
    // switch time is recorded; the old reading is not accepted for B
    expect(res.state?.active).toEqual({ accountKey: 'acct-B', since: now });
    expect(acct(res.state, 'acct-B')).toBeUndefined();
    expect(acct(res.state, 'acct-A')).toEqual(acct(stateA));
    expect(res.view).toMatchObject({ status: 'unknown', used: null, remaining: null });

    const freshAt = at(2026, 12, 22, 0, 6, 0);
    vi.setSystemTime(freshAt);
    const fresh = evaluateDailyQuota({
      now: freshAt,
      limit: 80,
      accountKey: 'acct-B',
      reading: reading(7, freshAt),
      state: res.state,
    });
    expect(acct(fresh.state, 'acct-B')).toMatchObject({ accountKey: 'acct-B', baseline: 7, fromMidnight: false });
    expect(fresh.view).toMatchObject({ used: 0, since: '00:06' });
  });
});

describe('evaluateDailyQuota — 没设上限', () => {
  it('limit 为 null 或无效时 view 为 null（画面不变），但仍会记录起点', () => {
    const now = at(2026, 12, 22, 9, 0, 0);
    vi.setSystemTime(now);
    const off = evaluateDailyQuota({
      now,
      limit: null,
      accountKey: 'acct-A',
      reading: reading(10, now),
      state: null,
    });
    expect(off.view).toBeNull();
    expect(acct(off.state)).toMatchObject({ baseline: 10 });

    for (const bad of [0, 101, 1.5, -1, Number.NaN, 80.2]) {
      const res = evaluateDailyQuota({
        now,
        limit: bad,
        accountKey: 'acct-A',
        reading: reading(10, now),
        state: null,
      });
      expect(res.view).toBeNull();
    }
  });
});

describe('dailyQuota helpers', () => {
  it('limit 校验与输入解析：1～100 的整数或关闭', () => {
    expect(isValidDailyLimit(1)).toBe(true);
    expect(isValidDailyLimit(100)).toBe(true);
    expect(isValidDailyLimit(0)).toBe(false);
    expect(isValidDailyLimit(101)).toBe(false);
    expect(isValidDailyLimit(1.5)).toBe(false);
    expect(isValidDailyLimit('50')).toBe(false);
    expect(isValidDailyLimit(Number.NaN)).toBe(false);

    expect(parseDailyLimitInput('')).toBeNull();
    expect(parseDailyLimitInput('   ')).toBeNull();
    expect(parseDailyLimitInput('1')).toBe(1);
    expect(parseDailyLimitInput('100')).toBe(100);
    expect(parseDailyLimitInput(' 50 ')).toBe(50);
    expect(parseDailyLimitInput('0')).toBeUndefined();
    expect(parseDailyLimitInput('101')).toBeUndefined();
    expect(parseDailyLimitInput('1.5')).toBeUndefined();
    expect(parseDailyLimitInput('-1')).toBeUndefined();
    expect(parseDailyLimitInput('abc')).toBeUndefined();
  });

  it('localDayKey / localMidnight / localHm 用本机时区', () => {
    const t = at(2026, 12, 22, 9, 30, 0);
    expect(localDayKey(t)).toBe('2026-12-22');
    expect(localMidnight(t)).toBe(at(2026, 12, 22, 0, 0, 0));
    expect(localHm(t)).toBe('09:30');
  });

  it('weeklyReadingOf 只取 10080 分钟窗口、同一伙伴最新的一笔', () => {
    const rows: WeeklyQuotaRow[] = [
      { partnerId: 'claude', windowMinutes: 300, usedPercent: 80, observedAt: 5000, resetsAt: null },
      { partnerId: 'claude', windowMinutes: WEEKLY_WINDOW_MINUTES, usedPercent: 30, observedAt: 1000, resetsAt: NO_RESET },
      { partnerId: 'claude', windowMinutes: WEEKLY_WINDOW_MINUTES, usedPercent: 32, observedAt: 2000, resetsAt: NO_RESET },
      { partnerId: 'codex', windowMinutes: WEEKLY_WINDOW_MINUTES, usedPercent: 55, observedAt: 3000, resetsAt: null },
    ];
    expect(weeklyReadingOf(rows, 'claude')).toEqual({ usedPercent: 32, observedAt: 2000, resetsAt: NO_RESET });
    expect(weeklyReadingOf(rows, 'codex')).toEqual({ usedPercent: 55, observedAt: 3000, resetsAt: null });
    expect(weeklyReadingOf(rows, 'gemini')).toBeNull();
    expect(weeklyReadingOf([], 'claude')).toBeNull();
    expect(weeklyReadingOf(null, 'claude')).toBeNull();

    expect(weeklyReadingsOf(rows)).toEqual([
      { partnerId: 'claude', usedPercent: 32, observedAt: 2000, resetsAt: NO_RESET },
      { partnerId: 'codex', usedPercent: 55, observedAt: 3000, resetsAt: null },
    ]);
  });
});
