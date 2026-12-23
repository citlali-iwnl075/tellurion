// @vitest-environment node
// S401: DeepSeek 余额快照触发时机（每天一次 + DeepSeek 伙伴每做完一轮后一次，间隔至少 10 分钟）。
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BALANCE_CHECK_INTERVAL_MS,
  createBalanceWatcher,
  type BalanceFetchResult,
} from '../src/main/deepseekBalanceWatch';
import { MIN_BALANCE_GAP_MS, createBalanceHistory, type BalanceHistory } from '../src/main/deepseekBalanceHistory';
import type { Event } from '../../protocol/index';

let dir = '';
let history: BalanceHistory;

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'tellurion-balance-watch-'));
  history = createBalanceHistory({ file: join(dir, 'deepseek-balance.json') });
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(dir, { recursive: true, force: true });
});

const T0 = new Date(2026, 2, 10, 9, 0, 0, 0).getTime();
const OK: BalanceFetchResult = { ok: true, data: { balances: [{ currency: 'CNY', total: '42.00' }] } };

// 开假时钟时，真实档案 I/O 仍要靠真事件循环跑完：用原本的 setTimeout 小等一下。
const realSetTimeout = globalThis.setTimeout;
const settle = async (ms = 20): Promise<void> => {
  await new Promise<void>((resolve) => realSetTimeout(resolve, ms));
};
const waitUntil = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await settle(2);
};

const ev = (partnerId: string, phase: string): Event =>
  ({ kind: 'activityChanged', activity: { partnerId, phase } }) as unknown as Event;

function setup(now: () => number, fetchBalance = vi.fn(async (_key: string): Promise<BalanceFetchResult> => OK)) {
  const apiKey = vi.fn(() => 'sk-test-key' as string | null);
  const watcher = createBalanceWatcher({ history, apiKey, fetchBalance, now });
  return { watcher, apiKey, fetchBalance };
}

describe('S401 DeepSeek 余额快照触发', () => {
  it('DeepSeek 伙伴做完一轮（completed）后顺手记一笔', async () => {
    const { watcher, fetchBalance } = setup(() => T0);
    watcher.onEvent(ev('deepseek', 'completed'));
    await watcher.snapshot(); // 等正在跑的那一次结束
    expect(fetchBalance).toHaveBeenCalledTimes(1);
    expect(fetchBalance).toHaveBeenCalledWith('sk-test-key');
    expect(await history.read()).toEqual([{ at: T0, currency: 'CNY', total: 42 }]);
  });

  it('其他伙伴、其他阶段、其他事件都不触发', async () => {
    const { watcher, fetchBalance } = setup(() => T0);
    watcher.onEvent(ev('claude', 'completed'));
    watcher.onEvent(ev('deepseek', 'running'));
    watcher.onEvent(ev('deepseek', 'failed'));
    watcher.onEvent(ev('deepseek', 'queued'));
    watcher.onEvent({ kind: 'messageCreated' } as unknown as Event);
    watcher.onEvent({ kind: 'activityChanged', activity: null } as unknown as Event);
    await settle();
    expect(fetchBalance).not.toHaveBeenCalled();
    expect(await history.read()).toEqual([]);
  });

  it('频率限制：10 分钟内已经记过就不再请求，也不新增快照', async () => {
    let now = T0;
    const { watcher, fetchBalance } = setup(() => now);
    watcher.onEvent(ev('deepseek', 'completed'));
    await watcher.snapshot();
    expect(fetchBalance).toHaveBeenCalledTimes(1);

    now = T0 + MIN_BALANCE_GAP_MS - 1;
    watcher.onEvent(ev('deepseek', 'completed'));
    await watcher.snapshot();
    expect(fetchBalance).toHaveBeenCalledTimes(1);
    expect(await history.read()).toHaveLength(1);

    now = T0 + MIN_BALANCE_GAP_MS;
    watcher.onEvent(ev('deepseek', 'completed'));
    await watcher.snapshot();
    expect(fetchBalance).toHaveBeenCalledTimes(2);
    expect(await history.read()).toHaveLength(2);
  });

  it('每天一次：tick 只在距上一笔满 24 小时后才去读余额', async () => {
    let now = T0;
    const { watcher, fetchBalance } = setup(() => now);
    await watcher.tick();
    expect(fetchBalance).toHaveBeenCalledTimes(1);

    now = T0 + 23 * 60 * 60_000;
    await watcher.tick();
    expect(fetchBalance).toHaveBeenCalledTimes(1);

    now = T0 + 24 * 60 * 60_000 + 1;
    await watcher.tick();
    expect(fetchBalance).toHaveBeenCalledTimes(2);
    expect(await history.read()).toHaveLength(2);
  });

  it('没有存 DeepSeek 金钥就不请求', async () => {
    const fetchBalance = vi.fn(async (): Promise<BalanceFetchResult> => OK);
    const watcher = createBalanceWatcher({ history, apiKey: () => null, fetchBalance, now: () => T0 });
    watcher.onEvent(ev('deepseek', 'completed'));
    await watcher.snapshot();
    await watcher.tick();
    expect(fetchBalance).not.toHaveBeenCalled();
    expect(await history.read()).toEqual([]);
  });

  it('读余额失败（网络、401 等）不记快照，也不抛错', async () => {
    const fetchBalance = vi.fn(async (): Promise<BalanceFetchResult> => ({ ok: false, code: 'NETWORK' }));
    const watcher = createBalanceWatcher({ history, apiKey: () => 'sk-test-key', fetchBalance, now: () => T0 });
    watcher.onEvent(ev('deepseek', 'completed'));
    await expect(watcher.snapshot()).resolves.toBeUndefined();
    await expect(watcher.tick()).resolves.toBeUndefined();
    expect(await history.read()).toEqual([]);
  });

  it('fetchBalance 自己抛错也不会炸掉主进程', async () => {
    const fetchBalance = vi.fn(async (): Promise<BalanceFetchResult> => {
      throw new Error('boom');
    });
    const watcher = createBalanceWatcher({ history, apiKey: () => 'sk-test-key', fetchBalance, now: () => T0 });
    await expect(watcher.snapshot()).resolves.toBeUndefined();
    expect(await history.read()).toEqual([]);
  });

  it('同时有好几个事件只并发一次读数', async () => {
    let release: (() => void) | null = null;
    const fetchBalance = vi.fn(async (): Promise<BalanceFetchResult> => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return OK;
    });
    const watcher = createBalanceWatcher({ history, apiKey: () => 'sk-test-key', fetchBalance, now: () => T0 });
    watcher.onEvent(ev('deepseek', 'completed'));
    watcher.onEvent(ev('deepseek', 'completed'));
    await waitUntil(() => fetchBalance.mock.calls.length >= 1);
    expect(fetchBalance).toHaveBeenCalledTimes(1);
    (release as unknown as () => void)();
    await watcher.snapshot();
    await settle();
    expect(await history.read()).toHaveLength(1);
  });

  it('读余额途中换了金钥（或删掉金钥）：那笔读数丢掉，不记快照', async () => {
    let current: string | null = 'sk-key-A';
    const gates: Array<() => void> = [];
    const fetchBalance = vi.fn(async (_key: string): Promise<BalanceFetchResult> => {
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      return OK;
    });
    const watcher = createBalanceWatcher({ history, apiKey: () => current, fetchBalance, now: () => T0 });

    // 途中换成另一把金钥（可能是另一个账号）
    watcher.onEvent(ev('deepseek', 'completed'));
    await waitUntil(() => gates.length >= 1);
    current = 'sk-key-B';
    gates[0]();
    await watcher.snapshot();
    await settle();
    expect(await history.read()).toEqual([]);

    // 途中把金钥删掉
    current = 'sk-key-C';
    watcher.onEvent(ev('deepseek', 'completed'));
    await waitUntil(() => gates.length >= 2);
    current = null;
    gates[1]();
    await watcher.snapshot();
    await settle();
    expect(await history.read()).toEqual([]);

    // 金钥没变就正常记下
    current = 'sk-key-D';
    watcher.onEvent(ev('deepseek', 'completed'));
    await waitUntil(() => gates.length >= 3);
    gates[2]();
    await watcher.snapshot();
    await settle();
    expect(await history.read()).toEqual([{ at: T0, currency: 'CNY', total: 42 }]);
  });

  it('start() 会先 tick 一次，之后每小时再看一次；stop() 后不再触发', async () => {
    vi.useFakeTimers();

    let now = T0;
    const fetchBalance = vi.fn(async (): Promise<BalanceFetchResult> => OK);
    const watcher = createBalanceWatcher({ history, apiKey: () => 'sk-test-key', fetchBalance, now: () => now });
    watcher.start();
    await waitUntil(() => fetchBalance.mock.calls.length >= 1);
    expect(fetchBalance).toHaveBeenCalledTimes(1);
    await waitUntil(() => fetchBalance.mock.calls.length >= 1);
    await settle();
    expect(await history.read()).toHaveLength(1);

    now = T0 + BALANCE_CHECK_INTERVAL_MS;
    await vi.advanceTimersByTimeAsync(BALANCE_CHECK_INTERVAL_MS);
    await settle();
    expect(fetchBalance).toHaveBeenCalledTimes(1); // 还没满 24 小时

    now = T0 + 24 * 60 * 60_000 + 1;
    await vi.advanceTimersByTimeAsync(BALANCE_CHECK_INTERVAL_MS);
    await settle();
    expect(fetchBalance).toHaveBeenCalledTimes(2);

    watcher.stop();
    now = T0 + 10 * 24 * 60 * 60_000;
    await vi.advanceTimersByTimeAsync(BALANCE_CHECK_INTERVAL_MS * 3);
    await settle();
    expect(fetchBalance).toHaveBeenCalledTimes(2);
  });
});
