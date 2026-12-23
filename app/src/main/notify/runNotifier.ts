/**
 * S154 (#113): progress notifications for partner runs (pure logic, no Electron).
 *
 * The local service streams `activityChanged` events. When one partner's run goes
 * `running` → `completed` / `failed` and it ran for at least 30 seconds, and the
 * main window is not focused (and the switch is on), one Windows toast is shown:
 * title = partner name, body = "回复了" / "没完成" (+ " · team name" for a team channel).
 * The reply text itself is never read here.
 *
 * Completions for the same chat within 10 seconds of the first one are merged into
 * a single toast (`N 位伙伴回复了`, title = chat name). To merge, the first toast is
 * held for that merge window (only while the window is unfocused anyway).
 */
import type { Event as WireEvent } from '../../../../protocol/index';
import type { NotifyLocale, NotifyOpenTarget } from '../../shared/notify/settings';

/** Only runs that lasted at least this long produce a notification. */
export const MIN_NOTIFY_RUN_MS = 30_000;
/** Completions for the same chat inside this window after the first one are merged. */
export const MERGE_WINDOW_MS = 10_000;
/** Replayed completions older than this (e.g. after a reconnect) are ignored. */
export const STALE_COMPLETION_MS = 60_000;

export interface RunNames {
  partnerName: string;
  channelName: string;
  /** A partner's private/direct channel (no team name suffix, opens the parallel view). */
  direct: boolean;
  teamId: string;
}

export interface RunToast {
  title: string;
  body: string;
  channelId: string;
  partnerIds: string[];
}

export interface RunNotifierDeps {
  now(): number;
  locale(): NotifyLocale;
  /** True only when the switch is on, the main window exists and it is not focused. */
  shouldNotify(): boolean;
  /** Names for the toast; null when the chat/partner cannot be found (toast skipped). */
  resolveNames(channelId: string, partnerId: string): Promise<RunNames | null>;
  show(toast: RunToast, onClick: () => void): void;
  /** Focus the main window and switch to this chat. */
  open(target: NotifyOpenTarget): void;
  /** Test seam; defaults to setTimeout. */
  setTimer?(fn: () => void, ms: number): () => void;
}

export interface RunNotifier {
  onEvent(event: WireEvent): void;
  dispose(): void;
}

export interface NotifyTexts {
  replied: string;
  failed: string;
  mergedReplied(n: number): string;
  mergedFailed(n: number): string;
}

export function notifyTexts(locale: NotifyLocale): NotifyTexts {
  switch (locale) {
    case 'zh-TW':
      return {
        replied: '回覆了',
        failed: '沒完成',
        mergedReplied: (n) => `${n} 位夥伴回覆了`,
        mergedFailed: (n) => `${n} 位夥伴沒完成`,
      };
    case 'en':
      return {
        replied: 'Replied',
        failed: "Didn't finish",
        mergedReplied: (n) => `${n} partners replied`,
        mergedFailed: (n) => `${n} partners didn't finish`,
      };
    case 'ja':
      return {
        replied: '返信しました',
        failed: '完了しませんでした',
        mergedReplied: (n) => `${n} 人のパートナーが返信しました`,
        mergedFailed: (n) => `${n} 人のパートナーが完了しませんでした`,
      };
    default:
      return {
        replied: '回复了',
        failed: '没完成',
        mergedReplied: (n) => `${n} 位伙伴回复了`,
        mergedFailed: (n) => `${n} 位伙伴没完成`,
      };
  }
}

type Outcome = 'completed' | 'failed';

interface RunningRecord {
  runId: string | null;
  startedAt: number;
}

interface PendingGroup {
  channelId: string;
  /** partnerId → outcome; a completed reply wins over a failed one in the same window. */
  outcomes: Map<string, Outcome>;
  cancel: () => void;
}

export function createRunNotifier(deps: RunNotifierDeps): RunNotifier {
  const running = new Map<string, RunningRecord>();
  const groups = new Map<string, PendingGroup>();
  let disposed = false;
  const schedule =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });

  const flush = async (group: PendingGroup): Promise<void> => {
    if (groups.get(group.channelId) === group) groups.delete(group.channelId);
    if (disposed || !deps.shouldNotify()) return;
    const resolved: Array<{ partnerId: string; names: RunNames }> = [];
    for (const partnerId of [...group.outcomes.keys()]) {
      let names: RunNames | null = null;
      try {
        names = await deps.resolveNames(group.channelId, partnerId);
      } catch {
        names = null;
      }
      if (names) resolved.push({ partnerId, names });
    }
    // Re-check: the user may have focused the window (or turned the switch off) while names loaded.
    if (disposed || resolved.length === 0 || !deps.shouldNotify()) return;
    const texts = notifyTexts(deps.locale());
    const anyCompleted = resolved.some((r) => group.outcomes.get(r.partnerId) === 'completed');
    let toast: RunToast;
    let target: NotifyOpenTarget;
    if (resolved.length === 1) {
      const only = resolved[0];
      const failed = group.outcomes.get(only.partnerId) === 'failed';
      const status = failed ? texts.failed : texts.replied;
      toast = {
        title: only.names.partnerName,
        body: only.names.direct ? status : `${status} · ${only.names.channelName}`,
        channelId: group.channelId,
        partnerIds: [only.partnerId],
      };
      target = { channelId: group.channelId, teamId: only.names.teamId, direct: only.names.direct };
    } else {
      const first = resolved[0].names;
      toast = {
        title: first.channelName,
        body: anyCompleted ? texts.mergedReplied(resolved.length) : texts.mergedFailed(resolved.length),
        channelId: group.channelId,
        partnerIds: resolved.map((r) => r.partnerId),
      };
      target = { channelId: group.channelId, teamId: first.teamId, direct: false };
    }
    deps.show(toast, () => {
      if (!disposed) deps.open(target);
    });
  };

  const queue = (channelId: string, partnerId: string, outcome: Outcome): void => {
    let group = groups.get(channelId);
    if (!group) {
      const pending: PendingGroup = { channelId, outcomes: new Map(), cancel: () => undefined };
      pending.cancel = schedule(() => {
        void flush(pending);
      }, MERGE_WINDOW_MS);
      groups.set(channelId, pending);
      group = pending;
    }
    const prev = group.outcomes.get(partnerId);
    group.outcomes.set(partnerId, prev === 'completed' || outcome === 'completed' ? 'completed' : 'failed');
  };

  const onEvent = (event: WireEvent): void => {
    if (disposed || !event || event.kind !== 'activityChanged') return;
    const activity = event.activity;
    if (!activity) return;
    const channelId = typeof activity.channelId === 'string' ? activity.channelId : '';
    const partnerId = typeof activity.partnerId === 'string' ? activity.partnerId : '';
    if (!channelId || !partnerId) return;
    const key = `${channelId}\u0000${partnerId}`;
    const phase = activity.phase;
    const now = deps.now();
    if (phase === 'running') {
      const runId = activity.runId ?? null;
      const busy =
        typeof activity.busySince === 'number' && Number.isFinite(activity.busySince) && activity.busySince > 0
          ? Math.min(activity.busySince, now)
          : null;
      const startedAt = busy ?? now;
      const prev = running.get(key);
      if (prev && prev.runId === runId) {
        // Same run reported again: keep the earliest start.
        prev.startedAt = Math.min(prev.startedAt, startedAt);
      } else {
        running.set(key, { runId, startedAt });
      }
      return;
    }
    if (phase === 'completed' || phase === 'failed') {
      const rec = running.get(key);
      running.delete(key);
      if (!rec) return;
      const runId = activity.runId ?? null;
      if (rec.runId !== null && runId !== null && rec.runId !== runId) return;
      if (typeof event.createdAt === 'number' && event.createdAt > 0 && now - event.createdAt > STALE_COMPLETION_MS) return;
      if (now - rec.startedAt < MIN_NOTIFY_RUN_MS) return;
      queue(channelId, partnerId, phase);
      return;
    }
    if (phase === 'idle' || phase === 'interrupted') running.delete(key);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const group of groups.values()) group.cancel();
    groups.clear();
    running.clear();
  };

  return { onEvent, dispose };
}
