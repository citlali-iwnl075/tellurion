import { describe, it, expect, vi } from 'vitest';
import { evaluate, type Sample } from '../src/main/notify/health';
import { sentence } from '../src/main/notify/healthWatch';
import { Session } from '../src/main/localModels/session';

const now = 500_000_000;
type Event = Sample['events'][number];
function event(seq: number, phase: Event['phase'], evidence: Event['evidence'] = 'none', runId = String(seq)): Event {
  return { seq, at: now, phase, evidence, runId, channelId: 't', partnerId: 'a' };
}
function sample(events: Event[] = [], other: Partial<Sample> = {}): Sample {
  return { now, events, partners: [{ id: 'a', name: 'A' }] as Sample['partners'], holds: [], quota: [], running: new Set(), missing: new Set(), ...other };
}
const baseline = evaluate(null, sample()).next;
const reply = event(1, 'completed', 'reply');
const bad = event(2, 'failed', 'login');
const ok = evaluate(null, sample([reply])).next;

describe('S468 passive evidence', () => {
  it('needs affirmative fresh evidence, including across clock changes', () => {
    for (const events of [[], [event(1, 'running')], [event(1, 'completed')], [{ ...reply, at: now + 1 }], [{ ...reply, at: now - 86400000 }]]) {
      expect(evaluate(null, sample(events)).rows[0].state).toBe('unknown');
    }
    expect(evaluate(null, sample([reply])).rows[0].state).toBe('ok');
    expect(evaluate(null, sample([bad])).items).toEqual([]);
    expect(evaluate(ok, sample([event(2, 'failed')])).rows[0].state).toBe('failed');
  });
  it('keeps signed-out and failed evidence until success, but ages replies after a day', () => {
    for (const e of [bad, event(2, 'failed')]) {
      const later = evaluate(evaluate(ok, sample([e])).next, sample([], { now: now + 172800000 }));
      expect(later.rows[0].state).toBe(e === bad ? 'signedOut' : 'failed');
      expect(later.items).toEqual([]);
      expect(evaluate(later.next, sample([event(3, 'completed', 'reply')])).rows[0].state).toBe('ok');
    }
    expect(evaluate(ok, sample([], { now: now + 86399999 })).rows[0].state).toBe('ok');
    expect(evaluate(ok, sample([], { now: now + 86400000 })).rows[0].state).toBe('unknown');
  });
  it('never calls a queue stuck while its partner runs anywhere', () => {
    const queued = { ...event(1, 'queued'), at: now - 300001 };
    const busy = evaluate(baseline, sample([queued], { running: new Set(['a']) }));
    expect(busy.items).toEqual([]);
    expect(evaluate(busy.next, sample()).items).toMatchObject([{ kind: 'stuck' }]);
  });
  it('does not revive an old reply after the program disappears', () => {
    const gone = evaluate(ok, sample([], { missing: new Set(['a']) }));
    expect(gone.items).toMatchObject([{ kind: 'worse', state: 'missing' }]);
    const back = evaluate(gone.next, sample());
    expect(back.rows[0].state).toBe('unknown');
    expect(back.items).toEqual([]);
    expect(evaluate(back.next, sample([event(3, 'completed', 'reply')])).items).toMatchObject([{ kind: 'recovered' }]);
  });
  it('checks primary quota, expiry and real dispatch holds', () => {
    const q = { partnerId: 'a', limitId: 'a', usedPercent: 100, observedAt: now, resetsAt: now + 1 };
    const state = (row: typeof q) => evaluate(baseline, sample([], { quota: [row] as Sample['quota'] })).rows[0].state;
    expect(state(q)).toBe('exhausted');
    for (const row of [{ ...q, resetsAt: now }, { ...q, limitId: 'other' }, { ...q, observedAt: now - 900000 }]) expect(state(row)).toBe('unknown');
    expect(evaluate(ok, sample([], { holds: [{ partnerId: 'a', until: now + 1 }] })).rows[0].state).toBe('exhausted');
  });
  it('one report per incident including terminal replays and recovery', () => {
    const failed = evaluate(ok, sample([bad]));
    expect(failed.items).toMatchObject([{ kind: 'worse', state: 'signedOut' }]);
    expect(evaluate(failed.next, sample([{ ...bad, seq: 3 }])).items).toEqual([]);
    const recovered = evaluate(failed.next, sample([event(4, 'completed', 'reply')]));
    expect(recovered.items).toMatchObject([{ kind: 'recovered', state: 'ok' }]);
    expect(evaluate(recovered.next, sample()).items).toEqual([]);
  });
  it('leaves quick replies alone, reports long work once, and still reports recovery', () => {
    const run = (ms: number, prev = ok) => {
      const begun = evaluate(prev, sample([{ ...event(3, 'running', 'none', 'r'), at: now - ms }]));
      // A later progress snapshot of the same run must not restart its clock, not even after a restart.
      const restored = JSON.parse(JSON.stringify(begun.next));
      const going = evaluate(restored, sample([event(4, 'running', 'none', 'r')]));
      return evaluate(going.next, sample([event(5, 'completed', 'reply', 'r')]));
    };
    expect(run(29999).items).toEqual([]);
    expect(run(29999).rows[0].state).toBe('ok');
    const long = run(30000);
    expect(long.items).toMatchObject([{ kind: 'finished' }]);
    expect(long.next.started).toEqual([]);
    expect(evaluate(long.next, sample([event(6, 'completed', 'reply', 'r')])).items).toEqual([]);
    expect(run(1000, evaluate(ok, sample([bad])).next).items).toMatchObject([{ kind: 'recovered', state: 'ok' }]);
  });
  it('distinguishes user stop and lost service', () => {
    const stopped = evaluate(baseline, sample([event(1, 'interrupted')]));
    expect(stopped.items).toEqual([]);
    expect(stopped.rows[0].state).toBe('unknown');
    expect(evaluate(ok, sample([event(2, 'interrupted', 'disconnected')])).items).toMatchObject([{ kind: 'stuck', state: 'unknown' }]);
  });
  it('reports prolonged queue once without claiming offline, then the actual outcome', () => {
    const old = { ...event(1, 'queued'), at: now - 300001 };
    const wait = evaluate(baseline, sample([old]));
    expect(wait.items).toMatchObject([{ kind: 'stuck', state: 'unknown' }]);
    expect(evaluate(wait.next, sample()).items).toEqual([]);
    const running = evaluate(wait.next, sample([event(2, 'running', 'none', '1')]));
    expect(running.next.waiting).toEqual([]);
    expect(evaluate(running.next, sample([event(3, 'failed', 'none', '1')])).items).toMatchObject([{ state: 'failed' }]);
  });
  it('does not start an idle model or let arbitrary text replace the facts', async () => {
    const make = vi.fn();
    const session = new Session({ make } as unknown as ConstructorParameters<typeof Session>[0]);
    const { items } = evaluate(ok, sample([bad]));
    expect(await sentence(items, 'zh-CN', session.polish.bind(session))).toBe('A 未登录。');
    expect(make).not.toHaveBeenCalled();
    expect(await sentence(items, 'zh-CN', async () => 'A 正常')).toBe('A 未登录。');
    expect(await sentence(items, 'zh-CN', async s => s.split('\n')[1])).toContain('伙伴动态');
  });
});
