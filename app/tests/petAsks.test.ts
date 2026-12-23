// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countAsks, createPulse, type Pulse } from '../src/main/petAsks';

const collab = (approvals: number[], questions: number) => ({
  seq: 1,
  questions: Array.from({ length: questions }, (_, i) => ({ id: `q${i}`, partnerId: 'claude', body: '?' })),
  approvals: approvals.map((exp, i) => ({ id: `a${i}`, partnerId: 'codex', summary: 'x', resourceVersion: 'v1', expiresAt: exp })),
  board: [],
  nextTask: null,
  submissions: [],
  cards: [],
  summaries: [],
});

type Act = { channelId: string; partnerId: string; phase: string; seq?: number };
function fakeService(state: Record<string, ReturnType<typeof collab>>, activities: Act[] = []) {
  const paths: string[] = [];
  const request = async (path: string) => {
    paths.push(path);
    if (path === '/v1/channels')
      return {
        seq: 1,
        items: [
          ...Object.keys(state).map((id) => ({ id, teamId: id, kind: 'team', name: id, channelSeq: 0 })),
          { id: 'd-1', teamId: 't1', kind: 'direct', name: 'd', channelSeq: 0, partnerId: 'claude' },
        ],
      };
    const id = decodeURIComponent(path.split('/')[3]!);
    if (path.endsWith('/activities')) return activities.filter((a) => a.channelId === id);
    return state[id];
  };
  return { request, paths };
}

describe('pet waiting-on-you count (main process)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends only task numbers, navigation references and whitelisted custom partner metadata', async () => {
    const data = collab([Date.now() + 10000], 1);
    data.approvals[0]!.summary = 'SECRET command';
    data.questions[0]!.body = 'SECRET question';
    const svc = fakeService({ room: data }, [
      { partnerId: 'claude', channelId: 'room', phase: 'running', seq: 2 },
      { partnerId: 'codex', channelId: 'd-1', phase: 'running', seq: 3 },
    ]);
    const p = createPulse({
      request: () => async path => {
        if (path === '/v1/partners') return { items: [{ id: 'custom-test', kind: 'api', name: 'Extra', baseUrl: 'SECRET endpoint' }] };
        if (path.endsWith('/collaboration')) return { ...data, board: [{ title: 'S334 SECRET title', status: 'in_progress', ownerId: 'claude' }] };
        return svc.request(path);
      },
      send: () => {},
    });
    p.schedule(0);
    await vi.advanceTimersByTimeAsync(5);
    const snapshot = p.current();
    expect(snapshot?.work).toMatchObject([{ stage: 'task', number: 'S334' }, { stage: 'private' }]);
    expect(snapshot?.waiting).toHaveLength(2);
    expect(snapshot?.custom).toMatchObject([{ id: 'custom-test', name: 'Extra' }]);
    expect(JSON.stringify(snapshot)).not.toMatch(/SECRET|d-1|resourceVersion/);
    p.stop();
  });

  it('adds approvals and questions of every team channel, never reading direct threads', async () => {
    const svc = fakeService({ t1: collab([5000, 2000], 1), t2: collab([], 3) });
    expect(await countAsks(svc.request)).toEqual({ total: 6, nextExpiry: 2000 });
    expect(svc.paths.some((p) => p.includes('d-1'))).toBe(false);
  });

  it('debounces bursts, sends only changes, and keeps the last value for a pet that reloads', async () => {
    const state = { t1: collab([], 1) };
    const svc = fakeService(state);
    const sent: number[] = [];
    const counter = createPulse({ request: () => svc.request, send: (p: Pulse) => sent.push(p.asks) });
    counter.schedule();
    counter.schedule();
    counter.schedule();
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual([1]);
    expect(svc.paths.filter((p) => p === '/v1/channels')).toHaveLength(1);
    counter.schedule();
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual([1]); // same number: nothing sent
    state.t1 = collab([], 4);
    counter.schedule();
    await vi.advanceTimersByTimeAsync(400);
    expect(sent).toEqual([1, 4]);
    expect(counter.current()?.asks).toBe(4);
    counter.stop();
  });

  it('counts again when the earliest approval expires', async () => {
    const now = Date.now();
    const state = { t1: collab([now + 10_000], 0) };
    const svc = fakeService(state);
    const sent: number[] = [];
    const counter = createPulse({ request: () => svc.request, send: (p: Pulse) => sent.push(p.asks) });
    counter.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual([1]);
    state.t1 = collab([], 0); // expired on the service
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sent).toEqual([1, 0]);
    counter.stop();
  });

  it('a failed read keeps the last number; no service means no count', async () => {
    let fail = false;
    const svc = fakeService({ t1: collab([], 2) });
    const sent: number[] = [];
    let up = true;
    const counter = createPulse({
      request: () => (up ? (p: string) => (fail ? Promise.reject(new Error('busy')) : svc.request(p)) : null),
      send: (p: Pulse) => sent.push(p.asks),
    });
    counter.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    fail = true;
    counter.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    up = false;
    counter.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual([2]);
    expect(counter.current()?.asks).toBe(2);
    counter.stop();
  });

  it('an expiry recount that fails is tried again with a growing pause, and stop cancels it', async () => {
    const now = Date.now();
    const state = { t1: collab([now + 10_000], 0) };
    const svc = fakeService(state);
    let failures = 0;
    const sent: number[] = [];
    const counter = createPulse({
      request: () => (p: string) => (failures-- > 0 ? Promise.reject(new Error('busy')) : svc.request(p)),
      send: (p: Pulse) => sent.push(p.asks),
    });
    counter.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).toEqual([1]);
    state.t1 = collab([], 0);
    failures = 2; // busy at the expiry and once more
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sent).toEqual([1]);
    await vi.advanceTimersByTimeAsync(5_100); // first retry: still busy
    expect(sent).toEqual([1]);
    await vi.advanceTimersByTimeAsync(10_100); // second retry, twice the pause
    expect(sent).toEqual([1, 0]);
    // After stop nothing fires, even with a retry pending.
    failures = 1;
    counter.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    counter.stop();
    const reads = svc.paths.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(svc.paths.length).toBe(reads);
  });
});

describe('pulse: who is working', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reads running runs at start, then follows activity events without re-reading everything', async () => {
    const svc = fakeService({ t1: collab([], 0) }, [{ channelId: 'd-1', partnerId: 'claude', phase: 'running', seq: 1 }]);
    const sent: Pulse[] = [];
    const p = createPulse({ request: () => svc.request, send: (x) => sent.push(x) });
    p.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.at(-1)).toMatchObject({ asks: 0, working: ['claude'] });
    const reads = svc.paths.length;
    const ev = (channelId: string, partnerId: string, phase: string, seq: number) =>
      ({ kind: 'activityChanged', channelId, activity: { channelId, partnerId, phase, seq } }) as never;
    p.onEvent(ev('d-2', 'codex', 'running', 2));
    expect(sent.at(-1)).toMatchObject({ asks: 0, working: ['claude', 'codex'] });
    p.onEvent(ev('d-1', 'claude', 'completed', 3));
    p.onEvent(ev('d-2', 'codex', 'running', 4)); // a progress tick: no change, nothing sent
    expect(sent.at(-1)).toMatchObject({ asks: 0, working: ['codex'] });
    expect(sent).toHaveLength(3);
    expect(svc.paths.length).toBe(reads);
    // A collaboration change triggers a (debounced) full read.
    p.onEvent({ kind: 'collaborationChanged', channelId: 't1' } as never);
    await vi.advanceTimersByTimeAsync(400);
    expect(svc.paths.length).toBeGreaterThan(reads);
    p.stop();
  });

  it('a run that finishes while a full read is still out stays finished', async () => {
    const acts: Act[] = [{ channelId: 'd-1', partnerId: 'codex', phase: 'running', seq: 5 }];
    const svc = fakeService({ t1: collab([], 0) }, acts);
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    const request = async (path: string) => {
      const r = await svc.request(path);
      if (path.endsWith('/collaboration')) await slow; // the activity read is back, collaboration is not
      return r;
    };
    const sent: Pulse[] = [];
    const p = createPulse({ request: () => request, send: (x) => sent.push(x) });
    p.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    const ev = { kind: 'activityChanged', channelId: 'd-1', activity: { channelId: 'd-1', partnerId: 'codex', phase: 'completed', seq: 6 } };
    p.onEvent(ev as never);
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(p.current()).toMatchObject({ asks: 0, working: [] });
    p.stop();
  });

  it('an old event replayed after a reconnect does not undo a newer state', async () => {
    const svc = fakeService({ t1: collab([], 0) }, [{ channelId: 'd-1', partnerId: 'codex', phase: 'completed', seq: 8 }]);
    const p = createPulse({ request: () => svc.request, send: () => {} });
    p.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    p.onEvent({ kind: 'activityChanged', channelId: 'd-1', activity: { channelId: 'd-1', partnerId: 'codex', phase: 'running', seq: 7 } } as never);
    expect(p.current()).toMatchObject({ asks: 0, working: [] });
    p.stop();
  });
});
