// S182 (#27): 「重开时检查未送达讯息」.
// After the app is reopened the composer no longer remembers what it sent (S160a's `sent` map
// lives in memory only), so an interrupted run's trigger message only lives in history. Find
// that message and offer its text back in the empty composer.
//
// The service records the same `interrupted` phase for a run the user stopped on purpose
// (dispatch::interrupt / stop_team) and for one cut off by the app closing/crashing
// (activity::recover), so activity alone cannot tell them apart. The renderer therefore
// remembers what the user stopped itself (rememberUserStopped, called by the 中断 / 全部停下
// buttons) and never offers those again; and any remaining notice can be closed for good.

import { useEffect, useMemo, useState } from 'react';
import type { DirectActivity, Message } from '../../../../../protocol/index';
import { isOwnAuthor } from './service';

export interface InterruptedSend {
  messageId: string;
  text: string;
}

function isNewerMessage(m: Message, than: Message): boolean {
  if (m.channelId !== than.channelId) return m.createdAt > than.createdAt;
  if (m.channelSeq !== than.channelSeq) return m.channelSeq > than.channelSeq;
  return m.createdAt > than.createdAt;
}

/**
 * S188 (#27): the interrupted text was sent again and that round is already in history —
 * a newer plain message by the same author, in the same channel, with the same text.
 * 「收件人＋正文」: team sends repeat the recipient(s) as the leading `@name` prefix (all when there
 * is none) and a one-on-one lane has a single recipient, so equal text in one channel means the
 * same round went out again. Returns the newest such message, or null while history does not
 * show this round yet.
 */
export function resentSendOf(target: InterruptedSend, messages: readonly Message[], column?: { direct: string; partner: string }): Message | null {
  const original = messages.find((x) => x.id === target.messageId);
  if (!original) return null;
  const wanted = target.text.trim();
  let best: Message | null = null;
  for (const m of messages) {
    if (m.id === original.id) continue;
    // The merged column can retry a legacy direct message as a targeted room send.
    if (m.channelId !== original.channelId) {
      if (!column || original.channelId !== column.direct ||
          m.recipientIds?.length !== 1 || m.recipientIds[0] !== column.partner) continue;
    } else if (original.recipientIds?.length && m.recipientIds?.length &&
        (original.recipientIds.length !== m.recipientIds.length ||
         !original.recipientIds.every(id => m.recipientIds!.includes(id)))) continue;
    if (m.authorId !== original.authorId || m.kind) continue;
    if (m.text.trim() !== wanted) continue;
    if (!isNewerMessage(m, original)) continue;
    if (!best || isNewerMessage(m, best)) best = m;
  }
  return best;
}

/** The newest interrupted run among per-partner activities (team room has one per partner). */
export function newestInterrupted(activities: readonly (DirectActivity | null | undefined)[]): DirectActivity | null {
  let best: DirectActivity | null = null;
  for (const a of activities) {
    if (!a || a.phase !== 'interrupted' || !a.messageId) continue;
    if (best === null || a.seq > best.seq) best = a;
  }
  return best;
}

/**
 * The user's own message that started an interrupted run. Messages written by someone else,
 * system/summary/cron messages (they carry a `kind`), messages outside the loaded history
 * and empty texts give null.
 */
export function interruptedSendOf(
  activity: DirectActivity | null | undefined,
  messages: readonly Message[],
): InterruptedSend | null {
  if (!activity || activity.phase !== 'interrupted' || !activity.messageId) return null;
  const m = messages.find((x) => x.id === activity.messageId);
  if (!m || !isOwnAuthor(m.authorId) || m.kind) return null;
  if (m.text.trim() === '') return null;
  return { messageId: m.id, text: m.text };
}

const STOPPED_KEY = 'tellurion.userStopped';
const DISMISSED_KEY = 'tellurion.resendDismissed';
const MAX_IDS = 200;

function readIds(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x !== '');
  } catch {
    return [];
  }
}

function addIds(key: string, ids: readonly (string | null | undefined)[]): void {
  const clean = ids.filter((x): x is string => typeof x === 'string' && x !== '');
  if (clean.length === 0) return;
  try {
    const set = new Set(readIds(key));
    for (const id of clean) set.add(id);
    const kept = [...set].slice(-MAX_IDS);
    localStorage.setItem(key, JSON.stringify(kept));
  } catch {
    /* storage can be full or unavailable; the notice still has its × button */
  }
}

/** S182 (#27): the user pressed 中断 / 全部停下 — those runs are never offered for sending again. */
export function rememberUserStopped(messageIds: readonly (string | null | undefined)[]): void {
  addIds(STOPPED_KEY, messageIds);
}

export function wasUserStopped(messageId: string): boolean {
  return readIds(STOPPED_KEY).includes(messageId);
}

/** S182 (#27): the user closed the 「可以重送」 notice for this message — it must not come back. */
export function dismissResendNotice(messageId: string): void {
  addIds(DISMISSED_KEY, [messageId]);
}

export function isResendDismissed(messageId: string): boolean {
  return readIds(DISMISSED_KEY).includes(messageId);
}

export interface ResendDraft {
  text: string;
  sending: boolean;
  conflict: string | null;
  restoreSent(messageId: string): boolean;
  restoreInterrupted(text: string): boolean;
}

export interface InterruptedResendOffer {
  messageId: string;
  text: string;
  /** Hide this message's notice for good. */
  dismiss(): void;
}

/**
 * Text to offer for sending again when a screen is opened with an interrupted run:
 * - Same-session interrupt: S160a's `restoreSent` hands the text straight back into the box,
 *   so no notice is shown.
 * - Reopened app: the box is empty and `restoreSent` has nothing; leave the trigger message's
 *   text as an offer, unless the user stopped that run on purpose or already closed its notice.
 * - Anything typed in the box, a send in progress or a draft conflict hides it.
 * - S188 (#27): once a newer message with the same recipient + text is in history (`resentSendOf`)
 *   that round was delivered, so this notice never shows again — also after a restart, since it
 *   is derived from history. If the resend is not visible yet the notice may show again so the
 *   user can send it once more.
 */
export function useInterruptedResend(
  activity: DirectActivity | null | undefined,
  messages: readonly Message[],
  draft: ResendDraft,
  column?: { direct: string; partner: string },
): InterruptedResendOffer | null {
  const [offer, setOffer] = useState<InterruptedSend | null>(null);
  const id = activity?.phase === 'interrupted' && activity.messageId ? activity.messageId : null;
  const target = useMemo(() => interruptedSendOf(activity, messages), [activity, messages]);
  const text = target?.text ?? null;
  // S188 (#27): the round was resent and is visible in history → delivered, stay hidden.
  const resent = useMemo(() => (target ? resentSendOf(target, messages, column) : null), [target, messages, column?.direct, column?.partner]);
  const hidden = draft.sending || draft.conflict !== null || draft.text.trim() !== '';
  useEffect(() => {
    if (!id) {
      setOffer(null);
      return;
    }
    if (draft.restoreSent(id)) {
      setOffer(null);
      return;
    }
    if (text === null || hidden || resent !== null) {
      setOffer(null);
      return;
    }
    if (wasUserStopped(id) || isResendDismissed(id)) {
      setOffer(null);
      return;
    }
    setOffer(target);
  }, [id, text, hidden, resent, target, draft.restoreSent]);
  if (hidden || resent !== null) return null;
  if (!offer || offer.messageId !== id || text === null) return null;
  if (wasUserStopped(id) || isResendDismissed(id)) return null;
  return {
    messageId: id,
    text,
    dismiss: () => {
      dismissResendNotice(id);
      setOffer(null);
    },
  };
}
