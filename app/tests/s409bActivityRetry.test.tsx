// S409b: 读不到不等于闲着。首次读取失败、reset 后重读失败都按 1、2、5、10 秒继续重试（之后每 10 秒）；
// 团队快照在 reset 时不清空，新的整份快照到了才换掉。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { setServiceBridge, useActivity, useTeamActivities, type ServiceBridge } from '@/lib/service';
import type { DirectActivity, Event } from '../../protocol/index';

type Res<T> = { ok: true; data: T } | { ok: false; code: string };

function act0(partnerId: string, seq: number, phase: DirectActivity['phase'], channelId = 'ch-1'): DirectActivity {
  return {
    channelId,
    partnerId,
    seq,
    runId: null,
    messageId: null,
    phase,
    queued: 0,
    busySince: null,
    thinkingSeconds: 0,
    steps: [],
  };
}

function defer<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fake() {
  const eventHandlers = new Set<(e: Event) => void>();
  const closeHandlers = new Set<(code: number) => void>();
  const activityCalls: Array<{ channel: string; d: ReturnType<typeof defer<Res<DirectActivity>>> }> = [];
  const activitiesCalls: Array<{ channel: string; d: ReturnType<typeof defer<Res<DirectActivity[]>>> }> = [];
  let seq = 0;
  const bridge = {
    health: async () => ({ ok: true as const, data: { seq: 0 } }),
    subscribe: async () => ({ ok: true as const, data: true }),
    onEvent: (fn: (e: Event) => void) => {
      eventHandlers.add(fn);
      return () => {
        eventHandlers.delete(fn);
      };
    },
    onStreamClosed: (fn: (code: number) => void) => {
      closeHandlers.add(fn);
      return () => {
        closeHandlers.delete(fn);
      };
    },
    activity: (channel: string) => {
      const d = defer<Res<DirectActivity>>();
      activityCalls.push({ channel, d });
      return d.promise;
    },
    activities: (channel: string) => {
      const d = defer<Res<DirectActivity[]>>();
      activitiesCalls.push({ channel, d });
      return d.promise;
    },
  };
  return {
    bridge: bridge as unknown as ServiceBridge,
    activityCalls,
    activitiesCalls,
    emit(a: DirectActivity) {
      const e = {
        kind: 'activityChanged',
        seq: ++seq,
        channelId: a.channelId,
        at: Date.now(),
        activity: a,
      } as unknown as Event;
      for (const fn of [...eventHandlers]) fn(e);
    },
    drop4409() {
      for (const fn of [...closeHandlers]) fn(4409);
    },
  };
}

const tick = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });

/** 失败后等一秒，确认没有提前重读 */
async function wait(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await tick();
}

describe('S409b: 读不到不等于闲着', () => {
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.useRealTimers();
  });

  it('useActivity：首次读取失败按 1、2、5、10、10 秒继续重试，读到就停', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useActivity('ch-1'));
    await tick();
    expect(f.activityCalls).toHaveLength(1);
    expect(result.current).toBeNull();

    // 第 1 次失败 → 1 秒后第 2 次
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(999);
    expect(f.activityCalls).toHaveLength(1);
    await wait(1);
    expect(f.activityCalls).toHaveLength(2);

    // 第 2 次失败 → 2 秒后第 3 次
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1999);
    expect(f.activityCalls).toHaveLength(2);
    await wait(1);
    expect(f.activityCalls).toHaveLength(3);

    // 第 3 次被拒（抛错）→ 5 秒后第 4 次
    await act(async () => {
      f.activityCalls[2].d.reject(new Error('net'));
    });
    await wait(4999);
    expect(f.activityCalls).toHaveLength(3);
    await wait(1);
    expect(f.activityCalls).toHaveLength(4);

    // 第 4 次失败 → 10 秒后第 5 次，之后每 10 秒
    await act(async () => {
      f.activityCalls[3].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(9999);
    expect(f.activityCalls).toHaveLength(4);
    await wait(1);
    expect(f.activityCalls).toHaveLength(5);
    await act(async () => {
      f.activityCalls[4].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(10000);
    expect(f.activityCalls).toHaveLength(6);

    // 第 6 次读到：采用，之后不再重试
    await act(async () => {
      f.activityCalls[5].d.resolve({ ok: true, data: act0('deepseek', 4, 'running') });
    });
    expect(result.current?.phase).toBe('running');
    expect(result.current?.seq).toBe(4);
    await wait(120000);
    expect(f.activityCalls).toHaveLength(6);
  });

  it('useActivity：首次读取失败后收到新事件照常更新，晚到的旧快照照 seq 不盖新事件', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useActivity('ch-1'));
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1000);
    expect(f.activityCalls).toHaveLength(2);

    // 重试还挂着时事件先到：伙伴在跑
    act(() => {
      f.emit(act0('deepseek', 3, 'running'));
    });
    expect(result.current?.phase).toBe('running');
    expect(result.current?.seq).toBe(3);

    // 重试读回旧快照（seq 2）：照 seq 比，不盖掉 seq 3
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: true, data: act0('deepseek', 2, 'interrupted') });
    });
    expect(result.current?.phase).toBe('running');
    expect(result.current?.seq).toBe(3);
  });

  it('useActivity：卸载或换频道后停止重试，新频道重新读', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result, rerender, unmount } = renderHook(({ ch }: { ch: string }) => useActivity(ch), {
      initialProps: { ch: 'ch-1' },
    });
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1000);
    expect(f.activityCalls).toHaveLength(2);

    // 换频道：旧频道的重试停，新频道重新读
    rerender({ ch: 'ch-2' });
    await tick();
    expect(f.activityCalls).toHaveLength(3);
    expect(f.activityCalls[2].channel).toBe('ch-2');
    await wait(60000);
    expect(f.activityCalls.filter((c) => c.channel === 'ch-1')).toHaveLength(2);

    // 新频道还挂着时卸载：不再重试
    await act(async () => {
      f.activityCalls[2].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    unmount();
    await wait(120000);
    expect(f.activityCalls).toHaveLength(3);
    expect(result.current).toBeNull();
  });

  it('useActivity：reset 后连续失败仍继续重试（1、2、5、10 秒），成功采用', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useActivity('ch-1'));
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: true, data: act0('deepseek', 1, 'running') });
    });
    expect(result.current?.seq).toBe(1);

    act(() => {
      f.drop4409();
    });
    expect(f.activityCalls).toHaveLength(2);

    // reset 后连续三次失败（1 秒、2 秒、5 秒后各重试一次）
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1000);
    expect(f.activityCalls).toHaveLength(3);
    await act(async () => {
      f.activityCalls[2].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(2000);
    expect(f.activityCalls).toHaveLength(4);
    await act(async () => {
      f.activityCalls[3].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(5000);
    expect(f.activityCalls).toHaveLength(5);

    // 三次都失败后不停：10 秒后再读，读到就采用
    await act(async () => {
      f.activityCalls[4].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(10000);
    expect(f.activityCalls).toHaveLength(6);
    await act(async () => {
      f.activityCalls[5].d.resolve({ ok: true, data: act0('deepseek', 7, 'running') });
    });
    expect(result.current?.seq).toBe(7);
    expect(result.current?.phase).toBe('running');
    await wait(60000);
    expect(f.activityCalls).toHaveLength(6);
  });

  it('useTeamActivities：reset 时不清空旧数据，重读失败也保留旧的，新快照到了才整份换掉', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    await act(async () => {
      f.activitiesCalls[0].d.resolve({
        ok: true,
        data: [act0('deepseek', 1, 'running'), act0('writer', 2, 'idle')],
      });
    });
    const view = () => result.current.map((a) => `${a.partnerId}:${a.phase}:${a.seq}`).sort();
    expect(view()).toEqual(['deepseek:running:1', 'writer:idle:2']);

    // reset：读快照挂着，列表不清空（停止按钮、状态条不消失）
    act(() => {
      f.drop4409();
    });
    expect(f.activitiesCalls).toHaveLength(2);
    expect(view()).toEqual(['deepseek:running:1', 'writer:idle:2']);

    // 重读失败 → 1 秒后重试，期间列表还是旧的
    await act(async () => {
      f.activitiesCalls[1].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1000);
    expect(f.activitiesCalls).toHaveLength(3);
    expect(view()).toEqual(['deepseek:running:1', 'writer:idle:2']);

    // 新快照到：整份换掉（writer 不在了；deepseek 更新到 seq 5）
    await act(async () => {
      f.activitiesCalls[2].d.resolve({ ok: true, data: [act0('deepseek', 5, 'running')] });
    });
    expect(view()).toEqual(['deepseek:running:5']);
    await wait(60000);
    expect(f.activitiesCalls).toHaveLength(3);
  });

  it('useTeamActivities：首次读取失败也按 1、2、5、10 秒重试；失败期间旧列表不动', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    expect(f.activitiesCalls).toHaveLength(1);
    expect(result.current).toEqual([]);

    await act(async () => {
      f.activitiesCalls[0].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1000);
    expect(f.activitiesCalls).toHaveLength(2);
    await act(async () => {
      f.activitiesCalls[1].d.reject(new Error('net'));
    });
    await wait(2000);
    expect(f.activitiesCalls).toHaveLength(3);
    await act(async () => {
      f.activitiesCalls[2].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(5000);
    expect(f.activitiesCalls).toHaveLength(4);
    await act(async () => {
      f.activitiesCalls[3].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(10000);
    expect(f.activitiesCalls).toHaveLength(5);
    await act(async () => {
      f.activitiesCalls[4].d.resolve({ ok: true, data: [act0('deepseek', 2, 'running')] });
    });
    expect(result.current.map((a) => `${a.partnerId}:${a.phase}:${a.seq}`)).toEqual(['deepseek:running:2']);
    await wait(60000);
    expect(f.activitiesCalls).toHaveLength(5);
  });

  it('useTeamActivities：重试途中收到新事件照常更新，晚到的旧快照照 seq 不盖新事件', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    await act(async () => {
      f.activitiesCalls[0].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await wait(1000);
    expect(f.activitiesCalls).toHaveLength(2);

    act(() => {
      f.emit(act0('deepseek', 3, 'running'));
    });
    expect(result.current.map((a) => `${a.partnerId}:${a.phase}:${a.seq}`)).toEqual(['deepseek:running:3']);

    // 重试读回旧快照（deepseek seq 2）；新快照里的 writer 照收，deepseek 保持 seq 3
    await act(async () => {
      f.activitiesCalls[1].d.resolve({
        ok: true,
        data: [act0('deepseek', 2, 'interrupted'), act0('writer', 1, 'idle')],
      });
    });
    expect(result.current.map((a) => `${a.partnerId}:${a.phase}:${a.seq}`).sort()).toEqual([
      'deepseek:running:3',
      'writer:idle:1',
    ]);
  });
});
