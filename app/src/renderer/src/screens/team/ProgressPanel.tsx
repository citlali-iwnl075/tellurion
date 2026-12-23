// S358:「进行中」panel at the top of the team page. Read-only: a one-line
// summary, the current batch as t1…tn coloured by state, then the existing per-partner work cards
// (S336 WorkContents) with「接下来」, and「等你处理」. Collapsible; the choice is shared by all teams.

import { useMemo, useState } from 'react';
import type { Channel, GoalView } from '../../../../../../protocol/index';
import { useI18n } from '@/i18n';
import { usePulse } from '@/lib/host';
import { useTeamActivities } from '@/lib/service';
import { teamDisplayName } from '@/lib/teams';
import { currentBatch, nodeLabel, type ProgressState } from '@/lib/progressBoard';
import type { Partner } from '@/mock/data';
import { WorkContents } from './TeamWork';
import '@/styles/progressPanel.css';

export const PROGRESS_COLLAPSED_KEY = 'tellurion.progressPanel.collapsed.v2';

/** Starts as one line on every device so the chat keeps the room; opening it is remembered. */
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(PROGRESS_COLLAPSED_KEY) !== '0';
  } catch {
    return true;
  }
}

type Props = {
  channel: Channel;
  partners: Partner[];
  view: GoalView | null;
  /** Items waiting for the user (questions, approvals, unread summaries). */
  askCount: number;
  onOpenAsks: () => void;
};

const STATE_KEY: Record<ProgressState, 'team.board.status.completed' | 'goal.reviewing' | 'team.board.status.in_progress' | 'goal.blocked' | 'team.board.status.pending'> = {
  done: 'team.board.status.completed',
  review: 'goal.reviewing',
  working: 'team.board.status.in_progress',
  blocked: 'goal.blocked',
  pending: 'team.board.status.pending',
};

export function ProgressPanel({ channel, partners, view, askCount, onOpenAsks }: Props) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const activities = useTeamActivities(channel.id);
  const pulse = usePulse();
  const batch = useMemo(() => currentBatch(view?.tasks ?? []), [view]);

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try {
      localStorage.setItem(PROGRESS_COLLAPSED_KEY, next ? '1' : '0');
    } catch {
      /* private mode: keep the in-memory choice */
    }
  };

  const ownerName = (id: string | null | undefined, fallback: string | null | undefined) => {
    const p = id ? partners.find((x) => x.id === id) : undefined;
    return p ? teamDisplayName(channel, p) : fallback || t('goal.unclaimed');
  };

  const nodes = batch?.nodes ?? [];
  const working = nodes
    .map((n, i) => ({ ...n, label: nodeLabel(i) }))
    .filter((n) => n.state === 'working' || n.state === 'review');
  const busyPartners = activities.filter((a) => a.channelId === channel.id && a.phase === 'running');
  const summary = working.length
    ? working
        .map((n) =>
          t(n.state === 'review' ? 'progress.reviewingTask' : 'progress.workingTask', {
            name: n.state === 'review' ? ownerName(n.row.reviewerId, n.row.reviewer) : ownerName(n.row.ownerId, n.row.owner),
            task: `${n.label} ${n.row.title}`,
          }),
        )
        .join(t('progress.sep'))
    : busyPartners.length
      ? t('progress.busy', { count: busyPartners.length })
      : t('progress.idle');

  return (
    <section className="pp" data-collapsed={collapsed || undefined} aria-label={t('team.board.doing')}>
      <button type="button" className="pp-head" aria-expanded={!collapsed} aria-controls={`pp-body-${channel.id}`} onClick={toggle}>
        <span className="pp-title">{t('team.board.doing')}</span>
        <span className="pp-summary" title={summary}>{summary}</span>
        {nodes.length > 0 && (
          <span className="pp-count num">{t('progress.count', { done: batch?.done ?? 0, total: nodes.length })}</span>
        )}
        {askCount > 0 && <span className="pp-ask-dot">{t('progress.askBadge', { count: askCount })}</span>}
        <svg className="pp-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {!collapsed && (
        <div className="pp-body" id={`pp-body-${channel.id}`}>
          {nodes.length > 0 ? (
            <ol className="pp-rail" aria-label={t('progress.batch')}>
              {nodes.map((n, i) => {
                const label = nodeLabel(i);
                const status = t(STATE_KEY[n.state]);
                const who =
                  n.state === 'working' ? ownerName(n.row.ownerId, n.row.owner) : n.state === 'review' ? ownerName(n.row.reviewerId, n.row.reviewer) : null;
                return (
                  <li key={n.row.id} data-state={n.state} title={`${label} ${n.row.title} · ${status}`}>
                    <span className="pp-dot" aria-hidden="true" />
                    <span className="pp-label num">{label}</span>
                    <span className="sr-only">{`${n.row.title} · ${status}`}</span>
                    {who && <span className="pp-who">{who}</span>}
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="pp-empty">{t('progress.noTasks')}</p>
          )}
          <div className="pp-grid">
            <WorkContents channel={channel} partners={partners} view={view} activities={activities} quota={pulse?.quota ?? []} />
            <div className="pp-asks">
              <strong>{t('progress.waitingYou')}</strong>
              {askCount > 0 ? (
                <button type="button" className="btn sm" onClick={onOpenAsks}>
                  {t('team.tab.asks', { count: askCount })}
                </button>
              ) : (
                <p>{t('progress.noneWaiting')}</p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
