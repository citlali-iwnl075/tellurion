// T9: 协作面板资料层（lib/collaboration.ts）的测试，配合内存模拟服务。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { Collaboration } from '../../protocol/index';
import { setServiceBridge } from '@/lib/service';
import { asksOf, boardState, useAllAsks, useAskActions, useCollaboration } from '@/lib/collaboration';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;

beforeEach(() => {
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
});

afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

describe('boardState：把任务状态折成三种', () => {
  it('completed（以及其他完成字眼）→ done，不管有没有 partnerId', () => {
    expect(boardState('completed', 'codex')).toBe('done');
    expect(boardState('completed', null)).toBe('done');
    expect(boardState('DONE', 'claude')).toBe('done');
    expect(boardState('closed', null)).toBe('done');
  });

  it('有 partnerId 的未完成任务 → doing', () => {
    expect(boardState('pending', 'claude')).toBe('doing');
    expect(boardState('todo', 'deepseek')).toBe('doing');
  });

  it('没有 partnerId 的未完成任务 → open；in_progress 等状态本身也归 doing', () => {
    expect(boardState('pending', null)).toBe('open');
    expect(boardState('todo', null)).toBe('open');
    // 跟代码实际判断一致：这些状态即使没有 partnerId 也算 doing
    expect(boardState('in_progress', null)).toBe('doing');
    expect(boardState('doing', null)).toBe('doing');
    expect(boardState('running', null)).toBe('doing');
    expect(boardState('claimed', null)).toBe('doing');
    expect(boardState('active', null)).toBe('doing');
  });
});

describe('asksOf：审批与问题合并', () => {
  it('演示资料的 tellurion：1 个审批 + 1 个问题，审批排前面', () => {
    const c = svc.collab.get('tellurion')!;
    const asks = asksOf('tellurion', c);
    expect(asks.map((a) => [a.kind, a.channelId, a.item.id])).toEqual([
      ['approval', 'tellurion', 'ap-1'],
      ['question', 'tellurion', 'q-1'],
    ]);
  });

  it('多个审批和多个问题时，所有审批都在问题前面', () => {
    const c = svc.collab.get('tellurion')!;
    const mixed: Collaboration = {
      ...c,
      approvals: [...c.approvals, { ...c.approvals[0]!, id: 'ap-2' }],
      questions: [...c.questions, { ...c.questions[0]!, id: 'q-2' }],
    };
    const asks = asksOf('physics', mixed);
    expect(asks.map((a) => a.kind)).toEqual(['approval', 'approval', 'question', 'question']);
    expect(asks.map((a) => a.item.id)).toEqual(['ap-1', 'ap-2', 'q-1', 'q-2']);
    expect(asks.every((a) => a.channelId === 'physics')).toBe(true);
  });
});

describe('useCollaboration：载入与看板翻页', () => {
  it('载入后 data 有 2 个待办（审批 1 + 问题 1），boardPage=2 时第一页 2 笔且 nextTask 非 null', async () => {
    svc.boardPage = 2;
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());

    const data = result.current.data!;
    expect(result.current.error).toBeNull();
    expect(data.approvals).toHaveLength(1);
    expect(data.questions).toHaveLength(1);
    expect(asksOf('tellurion', data)).toHaveLength(2);
    expect(data.board.map((b) => b.id)).toEqual(['task-1', 'task-2']);
    expect(data.nextTask).toBe('task-2');
  });

  it('loadMoreBoard 后 board 变 4 笔、nextTask 变 null，而且不重复', async () => {
    svc.boardPage = 2;
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.data!.board).toHaveLength(2);
    expect(result.current.data!.nextTask).not.toBeNull();

    await act(async () => {
      await result.current.loadMoreBoard();
    });
    await waitFor(() => expect(result.current.data!.board).toHaveLength(4));

    const data = result.current.data!;
    const ids = data.board.map((b) => b.id);
    expect(ids).toEqual(['task-1', 'task-2', 'task-3', 'task-4']);
    expect(new Set(ids).size).toBe(ids.length);
    expect(data.nextTask).toBeNull();
    // 第一页的待办还在
    expect(data.approvals).toHaveLength(1);
    expect(data.questions).toHaveLength(1);
  });
});

describe('useCollaboration：collaborationChanged 事件', () => {
  it('别的频道变化不重读，同频道变化会重读', async () => {
    const original = svc.collaboration.bind(svc);
    const calls: Array<[string, string | null]> = [];
    svc.collaboration = async (ch, after) => {
      calls.push([ch, after]);
      return original(ch, after);
    };

    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    await waitFor(() => expect(svc.eventListeners.size).toBe(1));
    expect(calls).toEqual([['tellurion', null]]);

    // physics 频道变化：tellurion 的 hook 不应该重读
    act(() => {
      svc.ask('physics', { questions: [{ id: 'q-p', partnerId: 'gemini', body: '物理问题' }] });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls).toEqual([['tellurion', null]]);
    expect(result.current.data!.questions).toHaveLength(1);
    expect(result.current.data!.questions[0]!.id).toBe('q-1');

    // 同频道变化：重读并看到新问题
    act(() => {
      svc.ask('tellurion', { questions: [{ id: 'q-2', partnerId: 'claude', body: '同频道新问题' }] });
    });
    await waitFor(() => expect(result.current.data!.questions).toHaveLength(2));
    expect(result.current.data!.questions.map((q) => q.id)).toEqual(['q-1', 'q-2']);
    expect(calls.filter(([ch]) => ch === 'tellurion')).toHaveLength(2);
    expect(calls.some(([ch]) => ch === 'physics')).toBe(false);
  });
});

it('does not retry approvals after sleeping through the short reconnect window', async () => {
  const card = svc.collab.get('tellurion')!.approvals[0]!;
  const { result } = renderHook(() => useAskActions());
  vi.useFakeTimers();
  const decide = vi.spyOn(svc, 'decide').mockResolvedValueOnce({ok:false, code:'OFFLINE'} as never);
  try {
    const first = result.current.decide(card, true);
    await vi.advanceTimersByTimeAsync(1);
    vi.setSystemTime(Date.now() + 10000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await first).toBe('offline');
    expect(decide).toHaveBeenCalledTimes(1);
    expect(await result.current.decide(card, true)).toBeNull();
    expect(decide.mock.calls[1]![1]).toBe(decide.mock.calls[0]![1]);
  } finally {
    decide.mockRestore();
    vi.useRealTimers();
  }
});

describe('useAskActions：请求编号与错误码', () => {
  it('answer 同一问题失败后重试两次 requestId 相同，不同问题 requestId 不同', async () => {
    const realAnswer = svc.answer.bind(svc);
    const seen: string[] = [];
    let failOnce = true;
    svc.answer = async (id, requestId, reply) => {
      seen.push(requestId);
      if (failOnce) {
        failOnce = false;
        return { ok: false, code: 'HTTP 500', status: 500 };
      }
      return realAnswer(id, requestId, reply);
    };
    const { result } = renderHook(() => useAskActions());

    const firstCode = await result.current.answer('q-1', '可以放首页');
    expect(firstCode).toBe('failed');
    expect(seen).toHaveLength(1);

    // 同一个问题、同一个回复重试 → 用同一个 requestId
    const retryCode = await result.current.answer('q-1', '可以放首页');
    expect(retryCode).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
    expect(svc.answers).toEqual([{ id: 'q-1', requestId: seen[0], reply: '可以放首页' }]);

    // 不同问题 → 不同的 requestId
    svc.ask('tellurion', { questions: [{ id: 'q-2', partnerId: 'claude', body: '第二个问题' }] });
    const secondCode = await result.current.answer('q-2', '另一个回复');
    expect(secondCode).toBeNull();
    expect(seen).toHaveLength(3);
    expect(seen[2]).not.toBe(seen[0]);
    expect(svc.answers[1]).toEqual({ id: 'q-2', requestId: seen[2], reply: '另一个回复' });
  });

  it('decide 遇到 resourceVersion 不符时回的错误码不是 null', async () => {
    const stale = svc.collab.get('tellurion')!.approvals[0]!;
    expect(stale.resourceVersion).toBe('v1');
    // 换新物件：模拟别处已经把审批版本推进到 v2
    const c = svc.collab.get('tellurion')!;
    svc.collab.set('tellurion', {
      ...c,
      approvals: c.approvals.map((a) => ({ ...a, resourceVersion: 'v2' })),
    });

    const { result } = renderHook(() => useAskActions());
    const code = await result.current.decide(stale, true);
    expect(code).not.toBeNull();
    expect(code).toBe('stale');
    expect(svc.decisions).toHaveLength(0);

    // 拿最新版本（v2）的审批就能成功
    const fresh = svc.collab.get('tellurion')!.approvals[0]!;
    expect(fresh.resourceVersion).toBe('v2');
    const okCode = await result.current.decide(fresh, false);
    expect(okCode).toBeNull();
    expect(svc.decisions).toHaveLength(1);
    expect(svc.decisions[0]!.id).toBe(stale.id);
    expect(svc.decisions[0]!.allowed).toBe(false);
  });
});

describe('useAllAsks：跨频道合并待办', () => {
  it('把 tellurion 和 physics 两个频道的待办加在一起，审批在前', async () => {
    svc.collab.set('physics', {
      seq: 0,
      approvals: [{ id: 'ap-p', partnerId: 'claude', summary: '物理审批', resourceVersion: 'v1', expiresAt: 0 }],
      questions: [{ id: 'q-p', partnerId: 'gemini', body: '物理问题' }],
      board: [],
      nextTask: null,
      submissions: [],
      cards: [],
      summaries: [],
    });

    const { result } = renderHook(() => useAllAsks(['tellurion', 'physics']));
    await waitFor(() => expect(result.current).toHaveLength(4));
    expect(result.current.map((a) => [a.kind, a.channelId, a.item.id])).toEqual([
      ['approval', 'tellurion', 'ap-1'],
      ['approval', 'physics', 'ap-p'],
      ['question', 'tellurion', 'q-1'],
      ['question', 'physics', 'q-p'],
    ]);

    // 任一频道有变化都会重读并合并
    await waitFor(() => expect(svc.eventListeners.size).toBe(1));
    act(() => {
      svc.ask('physics', { questions: [{ id: 'q-p2', partnerId: 'gemini', body: '物理第二个问题' }] });
    });
    await waitFor(() => expect(result.current).toHaveLength(5));
    const physicsQuestions = result.current.filter((a) => a.channelId === 'physics' && a.kind === 'question');
    expect(physicsQuestions.map((a) => a.item.id)).toEqual(['q-p', 'q-p2']);
    expect(result.current.filter((a) => a.kind === 'approval')).toHaveLength(2);
  });
});

describe('useCollaboration：换频道时的迟到回包', () => {
  beforeEach(() => {
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('A 的第二页在切到 B 之后才回来，不会混进 B，也不改 B 的游标', async () => {
    svc.boardPage = 2;
    svc.ask('physics', { board: [1, 2, 3].map((n) => ({ id: `p-${n}`, title: `物理 ${n}`, status: 'pending', version: 1, deviceId: 'desktop', partnerId: null })) });
    const real = svc.collaboration.bind(svc);
    let release: () => void = () => {};
    svc.collaboration = async (ch, after) => {
      const r = await real(ch, after);
      if (ch === 'tellurion' && after) await new Promise<void>((res) => (release = res));
      return r;
    };
    const { result, rerender } = renderHook(({ ch }) => useCollaboration(ch), { initialProps: { ch: 'tellurion' } });
    await waitFor(() => expect(result.current.data?.nextTask).not.toBeNull());
    let more!: Promise<void>;
    act(() => {
      more = result.current.loadMoreBoard();
    });
    rerender({ ch: 'physics' });
    await waitFor(() => expect(result.current.data?.board.map((b) => b.id)).toEqual(['p-1', 'p-2']));
    const cursor = result.current.data!.nextTask;
    await act(async () => {
      release();
      await more;
    });
    expect(result.current.data!.board.map((b) => b.id)).toEqual(['p-1', 'p-2']);
    expect(result.current.data!.nextTask).toBe(cursor);
  });
});

describe('useCollaboration：同频道刷新时的后续页', () => {
  it('翻到第二页后，后面又加了任务：刷新重读两页，游标指向新的下一页', async () => {
    svc.boardPage = 2;
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    await act(async () => {
      await result.current.loadMoreBoard();
    });
    await waitFor(() => expect(result.current.data!.board).toHaveLength(4));
    expect(result.current.data!.nextTask).toBeNull();
    await waitFor(() => expect(svc.eventListeners.size).toBe(1));

    act(() => {
      svc.ask('tellurion', { board: [{ id: 'task-5', title: '新任务', status: 'todo', version: 1, deviceId: 'desktop', partnerId: null }] });
    });
    await waitFor(() => expect(result.current.data!.nextTask).toBe('task-4'));
    expect(result.current.data!.board.map((b) => b.id)).toEqual(['task-1', 'task-2', 'task-3', 'task-4']);
    await act(async () => {
      await result.current.loadMoreBoard();
    });
    await waitFor(() => expect(result.current.data!.board).toHaveLength(5));
    expect(result.current.data!.nextTask).toBeNull();
  });
});

describe('审批到期（服务端到期不会发事件）', () => {
  afterEach(() => vi.useRealTimers());

  it('两小时后才到期的审批：一小时的分段等待之后还会继续等，到期时面板和首页都重读', async () => {
    vi.useFakeTimers();
    const expiresAt = Date.now() + 2 * 3600_000;
    const c = svc.collab.get('tellurion')!;
    svc.collab.set('tellurion', { ...c, approvals: c.approvals.map((a) => ({ ...a, expiresAt })) });
    // The service lists an approval until it has expired.
    const original = svc.collaboration.bind(svc);
    svc.collaboration = async (ch, after) => {
      const r = await original(ch, after);
      return r.ok ? { ...r, data: { ...r.data, approvals: r.data.approvals.filter((a) => a.expiresAt > Date.now()) } } : r;
    };
    const panel = renderHook(() => useCollaboration('tellurion'));
    const home = renderHook(() => useAllAsks(['tellurion']));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(panel.result.current.data!.approvals).toHaveLength(1);
    expect(home.result.current.filter((a) => a.kind === 'approval')).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600_000 + 1000);
    });
    expect(panel.result.current.data!.approvals).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600_000);
    });
    expect(panel.result.current.data!.approvals).toHaveLength(0);
    expect(home.result.current.filter((a) => a.kind === 'approval')).toHaveLength(0);
  });
});

describe('useCollaboration：刷新途中按「加载更多」', () => {
  it('等刷新回来再用新游标翻页，翻到的页不会被刷新盖掉', async () => {
    svc.boardPage = 2;
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data?.nextTask).toBe('task-2'));
    await waitFor(() => expect(svc.eventListeners.size).toBe(1));

    const original = svc.collaboration.bind(svc);
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    svc.collaboration = async (ch, after) => {
      if (after === null) await gate; // the refresh's first page is slow
      return original(ch, after);
    };
    act(() => {
      svc.ask('tellurion', {});
    });
    let more!: Promise<void>;
    act(() => {
      more = result.current.loadMoreBoard();
    });
    await act(async () => {
      release();
      await more;
    });
    await waitFor(() => expect(result.current.data!.board).toHaveLength(4));
    expect(result.current.data!.nextTask).toBeNull();
  });
});
