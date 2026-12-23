// S88: one plain-language line per partner who is working (or has replies queued) in this team chat,
// shown at the bottom of the message feed just above the composer. Idle/finished partners are hidden.
// Seconds tick locally from busySince (the service only refreshes every few seconds);
// activityChanged events update one partner at a time.
// S88b: a small status dot marks a working partner (queued rows have none), segments are separated
// by a dim 「·」, wide layouts flow several busy partners side by side, phone keeps one per line,
// and long step/tool names truncate with an ellipsis + title.
// S233: the dispatch-chain rows sit in their own .team-live-chains block above partner status on wide screens.

import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Channel, DirectActivity, Message } from '../../../../../../protocol/index';
import { QueueBox } from './QueueBox';
import { useI18n } from '@/i18n';
import { failureKey, failureReason, interruptedReplyOf, stepKey } from '@/lib/activity';
import { useActiveChains, useTeamActivities } from '@/lib/service';
import { inferSummaryFailure, summaryFailureKey, summaryRequestOfActivity, type SummaryLaneContext } from '@/lib/summary';
import { teamDisplayName } from '@/lib/teams';
import type { Partner } from '@/mock/data';

/** One second tick while at least one partner is running. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

const queueCount = (a: DirectActivity) => (a.queued > 0 ? a.queued : (a.queue?.length ?? 0));

/** Idle and completed partners are not shown; running/queued/failed/interrupted are. */
function isShown(a: DirectActivity): boolean {
  if (a.phase === 'idle' || a.phase === 'completed') return false;
  if (a.phase === 'running' || a.phase === 'failed' || a.phase === 'interrupted') return true;
  return queueCount(a) > 0;
}

interface Segment {
  kind: 'think' | 'step' | 'queue' | 'note';
  text: string;
  title?: string;
  /** S131: the queue segment renders a QueueBox (list + 「优先发送」) instead of plain text. */
  node?: ReactNode;
}

function LiveRow({ partnerId, phase, name, segments }: { partnerId: string; phase: string; name: string; segments: Segment[] }) {
  return (
    <div className="team-live-row" data-phase={phase} data-partner={partnerId}>
      {phase !== 'queued' ? <span className="team-live-dot" aria-hidden="true" /> : null}
      <span className="team-live-name">{name}</span>{' '}
      {segments.map((s, i) => (
        <Fragment key={i}>
          {i > 0 ? (
            <span className="team-live-sep" aria-hidden="true">
              ·
            </span>
          ) : null}
          {s.node ?? (
            <span className={`team-live-sub team-live-${s.kind}`} title={s.title}>
              {s.text}
            </span>
          )}
        </Fragment>
      ))}
    </div>
  );
}

export function TeamLiveStatus({
  channel,
  partners,
  summary = null,
  messages = [],
}: {
  channel: Channel;
  partners: Partner[];
  /** S103: when set, lanes running a kind="summary" request use summary wording and failure copy. */
  summary?: SummaryLaneContext | null;
  /** S131: messages of this channel, so the queue list can show each queued message's first line. */
  messages?: Message[];
}) {
  const { t } = useI18n();
  const activities = useTeamActivities(channel.id);
  // S230 (D4b): dispatch chains running in this channel, shown as rows above the partner rows.
  const { chains, stopChain } = useActiveChains(channel.id);
  const [stoppingChain, setStoppingChain] = useState<Record<string, boolean>>({});
  const [stopFailed, setStopFailed] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setStoppingChain({});
    setStopFailed({});
  }, [channel.id]);
  const askStopChain = async (chainId: string) => {
    setStoppingChain((cur) => ({ ...cur, [chainId]: true }));
    setStopFailed((cur) => ({ ...cur, [chainId]: false }));
    const ok = await stopChain(chainId);
    if (ok) return;
    setStoppingChain((cur) => ({ ...cur, [chainId]: false }));
    setStopFailed((cur) => ({ ...cur, [chainId]: true }));
  };
  // S131: a 「优先发送」 answer from QueueBox wins over a stale live snapshot until SSE catches up.
  const [answers, setAnswers] = useState<Record<string, DirectActivity>>({});
  useEffect(() => {
    setAnswers({});
  }, [channel.id]);
  const live = useMemo(
    () =>
      activities.map((a) => {
        const ans = answers[a.partnerId];
        return ans && ans.seq > a.seq ? ans : a;
      }),
    [activities, answers],
  );
  const shown = useMemo(() => {
    const byId = new Map(live.map((a) => [a.partnerId, a]));
    const ordered: DirectActivity[] = [];
    const seen = new Set<string>();
    for (const p of partners) {
      const a = byId.get(p.id);
      if (!a) continue;
      ordered.push(a);
      seen.add(p.id);
    }
    for (const a of live) if (!seen.has(a.partnerId)) ordered.push(a);
    return ordered.filter(isShown);
  }, [live, partners]);
  const ticking = shown.some((a) => a.phase === 'running' && a.busySince != null);
  const now = useNow(ticking);
  if (shown.length === 0 && chains.length === 0) return null;
  const names = new Map(partners.map((p) => [p.id, teamDisplayName(channel, p)]));
  return (
    <div className="team-live" role="status" aria-live="polite">
      {chains.length > 0 ? (
        <div className={`team-live-chains${shown.length > 0 ? ' has-peers' : ''}`}>
          {chains.map((c) => {
            const busy = !!stoppingChain[c.chainId];
            const failed = !!stopFailed[c.chainId];
            return (
              <div key={c.chainId} className="team-live-row" data-chain={c.chainId}>
                <span className="team-live-dot" aria-hidden="true" />
                <span className="team-live-name">{t('team.chain.running', { n: c.rounds, max: c.maxRounds })}</span>
                {failed ? (
                  <span className="stop-team-err" role="alert">
                    {t('team.chain.stopFailed')}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="btn danger-soft sm"
                  disabled={busy}
                  onClick={() => void askStopChain(c.chainId)}
                >
                  {t('team.chain.stop')}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      {shown.map((a) => {
        const name = names.get(a.partnerId) ?? a.partnerId;
        const queued = queueCount(a);
        const queueLabel = t('team.liveQueue', { count: queued });
        const queueSeg: Segment[] =
          queued > 0
            ? [
                {
                  kind: 'queue',
                  text: queueLabel,
                  node: (
                    <QueueBox
                      queue={a.queue ?? []}
                      messages={messages}
                      idPrefix={`team-queue-${channel.id}-${a.partnerId}`}
                      resetKey={`${channel.id}:${a.partnerId}`}
                      label={queueLabel}
                      onPrioritized={(next) => setAnswers((cur) => ({ ...cur, [next.partnerId]: next }))}
                    />
                  ),
                },
              ]
            : [];
        const summaryRequest = summaryRequestOfActivity(a, summary);
        if (a.phase === 'running') {
          const seconds =
            a.busySince != null ? Math.max(a.thinkingSeconds, Math.max(0, Math.floor((now - a.busySince) / 1000))) : a.thinkingSeconds;
          const last = a.steps.length > 0 ? a.steps[a.steps.length - 1] : null;
          const key = last ? stepKey(last) : null;
          const stepText = last ? (key ? t(key) : last) : null;
          const stepLabel = stepText ? t('team.liveStep', { step: stepText }) : null;
          const segments: Segment[] = summaryRequest
            ? [{ kind: 'think', text: t('summary.running') }]
            : [{ kind: 'think', text: t('team.liveThinking', { seconds }) }];
          // The step label (which can carry a long tool name) truncates with an ellipsis on narrow
          // screens; title keeps the full text available.
          if (stepLabel && !summaryRequest) segments.push({ kind: 'step', text: stepLabel, title: stepLabel });
          segments.push(...queueSeg);
          return <LiveRow key={a.partnerId} partnerId={a.partnerId} phase="running" name={name} segments={segments} />;
        }
        if (a.phase === 'failed' || a.phase === 'interrupted') {
          let text: string;
          if (summaryRequest) {
            const reason = inferSummaryFailure({
              phase: a.phase,
              partnerInTeam: summary ? summary.memberIds.has(a.partnerId) : true,
              forgottenSinceStart: summary ? summary.forgottenIds.has(a.partnerId) : false,
              steps: a.steps,
            });
            text = t(summaryFailureKey(reason));
          } else {
            const why = failureReason(a);
            // S160a (#16): when the interrupted partner already wrote part of its reply, the
            // message itself carries the note; the live row only shows the neutral marker.
            const partial = why === null && a.phase === 'interrupted' ? interruptedReplyOf(a, messages, a.partnerId) : null;
            text = why
              ? t(failureKey(why))
              : partial
                ? t('parallel.interruptedBadge')
                : t(a.phase === 'failed' ? 'parallel.failed' : 'parallel.interrupted');
          }
          return (
            <LiveRow
              key={a.partnerId}
              partnerId={a.partnerId}
              phase={a.phase}
              name={name}
              segments={[{ kind: 'note', text, title: text }, ...queueSeg]}
            />
          );
        }
        return <LiveRow key={a.partnerId} partnerId={a.partnerId} phase="queued" name={name} segments={queueSeg} />;
      })}
    </div>
  );
}
