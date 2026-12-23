// S136 (#48): one place for the status a partner shows in the UI.
// Order follows the old desktop sidebar: waiting on you > busy (working) > not connected (offline) > idle.
// Waiting counts come from the same collaboration asks the home screen already aggregates.

import { useMemo } from 'react';
import type { SubmissionRow } from '../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { useAllCollab, type Ask } from '@/lib/collaboration';
import type { PartnerStatus } from '@/mock/data';

/** What the UI shows for a partner: the service-side trio plus「等你确认」. */
export type ShownPartnerStatus = PartnerStatus | 'waiting';

export interface PartnerStatusView {
  status: ShownPartnerStatus;
  /** Items waiting for the user; only above zero while status is 'waiting'. */
  waiting: number;
}

type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

/** A submission still waiting for the user's review (the drawer's default「待验收」state). */
export function submissionPending(s: SubmissionRow): boolean {
  return s.state !== 'accepted' && s.state !== 'returned';
}

/**
 * Counts items waiting on the user per partner: pending approvals, pending questions, the unread
 * round summary and submissions still waiting for review each belong to the partner behind them.
 */
export function waitingByPartner(asks: Ask[], submissions: SubmissionRow[] = []): Record<string, number> {
  const counts: Record<string, number> = {};
  const add = (partnerId: string | null | undefined) => {
    if (!partnerId) return;
    counts[partnerId] = (counts[partnerId] ?? 0) + 1;
  };
  for (const ask of asks) add(ask.kind === 'summary' ? ask.item.authorPartnerId : ask.item.partnerId);
  for (const s of submissions) {
    if (!submissionPending(s)) continue;
    add(s.partnerId);
  }
  return counts;
}

/** Waiting on you wins over the service status; everything else keeps its own state. */
export function partnerStatusView(status: PartnerStatus, waiting = 0): PartnerStatusView {
  if (waiting > 0) return { status: 'waiting', waiting };
  return { status, waiting: 0 };
}

/** Localized label: a count for waiting, the existing partner.status.* words otherwise. */
export function statusText(view: PartnerStatusView, t: Translate): string {
  if (view.status === 'waiting') return t('partner.status.waiting', { count: view.waiting });
  return t(`partner.status.${view.status}` as MessageKey);
}

/** Waiting counts for the given team channels (asks and pending submissions from the same reads). */
export function useWaitingByPartner(channelIds: string[]): Record<string, number> {
  const { asks, submissions } = useAllCollab(channelIds);
  return useMemo(() => waitingByPartner(asks, submissions), [asks, submissions]);
}
