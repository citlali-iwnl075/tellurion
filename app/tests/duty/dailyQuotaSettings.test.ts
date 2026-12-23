// @vitest-environment node
// S402: per-partner daily quota limit — main-process store + IPC.
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
    removeHandler: (channel: string): void => {
      fake.handlers.delete(channel);
    },
  },
  app: { getPath: () => 'C:\\unused-user-data' },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown): boolean => win !== null && win !== undefined && event === win,
}));

import {
  DAILY_QUOTA_FILE,
  createDailyQuotaStore,
  type DailyQuotaFs,
} from '../../src/main/duty/dailyQuotaSettings';
import { DAILY_QUOTA_CHANNELS, dailyQuotaStoreFor, registerDailyQuotaIpc } from '../../src/main/duty/dailyQuotaIpc';
import type { DailyQuotaAccountStart, DailyQuotaPartnerState } from '../../src/shared/quota/dailyQuota';

/** Account start stored for `key` in a partner state. */
const acct = (state: DailyQuotaPartnerState | null | undefined, key = 'system'): DailyQuotaAccountStart | undefined =>
  state?.accounts[key];

const realFs = fsp as unknown as DailyQuotaFs;
const tempDirs: string[] = [];

/** Local wall-clock time → epoch ms. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number =>
  new Date(y, mo - 1, d, h, mi, s).getTime();

const NO_RESET = at(2026, 12, 29, 0, 0, 0);

async function makeDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-daily-quota-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(2026, 12, 22, 9, 30, 0));
});

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  fake.handlers.clear();
});

describe('createDailyQuotaStore — 设定与容错读取', () => {
  it('文件不存在时返回空设定：没有上限、没有起点、没有画面行；read 不写文件', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    expect(store.file).toBe(join(dir, DAILY_QUOTA_FILE));
    expect(await store.read()).toEqual({ ok: true, data: { limits: {}, starts: {}, views: {} } });
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('setLimit 写原子档 { version: 2, limits }，新 store 读得回来；null = 关闭', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    const saved = await store.setLimit('claude', 80);
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(saved.data.limits).toEqual({ claude: 80 });
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({
      version: 2,
      limits: { claude: 80 },
      starts: {},
    });
    // no temp file left behind
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);

    const again = createDailyQuotaStore({ userDataPath: dir });
    expect(await again.setLimit('codex', 50)).toMatchObject({ ok: true });
    const second = createDailyQuotaStore({ userDataPath: dir });
    const read = await second.read();
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.data.limits).toEqual({ claude: 80, codex: 50 });

    expect(await second.setLimit('claude', null)).toMatchObject({ ok: true, data: { limits: { codex: 50 } } });
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8')).limits).toEqual({ codex: 50 });
  });

  it('setLimit 拒绝非 1～100 整数、非字符串伙伴 ID → INVALID，且不碰文件', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    for (const bad of ['50', 0, 101, 1.5, -1, undefined, {}, [], true]) {
      expect(await store.setLimit('claude', bad as never)).toEqual({ ok: false, code: 'INVALID' });
    }
    for (const badId of ['', ' ', 'a b', 'a/b', 1, null, undefined, 'x'.repeat(65)]) {
      expect(await store.setLimit(badId as never, 50)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('容错读取：坏 JSON / 错版本 / 坏栏位都不抛错，只留合法设定与起点', async () => {
    const goodStart: DailyQuotaAccountStart = {
      day: '2026-12-22',
      accountKey: 'acct-A',
      baseline: 20,
      carry: 0,
      lastUsed: 45,
      lastObservedAt: at(2026, 12, 22, 9, 20, 0),
      lastResetsAt: NO_RESET,
      baseAt: at(2026, 12, 22, 0, 0, 0),
      fromMidnight: true,
    };
    for (const raw of ['', '{', 'null', '[]', JSON.stringify({ version: 3, limits: { claude: 50 } })]) {
      const dir = await makeDir();
      await fsp.writeFile(join(dir, DAILY_QUOTA_FILE), raw, 'utf8');
      const res = await createDailyQuotaStore({ userDataPath: dir }).read();
      expect(res).toEqual({ ok: true, data: { limits: {}, starts: {}, views: {} } });
    }

    const dir = await makeDir();
    await fsp.writeFile(
      join(dir, DAILY_QUOTA_FILE),
      JSON.stringify({
        version: 1,
        limits: { claude: 80, codex: 0, gemini: 101, deepseek: 1.5, 'bad id': 20, extra: '50' },
        starts: {
          claude: goodStart,
          codex: { ...goodStart, day: 'bad-day' },
          gemini: { ...goodStart, baseline: -1 },
          'bad id': goodStart,
        },
      }),
      'utf8'
    );
    const res = await createDailyQuotaStore({ userDataPath: dir, accountKeys: { claude: 'acct-A' } }).read();
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.limits).toEqual({ claude: 80 });
      expect(Object.keys(res.data.starts)).toEqual(['claude']);
      // version 1 flat start is migrated to per-account state
      expect(acct(res.data.starts.claude, 'acct-A')).toEqual(goodStart);
      // claude has a limit, so it gets a view: baseline 20 → lastUsed 45 → used 25
      expect(res.data.views.claude).toMatchObject({ status: 'normal', used: 25, limit: 80, since: null });
      expect(res.data.views.codex).toBeUndefined();
    }
  });

  it('档案存在但暂时读不到（不是 ENOENT）→ STORAGE，不当成空设定、不写档', async () => {
    const dir = await makeDir();
    const seed = createDailyQuotaStore({ userDataPath: dir });
    await seed.setLimit('claude', 80);
    await seed.setLimit('codex', 50);
    const before = await fsp.readFile(seed.file, 'utf8');
    const fs: DailyQuotaFs = {
      ...realFs,
      readFile: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const store = createDailyQuotaStore({ userDataPath: dir, fs });
    expect(await store.read()).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.setLimit('claude', 10)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.observe([
      { partnerId: 'claude', usedPercent: 22, observedAt: Date.now(), resetsAt: NO_RESET },
    ])).toEqual({ ok: false, code: 'STORAGE' });
    // codex's limit was not wiped by the failed read
    expect(await fsp.readFile(seed.file, 'utf8')).toBe(before);
  });

  it('档案不存在（ENOENT）才当成空设定', async () => {
    const dir = await makeDir();
    const fs: DailyQuotaFs = {
      ...realFs,
      readFile: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    };
    const store = createDailyQuotaStore({ userDataPath: dir, fs });
    expect(await store.read()).toEqual({ ok: true, data: { limits: {}, starts: {}, views: {} } });
  });

  it('写入失败时报 STORAGE、清掉暂存档、旧档不变', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    await store.setLimit('claude', 80);
    const before = await fsp.readFile(store.file, 'utf8');

    const fs: DailyQuotaFs = {
      ...realFs,
      rename: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const failing = createDailyQuotaStore({ userDataPath: dir, fs, sleep: async () => undefined });
    expect(await failing.setLimit('claude', 60)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await failing.observe([
      { partnerId: 'claude', usedPercent: 22, observedAt: Date.now(), resetsAt: NO_RESET },
    ])).toEqual({ ok: false, code: 'STORAGE' });
    expect(await fsp.readFile(store.file, 'utf8')).toBe(before);
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);
  });
});

describe('createDailyQuotaStore — observe / 每日起点', () => {
  it('observe 记下当天起点；没设上限的伙伴只记起点不给画面行', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    await store.setLimit('claude', 80);
    const now = at(2026, 12, 22, 9, 30, 0);

    const res = await store.observe([
      { partnerId: 'claude', usedPercent: 22, observedAt: now, resetsAt: NO_RESET },
      { partnerId: 'codex', usedPercent: 10, observedAt: now, resetsAt: NO_RESET },
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.limits).toEqual({ claude: 80 });
    expect(acct(res.data.starts.claude)).toMatchObject({
      day: '2026-12-22',
      accountKey: 'system',
      baseline: 22,
      carry: 0,
      lastUsed: 22,
      fromMidnight: false,
      baseAt: now,
    });
    expect(acct(res.data.starts.codex)).toMatchObject({ baseline: 10, fromMidnight: false });
    expect(res.data.views.claude).toEqual({
      status: 'normal',
      used: 0,
      limit: 80,
      remaining: 80,
      since: '09:30',
      day: '2026-12-22',
    });
    expect(res.data.views.codex).toBeUndefined();

    // persisted
    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8'));
    expect(raw.starts.claude.accounts.system.baseline).toBe(22);
    expect(raw.starts.codex.accounts.system.baseline).toBe(10);
  });

  it('observe 拒绝坏输入：非数组 / 坏伙伴 ID / 坏栏位 → INVALID', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    for (const bad of [null, undefined, 'x', {}, 5, [null], [{ partnerId: '' }], [{ partnerId: 'a b' }], [{ usedPercent: 10 }]]) {
      expect(await store.observe(bad as never)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('10:00 读数 45 → 今天已用 25；相同读数重复 observe 不重写', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    await store.setLimit('claude', 80);
    const startAt = at(2026, 12, 22, 0, 0, 10);
    vi.setSystemTime(at(2026, 12, 22, 0, 0, 20));
    await store.observe([{ partnerId: 'claude', usedPercent: 20, observedAt: startAt, resetsAt: NO_RESET }]);

    const t1 = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(t1);
    const one = await store.observe([{ partnerId: 'claude', usedPercent: 45, observedAt: t1, resetsAt: NO_RESET }]);
    expect(one.ok).toBe(true);
    if (one.ok) expect(one.data.views.claude).toMatchObject({ status: 'normal', used: 25, remaining: 55, since: null });

    const before = await fsp.stat(store.file);
    const two = await store.observe([{ partnerId: 'claude', usedPercent: 45, observedAt: t1, resetsAt: NO_RESET }]);
    expect(two.ok).toBe(true);
    const after = await fsp.stat(store.file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it('周额度中途重置：重置前用掉的 + 重置后的（28），再涨继续累计', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    await store.setLimit('claude', 80);
    vi.setSystemTime(at(2026, 12, 22, 0, 0, 20));
    await store.observe([{ partnerId: 'claude', usedPercent: 20, observedAt: at(2026, 12, 22, 0, 0, 10), resetsAt: NO_RESET }]);

    const t1 = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(t1);
    await store.observe([{ partnerId: 'claude', usedPercent: 45, observedAt: t1, resetsAt: NO_RESET }]);

    const t2 = at(2026, 12, 22, 14, 0, 0);
    vi.setSystemTime(t2);
    const reset = await store.observe([{ partnerId: 'claude', usedPercent: 3, observedAt: t2, resetsAt: NO_RESET }]);
    expect(reset.ok).toBe(true);
    if (reset.ok) {
      expect(acct(reset.data.starts.claude)).toMatchObject({ baseline: 0, carry: 25, lastUsed: 3 });
      expect(reset.data.views.claude).toMatchObject({ status: 'normal', used: 28, remaining: 52 });
    }

    const t3 = at(2026, 12, 22, 15, 0, 0);
    vi.setSystemTime(t3);
    const grown = await store.observe([{ partnerId: 'claude', usedPercent: 10, observedAt: t3, resetsAt: NO_RESET }]);
    expect(grown.ok).toBe(true);
    if (grown.ok) expect(grown.data.views.claude).toMatchObject({ used: 35 });
  });

  it('数字过期：16 分钟没新读数 → read/observe 都给未知，不当成 0', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    await store.setLimit('claude', 80);
    const observedAt = at(2026, 12, 22, 10, 0, 0);
    const t1 = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(t1);
    const first = await store.observe([{ partnerId: 'claude', usedPercent: 45, observedAt, resetsAt: NO_RESET }]);
    // first reading of the day at 10:00 = start point → used 0
    expect(first.ok && first.data.views.claude).toMatchObject({ status: 'normal', used: 0, since: '10:00' });

    const t2 = at(2026, 12, 22, 10, 16, 0);
    vi.setSystemTime(t2);
    const stale = await store.observe([{ partnerId: 'claude', usedPercent: 45, observedAt, resetsAt: NO_RESET }]);
    expect(stale.ok).toBe(true);
    if (stale.ok) {
      expect(stale.data.views.claude).toEqual({
        status: 'unknown',
        used: null,
        limit: 80,
        remaining: null,
        since: null,
        day: '2026-12-22',
      });
      // start point is not clobbered by the stale reading
      expect(acct(stale.data.starts.claude)?.lastObservedAt).toBe(observedAt);
    }

    // read() also reports unknown at the same time
    const read = await store.read();
    expect(read.ok && read.data.views.claude?.status).toBe('unknown');
  });

  it('换账号：accountKeys 给了新账号 → 新账号重新记起点，不混用旧账号的起点', async () => {
    const dir = await makeDir();
    let account = 'acct-A';
    const store = createDailyQuotaStore({
      userDataPath: dir,
      accountKeys: () => ({ claude: account }),
    });
    await store.setLimit('claude', 80);
    const t0 = at(2026, 12, 22, 9, 0, 0);
    vi.setSystemTime(t0);
    await store.observe([{ partnerId: 'claude', usedPercent: 20, observedAt: t0, resetsAt: NO_RESET }]);

    const t1 = at(2026, 12, 22, 10, 0, 0);
    vi.setSystemTime(t1);
    const before = await store.observe([{ partnerId: 'claude', usedPercent: 45, observedAt: t1, resetsAt: NO_RESET }]);
    expect(before.ok && before.data.views.claude).toMatchObject({ status: 'normal', used: 25 });

    account = 'acct-B';
    const t2 = at(2026, 12, 22, 11, 0, 0);
    vi.setSystemTime(t2);
    const switched = await store.observe([{ partnerId: 'claude', usedPercent: 12, observedAt: t2, resetsAt: NO_RESET }]);
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(acct(switched.data.starts.claude, 'acct-B')).toMatchObject({
        accountKey: 'acct-B',
        baseline: 12,
        carry: 0,
        fromMidnight: false,
        baseAt: t2,
      });
      expect(switched.data.views.claude).toMatchObject({ status: 'normal', used: 0, since: '11:00' });
    }

    const t3 = at(2026, 12, 22, 12, 0, 0);
    vi.setSystemTime(t3);
    const grown = await store.observe([{ partnerId: 'claude', usedPercent: 20, observedAt: t3, resetsAt: NO_RESET }]);
    expect(grown.ok && grown.data.views.claude).toMatchObject({ used: 8, since: '11:00' });
  });

  it('跨日：read() 在 00:00 后把起点滚到新的一天（昨天 23:58 的新鲜读数当 00:00 起点）', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    await store.setLimit('claude', 80);
    const t0 = at(2026, 12, 21, 23, 58, 0);
    vi.setSystemTime(t0);
    const day1 = await store.observe([{ partnerId: 'claude', usedPercent: 40, observedAt: t0, resetsAt: NO_RESET }]);
    expect(day1.ok && acct(day1.data.starts.claude)?.day).toBe('2026-12-21');

    const t1 = at(2026, 12, 22, 0, 2, 0);
    vi.setSystemTime(t1);
    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(acct(read.data.starts.claude)).toMatchObject({
        day: '2026-12-22',
        baseline: 40,
        carry: 0,
        fromMidnight: true,
        baseAt: at(2026, 12, 22, 0, 0, 0),
      });
      expect(read.data.views.claude).toMatchObject({ status: 'normal', used: 0, since: null });
    }
  });

  it('改上限排队：并发 setLimit 不同伙伴 20 次不会互相覆盖', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    const ids = Array.from({ length: 20 }, (_, i) => `partner-${i}`);
    const results = await Promise.all(ids.map((id, i) => store.setLimit(id, i + 1)));
    for (const result of results) expect(result.ok).toBe(true);
    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(Object.keys(read.data.limits)).toHaveLength(20);
      expect(read.data.limits['partner-0']).toBe(1);
      expect(read.data.limits['partner-19']).toBe(20);
    }
    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8'));
    expect(Object.keys(raw.limits)).toHaveLength(20);
    expect(await fsp.readdir(dir)).toEqual([DAILY_QUOTA_FILE]);
  });

  it('observe 与 setLimit 并发：修改按 FIFO 排队，最终都落盘', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    const now = at(2026, 12, 22, 9, 30, 0);
    vi.setSystemTime(now);
    const [a, b, c] = await Promise.all([
      store.setLimit('claude', 80),
      store.observe([{ partnerId: 'claude', usedPercent: 22, observedAt: now, resetsAt: NO_RESET }]),
      store.setLimit('codex', 50),
    ]);
    expect(a.ok && b.ok && c.ok).toBe(true);
    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8'));
    expect(raw.limits).toEqual({ claude: 80, codex: 50 });
    expect(raw.starts.claude.accounts.system.baseline).toBe(22);
  });
});

describe('registerDailyQuotaIpc — 频道与 sender 检查', () => {
  function register(store = undefined as ReturnType<typeof createDailyQuotaStore> | undefined) {
    const win = { id: 1 } as unknown as BrowserWindow;
    const mainWindow: BrowserWindow | null = win;
    const handled = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const controller = registerDailyQuotaIpc(() => mainWindow, {
      userDataPath: 'C:\\unused-user-data',
      store,
      accountKeys: () => ({}),
      ipcMain: {
        handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
          handled.set(channel, handler);
        },
        removeHandler: (channel: string) => {
          handled.delete(channel);
        },
      } as unknown as NonNullable<Parameters<typeof registerDailyQuotaIpc>[1]>['ipcMain'],
    });
    return { win, handled, controller };
  }

  it('注册 3 个频道；dispose 后移除', () => {
    const { handled, controller } = register();
    expect([...handled.keys()].sort()).toEqual(
      [DAILY_QUOTA_CHANNELS.observe, DAILY_QUOTA_CHANNELS.read, DAILY_QUOTA_CHANNELS.setLimit].sort()
    );
    controller.dispose();
    expect(handled.size).toBe(0);
    controller.dispose();
  });

  it('非主窗口 sender → FORBIDDEN', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    const { handled } = register(store);
    const handler = handled.get(DAILY_QUOTA_CHANNELS.read)!;
    expect(await handler({ id: 'other' })).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await handler({ id: 'other' }, 'x')).toEqual({ ok: false, code: 'FORBIDDEN' });
  });

  it('参数个数不对 → INVALID；read / setLimit / observe 正常回快照', async () => {
    const dir = await makeDir();
    const store = createDailyQuotaStore({ userDataPath: dir });
    const { win, handled } = register(store);
    const read = handled.get(DAILY_QUOTA_CHANNELS.read)!;
    const observe = handled.get(DAILY_QUOTA_CHANNELS.observe)!;
    const setLimit = handled.get(DAILY_QUOTA_CHANNELS.setLimit)!;

    expect(await read(win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await observe(win)).toEqual({ ok: false, code: 'INVALID' });
    expect(await observe(win, [], 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await setLimit(win, 'claude')).toEqual({ ok: false, code: 'INVALID' });
    expect(await setLimit(win, 'claude', 50, 'extra')).toEqual({ ok: false, code: 'INVALID' });

    expect(await setLimit(win, 'claude', 80)).toMatchObject({ ok: true, data: { limits: { claude: 80 } } });
    const now = Date.now();
    const observed = await observe(win, [{ partnerId: 'claude', usedPercent: 22, observedAt: now, resetsAt: NO_RESET }]);
    expect(observed).toMatchObject({
      ok: true,
      data: { views: { claude: { status: 'normal', used: 0, limit: 80, since: '09:30' } } },
    });
    const snapshot = await read(win);
    expect(snapshot).toMatchObject({
      ok: true,
      data: {
        limits: { claude: 80 },
        starts: { claude: { accounts: { system: { baseline: 22 } } } },
        views: { claude: { used: 0, limit: 80 } },
      },
    });
    expect(await setLimit(win, 'claude', 'bad')).toEqual({ ok: false, code: 'INVALID' });
    expect(await setLimit(win, 'claude', null)).toMatchObject({ ok: true, data: { limits: {}, views: {} } });
  });
});

describe('dailyQuotaStoreFor — S402 step 2 共享 store', () => {
  it('同一 userData 目录回同一个实例；IPC 默认用它，listener 能听到 IPC 的变更', async () => {
    const dir = await makeDir();
    const shared = dailyQuotaStoreFor(dir);
    expect(dailyQuotaStoreFor(dir)).toBe(shared);
    expect(dailyQuotaStoreFor(await makeDir())).not.toBe(shared);

    const seen: string[] = [];
    const off = shared.subscribe((result) => {
      if (result.ok) seen.push(Object.keys(result.data.views).join(','));
    });
    const win = { id: 'main' };
    const controller = registerDailyQuotaIpc(() => win as unknown as BrowserWindow | null, {
      userDataPath: dir,
    });
    try {
      const setLimit = fake.handlers.get(DAILY_QUOTA_CHANNELS.setLimit)!;
      const result = await setLimit(win, 'claude', 40);
      expect(result).toMatchObject({ ok: true, data: { limits: { claude: 40 } } });
      // IPC 写的是同一个共享 store，所以订阅者立刻收到这次结果。
      expect(seen).toEqual(['claude']);
    } finally {
      off();
      controller.dispose();
    }
  });
});
