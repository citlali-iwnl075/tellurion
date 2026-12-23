// Questions, approvals, board, submissions and imported cards of team channels (batch 3:
// GET /v1/channels/{id}/collaboration, answer, decision). Reloaded on collaborationChanged.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BoardRow, Collaboration, Event, PendingApproval, QuestionRow, SubmissionRow, SummaryRow } from '../../../../../protocol/index';
import { onServiceEvent, serviceBridge, withRetry, type Result } from '@/lib/service';
import { latestUnreadSummary, summaryLead, unreadSummaryCount } from '@/lib/summary';

export type Ask =
  | { kind: 'approval'; channelId: string; item: PendingApproval }
  | { kind: 'question'; channelId: string; item: QuestionRow }
  /** S103: an unread round summary — `text` is the lead snippet (prefix「总结：」in the UI). */
  | { kind: 'summary'; channelId: string; item: SummaryRow & { id: string }; text: string };

/**
 * Approvals first (something is waiting on them), then questions, then the latest unread round
 * summary (one entry per channel, drawn from `collaboration.summaries` + `unreadSummaries`).
 * Collaboration data from an older service (no summary fields) simply contributes nothing.
 */
export function asksOf(channelId: string, c: Collaboration): Ask[] {
  const list: Ask[] = [
    ...c.approvals.map((item) => ({ kind: 'approval' as const, channelId, item })),
    ...c.questions.map((item) => ({ kind: 'question' as const, channelId, item })),
  ];
  const unread = unreadSummaryCount(c);
  if (unread > 0) {
    const latest = latestUnreadSummary(c.summaries);
    if (latest) list.push({ kind: 'summary', channelId, item: { ...latest, id: latest.messageId }, text: summaryLead(latest.body) });
  }
  return list;
}

// ── Reloads that don't come as service events: a conflict we ran into, an approval expiring ──
const refreshers = new Set<() => void>();
/** Read every open collaboration view again (after a 409 the screen is out of date). */
export function refreshCollaboration() {
  refreshers.forEach((fn) => fn());
}

/** Events after which collaboration data may have changed. */
function touchesCollaboration(e: Event | 'reset', channelId: string | null): boolean {
  if (e === 'reset' || e.kind === 'historyImported' || (e.kind as string) === 'channelsChanged') return true;
  return e.kind === 'collaborationChanged' && (channelId === null || e.channelId === channelId || e.channelId === null);
}

const MAX_WAIT = 3_600_000;
const RETRY_FIRST = 5_000;
const RETRY_MAX = 300_000;

/**
 * Calls `reload` once the earliest approval has expired (no event is sent when one expires).
 * Long waits go in steps of at most an hour (timers drift, the clock may jump); if the expired
 * item is still listed afterwards (the read failed), it tries again with a growing pause.
 */
function useExpiryReload(approvals: PendingApproval[] | undefined, reload: () => void) {
  const next = approvals?.reduce((min, a) => Math.min(min, a.expiresAt), Infinity) ?? Infinity;
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    let timer: ReturnType<typeof setTimeout>;
    let retry = RETRY_FIRST;
    const tick = () => {
      const left = next + 500 - Date.now();
      if (left > 0) {
        timer = setTimeout(tick, Math.min(left, MAX_WAIT));
        return;
      }
      reload();
      // A successful read drops the expired item, changes `next` and replaces this effect.
      timer = setTimeout(tick, retry);
      retry = Math.min(retry * 2, RETRY_MAX);
    };
    // Even an item that is already past its time waits a moment: the read that listed it just landed.
    timer = setTimeout(tick, Math.min(Math.max(next + 500 - Date.now(), 500), MAX_WAIT));
    return () => clearTimeout(timer);
  }, [next, reload]);
}

export type ActionError = 'stale' | 'failed' | 'offline' | 'alreadyReviewed';

/** 409 means the item was already handled, expired or changed version; a reused id is ours to fix. */
function actionError(res: Result<unknown>): ActionError | null {
  if (res.ok) return null;
  if (res.code === 'OFFLINE') return 'offline';
  // S130: a submission was accepted or returned by someone else in the meantime — say so plainly.
  if (res.status === 409 && res.code === 'ALREADY_REVIEWED') return 'alreadyReviewed';
  if (res.status === 409 && res.code !== 'REQUEST_ID_REUSED') return 'stale';
  return 'failed';
}

/** One request id per logical action (same item, same content), reused while retrying it. */
function useRequestIds() {
  const ids = useRef(new Map<string, string>());
  const get = useCallback((key: string) => {
    let id = ids.current.get(key);
    if (!id) ids.current.set(key, (id = crypto.randomUUID()));
    return id;
  }, []);
  const forget = useCallback((key: string) => ids.current.delete(key), []);
  return { get, forget };
}

/** Answer a question (null = no need to answer) or decide an approval. Resolves to an error or null. */
export function useAskActions() {
  const ids = useRequestIds();
  const run = useCallback(
    async (key: string, send: (requestId: string) => Promise<Result<Event>>): Promise<ActionError | null> => {
      // Never replay a decision after a suspended window or a slow reconnect.
      const res = await withRetry(() => send(ids.get(key)), 3, 1500);
      const err = actionError(res);
      // The service saw this id with other parameters: the next attempt needs a fresh one.
      if (!res.ok && res.code === 'REQUEST_ID_REUSED') ids.forget(key);
      if (err === 'stale' || err === 'alreadyReviewed') refreshCollaboration();
      return err;
    },
    [ids],
  );
  const answer = useCallback(
    async (questionId: string, reply: string | null, choice?: 'approve' | 'reject') => {
      const bridge = serviceBridge();
      if (!bridge?.answer) return 'offline' as const;
      const text = reply?.trim() || null;
      // S245: keep the legacy key untouched without a choice; only a proposal decision appends it.
      const key = choice ? JSON.stringify(['a', questionId, text, choice]) : JSON.stringify(['a', questionId, text]);
      return run(key, (rid) =>
        choice ? bridge.answer!(questionId, rid, text, choice) : bridge.answer!(questionId, rid, text),
      );
    },
    [run],
  );
  const decide = useCallback(
    async (a: PendingApproval, allowed: boolean, thisRun = false) => {
      const bridge = serviceBridge();
      if (thisRun) {
        if (!bridge?.allowRunCommands || !allowed) return 'offline' as const;
        return run(JSON.stringify(['run', a.id, a.resourceVersion]), rid => bridge.allowRunCommands!(a.id, rid, a.resourceVersion));
      }
      if (!bridge?.decide) return 'offline' as const;
      return run(JSON.stringify(['d', a.id, a.resourceVersion, allowed]), (rid) => bridge.decide!(a.id, rid, allowed, a.resourceVersion));
    },
    [run],
  );
  const review = useCallback(
    async (submissionId: string, decision: 'accept' | 'return', reply: string | null) => {
      const bridge = serviceBridge();
      if (!bridge?.reviewSubmission) return 'offline' as const;
      const text = decision === 'return' ? reply?.trim() || null : null;
      return run(JSON.stringify(['r', submissionId, decision, text]), (rid) =>
        bridge.reviewSubmission!(submissionId, rid, decision, text),
      );
    },
    [run],
  );
  return { answer, decide, review };
}

interface Loaded {
  channelId: string;
  data: Collaboration | null;
  error: string | null;
  /** Board pages read so far; a refresh reads the same number again. */
  pages: number;
}

/** Board rows of `more` that `board` does not have yet, appended. */
function appendBoard(board: BoardRow[], more: BoardRow[]): BoardRow[] {
  return [...board, ...more.filter((b) => !board.some((x) => x.id === b.id))];
}

/**
 * Collaboration of one team channel, kept current. Board pages are appended by loadMoreBoard.
 * A refresh of the same channel keeps showing the old data until the new read arrives (so an
 * open reply box stays put) and then reads as many board pages as were open, so rows added or
 * moved further down are not missed; answers that arrive after a channel switch are dropped.
 */
export function useCollaboration(channelId: string | null) {
  const [state, setState] = useState<Loaded | null>(null);
  const gen = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  /** The refresh in flight, so "load more" can wait for it and use the fresh cursor. */
  const refreshing = useRef<Promise<void> | null>(null);

  const load = useCallback(() => {
    const bridge = serviceBridge();
    const mine = ++gen.current;
    if (!bridge?.collaboration || !channelId) return;
    const cur = stateRef.current;
    const want = cur?.channelId === channelId ? cur.pages : 1;
    const job = (async () => {
      const first = await bridge.collaboration!(channelId, null);
      if (gen.current !== mine) return;
      if (!first.ok) {
        setState((c) => (c?.channelId === channelId ? { ...c, error: first.code } : { channelId, data: null, error: first.code, pages: 1 }));
        return;
      }
      let data = first.data;
      let pages = 1;
      let laterError: string | null = null;
      while (pages < want && data.nextTask) {
        const more = await bridge.collaboration!(channelId, data.nextTask);
        if (gen.current !== mine) return;
        // S122: a later page that fails keeps its cursor in place ("load more" picks up from
        // there) and counts as a sync failure so the panel can offer 重试.
        if (!more.ok) {
          laterError = more.code;
          break;
        }
        data = { ...data, board: appendBoard(data.board, more.data.board), nextTask: more.data.nextTask };
        pages++;
      }
      const next = { channelId, data, error: laterError, pages };
      stateRef.current = next;
      setState(next);
    })();
    refreshing.current = job;
    void job.finally(() => {
      if (refreshing.current === job) refreshing.current = null;
    });
  }, [channelId]);

  useEffect(() => {
    load();
    if (!channelId) return;
    const off = onServiceEvent((e) => {
      if (touchesCollaboration(e, channelId)) load();
    });
    refreshers.add(load);
    return () => {
      gen.current++;
      off();
      refreshers.delete(load);
    };
  }, [channelId, load]);

  const shown = state && state.channelId === channelId ? state : null;
  useExpiryReload(shown?.data?.approvals, load);

  const loadMoreBoard = useCallback(async () => {
    const bridge = serviceBridge();
    if (!bridge?.collaboration || !channelId) return;
    // A refresh already reading: wait for it, then continue from the cursor it ends on.
    while (refreshing.current) await refreshing.current;
    const shownNow = stateRef.current;
    const cursor = shownNow?.channelId === channelId ? shownNow.data?.nextTask : null;
    if (!cursor) return;
    const mine = gen.current;
    const r: Result<Collaboration> = await bridge.collaboration(channelId, cursor);
    // A refresh started meanwhile re-reads the pages itself.
    if (gen.current !== mine) return;
    if (!r.ok) {
      // S122: keep the rows and the cursor (so "load more" can be pressed again) and report the failure.
      setState((cur) => (cur && cur.channelId === channelId && cur.data ? { ...cur, error: r.code } : cur));
      return;
    }
    setState((cur) => {
      // Only if this is still the page after the board we are showing.
      if (!cur || cur.channelId !== channelId || !cur.data || cur.data.nextTask !== cursor) return cur;
      const board = appendBoard(cur.data.board, r.data.board);
      return { ...cur, data: { ...cur.data, board, nextTask: r.data.nextTask }, pages: cur.pages + 1, error: null };
    });
  }, [channelId]);

  /** S122: read the collaboration again after a failure (same as a refresh from an event). */
  const retry = useCallback(() => load(), [load]);

  return { data: shown?.data ?? null, error: shown?.error ?? null, loadMoreBoard, retry };
}

export interface AllCollab {
  asks: Ask[];
  /** Submissions across the same channels in every state (callers pick which are waiting). */
  submissions: SubmissionRow[];
  /** S411: the same submissions kept with the team channel each one came from. */
  results: TeamResultRow[];
}

export interface TeamResultRow {
  channelId: string;
  item: SubmissionRow;
}

/** Newest first, one row per piece of work: a resubmission under the same title replaces the older version. */
export function latestResults(rows: TeamResultRow[]): TeamResultRow[] {
  const byWork = new Map<string, TeamResultRow>();
  for (const row of rows) {
    const key = JSON.stringify([row.channelId, row.item.name.trim()]);
    const kept = byWork.get(key);
    if (
      !kept ||
      row.item.createdAt > kept.item.createdAt ||
      (row.item.createdAt === kept.item.createdAt && row.item.version > kept.item.version)
    ) byWork.set(key, row);
  }
  return [...byWork.values()].sort((a, b) => b.item.createdAt - a.item.createdAt);
}

interface ChannelCollab {
  id: string;
  asks: Ask[];
  submissions: SubmissionRow[];
}

const NO_CHANNELS: ChannelCollab[] = [];

/**
 * Collaboration items across these team channels: the asks (approvals, questions, unread round
 * summaries) plus every submission of the same reads (S137: pending submissions wait on the user too).
 */
export function useAllCollab(channelIds: string[]): AllCollab {
  const [state, setState] = useState<{ key: string; byChannel: ChannelCollab[] }>({ key: '', byChannel: [] });
  const gen = useRef(0);
  const key = channelIds.join('|');

  const load = useCallback(() => {
    const bridge = serviceBridge();
    const mine = ++gen.current;
    const ids = key ? key.split('|') : [];
    if (!bridge?.collaboration || ids.length === 0) {
      setState({ key, byChannel: [] });
      return;
    }
    void Promise.all(
      ids.map((id) =>
        bridge.collaboration!(id, null).then((r) =>
          r.ok ? { asks: asksOf(id, r.data), submissions: r.data.submissions ?? [] } : null,
        ),
      ),
    ).then((lists) => {
      if (gen.current !== mine) return;
      // A channel that failed to load keeps what it showed before rather than dropping to zero.
      setState((cur) => {
        const prev = cur.key === key ? cur.byChannel : [];
        const byChannel = ids.map((id, i) => {
          const next = lists[i];
          if (next) return { id, asks: next.asks, submissions: next.submissions };
          const kept = prev.find((p) => p.id === id);
          return { id, asks: kept?.asks ?? [], submissions: kept?.submissions ?? [] };
        });
        return { key, byChannel };
      });
    });
  }, [key]);

  useEffect(() => {
    load();
    const off = onServiceEvent((e) => {
      if (touchesCollaboration(e, null)) load();
    });
    refreshers.add(load);
    return () => {
      gen.current++;
      off();
      refreshers.delete(load);
    };
  }, [load]);
  const byChannel = (state.key === key ? state.byChannel : NO_CHANNELS);
  const asks = useMemo(() => {
    const all = byChannel.flatMap((c) => c.asks);
    return [
      ...all.filter((a) => a.kind === 'approval'),
      ...all.filter((a) => a.kind === 'question'),
      ...all.filter((a) => a.kind === 'summary'),
    ];
  }, [byChannel]);
  const submissions = useMemo(() => byChannel.flatMap((c) => c.submissions), [byChannel]);
  const results = useMemo(
    () => byChannel.flatMap((c) => c.submissions.map((item) => ({ channelId: c.id, item }))),
    [byChannel],
  );
  // Time expiries from what is shown, including items kept from a channel whose read failed.
  const approvals = useMemo(() => asks.flatMap((a) => (a.kind === 'approval' ? [a.item] : [])), [asks]);
  useExpiryReload(approvals, load);

  return useMemo(() => ({ asks, submissions, results }), [asks, submissions, results]);
}

/** Everything waiting on the user across these team channels (Home bar, nav badge). */
export function useAllAsks(channelIds: string[]): Ask[] {
  return useAllCollab(channelIds).asks;
}

/** Task status words from the service and from imported Housemates tasks, folded into three. */
export function boardState(status: string, partnerId: string | null): 'done' | 'doing' | 'open' {
  const s = status.toLowerCase();
  if (['done', 'completed', 'complete', 'closed', 'resolved'].includes(s)) return 'done';
  if (partnerId || ['in_progress', 'doing', 'running', 'claimed', 'active'].includes(s)) return 'doing';
  return 'open';
}

/** S82: the three statuses the editable board reads back and writes (no claim folded in). */
export type BoardStatus = 'pending' | 'in_progress' | 'completed';

/** S82: the board's own status, three values; legacy words are folded in. */
export function taskStatus(status: string): BoardStatus {
  const s = (status ?? '').toLowerCase();
  if (['done', 'completed', 'complete', 'closed', 'resolved'].includes(s)) return 'completed';
  if (['in_progress', 'doing', 'running', 'claimed', 'active'].includes(s)) return 'in_progress';
  return 'pending';
}
