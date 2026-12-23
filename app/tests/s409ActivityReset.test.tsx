import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { onServiceEvent, setServiceBridge, useActivity, useTeamActivities, type ServiceBridge } from '@/lib/service';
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
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 只带 S409 要用的几个方法的假桥：activity / activities 每次调用都挂起，由测试决定什么时候、回来什么。 */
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

/** 刷几轮微任务（让 s.start() 的 health / subscribe 落地），不动计时器。 */
const tick = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });

describe('S409: reset 之后重读快照不会被旧读数盖掉', () => {
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.useRealTimers();
  });

  it('useActivity：reset 读取途中收到新事件，读回来的旧读数照 seq 比较，不会盖掉 running', async () => {
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useActivity('ch-1'));
    await tick();
    expect(f.activityCalls).toHaveLength(1);
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: true, data: act0('deepseek', 1, 'running') });
    });
    expect(result.current?.phase).toBe('running');

    // 流断 4409 → reset → 重读快照（还挂着）
    act(() => {
      f.drop4409();
    });
    expect(f.activityCalls).toHaveLength(2);
    // 重连后新事件先到：伙伴还在跑（seq 3）
    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.emit(act0('deepseek', 3, 'running'));
    });
    expect(result.current?.seq).toBe(3);

    // 旧读数（seq 2，interrupted）晚到：照 seq 比，不该盖掉 seq 3 的 running
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: true, data: act0('deepseek', 2, 'interrupted') });
    });
    expect(result.current?.phase).toBe('running');
    expect(result.current?.seq).toBe(3);
  });

  it('useActivity：reset 之后还没收到新事件，读回来的结果直接采用', async () => {
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useActivity('ch-1'));
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: true, data: act0('deepseek', 5, 'running') });
    });
    act(() => {
      f.drop4409();
    });
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: true, data: act0('deepseek', 0, 'idle') });
    });
    expect(result.current?.phase).toBe('idle');
    expect(result.current?.seq).toBe(0);
  });

  it('useActivity：连续两次 reset，只认最后一次的读取结果', async () => {
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useActivity('ch-1'));
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: true, data: act0('deepseek', 1, 'running') });
    });

    act(() => {
      f.drop4409();
    });
    expect(f.activityCalls).toHaveLength(2);
    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.drop4409();
    });
    expect(f.activityCalls).toHaveLength(3);

    // 第二次 reset 的读数先回来：采用
    await act(async () => {
      f.activityCalls[2].d.resolve({ ok: true, data: act0('deepseek', 5, 'interrupted') });
    });
    expect(result.current?.phase).toBe('interrupted');
    // 第一次 reset 的旧读数晚到：丢掉，不能盖掉第二次的结果
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: true, data: act0('deepseek', 9, 'running') });
    });
    expect(result.current?.phase).toBe('interrupted');
    expect(result.current?.seq).toBe(5);
  });

  it('useActivity：reset 后读取失败，按 1、2、5、10 秒继续重试，读到就停（S409b）', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    renderHook(() => useActivity('ch-1'));
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: true, data: act0('deepseek', 1, 'running') });
    });
    act(() => {
      f.drop4409();
    });
    expect(f.activityCalls).toHaveLength(2);

    // 第一次失败 → 不满 1 秒不再读
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(f.activityCalls).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(f.activityCalls).toHaveLength(3);

    // 第二次失败 → 隔 2 秒
    await act(async () => {
      f.activityCalls[2].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(f.activityCalls).toHaveLength(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(f.activityCalls).toHaveLength(4);

    // 第三次失败 → 隔 5 秒
    await act(async () => {
      f.activityCalls[3].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4999);
    });
    expect(f.activityCalls).toHaveLength(4);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(f.activityCalls).toHaveLength(5);

    // 第四次失败 → 隔 10 秒
    await act(async () => {
      f.activityCalls[4].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9999);
    });
    expect(f.activityCalls).toHaveLength(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(f.activityCalls).toHaveLength(6);

    // 第五次读到：采用后停止重试
    await act(async () => {
      f.activityCalls[5].d.resolve({ ok: true, data: act0('deepseek', 9, 'running') });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(f.activityCalls).toHaveLength(6);
  });

  it('useActivity：重读成功就停；卸载或换频道后不再重读', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result, rerender, unmount } = renderHook(({ ch }) => useActivity(ch), {
      initialProps: { ch: 'ch-1' },
    });
    await tick();
    await act(async () => {
      f.activityCalls[0].d.resolve({ ok: true, data: act0('deepseek', 1, 'running') });
    });

    // 失败一次 → 1 秒后重读成功 → 采用，之后不再读
    act(() => {
      f.drop4409();
    });
    await act(async () => {
      f.activityCalls[1].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    await act(async () => {
      f.activityCalls[2].d.resolve({ ok: true, data: act0('deepseek', 4, 'idle') });
    });
    expect(result.current?.phase).toBe('idle');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(f.activityCalls).toHaveLength(3);

    // 又失败（还等着重试）时换频道：旧频道的重试要停
    // 4409 后事件流要重新起（实际 App 里也有人重新订阅），先重连再断一次
    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.drop4409();
    });
    await act(async () => {
      f.activityCalls[3].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    rerender({ ch: 'ch-2' });
    await tick();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    // 只有 ch-2 挂载时的第一次读取，没有旧频道的重试
    expect(f.activityCalls.filter((c) => c.channel === 'ch-1')).toHaveLength(4);
    expect(f.activityCalls.filter((c) => c.channel === 'ch-2')).toHaveLength(1);

    // 卸载后重试也不再来
    const ch2 = f.activityCalls.find((c) => c.channel === 'ch-2')!;
    await act(async () => {
      ch2.d.resolve({ ok: false, code: 'OFFLINE' });
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(f.activityCalls).toHaveLength(5);
  });

  it('useTeamActivities：reset 后读取失败，按 1、2、5、10 秒继续重试，读到就用（S409b）', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    await act(async () => {
      f.activitiesCalls[0].d.resolve({ ok: true, data: [act0('deepseek', 1, 'running')] });
    });
    expect(result.current.map((a) => a.phase)).toEqual(['running']);

    act(() => {
      f.drop4409();
    });
    expect(f.activitiesCalls).toHaveLength(2);
    await act(async () => {
      f.activitiesCalls[1].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(f.activitiesCalls).toHaveLength(3);
    await act(async () => {
      f.activitiesCalls[2].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(f.activitiesCalls).toHaveLength(4);
    // 第三次重读成功：快照用上
    await act(async () => {
      f.activitiesCalls[3].d.resolve({ ok: true, data: [act0('deepseek', 6, 'running'), act0('writer', 2, 'idle')] });
    });
    expect(result.current.map((a) => `${a.partnerId}:${a.phase}:${a.seq}`).sort()).toEqual([
      'deepseek:running:6',
      'writer:idle:2',
    ]);

    // 再 reset，连续失败：1、2、5、10、10 秒一直重试，不设上限
    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.drop4409();
    });
    expect(f.activitiesCalls).toHaveLength(5);
    const waits = [1000, 2000, 5000, 10000, 10000];
    for (let i = 0; i < waits.length; i++) {
      await act(async () => {
        f.activitiesCalls[4 + i].d.resolve({ ok: false, code: 'OFFLINE' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(waits[i]);
      });
      expect(f.activitiesCalls).toHaveLength(6 + i);
    }
    // 第六次读到：快照用上，之后不再读
    await act(async () => {
      f.activitiesCalls[9].d.resolve({ ok: true, data: [act0('deepseek', 12, 'running')] });
    });
    expect(result.current.map((a) => `${a.partnerId}:${a.phase}:${a.seq}`)).toEqual(['deepseek:running:12']);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(f.activitiesCalls).toHaveLength(10);
  });

  it('useTeamActivities：连续两次 reset，只认最后一次的读取结果', async () => {
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    await act(async () => {
      f.activitiesCalls[0].d.resolve({ ok: true, data: [act0('deepseek', 1, 'running')] });
    });

    act(() => {
      f.drop4409();
    });
    expect(f.activitiesCalls).toHaveLength(2);
    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.drop4409();
    });
    expect(f.activitiesCalls).toHaveLength(3);

    await act(async () => {
      f.activitiesCalls[2].d.resolve({ ok: true, data: [act0('deepseek', 5, 'interrupted')] });
    });
    expect(result.current.map((a) => `${a.phase}:${a.seq}`)).toEqual(['interrupted:5']);
    // 第一次 reset 的旧读数晚到：丢掉
    await act(async () => {
      f.activitiesCalls[1].d.resolve({ ok: true, data: [act0('deepseek', 9, 'running')] });
    });
    expect(result.current.map((a) => `${a.phase}:${a.seq}`)).toEqual(['interrupted:5']);
  });

  it('useTeamActivities：reset 读取途中收到新事件，读回来的旧读数不会盖掉它', async () => {
    const f = fake();
    setServiceBridge(f.bridge);
    const { result } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    await act(async () => {
      f.activitiesCalls[0].d.resolve({ ok: true, data: [act0('deepseek', 1, 'running')] });
    });
    act(() => {
      f.drop4409();
    });
    expect(f.activitiesCalls).toHaveLength(2);
    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.emit(act0('deepseek', 3, 'running'));
    });
    expect(result.current.map((a) => `${a.phase}:${a.seq}`)).toEqual(['running:3']);
    await act(async () => {
      f.activitiesCalls[1].d.resolve({ ok: true, data: [act0('deepseek', 2, 'interrupted')] });
    });
    expect(result.current.map((a) => `${a.phase}:${a.seq}`)).toEqual(['running:3']);
  });

  it('useTeamActivities：reset 后还没收到新事件，快照直接采用；卸载后不再重读', async () => {
    vi.useFakeTimers();
    const f = fake();
    setServiceBridge(f.bridge);
    const { result, unmount } = renderHook(() => useTeamActivities('ch-1'));
    await tick();
    await act(async () => {
      f.activitiesCalls[0].d.resolve({ ok: true, data: [act0('deepseek', 5, 'running')] });
    });
    act(() => {
      f.drop4409();
    });
    await act(async () => {
      f.activitiesCalls[1].d.resolve({ ok: true, data: [act0('deepseek', 0, 'idle')] });
    });
    expect(result.current.map((a) => `${a.phase}:${a.seq}`)).toEqual(['idle:0']);

    act(() => {
      onServiceEvent(() => {});
    });
    await tick();
    act(() => {
      f.drop4409();
    });
    await act(async () => {
      f.activitiesCalls[2].d.resolve({ ok: false, code: 'OFFLINE' });
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(f.activitiesCalls).toHaveLength(3);
  });
});
