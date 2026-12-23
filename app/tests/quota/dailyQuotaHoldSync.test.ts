// @vitest-environment node
// S402 step 2 (app half): daily-limit hold list → service (`POST /v1/internal/partner-daily-holds`).
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDailyQuotaStore, type DailyQuotaStore } from '../../src/main/duty/dailyQuotaSettings';
import {
  PARTNER_DAILY_HOLDS_PATH,
  createDailyQuotaHoldSync,
  type DailyQuotaHoldClient,
} from '../../src/main/duty/dailyQuotaHoldSync';
import {
  dailyQuotaHolds,
  nextLocalMidnight,
  type DailyQuotaHold,
  type DailyQuotaReading,
  type DailyQuotaView,
} from '../../src/shared/quota/dailyQuota';

const tempDirs: string[] = [];
const stores: DailyQuotaStore[] = [];

/** Local wall-clock time → epoch ms. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s).getTime();

const NO_RESET = at(2026, 12, 29, 0, 0, 0);
const TOMORROW_MIDNIGHT = at(2026, 12, 23, 0, 0, 0);

async function makeDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-daily-holds-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  stores.length = 0;
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
});

/** Let fs promises + chained microtasks settle (real timers; no fake timers here). */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 2));
}

type Call = { path: string; method: 'POST'; body: { holds: DailyQuotaHold[] } };

function fakeClient(impl?: (call: Call) => Promise<unknown>): {
  client: DailyQuotaHoldClient;
  calls: Call[];
  request: ReturnType<typeof vi.fn>;
} {
  const calls: Call[] = [];
  const request = vi.fn(async (path: string, method: 'POST', body: { holds: DailyQuotaHold[] }) => {
    const call = { path, method, body };
    calls.push(call);
    if (impl) return impl(call);
    return { ok: true };
  });
  return {
    client: { request } as unknown as DailyQuotaHoldClient,
    calls,
    request,
  };
}

/** Deterministic timer: records what the sync armed so tests can fire "midnight" themselves. */
function manualSchedule(): {
  schedule: (fn: () => void, delayMs: number) => () => void;
  latest: () => { fn: () => void; delay: number } | undefined;
} {
  const entries: { fn: () => void; delay: number; cancelled: boolean }[] = [];
  const schedule = (fn: () => void, delayMs: number): (() => void) => {
    const entry = { fn, delay: delayMs, cancelled: false };
    entries.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  const latest = () => {
    const alive = entries.filter((e) => !e.cancelled);
    return alive[alive.length - 1];
  };
  return { schedule, latest };
}

function reading(usedPercent: number, observedAt: number): DailyQuotaReading {
  return { partnerId: 'claude', usedPercent, observedAt, resetsAt: NO_RESET };
}

/**
 * Real store + controlled clock: 00:00:30 first reading 20% (becomes the baseline) → 10:00
 * reading 80% with limit 50 → used 60% → `reached`.
 */
async function setup(options: { limit?: number | null } = {}): Promise<{
  store: DailyQuotaStore;
  clock: { now: number };
}> {
  const dir = await makeDir();
  const clock = { now: at(2026, 12, 22, 0, 0, 30) };
  const store = createDailyQuotaStore({
    userDataPath: dir,
    now: () => clock.now,
    accountKeys: { claude: 'acct-A' },
  });
  stores.push(store);
  if (options.limit !== null) await store.setLimit('claude', options.limit ?? 50);
  await store.observe([reading(20, clock.now)]);
  clock.now = at(2026, 12, 22, 10, 0, 0);
  return { store, clock };
}

async function reach(store: DailyQuotaStore, clock: { now: number }): Promise<void> {
  const result = await store.observe([reading(80, clock.now)]);
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.data.views.claude?.status).toBe('reached');
}

describe('dailyQuotaHolds / nextLocalMidnight (纯函数)', () => {
  const view = (status: DailyQuotaView['status'], day = '2026-12-22'): DailyQuotaView => ({
    status,
    used: status === 'unknown' ? null : 60,
    limit: 50,
    remaining: status === 'unknown' ? null : 0,
    since: null,
    day,
  });

  it('只列 reached；near / unknown / normal 都不列；按 partnerId 排序；until 是本机明天 00:00', () => {
    const views: Record<string, DailyQuotaView> = {
      zed: view('reached'),
      near: view('near'),
      unknown: view('unknown'),
      normal: view('normal'),
      alpha: view('reached'),
    };
    expect(dailyQuotaHolds(views, at(2026, 12, 22, 10, 0, 0))).toEqual([
      { partnerId: 'alpha', until: TOMORROW_MIDNIGHT },
      { partnerId: 'zed', until: TOMORROW_MIDNIGHT },
    ]);
  });

  it('没有上限（views 为空 / null）→ 空名单', () => {
    expect(dailyQuotaHolds({}, at(2026, 12, 22, 10, 0, 0))).toEqual([]);
    expect(dailyQuotaHolds(null, at(2026, 12, 22, 10, 0, 0))).toEqual([]);
    expect(dailyQuotaHolds(undefined, at(2026, 12, 22, 10, 0, 0))).toEqual([]);
  });

  it('过了午夜，昨天的 reached 视图不再列（全放行）；直到 23:59:59 仍列', () => {
    const views = { claude: view('reached', '2026-12-22') };
    expect(dailyQuotaHolds(views, at(2026, 12, 22, 23, 59, 59))).toEqual([
      { partnerId: 'claude', until: TOMORROW_MIDNIGHT },
    ]);
    expect(dailyQuotaHolds(views, at(2026, 12, 23, 0, 0, 0))).toEqual([]);
  });

  it('nextLocalMidnight 是下一个本机 00:00（跨月/跨年也对）', () => {
    expect(nextLocalMidnight(at(2026, 12, 22, 0, 0, 0))).toBe(TOMORROW_MIDNIGHT);
    expect(nextLocalMidnight(at(2026, 12, 31, 23, 59, 59))).toBe(at(2027, 1, 1, 0, 0, 0));
  });
});

describe('createDailyQuotaHoldSync — 合同与时机', () => {
  it('service 连上时送完整名单：只有 reached；空名单也送（代表全部放行）', async () => {
    const { store, clock } = await setup();
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });

    const fake = fakeClient();
    sync.connect(fake.client);
    await settle();
    // 还没到上限：送空名单。
    expect(fake.calls).toEqual([
      { path: PARTNER_DAILY_HOLDS_PATH, method: 'POST', body: { holds: [] } },
    ]);

    await reach(store, clock);
    await settle();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]).toEqual({
      path: PARTNER_DAILY_HOLDS_PATH,
      method: 'POST',
      body: { holds: [{ partnerId: 'claude', until: TOMORROW_MIDNIGHT }] },
    });
    sync.dispose();
  });

  it('名单没变时不重送；名单变了才送', async () => {
    const { store, clock } = await setup();
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });
    await reach(store, clock);

    const fake = fakeClient();
    sync.connect(fake.client);
    await settle();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].body.holds).toEqual([{ partnerId: 'claude', until: TOMORROW_MIDNIGHT }]);

    // 读数更新但仍是 reached → 名单相同，不再送。
    await store.observe([reading(85, clock.now)]);
    await settle();
    expect(fake.calls).toHaveLength(1);

    // 关闭上限 → 名单变空，送空名单。
    await store.setLimit('claude', null);
    await settle();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].body).toEqual({ holds: [] });
    sync.dispose();
  });

  it('service 重新连上时再送一次完整名单（即使与上次相同）', async () => {
    const { store, clock } = await setup();
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });
    await reach(store, clock);

    const first = fakeClient();
    sync.connect(first.client);
    await settle();
    expect(first.calls).toHaveLength(1);

    sync.disconnect();
    // 断线期间不送。
    await store.observe([reading(81, clock.now)]);
    await settle();
    expect(first.calls).toHaveLength(1);

    const second = fakeClient();
    sync.connect(second.client);
    await settle();
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0].body).toEqual({
      holds: [{ partnerId: 'claude', until: TOMORROW_MIDNIGHT }],
    });
    sync.dispose();
  });

  it('404 安静略过：不抛错、不重送同一个名单；名单变了再试；重连也会再试', async () => {
    const { store, clock } = await setup();
    await reach(store, clock);
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });

    const notFound = Object.assign(new Error('not found'), { status: 404 });
    const fake = fakeClient(() => Promise.reject(notFound));
    sync.connect(fake.client);
    await settle();
    expect(fake.calls).toHaveLength(1);

    // 同一个名单更新：404 已经静默记下，不再重复请求。
    await store.observe([reading(85, clock.now)]);
    await settle();
    expect(fake.calls).toHaveLength(1);

    // 名单变了：再试一次（还是 404，继续安静）。
    await store.setLimit('claude', null);
    await settle();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].body).toEqual({ holds: [] });
    expect(fake.request).toHaveBeenCalledTimes(2);

    // 重连：即使名单相同也再送一次。
    sync.disconnect();
    const again = fakeClient(() => Promise.reject(notFound));
    sync.connect(again.client);
    await settle();
    expect(again.calls).toHaveLength(1);
    expect(again.calls[0].body).toEqual({ holds: [] });
    sync.dispose();
  });

  it('送失败不狂重试：不排重试定时器；等下一次更新（即使名单没变）再送；成功后不再重复', async () => {
    const { store, clock } = await setup();
    await reach(store, clock);
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });

    let fail = true;
    const fake = fakeClient(() => (fail ? Promise.reject(new Error('boom')) : Promise.resolve({ ok: true })));
    sync.connect(fake.client);
    await settle();
    expect(fake.calls).toHaveLength(1);

    // 等一段真实时间：没有任何短定时重试（只有午夜那个定时器）。
    await new Promise((r) => setTimeout(r, 40));
    expect(fake.calls).toHaveLength(1);

    // 下一次 store 更新：名单相同也会重送一次，这次成功。
    fail = false;
    await store.observe([reading(85, clock.now)]);
    await settle();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].body).toEqual({
      holds: [{ partnerId: 'claude', until: TOMORROW_MIDNIGHT }],
    });

    // 成功后再更新同一个名单：不重送。
    await store.observe([reading(86, clock.now)]);
    await settle();
    expect(fake.calls).toHaveLength(2);
    sync.dispose();
  });

  it('跨日：午夜定时器到点送空名单（昨天的限制不再停人）', async () => {
    const { store, clock } = await setup();
    await reach(store, clock);
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });

    const fake = fakeClient();
    sync.connect(fake.client);
    await settle();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].body.holds).toEqual([{ partnerId: 'claude', until: TOMORROW_MIDNIGHT }]);

    // 午夜定时器设在下一个本机 00:00。
    const armed = sched.latest();
    expect(armed).toBeDefined();
    expect(armed!.delay).toBe(TOMORROW_MIDNIGHT - clock.now);

    // 过午夜：定时器触发 → 空名单送达（旧视图不再属于今天）。
    clock.now = TOMORROW_MIDNIGHT;
    armed!.fn();
    await settle();
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1].body).toEqual({ holds: [] });

    // 新的一天重新排了下一次午夜定时器（旧的那个已经触发，不再是最新）。
    const next = sched.latest();
    expect(next).toBeDefined();
    expect(next).not.toBe(armed);
    expect(next!.delay).toBe(at(2026, 12, 24, 0, 0, 0) - TOMORROW_MIDNIGHT);
    sync.dispose();
  });

  it('送信途中名单又变：不并发乱序，等前一笔完成后再送最新名单', async () => {
    const { store, clock } = await setup();
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });

    const calls: Call[] = [];
    let releaseFirst: (() => void) | undefined;
    const client = {
      request: async (
        path: typeof PARTNER_DAILY_HOLDS_PATH,
        method: 'POST',
        body: { holds: DailyQuotaHold[] }
      ) => {
        calls.push({ path, method, body });
        if (calls.length === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        return { ok: true };
      },
    } as unknown as DailyQuotaHoldClient;
    sync.connect(client);
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toEqual({ holds: [] });

    // 第一笔还在途中，名单变成 reached。
    await reach(store, clock);
    await settle();
    expect(calls).toHaveLength(1);

    releaseFirst!();
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1].body).toEqual({
      holds: [{ partnerId: 'claude', until: TOMORROW_MIDNIGHT }],
    });
    sync.dispose();
  });

  it('dispose 后不再监听 store、也取消午夜定时器', async () => {
    const { store, clock } = await setup();
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });
    const fake = fakeClient();
    sync.connect(fake.client);
    await settle();
    expect(fake.calls).toHaveLength(1);

    sync.dispose();
    expect(sched.latest()).toBeUndefined();

    await reach(store, clock);
    await settle();
    expect(fake.calls).toHaveLength(1);
  });

  it('跨过午夜后才连上：旧视图按新的一天过滤，直接送空名单', async () => {
    const { store, clock } = await setup();
    await reach(store, clock); // store 里的 views 还是 12-22 的 reached
    const sched = manualSchedule();
    const sync = createDailyQuotaHoldSync({ store, now: () => clock.now, schedule: sched.schedule });

    clock.now = TOMORROW_MIDNIGHT; // 定时器还没跑（例如电脑睡眠）
    const fake = fakeClient();
    sync.connect(fake.client);
    await settle();
    expect(fake.calls[fake.calls.length - 1].body).toEqual({ holds: [] });
    sync.dispose();
  });
});

describe('createDailyQuotaStore.subscribe', () => {
  it('read / observe / setLimit 都会通知监听者；取消订阅后不再收到', async () => {
    const { store, clock } = await setup();
    const seen: string[] = [];
    const off = store.subscribe((result) => {
      seen.push(result.ok ? Object.keys(result.data.views).join(',') : result.code);
    });

    await store.read();
    await store.observe([reading(30, clock.now)]);
    await store.setLimit('claude', 70);
    expect(seen.length).toBeGreaterThanOrEqual(3);
    expect(seen.every((s) => s === 'claude')).toBe(true);

    off();
    const before = seen.length;
    await store.read();
    expect(seen.length).toBe(before);
  });

  it('监听者抛错不影响操作结果', async () => {
    const { store, clock } = await setup();
    store.subscribe(() => {
      throw new Error('listener boom');
    });
    const result = await store.observe([reading(30, clock.now)]);
    expect(result.ok).toBe(true);
  });
});
