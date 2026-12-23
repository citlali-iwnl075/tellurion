// @vitest-environment node
// S402 review fixes (lead's r.ts scenarios):
//  1. small jitter (40→41→40) must not count as a weekly reset
//  2. a late, older reading (observedAt < lastObservedAt) is ignored completely
//  3. after an account switch old-account numbers never become the new account's baseline
//  4. switching A→B→A on the same day continues A's usage (starts are per partner + account)
//  5. read errors other than ENOENT/corrupt → STORAGE without writing; corrupt file is renamed to a backup first
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateDailyQuota,
  type DailyQuotaStart,
} from '../../src/shared/quota/dailyQuota';
import {
  DAILY_QUOTA_FILE,
  createDailyQuotaStore,
  type DailyQuotaFs,
} from '../../src/main/duty/dailyQuotaSettings';

const realFs = fsp as unknown as DailyQuotaFs;
const tempDirs: string[] = [];

const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s).getTime();

const NO_RESET = at(2026, 12, 29, 0, 0, 0);
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

async function makeDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-daily-quota-review-'));
  tempDirs.push(dir);
  return dir;
}

type EvalState = Parameters<typeof evaluateDailyQuota>[0]['state'];

function ev(opts: {
  now: number;
  state: EvalState;
  used?: number | null;
  observedAt?: number | null;
  resetsAt?: number | null;
  accountKey?: string;
  limit?: number | null;
}) {
  return evaluateDailyQuota({
    now: opts.now,
    limit: opts.limit === undefined ? 20 : opts.limit,
    accountKey: opts.accountKey ?? 'acct-A',
    reading:
      opts.used === undefined
        ? null
        : {
            usedPercent: opts.used,
            observedAt: opts.observedAt === undefined ? opts.now : opts.observedAt,
            resetsAt: opts.resetsAt === undefined ? NO_RESET : opts.resetsAt,
          },
    state: opts.state,
  });
}

/** Reads one account's start out of the (partner → accounts → start) state regardless of its TS type. */
function accountStart(state: unknown, accountKey = 'acct-A'): Record<string, unknown> | undefined {
  const partnerState = state as { accounts?: Record<string, Record<string, unknown>> } | null;
  return partnerState?.accounts?.[accountKey];
}

function accountKeysOf(state: unknown): string[] {
  const partnerState = state as { accounts?: Record<string, unknown> } | null;
  return Object.keys(partnerState?.accounts ?? {});
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(2026, 12, 22, 9, 0, 0));
});

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

// ---------------------------------------------------------------------------
// 1. small jitter must not be a reset
// ---------------------------------------------------------------------------
describe('review #1 — 数字小幅回落不算重置', () => {
  const t0 = at(2026, 12, 22, 9, 0, 0);

  function start40(limit = 20) {
    const first = ev({ now: t0, used: 40, observedAt: t0, state: null, limit });
    expect(first.view?.used).toBe(0);
    return first;
  }

  it('40 → 41 → 40（resetsAt 没变）→ 今天已用 1，不是 41，也不算 reached', () => {
    const a = start40();
    const b = ev({ now: t0 + 5 * MIN, used: 41, observedAt: t0 + 5 * MIN, state: a.state });
    expect(b.view).toMatchObject({ status: 'normal', used: 1 });
    const c = ev({ now: t0 + 6 * MIN, used: 40, observedAt: t0 + 6 * MIN, state: b.state });
    expect(c.view).toMatchObject({ status: 'normal', used: 1, limit: 20 });
    // lastUsed keeps the larger value (41)
    expect(accountStart(c.state)?.lastUsed).toBe(41);
  });

  it('resetsAt 比旧值晚 1 小时以上 → 算重置（就算数字没变小）', () => {
    const a = start40(80);
    const b = ev({
      now: t0 + 5 * MIN,
      used: 41,
      observedAt: t0 + 5 * MIN,
      state: a.state,
      limit: 80,
    });
    expect(b.view?.used).toBe(1);
    // new weekly window (resetsAt moved +2h), number stays 40
    const c = ev({
      now: t0 + 6 * MIN,
      used: 40,
      observedAt: t0 + 6 * MIN,
      resetsAt: NO_RESET + 2 * HOUR,
      state: b.state,
      limit: 80,
    });
    // reset: the 1% used before the reset stays, the new window starts at 40 → 1 + 40 = 41
    expect(c.view).toMatchObject({ status: 'normal', used: 41 });
    expect(accountStart(c.state)?.baseline).toBe(0);
  });

  it('resetsAt 只晚不到 1 小时且数字没怎么掉 → 不算重置', () => {
    const a = start40(80);
    const b = ev({ now: t0 + 5 * MIN, used: 41, observedAt: t0 + 5 * MIN, state: a.state, limit: 80 });
    const c = ev({
      now: t0 + 6 * MIN,
      used: 41,
      observedAt: t0 + 6 * MIN,
      resetsAt: NO_RESET + 30 * MIN,
      state: b.state,
      limit: 80,
    });
    expect(c.view?.used).toBe(1);
  });

  it('下降超过 5 个百分点（没 resetsAt 变化）→ 算重置', () => {
    const t0b = at(2026, 12, 22, 10, 0, 0);
    // baseline 20, then 45 → used 25, then 39 (drop 6 > 5) → reset: 25 + 39 = 64
    const a = ev({ now: t0b, used: 20, observedAt: t0b, state: null, limit: 100 });
    const b = ev({ now: t0b + 5 * MIN, used: 45, observedAt: t0b + 5 * MIN, state: a.state, limit: 100 });
    expect(b.view?.used).toBe(25);
    const c = ev({ now: t0b + 6 * MIN, used: 39, observedAt: t0b + 6 * MIN, state: b.state, limit: 100 });
    expect(c.view).toMatchObject({ status: 'normal', used: 64 });
    expect(accountStart(c.state)?.carry).toBe(25);
    expect(accountStart(c.state)?.baseline).toBe(0);
    expect(accountStart(c.state)?.lastUsed).toBe(39);
  });

  it('下降刚好 5 个百分点不算重置；下降 5.1 才算', () => {
    const a = ev({ now: t0, used: 10, observedAt: t0, state: null, limit: 100 });
    const b = ev({ now: t0 + 5 * MIN, used: 45, observedAt: t0 + 5 * MIN, state: a.state, limit: 100 });
    expect(b.view?.used).toBe(35);

    const five = ev({ now: t0 + 6 * MIN, used: 40, observedAt: t0 + 6 * MIN, state: b.state, limit: 100 });
    expect(five.view?.used).toBe(35); // no reset, keeps 45
    expect(accountStart(five.state)?.lastUsed).toBe(45);
    expect(accountStart(five.state)?.baseline).toBe(10);

    const overFive = ev({ now: t0 + 7 * MIN, used: 39.9, observedAt: t0 + 7 * MIN, state: b.state, limit: 100 });
    // drop 5.1 > 5 → reset → 35 + 39.9 = 74.9
    expect(overFive.view?.used).toBe(74.9);
    expect(accountStart(overFive.state)?.carry).toBe(35);
  });
});

// ---------------------------------------------------------------------------
// 2. a late, older reading is ignored
// ---------------------------------------------------------------------------
describe('review #2 — 较旧的读数晚到要整笔忽略', () => {
  const t0 = at(2026, 12, 22, 9, 0, 0);

  it('40 → 45，然后晚到的 42（observedAt 更早）不算重置、不改 lastUsed / lastObservedAt', () => {
    const a = ev({ now: t0, used: 40, observedAt: t0, state: null, limit: 20 });
    const b = ev({ now: t0 + 5 * MIN, used: 45, observedAt: t0 + 5 * MIN, state: a.state, limit: 20 });
    expect(b.view?.used).toBe(5);

    const late = ev({
      now: t0 + 6 * MIN,
      used: 42,
      observedAt: t0 + 1 * MIN,
      state: b.state,
      limit: 20,
    });
    expect(late.view).toMatchObject({ status: 'normal', used: 5, limit: 20 });
    expect(accountStart(late.state)?.lastUsed).toBe(45);
    expect(accountStart(late.state)?.lastObservedAt).toBe(t0 + 5 * MIN);
    // state is untouched by an ignored reading
    expect(late.state).toBe(b.state);
  });

  it('晚到的读数就算数字很小（像重置）也忽略：40 → 45，晚到 5（更早的 observedAt）→ 还是 5', () => {
    const a = ev({ now: t0, used: 40, observedAt: t0, state: null, limit: 20 });
    const b = ev({ now: t0 + 5 * MIN, used: 45, observedAt: t0 + 5 * MIN, state: a.state, limit: 20 });
    const late = ev({ now: t0 + 6 * MIN, used: 5, observedAt: t0 + 4 * MIN, state: b.state, limit: 20 });
    expect(late.view).toMatchObject({ status: 'normal', used: 5 });
    expect(accountStart(late.state)?.carry).toBe(0);
    expect(accountStart(late.state)?.baseline).toBe(40);
  });
});

// ---------------------------------------------------------------------------
// 3. account switch: old account's numbers never become the new baseline
// ---------------------------------------------------------------------------
describe('review #3 — 换账号只收切换之后的读数，旧账号的数字绝不当新账号起点', () => {
  it('主进程第一次发现账号键变了时记下时间；之前的读数（哪怕是今天的）一律不收 → unknown', async () => {
    const dir = await makeDir();
    let account = 'acct-A';
    const store = createDailyQuotaStore({ userDataPath: dir, accountKeys: () => ({ claude: account }) });
    await store.setLimit('claude', 80);

    const t0 = at(2026, 12, 22, 9, 0, 0);
    vi.setSystemTime(t0);
    const a = await store.observe([{ partnerId: 'claude', usedPercent: 80, observedAt: t0, resetsAt: NO_RESET }]);
    expect(a.ok && a.data.views.claude).toMatchObject({ status: 'normal', used: 0, since: '09:00' });

    // 10:00: account switches to B; the only reading is B's 25 observed at 09:30 (before the switch)
    account = 'acct-B';
    const switchAt = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(switchAt);
    const oldNumber = await store.observe([
      { partnerId: 'claude', usedPercent: 25, observedAt: at(2026, 12, 22, 9, 30, 0), resetsAt: NO_RESET },
    ]);
    expect(oldNumber.ok).toBe(true);
    if (oldNumber.ok) {
      expect(oldNumber.data.views.claude).toEqual({
        status: 'unknown',
        used: null,
        limit: 80,
        remaining: null,
        since: null,
        day: '2026-12-22',
      });
      // A's start stays stored for A (same-day switch back), no B start yet
      expect(accountStart(oldNumber.data.starts.claude, 'acct-A')).toMatchObject({ baseline: 80 });
      expect(accountStart(oldNumber.data.starts.claude, 'acct-B')).toBeUndefined();
    }

    // read() with no new reading is unknown too — never recomputed from A's 80
    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.data.views.claude).toMatchObject({ status: 'unknown', used: null, remaining: null });

    // a reading observed 1 minute before the switch is still rejected (switch time is fixed at 10:00)
    const t1 = at(2026, 12, 22, 10, 1, 0);
    vi.setSystemTime(t1);
    const stillOld = await store.observe([
      { partnerId: 'claude', usedPercent: 26, observedAt: at(2026, 12, 22, 9, 59, 0), resetsAt: NO_RESET },
    ]);
    expect(stillOld.ok && stillOld.data.views.claude).toMatchObject({ status: 'unknown', used: null });

    // 11:00: a fresh reading for B (observed after the switch) becomes B's start point
    const t2 = at(2026, 12, 22, 11, 0, 0);
    vi.setSystemTime(t2);
    const fresh = await store.observe([{ partnerId: 'claude', usedPercent: 30, observedAt: t2, resetsAt: NO_RESET }]);
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      expect(accountStart(fresh.data.starts.claude, 'acct-B')).toMatchObject({ baseline: 30, carry: 0 });
      expect(fresh.data.views.claude).toMatchObject({ status: 'normal', used: 0, since: '11:00' });
    }

    const t3 = at(2026, 12, 22, 11, 5, 0);
    vi.setSystemTime(t3);
    const grown = await store.observe([{ partnerId: 'claude', usedPercent: 35, observedAt: t3, resetsAt: NO_RESET }]);
    expect(grown.ok && grown.data.views.claude).toMatchObject({ status: 'normal', used: 5 });
  });
});

// ---------------------------------------------------------------------------
// 4. A → B → A on the same day keeps A's usage
// ---------------------------------------------------------------------------
describe('review #4 — 起点按「伙伴＋账号」分别存：同一天换回来接着算', () => {
  const t0 = at(2026, 12, 22, 9, 0, 0);

  it('纯函数：A 40→55，B 10，再回 A 55 → 今天已用仍是 15', () => {
    const a = ev({ now: t0, used: 40, observedAt: t0, state: null, limit: 80 });
    const a2 = ev({ now: t0 + 5 * MIN, used: 55, observedAt: t0 + 5 * MIN, state: a.state, limit: 80 });
    expect(a2.view?.used).toBe(15);

    const b = ev({
      now: t0 + 6 * MIN,
      accountKey: 'acct-B',
      used: 10,
      observedAt: t0 + 6 * MIN,
      state: a2.state,
      limit: 80,
    });
    expect(b.view).toMatchObject({ status: 'normal', used: 0, since: '09:06' });

    const backA = ev({
      now: t0 + 9 * MIN,
      accountKey: 'acct-A',
      used: 55,
      observedAt: t0 + 9 * MIN,
      state: b.state,
      limit: 80,
    });
    expect(backA.view).toMatchObject({ status: 'normal', used: 15, since: '09:00' });

    const aMore = ev({
      now: t0 + 10 * MIN,
      accountKey: 'acct-A',
      used: 58,
      observedAt: t0 + 10 * MIN,
      state: backA.state,
      limit: 80,
    });
    expect(aMore.view?.used).toBe(18);
  });

  it('纯函数：换回 A 后掉到上限也照样算（不能换一次号就把用量清零）', () => {
    const a = ev({ now: t0, used: 40, observedAt: t0, state: null, limit: 20 });
    const a2 = ev({ now: t0 + 5 * MIN, used: 60, observedAt: t0 + 5 * MIN, state: a.state, limit: 20 });
    expect(a2.view).toMatchObject({ status: 'reached', used: 20 });
    const b = ev({ now: t0 + 6 * MIN, accountKey: 'acct-B', used: 5, observedAt: t0 + 6 * MIN, state: a2.state, limit: 20 });
    expect(b.view).toMatchObject({ status: 'normal', used: 0 });
    const backA = ev({ now: t0 + 9 * MIN, accountKey: 'acct-A', used: 60, observedAt: t0 + 9 * MIN, state: b.state, limit: 20 });
    expect(backA.view).toMatchObject({ status: 'reached', used: 20 });
  });

  it('store：A 用到 15 → 换 B（used 0）→ 换回 A 接着算 15', async () => {
    const dir = await makeDir();
    let account = 'acct-A';
    const store = createDailyQuotaStore({ userDataPath: dir, accountKeys: () => ({ claude: account }) });
    await store.setLimit('claude', 80);

    vi.setSystemTime(t0);
    await store.observe([{ partnerId: 'claude', usedPercent: 40, observedAt: t0, resetsAt: NO_RESET }]);
    const t1 = t0 + 5 * MIN;
    vi.setSystemTime(t1);
    const used15 = await store.observe([{ partnerId: 'claude', usedPercent: 55, observedAt: t1, resetsAt: NO_RESET }]);
    expect(used15.ok && used15.data.views.claude).toMatchObject({ status: 'normal', used: 15 });

    account = 'acct-B';
    const t2 = t0 + 6 * MIN;
    vi.setSystemTime(t2);
    const b = await store.observe([{ partnerId: 'claude', usedPercent: 10, observedAt: t2, resetsAt: NO_RESET }]);
    expect(b.ok && b.data.views.claude).toMatchObject({ status: 'normal', used: 0 });

    account = 'acct-A';
    const t3 = t0 + 9 * MIN;
    vi.setSystemTime(t3);
    const back = await store.observe([{ partnerId: 'claude', usedPercent: 55, observedAt: t3, resetsAt: NO_RESET }]);
    expect(back.ok).toBe(true);
    if (back.ok) {
      expect(back.data.views.claude).toMatchObject({ status: 'normal', used: 15 });
      expect(accountStart(back.data.starts.claude, 'acct-A')).toMatchObject({ baseline: 40, lastUsed: 55 });
      expect(accountStart(back.data.starts.claude, 'acct-B')).toMatchObject({ baseline: 10 });
    }
  });

  it('跨日：旧一天的账号纪录清掉，不越积越多', () => {
    const a = ev({ now: at(2026, 12, 22, 23, 0, 0), used: 40, observedAt: at(2026, 12, 22, 23, 0, 0), state: null, limit: 80 });
    const b = ev({
      now: at(2026, 12, 22, 23, 5, 0),
      accountKey: 'acct-B',
      used: 10,
      observedAt: at(2026, 12, 22, 23, 5, 0),
      state: a.state,
      limit: 80,
    });
    const aLate = ev({
      now: at(2026, 12, 22, 23, 58, 0),
      accountKey: 'acct-A',
      used: 42,
      observedAt: at(2026, 12, 22, 23, 58, 0),
      state: b.state,
      limit: 80,
    });
    expect(accountKeysOf(aLate.state).sort()).toEqual(['acct-A', 'acct-B']);

    const nextDay = ev({
      now: at(2026, 12, 23, 0, 2, 0),
      accountKey: 'acct-A',
      used: 42,
      observedAt: at(2026, 12, 22, 23, 58, 0),
      state: aLate.state,
      limit: 80,
    });
    expect(accountKeysOf(nextDay.state)).toEqual(['acct-A']);
    expect(accountStart(nextDay.state)?.day).toBe('2026-12-23');
  });

  it('旧格式（version 1 扁平 starts）的档案读得回来，写下时变新格式并保留旧起点', async () => {
    const dir = await makeDir();
    const oldStart: DailyQuotaStart = {
      day: '2026-12-22',
      accountKey: 'system',
      baseline: 20,
      carry: 0,
      lastUsed: 45,
      lastObservedAt: at(2026, 12, 22, 9, 20, 0),
      lastResetsAt: NO_RESET,
      baseAt: at(2026, 12, 22, 0, 0, 0),
      fromMidnight: true,
    };
    await fsp.writeFile(
      join(dir, DAILY_QUOTA_FILE),
      JSON.stringify({ version: 1, limits: { claude: 80 }, starts: { claude: oldStart } }),
      'utf8'
    );
    vi.setSystemTime(at(2026, 12, 22, 9, 30, 0));
    const store = createDailyQuotaStore({ userDataPath: dir });
    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.data.limits).toEqual({ claude: 80 });
      expect(accountStart(read.data.starts.claude, 'system')).toEqual(oldStart);
      expect(read.data.views.claude).toMatchObject({ status: 'normal', used: 25, limit: 80 });
    }

    const saved = await store.setLimit('codex', 50);
    expect(saved.ok).toBe(true);
    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8'));
    expect(raw.version).toBe(2);
    expect(raw.limits).toEqual({ claude: 80, codex: 50 });
    expect(raw.starts.claude.accounts.system).toEqual(oldStart);
    // no backup file (the old format is readable, not corrupt)
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);
  });
});

// ---------------------------------------------------------------------------
// 5. storage errors / corrupt backup
// ---------------------------------------------------------------------------
describe('review #5 — 读档错误不当成空设定；坏档先留底再写新的', () => {
  it('档案被占用（EACCES）时 read / observe / setLimit 都回 STORAGE，且不写档、不洗掉别人的上限', async () => {
    const dir = await makeDir();
    const seed = createDailyQuotaStore({ userDataPath: dir });
    await seed.setLimit('claude', 80);
    await seed.setLimit('codex', 50);
    const before = await fsp.readFile(join(dir, DAILY_QUOTA_FILE), 'utf8');

    for (const code of ['EACCES', 'EBUSY', 'EPERM', 'EMFILE']) {
      const fs: DailyQuotaFs = {
        ...realFs,
        readFile: async () => {
          throw Object.assign(new Error(code), { code });
        },
      };
      const store = createDailyQuotaStore({ userDataPath: dir, fs });
      expect(await store.read()).toEqual({ ok: false, code: 'STORAGE' });
      expect(await store.observe([{ partnerId: 'claude', usedPercent: 22, observedAt: Date.now(), resetsAt: NO_RESET }])).toEqual({
        ok: false,
        code: 'STORAGE',
      });
      expect(await store.setLimit('claude', 10)).toEqual({ ok: false, code: 'STORAGE' });
      expect(await store.setLimit('gemini', 30)).toEqual({ ok: false, code: 'STORAGE' });
      expect(await store.setLimit('claude', null)).toEqual({ ok: false, code: 'STORAGE' });
    }
    // file untouched, no temp / backup files created
    expect(await fsp.readFile(join(dir, DAILY_QUOTA_FILE), 'utf8')).toBe(before);
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);
    expect(JSON.parse(before).limits).toEqual({ claude: 80, codex: 50 });
  });

  it('坏 JSON：先把原档改名留底，再写新的', async () => {
    const dir = await makeDir();
    const broken = '{"version":2,"limits":{"claude":';
    await fsp.writeFile(join(dir, DAILY_QUOTA_FILE), broken, 'utf8');
    const store = createDailyQuotaStore({ userDataPath: dir });
    const saved = await store.setLimit('claude', 40);
    expect(saved).toMatchObject({ ok: true, data: { limits: { claude: 40 } } });

    const files = await fsp.readdir(dir);
    const backups = files.filter((f) => f.startsWith(`${DAILY_QUOTA_FILE}.corrupt-`));
    expect(backups).toHaveLength(1);
    expect(await fsp.readFile(join(dir, backups[0]), 'utf8')).toBe(broken);
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toMatchObject({
      version: 2,
      limits: { claude: 40 },
    });
    expect(files.sort()).toEqual([DAILY_QUOTA_FILE, backups[0]].sort());
  });

  it('非对象 / 未知版本的内容也算坏档：留底再写', async () => {
    for (const broken of ['[]', '"text"', '123', JSON.stringify({ version: 99, limits: { claude: 50 } })]) {
      const dir = await makeDir();
      await fsp.writeFile(join(dir, DAILY_QUOTA_FILE), broken, 'utf8');
      const store = createDailyQuotaStore({ userDataPath: dir });
      const saved = await store.setLimit('codex', 30);
      expect(saved).toMatchObject({ ok: true, data: { limits: { codex: 30 } } });
      const files = await fsp.readdir(dir);
      const backups = files.filter((f) => f.startsWith(`${DAILY_QUOTA_FILE}.corrupt-`));
      expect(backups).toHaveLength(1);
      expect(await fsp.readFile(join(dir, backups[0]), 'utf8')).toBe(broken);
      expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toMatchObject({ version: 2, limits: { codex: 30 } });
    }
  });

  it('read() 遇到坏档仍容错回空快照、不抛错，也不写档（等下次写再留底）', async () => {
    const dir = await makeDir();
    await fsp.writeFile(join(dir, DAILY_QUOTA_FILE), '{not json', 'utf8');
    const store = createDailyQuotaStore({ userDataPath: dir });
    expect(await store.read()).toEqual({ ok: true, data: { limits: {}, starts: {}, views: {} } });
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);
    expect(await fsp.readFile(store.file, 'utf8')).toBe('{not json');
  });

  it('只是个别栏位坏掉不算坏档：不留底、只丢坏栏位', async () => {
    const dir = await makeDir();
    await fsp.writeFile(
      join(dir, DAILY_QUOTA_FILE),
      JSON.stringify({ version: 2, limits: { claude: 'bad', codex: 50 }, starts: { claude: 'nope' } }),
      'utf8'
    );
    const store = createDailyQuotaStore({ userDataPath: dir });
    const saved = await store.setLimit('claude', 40);
    expect(saved).toMatchObject({ ok: true, data: { limits: { claude: 40, codex: 50 } } });
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);
  });
});

// ---------------------------------------------------------------------------
// 6. review follow-up: empty accounts + valid active must survive sanitizing
// ---------------------------------------------------------------------------
describe('review #6 — accounts 空但 active 有效时保留（午夜清空后不忘换账号时间）', () => {
  it('active.since 保留：早于 since 的旧账号读数仍被拒绝，之后的才收', async () => {
    const dir = await makeDir();
    const tSwitch = at(2026, 12, 22, 0, 0, 30);
    // just after midnight: yesterday's starts are gone, but the account switched at 00:00:30
    await fsp.writeFile(
      join(dir, DAILY_QUOTA_FILE),
      JSON.stringify({
        version: 2,
        limits: { claude: 80 },
        starts: { claude: { accounts: {}, active: { accountKey: 'acct-B', since: tSwitch } } },
      }),
      'utf8'
    );
    const store = createDailyQuotaStore({ userDataPath: dir, accountKeys: { claude: 'acct-B' } });
    vi.setSystemTime(tSwitch + 60 * 1000); // 00:01:30
    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.data.starts.claude?.active).toEqual({ accountKey: 'acct-B', since: tSwitch });
      expect(read.data.views.claude).toMatchObject({ status: 'unknown', used: null });
    }

    // old-account reading observed 10 minutes before the switch (still "fresh" in wall time) → rejected
    const oldNumber = await store.observe([
      { partnerId: 'claude', usedPercent: 25, observedAt: tSwitch - 10 * MIN, resetsAt: NO_RESET },
    ]);
    expect(oldNumber.ok).toBe(true);
    if (oldNumber.ok) {
      expect(oldNumber.data.views.claude).toMatchObject({ status: 'unknown', used: null });
      expect(oldNumber.data.starts.claude?.active).toEqual({ accountKey: 'acct-B', since: tSwitch });
      expect(accountStart(oldNumber.data.starts.claude, 'acct-B')).toBeUndefined();
    }

    // a reading observed after the switch is accepted as B's start
    const fresh = await store.observe([
      { partnerId: 'claude', usedPercent: 30, observedAt: tSwitch + 10 * 1000, resetsAt: NO_RESET },
    ]);
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      expect(accountStart(fresh.data.starts.claude, 'acct-B')).toMatchObject({ baseline: 30 });
      expect(fresh.data.views.claude).toMatchObject({ status: 'normal', used: 0 });
    }
  });

  it('读档后写下时也不把空的 active 状态洗掉', async () => {
    const dir = await makeDir();
    const tSwitch = at(2026, 12, 22, 0, 0, 30);
    await fsp.writeFile(
      join(dir, DAILY_QUOTA_FILE),
      JSON.stringify({
        version: 2,
        limits: { claude: 80 },
        starts: { claude: { accounts: {}, active: { accountKey: 'acct-B', since: tSwitch } } },
      }),
      'utf8'
    );
    const store = createDailyQuotaStore({ userDataPath: dir, accountKeys: { claude: 'acct-B' } });
    vi.setSystemTime(tSwitch + 60 * 1000);
    const saved = await store.setLimit('codex', 40);
    expect(saved.ok).toBe(true);
    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8'));
    expect(raw.limits).toEqual({ claude: 80, codex: 40 });
    expect(raw.starts.claude.active).toEqual({ accountKey: 'acct-B', since: tSwitch });
  });
});
