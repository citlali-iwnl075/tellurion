// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_REVOKE_REASONS,
  createControlSession,
  type ControlGrant,
  type ControlSession,
} from '../../src/main/control/controlSession';
import type { DesktopControlSettings } from '../../src/shared/control/settings';
import type { HelperIdentity } from '../../src/main/control/windowsHelper';

let clock = 1_000_000;
const now = () => clock;

const settings = (over: Partial<DesktopControlSettings> = {}): DesktopControlSettings => ({
  enabled: true,
  scope: 'desktop',
  commandBarEnabled: false,
  shortcut: 'Ctrl+Alt+Space',
  ...over,
});

const win = (hwnd: string, pid: number): HelperIdentity => ({ hwnd, pid, stamp:'638412345678900011' });

const input = (over: Record<string, unknown> = {}) => ({
  runId: 'run-1',
  settings: settings(),
  confirmed: true,
  allowed: [win('100', 42)],
  expiresAt: clock + 10_000,
  ...over,
});

beforeEach(() => {
  clock = 1_000_000;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function advance(ms: number): void {
  clock += ms;
  vi.advanceTimersByTime(ms);
}

describe('control session begin', () => {
  it('returns null unless settings are enabled, confirmed is strictly true and the input is exact', () => {
    const session = createControlSession({ now });
    expect(session.begin(null)).toBeNull();
    expect(session.begin(input({ confirmed: false }))).toBeNull();
    expect(session.begin(input({ confirmed: 'true' }))).toBeNull();
    expect(session.begin(input({ confirmed: undefined }))).toBeNull();
    expect(session.begin(input({ settings: settings({ enabled: false }) }))).toBeNull();
    expect(session.begin(input({ settings: { ...settings(), enabled: 1 } }))).toBeNull();
    expect(session.begin(input({ settings: { ...settings(), extra: true } }))).toBeNull();
    expect(session.begin(input({ settings: { ...settings(), shortcut: 'Ctrl+Space' } }))).toBeNull();
    expect(session.begin(input({ runId: '' }))).toBeNull();
    expect(session.begin(input({ runId: '   ' }))).toBeNull();
    expect(session.begin(input({ runId: '\t\n' }))).toBeNull();
    expect(session.begin(input({ runId: 7 }))).toBeNull();
    expect(session.begin(input({ extra: true }))).toBeNull();
  });

  it('keeps one active task and rejects a busy replacement even for the same runId', () => {
    const session = createControlSession({ now });
    const grant = session.begin(input());
    expect(grant).not.toBeNull();
    expect(session.begin(input())).toBeNull();
    expect(session.begin(input({ runId: 'run-2' }))).toBeNull();
    expect(session.stillWanted(grant)).toBe(true);
  });

  it('requires an explicit non-empty window set and valid hwnd, pid and start ticks', () => {
    const fresh = () => createControlSession({ now });
    expect(fresh().begin(input({ allowed: [] }))).toBeNull();
    expect(fresh().begin(input({ allowed: undefined }))).toBeNull();
    expect(fresh().begin(input({ allowed: new Map([['100', 42]]) }))).toBeNull();
    expect(fresh().begin(input({ allowed: [win('0', 42)] }))).toBeNull();
    expect(fresh().begin(input({ allowed: [win('0100', 42)] }))).toBeNull();
    expect(fresh().begin(input({ allowed: [win('100', 0)] }))).toBeNull();
    expect(fresh().begin(input({ allowed: [win('100', 1.5)] }))).toBeNull();
    expect(fresh().begin(input({ allowed: [{ hwnd: '100' }] }))).toBeNull();
    expect(fresh().begin(input({ allowed: [{ hwnd: '100', pid: 42, extra: 1 }] }))).toBeNull();
    expect(fresh().begin(input({ allowed: ['100'] }))).toBeNull();
  });

  it('binds every grant to the exact process lifetime even when both IDs are reused', () => {
    const session = createControlSession({ now });
    const first = win('100',42);
    const recycled = {...first,stamp:'638412345678900012'};
    expect(Number(first.stamp)).toBe(Number(recycled.stamp));
    for (const stamp of [undefined, 123, '0','01','-1','1e3','3155378976000000000','1'.repeat(80)]) {
      expect(session.begin(input({allowed:[{...first,stamp}]}))).toBeNull();
    }
    expect(session.begin(input({allowed:[first,recycled]}))).toBeNull();
    const grant = session.begin(input({allowed:[first]}));
    expect(session.stillWanted(grant,first)).toBe(true);
    expect(session.stillWanted(grant,recycled)).toBe(false);
    expect(session.stillWanted(grant,{hwnd:'100',pid:42} as HelperIdentity)).toBe(false);
  });

  it('allows exactly one window in window mode and any approved set in desktop mode', () => {
    const session = createControlSession({ now });
    expect(
      session.begin(input({ settings: settings({ scope: 'window' }), allowed: [win('1', 1), win('2', 2)] })),
    ).toBeNull();
    expect(
      session.begin(input({ settings: settings({ scope: 'window' }), allowed: [win('1', 1)] })),
    ).not.toBeNull();

    const multi = createControlSession({ now }).begin(input({ allowed: [win('1', 1), win('2', 2)] }));
    expect(multi).not.toBeNull();
    expect(multi!.allowed).toHaveLength(2);
  });

  it('rejects conflicting identities (same hwnd, different pid) and dedupes identical repeats', () => {
    const session = createControlSession({ now });
    expect(session.begin(input({ allowed: [win('100', 42), win('100', 43)] }))).toBeNull();
    const deduped = createControlSession({ now }).begin(input({ allowed: [win('100', 42), win('100', 42)] }));
    expect(deduped).not.toBeNull();
    expect(deduped!.allowed).toHaveLength(1);
  });

  it('requires an expiry within the next 180 seconds', () => {
    const fresh = () => createControlSession({ now });
    expect(fresh().begin(input({ expiresAt: clock }))).toBeNull();
    expect(fresh().begin(input({ expiresAt: clock - 1 }))).toBeNull();
    expect(fresh().begin(input({ expiresAt: clock + 180_000 + 1 }))).toBeNull();
    expect(fresh().begin(input({ expiresAt: Number.NaN }))).toBeNull();
    expect(fresh().begin(input({ expiresAt: 'soon' }))).toBeNull();
    expect(fresh().begin(input({ expiresAt: clock + 180_000 }))).not.toBeNull();
  });

  it('rejects begin and invalidates an active grant when reading the clock is unusable', () => {
    const badClocks: Array<() => number> = [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => Number.NEGATIVE_INFINITY,
      () => {
        throw new Error('clock failed');
      },
    ];
    for (const badNow of badClocks) {
      const session = createControlSession({ now: badNow });
      expect(session.begin(input({ expiresAt: 1_010_000 }))).toBeNull();
    }

    for (const mode of ['nan', 'throw'] as const) {
      let broken = false;
      const onRevoke = vi.fn();
      const session = createControlSession({
        now: () => {
          if (broken) {
            if (mode === 'throw') throw new Error('clock failed');
            return Number.NaN;
          }
          return clock;
        },
        onRevoke,
      });
      const grant = session.begin(input({ expiresAt: clock + 1000 }))!;
      expect(grant).not.toBeNull();
      broken = true;
      expect(session.begin(input({ expiresAt: clock + 1000 }))).toBeNull(); // clock broken: no new grant
      expect(grant.signal.aborted).toBe(true); // and the active one is invalidated
      expect(onRevoke).toHaveBeenCalledTimes(1);
      expect(onRevoke).toHaveBeenCalledWith('expired');
      expect(session.stillWanted(grant)).toBe(false);
    }
  });

  it('invalidates the active grant when its timer fires while the clock is unusable', () => {
    let broken = false;
    const onRevoke = vi.fn();
    const session = createControlSession({
      now: () => (broken ? Number.NaN : clock),
      onRevoke,
    });
    const grant = session.begin(input({ expiresAt: clock + 1000 }))!;
    broken = true;
    advance(1000);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('expired');
    expect(grant.signal.aborted).toBe(true);
    expect(session.stillWanted(grant)).toBe(false);
  });

  it('invalidates instead of returning a grant that expires or loses the clock before its timer is armed', () => {
    const onRevoke = vi.fn();
    const ticks = [1_000_000, 1_000_000, 1_010_000];
    let call = 0;
    const session = createControlSession({
      now: () => ticks[Math.min(call++, ticks.length - 1)]!,
      onRevoke,
    });
    expect(session.begin(input({ expiresAt: 1_010_000 }))).toBeNull();
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('expired');

    const onRevokeBroken = vi.fn();
    let brokenCall = 0;
    const brokenTicks = [1_000_000, Number.NaN];
    const brokenSession = createControlSession({
      now: () => brokenTicks[Math.min(brokenCall++, brokenTicks.length - 1)]!,
      onRevoke: onRevokeBroken,
    });
    expect(brokenSession.begin(input({ expiresAt: 1_010_000 }))).toBeNull();
    expect(onRevokeBroken).toHaveBeenCalledTimes(1);
    expect(onRevokeBroken).toHaveBeenCalledWith('expired');

    // Nothing valid or timerless was left behind: a healthy clock starts cleanly.
    const healthy = createControlSession({ now });
    expect(healthy.begin(input({ expiresAt: 1_010_000 }))).not.toBeNull();
  });

  it('copies and freezes the approved set so later mutations of the input set are ignored', () => {
    const allowed = [win('100', 42), win('200', 7)];
    const request = input({ allowed });
    const session = createControlSession({ now });
    const grant = session.begin(request)!;
    expect(grant).not.toBeNull();
    expect(Object.isFrozen(grant)).toBe(true);
    expect(Object.isFrozen(grant.allowed)).toBe(true);
    expect(grant.allowed.every((item) => Object.isFrozen(item))).toBe(true);

    allowed[0]!.pid = 999;
    allowed.push(win('300', 9));
    request.allowed = [];
    expect(grant.allowed).toHaveLength(2);
    expect(grant.allowed[0]!.pid).toBe(42);
    expect(session.stillWanted(grant, win('100', 42))).toBe(true);
    expect(session.stillWanted(grant, win('200', 7))).toBe(true);
    expect(session.stillWanted(grant, win('100', 999))).toBe(false);
    expect(session.stillWanted(grant, win('300', 9))).toBe(false);
  });
});

describe('control session stillWanted', () => {
  it('matches the optional target on hwnd, pid and start ticks', () => {
    const session = createControlSession({ now });
    const grant = session.begin(input({ allowed: [win('100', 42), win('200', 7)] }))!;
    expect(session.stillWanted(grant)).toBe(true);
    expect(session.stillWanted(grant, win('100', 42))).toBe(true);
    expect(session.stillWanted(grant, win('200', 7))).toBe(true);
    expect(session.stillWanted(grant, win('100', 7))).toBe(false); // hwnd from one item, pid from another
    expect(session.stillWanted(grant, win('200', 42))).toBe(false);
    expect(session.stillWanted(grant, win('100', 43))).toBe(false); // same hwnd, different pid
    expect(session.stillWanted(grant, win('999', 42))).toBe(false);
    expect(session.stillWanted(grant, null as unknown as HelperIdentity)).toBe(false);
    expect(session.stillWanted(grant, { hwnd: '100' } as HelperIdentity)).toBe(false);
  });

  it('accepts only the current credential object, never a copy or a stale one', () => {
    const session = createControlSession({ now });
    const grant = session.begin(input())!;
    expect(session.stillWanted(grant)).toBe(true);
    expect(session.stillWanted({ ...grant } as ControlGrant)).toBe(false);
    expect(session.stillWanted(null)).toBe(false);
    expect(session.stillWanted(undefined)).toBe(false);

    session.revoke('task-ended');
    const next = session.begin(input())!;
    expect(next).not.toBeNull();
    expect(session.stillWanted(grant)).toBe(false);
    expect(session.stillWanted(next)).toBe(true);
  });

  it('re-checks the clock on every check and expires at the exact boundary', () => {
    const onRevoke = vi.fn();
    const session = createControlSession({ now, onRevoke });
    const grant = session.begin(input({ expiresAt: clock + 1000 }))!;
    advance(999);
    expect(session.stillWanted(grant)).toBe(true);
    expect(onRevoke).not.toHaveBeenCalled();

    advance(1); // exactly expiresAt
    expect(grant.signal.aborted).toBe(true);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('expired');
    expect(session.stillWanted(grant)).toBe(false);
    advance(5000);
    expect(onRevoke).toHaveBeenCalledTimes(1);
  });

  it('expires from stillWanted even when the timer has not fired yet', () => {
    const onRevoke = vi.fn();
    const session = createControlSession({ now, onRevoke });
    const grant = session.begin(input({ expiresAt: clock + 500 }))!;
    clock += 500; // clock jumps, fake timers are not advanced
    expect(session.stillWanted(grant)).toBe(false);
    expect(grant.signal.aborted).toBe(true);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('expired');
    expect(session.revoke('emergency-stop')).toBe(false);
    expect(onRevoke).toHaveBeenCalledTimes(1);
  });

  it('invalidates the active grant when the clock turns NaN, non-finite or throws', () => {
    const badReads: Array<() => number> = [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => {
        throw new Error('clock failed');
      },
    ];
    for (const badRead of badReads) {
      let broken = false;
      const onRevoke = vi.fn();
      const session = createControlSession({
        now: () => (broken ? badRead() : clock),
        onRevoke,
      });
      const grant = session.begin(input({ expiresAt: clock + 1000 }))!;
      broken = true;
      expect(session.stillWanted(grant)).toBe(false);
      expect(grant.signal.aborted).toBe(true);
      expect(onRevoke).toHaveBeenCalledTimes(1);
      expect(onRevoke).toHaveBeenCalledWith('expired');
      expect(session.stillWanted(grant)).toBe(false);
      expect(onRevoke).toHaveBeenCalledTimes(1);
    }
  });
});

describe('control session revoke', () => {
  it('invalidates synchronously before abort and onRevoke, and only cleans up once', () => {
    const seen: Array<{ wanted: boolean; aborted: boolean }> = [];
    let session!: ControlSession;
    let current: ControlGrant | null = null;
    const onRevoke = vi.fn(() => {
      seen.push({ wanted: session.stillWanted(current), aborted: current!.signal.aborted });
    });
    session = createControlSession({ now, onRevoke });
    current = session.begin(input())!;

    let abortListenerWanted: boolean | null = null;
    current.signal.addEventListener('abort', () => {
      abortListenerWanted = session.stillWanted(current);
    });

    expect(session.revoke('emergency-stop')).toBe(true);
    expect(current.signal.aborted).toBe(true);
    expect(abortListenerWanted).toBe(false);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('emergency-stop');
    expect(seen).toEqual([{ wanted: false, aborted: true }]);

    expect(session.revoke('closed')).toBe(false);
    expect(session.revoke('emergency-stop')).toBe(false);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(session.stillWanted(current)).toBe(false);
    advance(20_000); // the cleared expiry timer never fires
    expect(onRevoke).toHaveBeenCalledTimes(1);
  });

  it('accepts only the seven reserved reasons and ignores unknown ones', () => {
    expect([...CONTROL_REVOKE_REASONS].sort()).toEqual(
      ['closed', 'disconnected', 'emergency-stop', 'expired', 'scope-changed', 'takeover', 'task-ended'].sort(),
    );
    for (const reason of CONTROL_REVOKE_REASONS) {
      const onRevoke = vi.fn();
      const session = createControlSession({ now, onRevoke });
      const grant = session.begin(input())!;
      expect(session.revoke(reason)).toBe(true);
      expect(onRevoke).toHaveBeenCalledTimes(1);
      expect(onRevoke).toHaveBeenCalledWith(reason);
      expect(session.stillWanted(grant)).toBe(false);
    }

    const session = createControlSession({ now });
    expect(session.revoke('closed')).toBe(false); // nothing active
    const grant = session.begin(input())!;
    expect(session.revoke('bogus' as never)).toBe(false);
    expect(session.stillWanted(grant)).toBe(true);
  });

  it('old timers and old credentials cannot affect the next task even with the same runId', () => {
    const onRevoke = vi.fn();
    const session = createControlSession({ now, onRevoke });
    const first = session.begin(input({ expiresAt: clock + 1000 }))!;
    expect(session.revoke('task-ended')).toBe(true);
    const second = session.begin(input({ expiresAt: clock + 5000 }))!;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);

    advance(2000); // past the first grant's expiry
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(session.stillWanted(second)).toBe(true);
    expect(session.stillWanted(first)).toBe(false);

    advance(3000); // reaches the second grant's expiry
    expect(onRevoke).toHaveBeenCalledTimes(2);
    expect(onRevoke).toHaveBeenLastCalledWith('expired');
    expect(session.stillWanted(second)).toBe(false);
  });

  it('treats an expired active grant as revoked so begin can start the next task', () => {
    const onRevoke = vi.fn();
    const session = createControlSession({ now, onRevoke });
    const first = session.begin(input({ expiresAt: clock + 1000 }))!;
    clock += 1000; // expired by clock, timers not advanced
    const second = session.begin(input({ runId: 'run-1', expiresAt: clock + 1000 }))!;
    expect(second).not.toBeNull();
    expect(second).not.toBe(first);
    expect(onRevoke).toHaveBeenCalledWith('expired');
    expect(first.signal.aborted).toBe(true);
    expect(session.stillWanted(second)).toBe(true);
  });

  it('keeps the grant invalid even when the cleanup callback throws', () => {
    const session = createControlSession({
      now,
      onRevoke: () => {
        throw new Error('cleanup failed');
      },
    });
    const grant = session.begin(input())!;
    expect(() => session.revoke('disconnected')).not.toThrow();
    expect(grant.signal.aborted).toBe(true);
    expect(session.stillWanted(grant)).toBe(false);
  });

  it('blocks a reentrant begin from abort listeners and onRevoke until cleanup finishes', () => {
    let session!: ControlSession;
    let first!: ControlGrant;
    let abortReentry: ControlGrant | null = null;
    let hookReentry: ControlGrant | null = null;
    let abortSawInvalid = false;
    let hookSawInvalid = false;
    const onRevoke = vi.fn(() => {
      hookSawInvalid = session.stillWanted(first) === false && session.revoke('closed') === false;
      hookReentry = session.begin(input({ runId: 'reentrant-hook' }));
    });
    session = createControlSession({ now, onRevoke });
    first = session.begin(input({ runId: 'run-1' }))!;
    first.signal.addEventListener('abort', () => {
      abortSawInvalid = session.stillWanted(first) === false;
      abortReentry = session.begin(input({ runId: 'reentrant-abort' }));
    });

    expect(session.revoke('emergency-stop')).toBe(true);
    expect(abortSawInvalid).toBe(true);
    expect(hookSawInvalid).toBe(true);
    expect(abortReentry).toBeNull();
    expect(hookReentry).toBeNull();
    expect(first.signal.aborted).toBe(true);
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(onRevoke).toHaveBeenCalledWith('emergency-stop');

    // Once cleanup has finished, a new task can begin normally.
    const next = session.begin(input({ runId: 'run-2' }));
    expect(next).not.toBeNull();
    expect(next).not.toBe(first);
    expect(session.stillWanted(next)).toBe(true);
    expect(session.revokeIfCurrent(next, 'task-ended')).toBe(true);
  });

  it('revokeIfCurrent only revokes the matching credential, so a late old task cannot cancel a new one', () => {
    const onRevoke = vi.fn();
    const session = createControlSession({ now, onRevoke });
    const first = session.begin(input({ runId: 'run-1' }))!;
    expect(session.revoke('task-ended')).toBe(true);
    const second = session.begin(input({ runId: 'run-1' }))!;
    expect(second).not.toBeNull();
    expect(onRevoke).toHaveBeenCalledTimes(1);

    // A late "task ended" from the old task must not touch the new task (same runId).
    expect(session.revokeIfCurrent(first, 'task-ended')).toBe(false);
    expect(second.signal.aborted).toBe(false);
    expect(session.stillWanted(second)).toBe(true);
    expect(onRevoke).toHaveBeenCalledTimes(1);

    expect(session.revokeIfCurrent(null, 'task-ended')).toBe(false);
    expect(session.revokeIfCurrent({ ...second } as ControlGrant, 'task-ended')).toBe(false);
    expect(session.revokeIfCurrent(second, 'bogus' as never)).toBe(false);
    expect(session.stillWanted(second)).toBe(true);
    expect(onRevoke).toHaveBeenCalledTimes(1);

    expect(session.revokeIfCurrent(second, 'task-ended')).toBe(true);
    expect(second.signal.aborted).toBe(true);
    expect(onRevoke).toHaveBeenCalledTimes(2);
    expect(onRevoke).toHaveBeenLastCalledWith('task-ended');
    expect(session.stillWanted(second)).toBe(false);
    expect(session.revokeIfCurrent(second, 'task-ended')).toBe(false);
    expect(onRevoke).toHaveBeenCalledTimes(2);

    // Global stop still revokes whatever is current.
    const third = session.begin(input({ runId: 'run-2' }))!;
    expect(session.revoke('emergency-stop')).toBe(true);
    expect(third.signal.aborted).toBe(true);
    expect(onRevoke).toHaveBeenLastCalledWith('emergency-stop');
  });

  it('an old expiry timer firing late does not clear the current task timer reference', () => {
    const fired: Array<() => void> = [];
    const handles: Array<ReturnType<typeof setTimeout>> = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      fired.push(() => fn(...args));
      const handle = realSetTimeout(fn, ms, ...args) as unknown as ReturnType<typeof setTimeout>;
      handles.push(handle);
      return handle;
    }) as unknown as typeof setTimeout);
    const clearCalls: Array<ReturnType<typeof setTimeout>> = [];
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
      clearCalls.push(handle as ReturnType<typeof setTimeout>);
      // Keep the fake timer scheduled; this test invokes the old callback explicitly.
    }) as unknown as typeof clearTimeout);

    const onRevoke = vi.fn();
    const session = createControlSession({ now, onRevoke });
    const first = session.begin(input({ expiresAt: clock + 1000 }))!;
    expect(session.revoke('task-ended')).toBe(true);
    const second = session.begin(input({ expiresAt: clock + 6000 }))!;
    expect(fired).toHaveLength(2);
    expect(handles).toHaveLength(2);

    // The first task's timer callback arrives late while the second task is active.
    fired[0]!();
    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(second.signal.aborted).toBe(false);
    expect(session.stillWanted(second)).toBe(true);

    // The current task still owns its timer reference, so revoke clears that exact timer.
    clearCalls.length = 0;
    expect(session.revoke('closed')).toBe(true);
    expect(clearCalls).toEqual([handles[1]]);
    expect(first.signal.aborted).toBe(true);
  });
});
