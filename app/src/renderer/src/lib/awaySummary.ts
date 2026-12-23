import { useCallback, useEffect, useRef, useState } from 'react';
import type { Collaboration, Message } from '../../../../../protocol/index';
import { isOwnAuthor } from './service';
import { submissionPending } from './partnerStatus';

/** S157 (#44): "while you were away" summary for the team feed. Pure rules + a small window-focus hook. */

/** Away at least this long before the summary card may appear (a gap of exactly 15 minutes counts). */
export const AWAY_MIN_MS = 15 * 60 * 1000;
/** While the user is looking at the team feed, "last seen" is refreshed at this cadence. */
export const AWAY_HEARTBEAT_MS = 30 * 1000;
export const AWAY_SEEN_PREFIX = 'tellurion.teamSeen.';
export const AWAY_SEEN_VERSION = 1;
/** authorId of notices the service writes itself (mirrors ChatFeed's SYSTEM_ID). */
export const AWAY_SYSTEM_ID = 'system';
/** At most this many speakers are named in the message line; the rest are folded into "and N more". */
export const AWAY_MAX_SPEAKERS = 3;

/** What we remember per team: when it was last looked at, plus the pending approval/question ids at that moment. */
export interface AwaySeen {
  at: number;
  asks: string[];
}

/** The slice of localStorage we need (fakeable in node tests). */
export interface SeenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AwaySpeaker {
  id: string;
  name: string;
  count: number;
  /** True when the loaded page is full and all of it is newer than last-seen, so the real count may be higher. */
  plus: boolean;
}

export interface AwaySummary {
  /** Up to AWAY_MAX_SPEAKERS speakers, ordered by count (desc) then name. */
  speakers: AwaySpeaker[];
  /** How many distinct speakers did not fit into `speakers`. */
  extraSpeakers: number;
  /** Total messages from other people during the absence. */
  messageCount: number;
  /** Pending submissions that arrived during the absence. */
  submissions: number;
  /** Pending approvals/questions that were not already pending when the user left. */
  asks: number;
}

export interface AwayEvaluateInput {
  seen: AwaySeen | null;
  now: number;
  /** Messages currently loaded in the feed (latest page; may also include live arrivals). */
  messages: Message[];
  /** Whether there are older messages that are not loaded (history.hasOlder). */
  hasOlder: boolean;
  collab: Pick<Collaboration, 'approvals' | 'questions' | 'submissions'> | null;
  nameFor?: (authorId: string, fallback?: string) => string;
}

export interface AwayEvaluateResult {
  card: AwaySummary | null;
  next: AwaySeen;
}

export function seenKey(channelId: string): string {
  return `${AWAY_SEEN_PREFIX}${channelId}`;
}

function uniqueStrings(values: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value === 'string' && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

/** Reads the per-team record; tolerant of missing/corrupt data and of a bare timestamp stored by hand. */
export function readSeen(storage: SeenStorage | null | undefined, channelId: string): AwaySeen | null {
  if (!storage || !channelId) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(seenKey(channelId));
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed === 'number') {
    return Number.isFinite(parsed) && parsed > 0 ? { at: parsed, asks: [] } : null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as { at?: unknown; asks?: unknown };
  if (typeof obj.at !== 'number' || !Number.isFinite(obj.at) || obj.at <= 0) return null;
  return { at: obj.at, asks: Array.isArray(obj.asks) ? uniqueStrings(obj.asks) : [] };
}

export function writeSeen(storage: SeenStorage | null | undefined, channelId: string, seen: AwaySeen): void {
  if (!storage || !channelId) return;
  try {
    storage.setItem(seenKey(channelId), JSON.stringify({ v: AWAY_SEEN_VERSION, at: seen.at, asks: seen.asks }));
  } catch {
    // Storage blocked or full: the next visit simply has no baseline to compare against.
  }
}

/** Ids of the approvals/questions still waiting for an answer (prefixed so the two kinds cannot collide). */
export function pendingAskIds(collab: Pick<Collaboration, 'approvals' | 'questions'> | null | undefined): string[] {
  if (!collab) return [];
  const ids = [
    ...collab.approvals.map((approval) => `a:${approval.id}`),
    ...collab.questions.map((question) => `q:${question.id}`),
  ];
  return uniqueStrings(ids).sort();
}

/** Same human filter as ChatFeed: not me, not a service notice, not a summary round. */
function isOtherHuman(message: Message): boolean {
  return (
    !message.imported &&
    !isOwnAuthor(message.authorId) &&
    message.authorId !== AWAY_SYSTEM_ID &&
    message.kind !== 'summary' &&
    message.kind !== 'summary_request'
  );
}

/**
 * One decision point for the away card.
 * - No stored record (first visit) → only establishes the baseline, never shows a card.
 * - Away < 15 minutes → no card, baseline is refreshed.
 * - Away >= 15 minutes → card only when something new arrived during the absence;
 *   the returned `next` always moves "last seen" to `now`, so one absence shows at most one card.
 */
export function evaluateAway(input: AwayEvaluateInput): AwayEvaluateResult {
  const { seen, now, messages, hasOlder, collab } = input;
  const currentAsks = collab ? pendingAskIds(collab) : null;

  if (!seen) {
    return { card: null, next: { at: now, asks: currentAsks ?? [] } };
  }
  // If collab is unavailable right now, keep the previous ask snapshot untouched.
  const next: AwaySeen = { at: now, asks: currentAsks ?? seen.asks };
  const awayMs = now - seen.at;
  if (awayMs < AWAY_MIN_MS) return { card: null, next };

  const since = seen.at;
  const counts = new Map<string, { name: string; count: number }>();
  let messageCount = 0;
  for (const message of messages) {
    if (!(message.createdAt > since)) continue;
    if (!isOtherHuman(message)) continue;
    messageCount += 1;
    const authorId = message.authorId;
    const prev = counts.get(authorId);
    if (prev) {
      prev.count += 1;
      if (!prev.name && message.authorName) prev.name = message.authorName;
    } else {
      counts.set(authorId, { name: message.authorName ?? '', count: 1 });
    }
  }

  const nameFor = input.nameFor ?? ((authorId: string, fallback?: string) => fallback || authorId);
  const all = [...counts.entries()]
    .map(([id, value]) => ({ id, name: nameFor(id, value.name) || value.name || id, count: value.count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

  // The loaded page may be missing older messages that also arrived since `since`.
  const truncated = hasOlder && messages.length > 0 && messages.every((message) => message.createdAt > since);
  const topCount = all.length > 0 ? all[0].count : 0;
  const speakers: AwaySpeaker[] = all
    .slice(0, AWAY_MAX_SPEAKERS)
    .map((speaker) => ({ ...speaker, plus: truncated && speaker.count === topCount }));
  const extraSpeakers = Math.max(0, all.length - speakers.length);

  const submissions = collab
    ? collab.submissions.filter((submission) => submissionPending(submission) && submission.createdAt > since).length
    : 0;

  const seenAsks = new Set(seen.asks);
  const asks = currentAsks ? currentAsks.filter((id) => !seenAsks.has(id)).length : 0;

  if (messageCount === 0 && submissions === 0 && asks === 0) {
    return { card: null, next };
  }
  return {
    card: { speakers, extraSpeakers, messageCount, submissions, asks },
    next,
  };
}

export interface UseAwaySummaryInput {
  channelId: string | null;
  /** The team chat feed is actually on screen (chat view, and on phones the feed tab). */
  visible: boolean;
  /** Still looking at the team in some form (includes the parallel view, which keeps the heartbeat alive). */
  present: boolean;
  /** The channel history finished its initial load without error. */
  historyReady: boolean;
  messages: Message[];
  hasOlder: boolean;
  collab: Pick<Collaboration, 'approvals' | 'questions' | 'submissions'> | null;
  /** Collaboration data has settled (loaded or failed). */
  collabReady: boolean;
  nameFor?: (authorId: string, fallback?: string) => string;
}

function browserStorage(): SeenStorage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function pageVisible(): boolean {
  try {
    return typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
  } catch {
    return true;
  }
}

/** Per-team last-seen tracking + the "while you were away" card state for the team screen. */
export function useAwaySummary(input: UseAwaySummaryInput): { summary: AwaySummary | null; dismiss: () => void } {
  const [summary, setSummary] = useState<AwaySummary | null>(null);
  const [awake, setAwake] = useState(pageVisible);
  const [epoch, setEpoch] = useState(0);
  const latest = useRef(input);
  latest.current = input;

  const dismiss = useCallback(() => setSummary(null), []);

  // A different team starts with no card.
  useEffect(() => {
    setSummary(null);
  }, [input.channelId]);

  // Returning to the window / tab re-checks how long we were gone.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const wake = () => {
      setAwake(true);
      setEpoch((n) => n + 1);
    };
    const sleep = () => setAwake(false);
    const onVisibility = () => {
      if (pageVisible()) wake();
      else setAwake(false);
    };
    window.addEventListener('focus', wake);
    window.addEventListener('blur', sleep);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', wake);
      window.removeEventListener('blur', sleep);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Decide once the data for this team has settled, and again whenever we come back awake
  // or back to the chat feed. Deciding while the feed is not on screen (parallel view, phone
  // files tab) is fine: the card is held in state and simply shows once the feed is visible.
  useEffect(() => {
    const cur = latest.current;
    if (!awake || !cur.channelId || !cur.historyReady || !cur.collabReady) return;
    const storage = browserStorage();
    const seen = readSeen(storage, cur.channelId);
    const result = evaluateAway({
      seen,
      now: Date.now(),
      messages: cur.messages,
      hasOlder: cur.hasOlder,
      collab: cur.collab,
      nameFor: cur.nameFor,
    });
    // The absence is consumed right away so one absence can only ever show one card.
    writeSeen(storage, cur.channelId, result.next);
    if (result.card) setSummary(result.card);
  }, [awake, epoch, input.channelId, input.visible, input.historyReady, input.collabReady]);

  // Heartbeat: while the team feed is being looked at, keep "last seen" fresh; flush the moment we leave.
  useEffect(() => {
    const cur = latest.current;
    if (!awake || !cur.channelId || !cur.present || !cur.historyReady) return;
    const channelId = cur.channelId;
    const storage = browserStorage();
    const asksNow = (prev: AwaySeen | null): string[] => {
      const now = latest.current;
      if (now.channelId === channelId && now.collab && now.collabReady) return pendingAskIds(now.collab);
      return prev?.asks ?? [];
    };
    const stamp = () => {
      const prev = readSeen(storage, channelId);
      writeSeen(storage, channelId, { at: Date.now(), asks: asksNow(prev) });
    };
    stamp();
    const timer = setInterval(stamp, AWAY_HEARTBEAT_MS);
    return () => {
      clearInterval(timer);
      const prev = readSeen(storage, channelId);
      const at = Date.now();
      // Flush the moment of leaving (blur / screen change / unmount). Never move the baseline backwards.
      if (!prev || at >= prev.at) {
        writeSeen(storage, channelId, { at, asks: asksNow(prev) });
      }
    };
  }, [awake, input.channelId, input.present, input.historyReady]);

  return { summary, dismiss };
}
