// @vitest-environment node
// S154 (#113): progress notification logic (no Electron): long-run threshold, merging, texts, click target.
import { describe, expect, it } from 'vitest';
import type { DirectActivity, Event as WireEvent } from '../../protocol/index';
import {
  MERGE_WINDOW_MS,
  MIN_NOTIFY_RUN_MS,
  STALE_COMPLETION_MS,
  createRunNotifier,
  notifyTexts,
  type RunNames,
  type RunNotifierDeps,
  type RunToast,
} from '../src/main/notify/runNotifier';
import type { NotifyOpenTarget } from '../src/shared/notify/settings';

const T0 = 1_800_000_000_000;

function act(
  channelId: string,
  partnerId: string,
  phase: DirectActivity['phase'],
  over: Partial<DirectActivity> = {}
): DirectActivity {
  return {
    channelId,
    partnerId,
    seq: 1,
    runId: null,
    messageId: null,
    phase,
    queued: 0,
    busySince: null,
    thinkingSeconds: 0,
    steps: [],
    ...over,
  };
}

function ev(seq: number, activity: DirectActivity, createdAt = T0): WireEvent {
  return { seq, kind: 'activityChanged', channelId: activity.channelId, createdAt, activity } as unknown as WireEvent;
}

interface Harness {
  notifier: ReturnType<typeof createRunNotifier>;
  shown: Array<{ toast: Pick<RunToast, 'title' | 'body'>; click: () => void }>;
  abouts: Array<Omit<RunToast, 'title' | 'body'>>;
  opened: NotifyOpenTarget[];
  advance(ms: number): Promise<void>;
  now(): number;
  names: Record<string, RunNames>;
  setGate(fn: () => boolean): void;
  setLocale(next: 'zh-CN' | 'zh-TW' | 'en' | 'ja'): void;
  pendingTimers(): number;
}

function harness(overrides: Partial<RunNotifierDeps> = {}): Harness {
  let clock = T0;
  let gate = (): boolean => true;
  let locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' = 'zh-CN';
  const timers: Array<{ fn: () => void; at: number; cancelled: boolean }> = [];
  const shown: Array<{ toast: Pick<RunToast, 'title' | 'body'>; click: () => void }> = [];
  const abouts: Array<Omit<RunToast, 'title' | 'body'>> = [];
  const opened: NotifyOpenTarget[] = [];
  const names: Record<string, RunNames> = {
    'chan-team': { partnerName: '小克', channelName: '开发团队', direct: false, teamId: 'chan-team' },
    'chan-direct': { partnerName: '龙娘', channelName: '龙娘', direct: true, teamId: 'chan-team' },
  };
  const deps: RunNotifierDeps = {
    now: () => clock,
    locale: () => locale,
    shouldNotify: () => gate(),
    resolveNames: async (channelId, partnerId) => names[channelId] ?? { partnerName: partnerId, channelName: channelId, direct: false, teamId: channelId },
    show: ({ title, body, ...about }, click) => {
      shown.push({ toast: { title, body }, click });
      abouts.push(about);
    },
    open: (target) => opened.push(target),
    setTimer: (fn, ms) => {
      const timer = { fn, at: clock + ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    ...overrides,
  };
  const notifier = createRunNotifier(deps);
  return {
    notifier,
    shown,
    abouts,
    opened,
    names,
    setGate: (fn) => {
      gate = fn;
    },
    setLocale: (next) => {
      locale = next;
    },
    now: () => clock,
    pendingTimers: () => timers.filter((t) => !t.cancelled).length,
    async advance(ms: number): Promise<void> {
      clock += ms;
      for (const t of [...timers]) {
        if (!t.cancelled && t.at <= clock) {
          t.cancelled = true;
          t.fn();
        }
      }
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

describe('notifyTexts', () => {
  it('has all four languages', () => {
    expect(notifyTexts('zh-CN')).toMatchObject({ replied: '回复了', failed: '没完成' });
    expect(notifyTexts('zh-CN').mergedReplied(3)).toBe('3 位伙伴回复了');
    expect(notifyTexts('zh-TW')).toMatchObject({ replied: '回覆了', failed: '沒完成' });
    expect(notifyTexts('zh-TW').mergedReplied(2)).toBe('2 位夥伴回覆了');
    expect(notifyTexts('en')).toMatchObject({ replied: 'Replied', failed: "Didn't finish" });
    expect(notifyTexts('en').mergedReplied(2)).toBe('2 partners replied');
    expect(notifyTexts('ja')).toMatchObject({ replied: '返信しました', failed: '完了しませんでした' });
    expect(notifyTexts('ja').mergedReplied(2)).toBe('2 人のパートナーが返信しました');
  });
});

describe('S154 run notifier basics', () => {
  it('notifies once for a run that lasted at least 30 s: title = partner, body = 回复了 + team, click opens that team', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1', thinkingSeconds: 30 }), h.now()));
    // First completion waits for the 10 s merge window.
    expect(h.shown).toHaveLength(0);
    await h.advance(MERGE_WINDOW_MS - 1);
    expect(h.shown).toHaveLength(0);
    await h.advance(1);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0].toast).toEqual({ title: '小克', body: '回复了 · 开发团队' });
    expect(h.opened).toEqual([]);
    h.shown[0].click();
    expect(h.opened).toEqual([{ channelId: 'chan-team', teamId: 'chan-team', direct: false }]);
  });

  it('does not notify for runs shorter than 30 s', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS - 1);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    await h.advance(MERGE_WINDOW_MS * 2);
    expect(h.shown).toHaveLength(0);
    expect(h.pendingTimers()).toBe(0);
  });

  it('uses 没完成 for failed runs', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS + 5000);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'failed', { runId: 'r1' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown.map((s) => s.toast)).toEqual([{ title: '小克', body: '没完成 · 开发团队' }]);
  });

  it('direct (private) chats have no team suffix and open the team parallel view', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-direct', 'gemini', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-direct', 'gemini', 'completed', { runId: 'r1' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown[0].toast).toEqual({ title: '龙娘', body: '回复了' });
    h.shown[0].click();
    expect(h.opened).toEqual([{ channelId: 'chan-direct', teamId: 'chan-team', direct: true }]);
  });

  it('stays quiet when the window is focused, notifications are off, or names cannot be resolved', async () => {
    const h = harness();
    const run = async (runId: string) => {
      const start = h.now();
      h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId, busySince: start })));
      await h.advance(MIN_NOTIFY_RUN_MS);
      h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId }), h.now()));
      await h.advance(MERGE_WINDOW_MS);
    };

    h.setGate(() => false); // window focused or switch off
    await run('r1');
    expect(h.shown).toHaveLength(0);

    h.setGate(() => true);
    await run('r2');
    expect(h.shown).toHaveLength(1);

    const h2 = harness({ resolveNames: async () => null });
    h2.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h2.advance(MIN_NOTIFY_RUN_MS);
    h2.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h2.now()));
    await h2.advance(MERGE_WINDOW_MS);
    expect(h2.shown).toHaveLength(0);
  });

  it('re-checks the gate after the window (user focused while waiting) and right before showing', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    h.setGate(() => false);
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown).toHaveLength(0);
  });

  it('uses local start time when the service sends no busySince, and ignores interrupted/idle runs', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1' })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown).toHaveLength(1);

    const t = h.now();
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'running', { runId: 'r2', busySince: t })));
    await h.advance(40_000);
    h.notifier.onEvent(ev(4, act('chan-team', 'claude', 'interrupted', { runId: 'r2' }), h.now()));
    await h.advance(MERGE_WINDOW_MS * 2);
    expect(h.shown).toHaveLength(1);
  });

  it('ignores stale completions (replayed after a reconnect) and completions it never saw start', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(65_000);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), T0 + 1000)); // 64 s old: stale replay
    await h.advance(MERGE_WINDOW_MS);
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'completed', { runId: 'r2' }), h.now()));
    await h.advance(MERGE_WINDOW_MS * 2);
    expect(h.shown).toHaveLength(0);
    expect(STALE_COMPLETION_MS).toBeGreaterThan(0);
  });

  it('ignores non-activity events and mismatched run ids', async () => {
    const h = harness();
    h.notifier.onEvent({ seq: 1, kind: 'channelsChanged', createdAt: T0 } as unknown as WireEvent);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'running', { runId: 'a', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'completed', { runId: 'b' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown).toHaveLength(0);
  });
});

describe('S154 merging within a team', () => {
  it('merges two partners who finish within 10 s into one toast: title = team, body = 2 位伙伴回复了', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    h.notifier.onEvent(ev(2, act('chan-team', 'codex', 'running', { runId: 'r2', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    await h.advance(3000);
    h.notifier.onEvent(ev(4, act('chan-team', 'codex', 'completed', { runId: 'r2' }), h.now()));
    await h.advance(MERGE_WINDOW_MS - 3000);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0].toast).toEqual({ title: '开发团队', body: '2 位伙伴回复了' });
    expect(h.abouts).toEqual([{ channelId: 'chan-team', partnerIds: ['claude', 'codex'] }]);
    h.shown[0].click();
    expect(h.opened).toEqual([{ channelId: 'chan-team', teamId: 'chan-team', direct: false }]);
  });

  it('all-failed merges say 没完成; a mixed merge keeps 回复了', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    h.notifier.onEvent(ev(2, act('chan-team', 'codex', 'running', { runId: 'r2', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'failed', { runId: 'r1' }), h.now()));
    await h.advance(1000);
    h.notifier.onEvent(ev(4, act('chan-team', 'codex', 'failed', { runId: 'r2' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown[0].toast).toEqual({ title: '开发团队', body: '2 位伙伴没完成' });

    h.notifier.onEvent(ev(5, act('chan-team', 'claude', 'running', { runId: 'r3', busySince: h.now() })));
    h.notifier.onEvent(ev(6, act('chan-team', 'codex', 'running', { runId: 'r4', busySince: h.now() })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(7, act('chan-team', 'claude', 'failed', { runId: 'r3' }), h.now()));
    h.notifier.onEvent(ev(8, act('chan-team', 'codex', 'completed', { runId: 'r4' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown[1].toast).toEqual({ title: '开发团队', body: '2 位伙伴回复了' });
  });

  it('same partner finishing twice inside the window stays a single-partner toast', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    // A second completion for the same partner inside the merge window (also a long run).
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'running', { runId: 'r2', busySince: T0 })));
    h.notifier.onEvent(ev(4, act('chan-team', 'claude', 'completed', { runId: 'r2' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown).toHaveLength(1);
    expect(h.shown[0].toast).toEqual({ title: '小克', body: '回复了 · 开发团队' });
  });

  it('completions after the window start a new toast; different teams have separate windows', async () => {
    const h = harness();
    h.names['chan-other'] = { partnerName: '小鲸鱼', channelName: '另一个团队', direct: false, teamId: 'chan-other' };
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    h.notifier.onEvent(ev(2, act('chan-other', 'deepseek', 'running', { runId: 'r2', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(3, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    await h.advance(2000);
    h.notifier.onEvent(ev(4, act('chan-other', 'deepseek', 'completed', { runId: 'r2' }), h.now()));
    await h.advance(MERGE_WINDOW_MS - 2000);
    expect(h.shown.map((s) => s.toast)).toEqual([{ title: '小克', body: '回复了 · 开发团队' }]);
    await h.advance(2000);
    expect(h.shown.map((s) => s.toast)).toEqual([
      { title: '小克', body: '回复了 · 开发团队' },
      { title: '小鲸鱼', body: '回复了 · 另一个团队' },
    ]);

    // Another long run finishing after the first window is a fresh toast.
    h.notifier.onEvent(ev(7, act('chan-team', 'codex', 'running', { runId: 'r3', busySince: h.now() })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(8, act('chan-team', 'codex', 'completed', { runId: 'r3' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown).toHaveLength(3);
    expect(h.shown[2].toast).toEqual({ title: '小克', body: '回复了 · 开发团队' });
  });

  it('uses the locale at show time', async () => {
    const h = harness();
    h.setLocale('en');
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    await h.advance(MERGE_WINDOW_MS);
    expect(h.shown[0].toast).toEqual({ title: '小克', body: 'Replied · 开发团队' });
  });

  it('dispose cancels pending merge timers and prevents clicks from opening anything', async () => {
    const h = harness();
    h.notifier.onEvent(ev(1, act('chan-team', 'claude', 'running', { runId: 'r1', busySince: T0 })));
    await h.advance(MIN_NOTIFY_RUN_MS);
    h.notifier.onEvent(ev(2, act('chan-team', 'claude', 'completed', { runId: 'r1' }), h.now()));
    expect(h.pendingTimers()).toBe(1);
    h.notifier.dispose?.();
    expect(h.pendingTimers()).toBe(0);
    await h.advance(MERGE_WINDOW_MS * 2);
    expect(h.shown).toHaveLength(0);
  });
});
