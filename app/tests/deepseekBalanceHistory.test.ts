// @vitest-environment node
// S401: DeepSeek 余额快照档（userData 下独立 JSON、原子写入、10 分钟间隔、每天一次、最多 400 笔、金钥不进档）。
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BALANCE_HISTORY_VERSION,
  DAILY_BALANCE_GAP_MS,
  MAX_BALANCE_POINTS,
  MIN_BALANCE_GAP_MS,
  createBalanceHistory,
  parseBalanceHistory,
  type BalancePoint,
} from '../src/main/deepseekBalanceHistory';

let dir = '';
let file = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'tellurion-balance-'));
  file = join(dir, 'deepseek-balance.json');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const T0 = new Date(2026, 2, 10, 9, 0, 0, 0).getTime();

describe('S401 DeepSeek 余额快照档', () => {
  it('只存时间、币种、余额三样，原子写入，不留暂存档', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    const r = await store.record([
      { currency: 'CNY', total: '12.50' },
      { currency: 'USD', total: 3 },
    ]);
    expect(r.recorded).toBe(true);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(raw).toEqual({
      version: BALANCE_HISTORY_VERSION,
      snapshots: [
        { at: T0, currency: 'CNY', total: 12.5 },
        { at: T0, currency: 'USD', total: 3 },
      ],
    });
    expect(Object.keys(raw.snapshots[0]).sort()).toEqual(['at', 'currency', 'total']);
    expect(await fs.readdir(dir)).toEqual(['deepseek-balance.json']);
    await expect(store.read()).resolves.toEqual(raw.snapshots);
  });

  it('传进来的多余栏位（例如金钥）不会写进档案', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    const sneaky = { currency: 'CNY', total: '5', apiKey: 'sk-LEAK', authorization: 'Bearer sk-LEAK' } as unknown as {
      currency: string;
      total: string;
    };
    await expect(store.record([sneaky])).resolves.toMatchObject({ recorded: true });
    const text = await fs.readFile(file, 'utf8');
    expect(text).not.toContain('sk-LEAK');
    expect(text).not.toContain('Bearer');
    expect(JSON.parse(text).snapshots).toEqual([{ at: T0, currency: 'CNY', total: 5 }]);
  });

  it('频率限制：两次之间至少隔 10 分钟，太早的记不进去', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    await expect(store.record([{ currency: 'CNY', total: '10' }])).resolves.toMatchObject({ recorded: true });

    // 9 分 59 秒：太早
    await expect(store.record([{ currency: 'CNY', total: '9' }], T0 + MIN_BALANCE_GAP_MS - 1000)).resolves.toEqual({
      recorded: false,
      reason: 'TOO_SOON',
    });
    expect(await store.read()).toHaveLength(1);

    // 刚好 10 分钟：可以
    const ok = await store.record([{ currency: 'CNY', total: '9' }], T0 + MIN_BALANCE_GAP_MS);
    expect(ok.recorded).toBe(true);
    expect(await store.read()).toHaveLength(2);
    expect(MIN_BALANCE_GAP_MS).toBe(10 * 60_000);
  });

  it('每天一次：距上一笔满 24 小时才算到期', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    await expect(store.dueForDaily(T0)).resolves.toBe(true); // 还没有任何快照
    await store.record([{ currency: 'CNY', total: '10' }]);
    await expect(store.dueForDaily(T0 + DAILY_BALANCE_GAP_MS - 1)).resolves.toBe(false);
    await expect(store.dueForDaily(T0 + DAILY_BALANCE_GAP_MS)).resolves.toBe(true);
  });

  it('最多保留最近 400 笔，旧的会被丢掉', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    const step = MIN_BALANCE_GAP_MS + 1;
    let at = T0;
    for (let i = 0; i < MAX_BALANCE_POINTS + 5; i++) {
      const r = await store.record([{ currency: 'CNY', total: String(i) }], at);
      expect(r.recorded).toBe(true);
      at += step;
    }
    const points = await store.read();
    expect(points).toHaveLength(MAX_BALANCE_POINTS);
    expect(points[0].total).toBe(5);
    expect(points[points.length - 1].total).toBe(MAX_BALANCE_POINTS + 4);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(raw.snapshots).toHaveLength(MAX_BALANCE_POINTS);
  });

  it('档案坏掉：读出来当空的，不抛错；之后还能重新写好', async () => {
    await fs.writeFile(file, '{not json', 'utf8');
    const store = createBalanceHistory({ file, now: () => T0 });
    await expect(store.read()).resolves.toEqual([]);
    await expect(store.dueForDaily(T0)).resolves.toBe(true);

    await fs.writeFile(file, JSON.stringify({ version: 1, snapshots: [{ at: T0, currency: 'CNY', total: 'oops' }] }), 'utf8');
    await expect(store.read()).resolves.toEqual([]);
    await fs.writeFile(file, JSON.stringify({ version: 99, snapshots: [] }), 'utf8');
    await expect(store.read()).resolves.toEqual([]);

    // 坏档之后的下一笔可以正常写回
    const ok = await store.record([{ currency: 'CNY', total: '7' }]);
    expect(ok.recorded).toBe(true);
    await expect(store.read()).resolves.toEqual([{ at: T0, currency: 'CNY', total: 7 }]);
  });

  it('看不懂的余额（负的、非数字、乱币种）不记，回 INVALID', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    await expect(store.record([])).resolves.toEqual({ recorded: false, reason: 'INVALID' });
    await expect(store.record([{ currency: 'CNY', total: 'abc' }])).resolves.toEqual({ recorded: false, reason: 'INVALID' });
    await expect(store.record([{ currency: 'CNY', total: -1 }])).resolves.toEqual({ recorded: false, reason: 'INVALID' });
    await expect(store.record([{ currency: '¥', total: '5' }])).resolves.toEqual({ recorded: false, reason: 'INVALID' });
    await expect(fs.readFile(file, 'utf8')).rejects.toThrow();
  });

  it('并发记录：同一时间的多次写入被排队，只有第一笔成功', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    const results = await Promise.all([
      store.record([{ currency: 'CNY', total: '10' }]),
      store.record([{ currency: 'CNY', total: '9' }]),
      store.record([{ currency: 'CNY', total: '8' }]),
    ]);
    expect(results.filter((r) => r.recorded)).toHaveLength(1);
    expect(await store.read()).toEqual([{ at: T0, currency: 'CNY', total: 10 }]);
  });

  it('换金钥时清空快照：clear() 之后读出来是空的、当天仍算到期，写入格式不变、不留暂存档', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    await store.record([{ currency: 'CNY', total: '10' }]);
    await store.record([{ currency: 'CNY', total: '9' }], T0 + MIN_BALANCE_GAP_MS);
    expect(await store.read()).toHaveLength(2);

    await store.clear();
    await expect(store.read()).resolves.toEqual([]);
    await expect(store.dueForDaily(T0 + MIN_BALANCE_GAP_MS + 1)).resolves.toBe(true);
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(raw).toEqual({ version: BALANCE_HISTORY_VERSION, snapshots: [] });
    expect(await fs.readdir(dir)).toEqual(['deepseek-balance.json']);

    // 清空之后马上就能记新的一笔（不受 10 分钟间隔限制）
    const ok = await store.record([{ currency: 'CNY', total: '5' }], T0 + MIN_BALANCE_GAP_MS + 1);
    expect(ok.recorded).toBe(true);
    await expect(store.read()).resolves.toEqual([{ at: T0 + MIN_BALANCE_GAP_MS + 1, currency: 'CNY', total: 5 }]);
  });

  it('clear() 和 record() 一起排在队里：清空后再写的一笔一定在，档案不会写坏', async () => {
    const store = createBalanceHistory({ file, now: () => T0 });
    await Promise.all([store.record([{ currency: 'CNY', total: '10' }]), store.clear()]);
    expect(Array.isArray(await store.read())).toBe(true);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).version).toBe(BALANCE_HISTORY_VERSION);

    await store.clear();
    const ok = await store.record([{ currency: 'CNY', total: '7' }], T0 + MIN_BALANCE_GAP_MS);
    expect(ok.recorded).toBe(true);
    await expect(store.read()).resolves.toEqual([{ at: T0 + MIN_BALANCE_GAP_MS, currency: 'CNY', total: 7 }]);
  });

  it('parseBalanceHistory 对任何垃圾输入都回空数组', () => {
    for (const bad of ['', 'null', '[]', '{}', '{"version":1}', '{"version":1,"snapshots":{}}', '{"version":1,"snapshots":[null]}']) {
      expect(parseBalanceHistory(bad)).toEqual([]);
    }
    const ok: BalancePoint[] = [{ at: T0 + 1, currency: 'USD', total: 1 }, { at: T0, currency: 'USD', total: 2 }];
    expect(parseBalanceHistory(JSON.stringify({ version: 1, snapshots: ok }))).toEqual([
      { at: T0, currency: 'USD', total: 2 },
      { at: T0 + 1, currency: 'USD', total: 1 },
    ]);
  });
});
