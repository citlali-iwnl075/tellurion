import { describe, expect, it, vi } from 'vitest';
import {
  buildDutyUser,
  createDutyWatcher,
  dutyDue,
  DUTY_SYSTEM_PROMPT,
  parseDutyPlan,
  runDutyWake,
  type DutyRequest,
} from '../../src/main/duty/dutyRunner';
import type { DutyEvent, DutyStatus } from '../../../protocol/index';

const NOW = new Date(2026, 11, 20, 1, 0).getTime();

function status(over: Partial<DutyStatus> = {}): DutyStatus {
  return {
    teamId: 't1',
    wakeId: 'w1',
    actionsLeft: 3,
    wakesToday: 1,
    wakesLimit: 60,
    events: [],
    partners: [
      { partnerId: 'claude', name: '小克', quotaUsed: 100, quotaResetsAt: NOW - 5 * 60_000, quotaFresh: true, limitedUntil: NOW - 5 * 60_000, doing: null, queued: 2 },
      { partnerId: 'codex', name: '龙娘', quotaUsed: 20, quotaResetsAt: NOW + 3_600_000, quotaFresh: false, limitedUntil: null, doing: '回话 · 读文件', queued: 0 },
      { partnerId: 'deepseek', name: '小鲸鱼', quotaUsed: null, quotaResetsAt: null, quotaFresh: false, limitedUntil: null, doing: null, queued: 0 },
    ],
    unclaimed: [{ taskId: 'task-a', title: '写使用说明', status: 'pending', owner: null, reason: 'unclaimed' }],
    stuck: [{ taskId: 'task-b', title: '修登录', status: 'in_progress', owner: '小克', reason: 'owner_limited' }],
    waiting: [{ waiter: '你', waitingFor: '小克', queued: 2, channelId: 'c1' }],
    last: null,
    ...over,
  };
}

const EVENTS: DutyEvent[] = [
  { id: 'e1', kind: 'reset_due', channelId: 'c1', partnerId: 'claude', partner: '小克', itemId: null, note: '', createdAt: NOW },
];

describe('buildDutyUser', () => {
  it('lists partners, waits, items and why it was called, without message content', () => {
    const text = buildDutyUser(status(), EVENTS, NOW);
    expect(text).toContain('有伙伴的重置时间到了：小克');
    expect(text).toContain('小克：额度已用 100%');
    expect(text).toContain('额度用完');
    expect(text).toContain('龙娘：额度已用 20%（数字可能不是最新）');
    expect(text).toContain('正在：回话 · 读文件');
    expect(text).toContain('小鲸鱼：额度未知');
    expect(text).toContain('你 在等 小克（排队 2 条）');
    expect(text).toContain('[task-a] 写使用说明');
    expect(text).toContain('[task-b] 修登录');
    expect(text).toContain('最多 3 个');
  });

  it('falls back to a timer reason when there are no events', () => {
    expect(buildDutyUser(status(), [], NOW)).toContain('定时再看一次');
  });

  it('system prompt forbids real names and asks for JSON only', () => {
    expect(DUTY_SYSTEM_PROMPT).toContain('只输出一个 JSON');
    expect(DUTY_SYSTEM_PROMPT).toContain('指用户就写「你」');
  });
});

describe('parseDutyPlan', () => {
  it('maps names to ids, keeps valid actions, caps at 3 and drops duplicates', () => {
    const plan = parseDutyPlan(
      '好的：{"actions":[{"do":"wake","partner":"小克","note":"额度回来了"},{"do":"wake","partner":"小克"},{"do":"reassign","item":"[task-b]","to":"小鲸鱼"},{"do":"notify","text":"小克回来了"},{"do":"wait","minutes":30}]}',
      status(),
    );
    expect(plan).toEqual([
      { do: 'wake', partnerId: 'claude', note: '额度回来了' },
      { do: 'reassign', itemId: 'task-b', to: 'deepseek' },
      { do: 'notify', text: '小克回来了' },
    ]);
  });

  it('drops unknown partners / items and clamps wait minutes', () => {
    const plan = parseDutyPlan(
      '{"actions":[{"do":"wake","partner":"路人"},{"do":"reassign","item":"nope","to":"龙娘"},{"do":"wait","minutes":1},{"do":"fly"}]}',
      status(),
    );
    expect(plan).toEqual([{ do: 'wait', minutes: 5 }]);
  });

  it('returns null for replies without JSON, [] for an empty plan', () => {
    expect(parseDutyPlan('我觉得不用做什么', status())).toBeNull();
    expect(parseDutyPlan('{"actions": "x"}', status())).toBeNull();
    expect(parseDutyPlan('{"actions":[]}', status())).toEqual([]);
  });
});

function fakeService(overrides: Record<string, unknown> = {}) {
  const calls: { path: string; body: any }[] = [];
  const request: DutyRequest = async (path, body) => {
    calls.push({ path, body });
    if (path in overrides) {
      const v = overrides[path];
      if (v instanceof Error) throw v;
      return typeof v === 'function' ? (v as (b: unknown) => unknown)(body) : v;
    }
    if (path.endsWith('/status')) return status();
    if (path.endsWith('/report')) return { wakeId: 'w1', result: (body as any).result };
    const kind = path.split('/').pop();
    return { id: `a-${calls.length}`, kind, summary: `值班：${kind}`, actionsLeft: 2 };
  };
  return { calls, request };
}

describe('runDutyWake', () => {
  it('runs the planned actions through the internal routes', async () => {
    const svc = fakeService();
    const ask = vi.fn(async () => '{"actions":[{"do":"wake","partner":"小克","note":"额度回来了"},{"do":"wait","minutes":15}]}');
    const out = await runDutyWake({ teamId: 't1', events: EVENTS, request: svc.request, ask, now: () => NOW });
    expect(out.result).toBe('acted');
    expect(out.actions).toHaveLength(2);
    expect(svc.calls.map((c) => c.path)).toEqual([
      '/v1/internal/duty/status',
      '/v1/internal/duty/wake',
      '/v1/internal/duty/wait',
      '/v1/internal/duty/report',
    ]);
    expect(svc.calls[1].body).toEqual({ teamId: 't1', wakeId: 'w1', partnerId: 'claude', note: '额度回来了' });
    expect(svc.calls[2].body).toEqual({ teamId: 't1', wakeId: 'w1', until: NOW + 15 * 60_000 });
    // S248 中10: success closes the wake with an explicit one-shot report.
    expect(svc.calls[3].body).toEqual({ teamId: 't1', wakeId: 'w1', result: 'acted' });
    const [messages] = ask.mock.calls[0] as unknown as [{ role: string; content: string }[]];
    expect(messages[0].role).toBe('system');
    expect(messages[1].content).toContain('小克');
  });

  it('reports none when the model wants nothing', async () => {
    const svc = fakeService();
    const out = await runDutyWake({ teamId: 't1', events: [], request: svc.request, ask: async () => '{"actions":[]}', now: () => NOW });
    expect(out.result).toBe('none');
    expect(svc.calls.at(-1)).toEqual({ path: '/v1/internal/duty/report', body: { teamId: 't1', wakeId: 'w1', result: 'none' } });
  });

  it('reports failed on garbage or a thrown model, timeout on a slow model', async () => {
    const a = fakeService();
    expect((await runDutyWake({ teamId: 't1', events: [], request: a.request, ask: async () => 'hello', now: () => NOW })).result).toBe('failed');
    expect(a.calls.at(-1)?.body.result).toBe('failed');

    const b = fakeService();
    expect((await runDutyWake({ teamId: 't1', events: [], request: b.request, ask: async () => { throw new Error('x'); }, now: () => NOW })).result).toBe('failed');

    const c = fakeService();
    const slow = (_m: unknown, signal: AbortSignal) => new Promise<string>((resolve) => signal.addEventListener('abort', () => resolve('{}')));
    const out = await runDutyWake({ teamId: 't1', events: [], request: c.request, ask: slow, now: () => NOW, timeoutMs: 10 });
    expect(out.result).toBe('timeout');
    expect(c.calls.at(-1)?.body.result).toBe('timeout');
  });

  it('stops at the daily limit without calling the model', async () => {
    const svc = fakeService({ '/v1/internal/duty/status': { error: 'DUTY_LIMIT', status: 429 } });
    const ask = vi.fn(async () => '{"actions":[]}');
    const out = await runDutyWake({ teamId: 't1', events: [], request: svc.request, ask, now: () => NOW });
    expect(out.result).toBe('limit');
    expect(ask).not.toHaveBeenCalled();
  });

  it('a refused action does not stop the next one; nothing landed = none', async () => {
    const svc = fakeService({ '/v1/internal/duty/wake': { error: 'FORBIDDEN', status: 403 } });
    const out = await runDutyWake({
      teamId: 't1',
      events: [],
      request: svc.request,
      ask: async () => '{"actions":[{"do":"wake","partner":"小克"},{"do":"notify","text":"小克还没恢复"}]}',
      now: () => NOW,
    });
    expect(out.result).toBe('acted');
    expect(out.actions.map((a) => a.kind)).toEqual(['notify']);
  });

  it('service down -> unavailable, no throw', async () => {
    const svc = fakeService({ '/v1/internal/duty/status': new Error('offline') });
    expect((await runDutyWake({ teamId: 't1', events: [], request: svc.request, ask: async () => '{}', now: () => NOW })).result).toBe('unavailable');
  });

  it('S248 中9: shows the events returned by status, not the stale triggers list', async () => {
    const added: DutyEvent = {
      id: 'e2',
      kind: 'owner_limited',
      channelId: 'c1',
      partnerId: 'codex',
      partner: '龙娘',
      itemId: null,
      note: '中途新事件',
      createdAt: NOW,
    };
    const svc = fakeService({
      '/v1/internal/duty/status': { ...status(), events: [...EVENTS, added] },
    });
    const ask = vi.fn(async () => '{"actions":[]}');
    await runDutyWake({ teamId: 't1', events: EVENTS, request: svc.request, ask, now: () => NOW });
    const [messages] = ask.mock.calls[0] as unknown as [{ role: string; content: string }[]];
    expect(messages[1].content).toContain('中途新事件');
    expect(messages[1].content).toContain('小克');
  });

  it('S248 中10: stop aborts the in-flight model call and never runs remaining actions', async () => {
    const seen: { signal: AbortSignal | null } = { signal: null };
    let started = false;
    const svc = fakeService({
      '/v1/internal/duty/triggers': { events: EVENTS },
      '/v1/internal/duty/status': { ...status(), wakeId: 'w-stop' },
    });
    const ask = (_messages: unknown, signal: AbortSignal) => {
      seen.signal = signal;
      started = true;
      return new Promise<string>((resolve) => {
        signal.addEventListener('abort', () =>
          resolve('{"actions":[{"do":"notify","text":"不该执行"}]}'),
        );
      });
    };
    const watcher = createDutyWatcher({
      listTeams: async () => ['t1'],
      request: svc.request,
      ask,
      enabled: () => true,
      now: () => NOW,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    const tick = watcher.tick();
    for (let i = 0; i < 50 && !started; i += 1) await new Promise((r) => setTimeout(r, 0));
    expect(started).toBe(true);
    watcher.stop();
    await tick;
    expect(seen.signal?.aborted).toBe(true);
    expect(svc.calls.some((c) => c.path.endsWith('/notify'))).toBe(false);
    expect(svc.calls.at(-1)).toEqual({
      path: '/v1/internal/duty/report',
      body: { teamId: 't1', wakeId: 'w-stop', result: 'failed' },
    });
  });
});

describe('dutyDue / createDutyWatcher', () => {
  it('due on events or a passed wait time', () => {
    expect(dutyDue({ events: [] }, NOW)).toBe(false);
    expect(dutyDue({ events: EVENTS }, NOW)).toBe(true);
    expect(dutyDue({ events: [], waitUntil: NOW - 1 }, NOW)).toBe(true);
    expect(dutyDue({ events: [], waitUntil: NOW + 1 }, NOW)).toBe(false);
  });

  it('polls triggers per team and wakes only the due ones; off switch skips everything', async () => {
    const svc = fakeService({
      '/v1/internal/duty/triggers': (body: any) => (body.teamId === 't1' ? { events: EVENTS } : { events: [] }),
    });
    const ask = vi.fn(async () => '{"actions":[]}');
    let on = true;
    const woke: string[] = [];
    const watcher = createDutyWatcher({
      listTeams: async () => ['t1', 't2'],
      request: svc.request,
      ask,
      enabled: () => on,
      now: () => NOW,
      setInterval: () => 0,
      clearInterval: () => undefined,
      onWake: (teamId) => woke.push(teamId),
    });
    await watcher.tick();
    expect(woke).toEqual(['t1']);
    expect(svc.calls.filter((c) => c.path.endsWith('/status'))).toHaveLength(1);
    on = false;
    const before = svc.calls.length;
    await watcher.tick();
    expect(svc.calls.length).toBe(before);
    watcher.stop();
  });

  it('stop() while triggers is in flight sends no status request afterwards (S259)', async () => {
    let release!: (v: unknown) => void;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const paths: string[] = [];
    const request: DutyRequest = async (path, body) => {
      paths.push(path);
      if (path.endsWith('/triggers')) {
        markStarted();
        return pending;
      }
      if (path.endsWith('/status')) return status();
      return { wakeId: 'w1', result: (body as any)?.result };
    };
    const ask = vi.fn(async () => '{"actions":[]}');
    const watcher = createDutyWatcher({
      listTeams: async () => ['t1'],
      request,
      ask,
      now: () => NOW,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    const ticking = watcher.tick();
    await started;
    watcher.stop();
    release({ events: EVENTS });
    await ticking;
    expect(paths).toEqual(['/v1/internal/duty/triggers']);
    expect(paths.filter((p) => p.endsWith('/status'))).toHaveLength(0);
    expect(ask).not.toHaveBeenCalled();
  });
});
