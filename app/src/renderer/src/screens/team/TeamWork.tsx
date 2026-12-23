import { createPortal } from 'react-dom';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Channel, GoalView, QuotaRow, TeamTaskRow } from '../../../../../../protocol/index';
import type { TeamActivity, WorkNote } from '../../../../shared/teamWork';
import { QUOTA_STALE_AFTER_MS } from '../../../../shared/quotaAge';
import { useI18n } from '@/i18n';
import { usePulse } from '@/lib/host';
import { useTeamActivities } from '@/lib/service';
import { teamDisplayName } from '@/lib/teams';
import { stepKey } from '@/lib/activity';
import { PartnerBadge } from '@/components/Partner';
import type { Partner } from '@/mock/data';
import { goalFromView, goalTimeline } from './goalModel';
import '@/styles/teamWork.css';

type Props = { channel: Channel; partners: Partner[]; view: GoalView | null };

function elapsed(activity: TeamActivity, now: number) {
  const ms = activity.busySince == null ? 0 : now - activity.busySince;
  const seconds = Math.max(activity.thinkingSeconds, Math.floor(ms / 1000), 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(':');
}

/** Never round 99.6% into a stop, reuse an expired observation or turn missing data into a limit. */
export function exhausted(p: Partner, rows: QuotaRow[], now: number) {
  if (p.quota.kind === 'metered') return null;
  for (const minutes of [300, 10080]) {
    const last = rows.filter(q => q.partnerId === p.id && q.limitId === p.id && q.windowMinutes === minutes)
      .sort((a, b) => b.observedAt - a.observedAt)[0];
    if (last && last.usedPercent === 100 && last.observedAt <= now + 60_000 && now - last.observedAt <= QUOTA_STALE_AFTER_MS &&
        (last.resetsAt === null || last.resetsAt > now)) return minutes;
  }
  return null;
}

const taskNo = (row: TeamTaskRow) => '#' + row.id.slice(-8);
const review = (row: TeamTaskRow) => row.reviewState === 'waiting' || row.reviewState === 'reviewing';

function WorkCard({ partner, name, activity, tasks, now, quota, handovers }: {
  partner: Partner; name: string; activity?: TeamActivity; tasks: TeamTaskRow[]; now: number; quota: QuotaRow[]; handovers: string[];
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'live' | 'details' | null>(null);
  const run = activity?.phase === 'running' ? activity : null;
  const linked = run?.runId && tasks.find(row => (review(row) ? row.reviewRunId : row.assignRunId) === run.runId);
  const selected = linked || (!run ? tasks[0] : null);
  const role = selected ? (review(selected) ? 'work.reviewer' : 'work.owner') : 'work.chat';
  const notes = run?.work ?? [];
  const noteText = (n: WorkNote) => [t(`work.${n.type}`), n.label].filter(Boolean).join(' · ');
  const last = notes.slice().reverse().find(n => !n.ended);
  const step = stepKey(run?.steps.at(-1) ?? '');
  const limited = exhausted(partner, quota, now);
  return (
    <article className="tw-card" aria-label={name} data-running={!!run}>
      <header>
        <PartnerBadge partner={partner} />
        <strong>{name}</strong>
        <span className="pill">{run || selected ? t(role) : t(partner.status === 'offline' ? 'partner.status.offline' : !activity ? 'work.unconfirmed' : activity.queued || activity.phase === 'queued' ? 'work.waiting' : 'partner.status.idle')}</span>
      </header>
      <div className="tw-status">
        {selected ? <b title={selected.id}>{taskNo(selected)} · {selected.title}</b> :
          <span>{t(run ? 'pet.message' : 'work.noTask')}</span>}
        {run ? (
          <>
            <span>{last ? noteText(last) : step && step !== 'parallel.step.request' ? t(step) : t('team.liveThinking', { seconds: run.thinkingSeconds })}</span>
            <time className="num">{t('work.time', { time: elapsed(run, now) })}</time>
          </>
        ) : selected ? <span>{t(review(selected) ? 'work.pendingReview' : 'work.waiting')}</span> : null}
      </div>
      {limited && <div className="tw-alert">{t('work.pause', { window: t(limited === 300 ? 'team.quotaH5' : 'team.quotaWeek') })}</div>}
      {handovers.map((note, i) => <div className="tw-transfer" key={i}>{note}</div>)}
      <div className="tw-actions">
        {(['live', 'details'] as const).map(key => (
          <button key={key} type="button" className="btn sm" aria-expanded={tab === key}
            onClick={() => setTab(tab === key ? null : key)}>{t(`work.${key}`)}</button>
        ))}
      </div>
      {tab === 'live' && (
        <div className="tw-detail">
          {!run?.steps.length && !notes.length && <span>{t('work.noLog')}</span>}
          {run?.steps.map((s, i) => <div key={i}>{t(stepKey(s) ?? 'work.unconfirmed')}</div>)}
          {notes.map((n, i) => (
            <div key={i}><time className="num">{new Date(n.at).toLocaleTimeString()}</time> · {noteText(n)}
              {n.ended ? ' · ' + t('work.ended') : null}</div>
          ))}
          {run && <small>{t('work.record')}</small>}
        </div>
      )}
      {tab === 'details' && (
        <div className="tw-detail">
          {!tasks.length && <span>{t('work.noTask')}</span>}
          {tasks.map(row => (
            <div key={row.id}>
              <strong title={row.id}>{taskNo(row)} · {row.title}</strong>
              <p>{t(review(row) ? 'goal.reviewing' : row.status === 'pending' ? 'team.board.status.pending' : 'team.board.status.in_progress')}</p>
              {row.checklist?.length ? (
                <>
                  <small>{t('goal.progress', { done: row.checklist.filter(s => s.done).length, total: row.checklist.length })}</small>
                  {row.checklist.map((s, i) => <div key={i}>{s.done ? '✓ ' : '○ '}{s.title}</div>)}
                </>
              ) : <span>{t('work.noSteps')}</span>}
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

export function WorkContents({ channel, partners, view, activities: rows, quota }: Props & { activities: TeamActivity[]; quota: QuotaRow[] }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const activities = rows.filter(a => a.channelId === channel.id);
  const active = activities.some(a => a.phase === 'running');
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), active ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [active]);
  const { nodes, ready } = useMemo(() => goalTimeline(view ? goalFromView(view).items : []), [view]);
  const leafIds = new Set(nodes.map(n => n.item.id));
  const tasks = (view?.tasks ?? []).filter(row => leafIds.has(row.id) && row.status !== 'completed');
  const readyIds = new Set(ready.map(n => n.item.id));
  const queued = new Set(activities.flatMap(a => a.queue?.map(r => r.runId) ?? []));
  const next = tasks.filter(row => row.status === 'pending' || (row.assignRunId && queued.has(row.assignRunId))
    || (review(row) && (!row.reviewRunId || queued.has(row.reviewRunId))));
  const name = (p: Partner) => teamDisplayName(channel, p);
  const owner = (row: TeamTaskRow) => {
    const person = partners.find(p => p.id === row.ownerId);
    return person ? name(person) : row.owner || t('goal.unclaimed');
  };
  const pending = partners.map(p => {
    const lane = activities.find(a => a.partnerId === p.id);
    const matched = next.filter(r => lane?.queue?.some(q => q.runId === r.assignRunId || q.runId === r.reviewRunId)).length;
    return { partner: p, count: Math.max(lane?.queued ?? 0, lane?.queue?.length ?? 0) - matched };
  }).filter(p => p.count > 0);

  return (
    <div className="tw-content">
      <div className="tw-cards">
        {partners.map(p => {
          const handovers = tasks.filter(row => row.ownerId && row.previousOwnerId && row.ownerId !== row.previousOwnerId
            && (row.previousOwnerId === p.id || row.ownerId === p.id));
          return (
            <WorkCard key={p.id} partner={p} name={name(p)} now={now} quota={quota}
              activity={activities.find(a => a.partnerId === p.id && a.channelId === channel.id)}
              tasks={tasks.filter(row => (review(row) ? row.reviewerId : row.ownerId) === p.id)}
              handovers={handovers.map(row => t('work.transfer', { task: taskNo(row), name: owner(row) }))} />
          );
        })}
      </div>
      <aside>
        <strong>{t('work.next')}</strong>
        {view && !view.autopilot && <small>{t('goal.paused')}</small>}
        {!view && !pending.length ? <p>{t('work.notReady')}</p> : !next.length && !pending.length ? <p>{t('work.empty')}</p> : null}
        {next.map(row => (
          <div className="tw-queued" key={row.id}>
            <b title={row.id}>{taskNo(row)} · {row.title}</b>
            <span>{review(row) ? row.reviewer || t('work.pendingReview') : owner(row)}</span>
            {row.status === 'pending' && !row.ownerId && !readyIds.has(row.id) && <small>{t('goal.blocked')}</small>}
          </div>
        ))}
        {pending.map(({ partner, count }) => <p key={partner.id}>{name(partner)} · {t('team.liveQueue', { count })}</p>)}
      </aside>
    </div>
  );
}

function WorkDialog({ close, ...props }: Props & { close: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const activities = useTeamActivities(props.channel.id);
  const pulse = usePulse();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog className="tw-dialog" ref={dialog} aria-labelledby="tw-title" onCancel={close}>
      <header>
        <strong id="tw-title">{t('team.board.doing')} · {props.channel.name}</strong>
        <button type="button" className="btn sm" onClick={close}>{t('common.close')}</button>
      </header>
      <WorkContents {...props} activities={activities} quota={pulse?.quota ?? []} />
    </dialog>
  );
}

export function TeamWork(props: Props) {
  const [open, setOpen] = useState(false);
  const { t } = useI18n();
  return (
    <>
      <button type="button" className="btn sm tw-open" aria-haspopup="dialog" aria-expanded={open}
        title={t('team.board.doing')} aria-label={t('team.board.doing')} onClick={() => setOpen(true)}>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M1 10h4l3-7 4 14 3-7h4" />
        </svg>
        <span>{t('team.board.doing')}</span>
      </button>
      {open && createPortal(<WorkDialog {...props} close={() => setOpen(false)} />, document.body)}
    </>
  );
}
