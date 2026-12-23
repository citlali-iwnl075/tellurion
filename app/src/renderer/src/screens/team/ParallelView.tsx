import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Channel, DirectActivity, MessageQuote, PendingApproval } from '../../../../../../protocol/index';
import type { DesktopTrace } from '../../../../shared/control/desktopTrace';
import { useModelName } from '@/lib/modelNames';
import { useColumnHistory } from '@/lib/teamTimeline';
import { isOwnAuthor, serviceBridge, useActivity, useChannelHistory, useTeamActivities, type ChannelHistory } from '@/lib/service';
import { failureKey, failureReason, interruptReason, interruptedReplyOf } from '@/lib/activity';
import { useProviders } from '@/lib/providers';
import { DraftBox } from '@/components/DraftBox';
import { holdDraft, isActive } from '@/lib/draftBox';
import { useServerDraft } from '@/lib/drafts';
import { rememberUserStopped, useInterruptedResend, wasUserStopped } from '@/lib/interruptedResend';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { USER, type Partner } from '@/mock/data';
import { useAllPartners } from '@/lib/customPartners';
import { useDisplayName } from '@/components/Profile';
import { SAMPLE_STREAMS, type PartnerStream, type StreamItem } from '@/mock/parallel';
import { usePartners } from '@/lib/partnerSettings';
import { partnerStatusView, statusText, useWaitingByPartner } from '@/lib/partnerStatus';
import { useDraft } from '@/lib/useDraft';
import { useDesktopControl } from '@/lib/desktopControl';
import { canSendDesktopTask, desktopTaskBridge, desktopTaskPartner } from '@/lib/desktopTask';
import { useCollaboration } from '@/lib/collaboration';
import { PermissionMenu } from '@/components/PermissionMenu';
import { ApprovalCard } from './TeamDrawer';
import { PartnerCard } from '@/components/PartnerCard';
import { PartnerBadge, QuotaRing } from '@/components/Partner';
import { Markdown } from '@/components/Markdown';
import { QuoteBar, QuotedMessage } from '@/components/QuoteBar';
import { SelectionQuote, type TextPick } from '@/components/SelectionQuote';
import { AttachButton, useFileDrop } from '@/components/AttachButton';
import { AttachmentChips } from '@/components/AttachmentChips';
import { AttachmentPromptActions } from '@/components/AttachmentPromptActions';
import { AttachmentUnsentNotice } from '@/components/AttachmentUnsentNotice';
import { InterruptedNotice } from '@/components/InterruptedNotice';
import { QuotePop } from '@/components/QuotePop';
import { QueueBox } from './QueueBox';
import { DesktopTraceDialog } from '@/components/DesktopTraceDialog';
import { appendPromptToDraft } from '@/lib/composerPrefill';
import { useCarriedDraft } from '@/lib/useCarriedDraft';
import { useLongPressQuote } from '@/lib/useLongPressQuote';
import {
  attachmentErrorKey,
  attachmentToRef,
  useAttachmentDraft,
  type AttachmentDraftController,
} from '@/lib/attachments';
import { attachmentDraftFor, channelAttachmentScope } from '@/lib/attachmentScopes';
import { answerParts } from '@/lib/shareCard';
import { focusMessage, openTeam, quoteFromMessage, teamDisplayName, type MessageFocus } from '@/lib/teams';
import { useMessageFocus } from './ChatFeed';
import { MemoryProposalCards } from './MemoryProposalCards';
import { ReplyStepsPanel, ReplyStepsToggle, type StepsRun } from './ReplySteps';
import { handleSendKey, sendKeyHintKey, useSendKey } from '@/lib/sendKey';
import { fillColumns, swapIn, useColumnCount } from './columns';

export type TeamView = 'chat' | 'parallel' | 'tasks';

/** Which view a team was last shown in (each team remembers its own). */
export function useTeamView(teamId: string): [TeamView, (v: TeamView) => void] {
  const key = `tellurion.teamView.${teamId}`;
  const read = (): TeamView => {
    const asked = new URLSearchParams(location.search).get('view'); // ?view=parallel (links, screenshots)
    if (asked === 'parallel' || asked === 'chat' || asked === 'tasks') return asked;
    const saved = localStorage.getItem(key);
    return saved === 'parallel' || saved === 'tasks' ? saved : 'chat';
  };
  const [state, setState] = useState<{ key: string; view: TeamView }>(() => ({ key, view: read() }));
  // Another team (or the real team id arriving after loading): use that team's own choice.
  const view = state.key === key ? state.view : read();
  return [
    view,
    (v) => {
      localStorage.setItem(key, v);
      setState({ key, view: v });
    },
  ];
}

/** "视图" switch for the team header: chat room ↔ one column per partner. */
export function TeamViewToggle({ view, onChange, tasks = true }: { view: TeamView; onChange: (v: TeamView) => void; tasks?: boolean }) {
  const { t } = useI18n();
  const options: Array<{ id: TeamView; icon: React.JSX.Element }> = [
    {
      id: 'chat',
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M4 5h16v11H9l-5 4z" />
          <path d="M8 9h8M8 12h5" />
        </svg>
      ),
    },
    {
      id: 'parallel',
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <rect x="3" y="4" width="7.5" height="16" rx="1.5" />
          <rect x="13.5" y="4" width="7.5" height="16" rx="1.5" />
        </svg>
      ),
    },
    // S359:「任务单」lanes (desktop and tablet only; phones keep the「进行中」panel).
    ...(tasks
      ? [{
          id: 'tasks' as const,
          icon: (
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M3 6h18M3 12h18M3 18h18" opacity="0.35" />
              <rect x="5" y="4" width="6" height="4" rx="1" />
              <rect x="10" y="10" width="7" height="4" rx="1" />
              <rect x="14" y="16" width="6" height="4" rx="1" />
            </svg>
          ),
        }]
      : []),
  ];
  return (
    <div className="view-toggle" role="radiogroup" aria-label={t('parallel.view')}>
      <span className="view-toggle-label">{t('parallel.view')}</span>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={view === o.id}
          aria-label={t(`parallel.view.${o.id}` as MessageKey)}
          title={t(`parallel.view.${o.id}` as MessageKey)}
          className={`icon-btn sm${view === o.id ? ' active' : ''}`}
          onClick={() => onChange(o.id)}
        >
          {o.icon}
        </button>
      ))}
    </div>
  );
}

/** S94: a run of adjacent sample thinking/steps items, folded like a reply's steps. */
interface TrailGroup {
  kind: 'trail';
  id: string;
  seconds: number;
  steps: string[];
  live: boolean;
}
type PlainItem = Extract<StreamItem, { kind: 'user' | 'reply' }>;
type Row = PlainItem | TrailGroup;

/** Adjacent thinking/steps items become one group; only the trailing group of a busy partner stays live. */
function groupStream(items: StreamItem[], busy: boolean): Row[] {
  const rows: Row[] = [];
  let seconds = 0;
  let steps: string[] = [];
  const flush = (live: boolean) => {
    if (seconds === 0 && steps.length === 0) return;
    rows.push({ kind: 'trail', id: `trail-${rows.length}`, seconds, steps, live });
    seconds = 0;
    steps = [];
  };
  for (const it of items) {
    if (it.kind === 'thinking') seconds += it.seconds;
    else if (it.kind === 'steps') steps = [...steps, ...it.steps];
    else {
      flush(false);
      rows.push(it);
    }
  }
  flush(busy);
  return rows;
}

/** S94: the sample stream's thinking/steps — live while running, otherwise collapsed to the S88 summary toggle. */
function TrailBlock({ trail, replyId }: { trail: TrailGroup; replyId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const run: StepsRun = { replyId, thinkingSeconds: trail.seconds, steps: trail.steps };
  if (trail.live) {
    return (
      <div className="pv-trail pv-trail-live">
        {trail.seconds > 0 ? <div className="pv-fold">{t('parallel.thinking', { seconds: trail.seconds })}</div> : null}
        {trail.steps.length > 0 ? <ReplyStepsPanel run={{ ...run, thinkingSeconds: 0 }} open /> : null}
      </div>
    );
  }
  if (trail.steps.length === 0) return <div className="pv-fold">{t('parallel.thinking', { seconds: trail.seconds })}</div>;
  return (
    <div className="pv-trail">
      <ReplyStepsToggle run={run} open={open} onToggle={() => setOpen((v) => !v)} />
      <ReplyStepsPanel run={run} open={open} />
    </div>
  );
}

function Item({ item, partner, name }: { item: PlainItem; partner: Partner; name?: string }) {
  switch (item.kind) {
    case 'user':
    case 'reply': {
      const mine = item.kind === 'user';
      return (
        <div className={`pv-line${mine ? ' mine' : ''}`}>
          <div className="pv-who">
            <span className="pv-name" style={mine ? undefined : { color: partner.color }}>
              {mine ? USER.name : (name ?? partner.nickname)}
            </span>
            <span className="pv-time num">{item.time}</span>
          </div>
          <Markdown className="pv-text" text={item.text} />
        </div>
      );
    }
  }
}

function ColumnHead({ partner, teamId, status, waiting = 0, maximized, onToggleMax, name }: { partner: Partner; teamId: string; status: Partner['status']; waiting?: number; maximized: boolean; onToggleMax: () => void; name?: string }) {
  const { t } = useI18n();
  const labelModel = useModelName();
  const [cardOpen, setCardOpen] = useState(false);
  const shownName = name ?? partner.nickname;
  const shownStatus = partnerStatusView(status, waiting);
  return (
    <header className="pv-head">
      <PartnerBadge partner={partner} />
      <span className="pv-head-name" title={shownName}>{shownName}</span>
      <span className={`pet-status ${shownStatus.status}`}>{statusText(shownStatus, t)}</span>
      <QuotaRing quota={partner.quota} />
      <span style={{ flex: 1 }} />
      <span className="partner-chip-wrap">
        <button
          type="button"
          className="pv-model"
          aria-haspopup="dialog"
          aria-expanded={cardOpen}
          aria-label={t('partner.openCard', { name: shownName })}
          title={labelModel(partner.model)}
          onClick={() => setCardOpen(!cardOpen)}
        >
          <span className="pv-model-name">{labelModel(partner.model)}</span>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-hidden="true">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
        {cardOpen ? (
          <div className="pv-card-anchor">
            <PartnerCard partner={partner} teamId={teamId} waiting={waiting} onClose={() => setCardOpen(false)} />
          </div>
        ) : null}
      </span>
      <button
        type="button"
        className="pet-icon"
        onClick={onToggleMax}
        aria-label={maximized ? t('parallel.restore') : t('parallel.maximize')}
        title={maximized ? t('parallel.restore') : t('parallel.maximize')}
      >
        {maximized ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </svg>
        )}
      </button>
    </header>
  );
}

function SampleColumn({
  partner,
  channel = null,
  stream,
  teamId,
  maximized,
  onToggleMax,
  waiting = 0,
}: {
  partner: Partner;
  channel?: Channel | null;
  stream: PartnerStream;
  teamId: string;
  maximized: boolean;
  onToggleMax: () => void;
  waiting?: number;
}) {
  const { t } = useI18n();
  const shownName = teamDisplayName(channel, partner);
  const [draft, setDraft, clearDraft] = useDraft(`team-${teamId}-${partner.id}`);
  const [sendKey] = useSendKey();
  const [sent, setSent] = useState<StreamItem[]>([]);
  const items = [...stream.items, ...sent];
  const busy = partner.status === 'working';
  const rows = groupStream(items, busy);

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    setSent((cur) => [...cur, { kind: 'user', id: `local-${now.getTime()}`, text, time }]);
    clearDraft();
  };

  return (
    <section className={`pv-col${maximized ? ' max' : ''}`} aria-label={shownName}>
      <ColumnHead partner={partner} teamId={teamId} status={busy ? 'working' : partner.status} waiting={waiting} maximized={maximized} onToggleMax={onToggleMax} name={shownName} />

      <div className="pv-body">
        {rows.map((row) =>
          row.kind === 'trail' ? (
            <TrailBlock key={row.id} trail={row} replyId={`pv-${partner.id}-${row.id}`} />
          ) : (
            <Item key={row.id} item={row} partner={partner} name={shownName} />
          ),
        )}
      </div>

      <footer className="pv-foot">
        {busy || stream.queued > 0 ? (
          <div className="pv-status">
            {busy ? <span className="pv-spinner" aria-hidden="true" /> : null}
            {busy ? t('parallel.working') : null}
            {stream.queued > 0 ? <span>{t('parallel.queued', { count: stream.queued })}</span> : null}
          </div>
        ) : null}
        <div className="pv-input">
          <textarea
            className="composer-textarea"
            rows={2}
            value={draft}
            placeholder={t('parallel.placeholder', { name: shownName })}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              handleSendKey(e, sendKey, send);
            }}
          />
          <button type="button" className="btn sm primary" onClick={send} disabled={!draft.trim()}>
            {t('parallel.send')}
          </button>
        </div>
        <div className="pv-hint">{t(sendKeyHintKey(sendKey))}</div>
      </footer>
    </section>
  );
}

function hm(at: number) {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * What the partner did for one message. S94: finished runs collapse to the S88 summary
 * toggle (「思考 N 秒 · M 步」); the running run stays live, unfolded, right away.
 */
function ActivityTrail({ activity, replyId }: { activity: DirectActivity; replyId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const run: StepsRun = { replyId, thinkingSeconds: activity.thinkingSeconds, steps: activity.steps };
  if (activity.phase === 'running') {
    return (
      <div className="pv-trail pv-trail-live">
        {activity.thinkingSeconds > 0 ? <div className="pv-fold">{t('parallel.thinking', { seconds: activity.thinkingSeconds })}</div> : null}
        {activity.steps.length > 0 ? <ReplyStepsPanel run={{ ...run, thinkingSeconds: 0 }} open /> : null}
      </div>
    );
  }
  if (activity.steps.length === 0) {
    return activity.thinkingSeconds > 0 ? <div className="pv-fold">{t('parallel.thinking', { seconds: activity.thinkingSeconds })}</div> : null;
  }
  return (
    <div className="pv-trail">
      <ReplyStepsToggle run={run} open={open} onToggle={() => setOpen((v) => !v)} />
      <ReplyStepsPanel run={run} open={open} />
    </div>
  );
}

/** Why the last reply failed and what to do about it. */
function FailureHint({ reason }: { reason: NonNullable<ReturnType<typeof failureReason>> }) {
  const { t } = useI18n();
  return (
    <div className="pv-why" role="alert">
      <span>{t(failureKey(reason))}</span>
      {reason === 'trustRequired' ? <TrustDir /> : null}
    </div>
  );
}

/** The folder Gemini must trust; only main knows where it is. */
function TrustDir() {
  const { views } = useProviders();
  const dir = views?.find((v) => v.id === 'gemini')?.workDir;
  return dir ? <code className="mono pv-why-path">{dir}</code> : null;
}

/** Why main did not start a 电脑任务 (codes from main's desktop run). */
const TASK_ERRORS: Record<string, MessageKey> = {
  CANCELLED: 'parallel.taskCancelled',
  DENIED: 'parallel.taskDenied',
  STALE: 'parallel.taskStale',
  BUSY: 'parallel.taskBusy',
};

/** A partner's own thread in this team (its direct channel): history, live activity, own draft. */
function LiveColumn({
  roomHistory,
  roomActivity,
  roomApprovals,
  partner,
  channel = null,
  people,
  channelId,
  teamId,
  maximized,
  onToggleMax,
  focus,
  onFocusDone,
  quote,
  onQuote,
  attachments,
  waiting = 0,
}: {
  partner: Partner;
  roomHistory?: ChannelHistory;
  roomActivity?: DirectActivity;
  roomApprovals?: PendingApproval[];
  /** S84: the team channel, so this column shows the team's nickname for each partner when one is set. */
  channel?: Channel | null;
  /** Everyone who can write here: a column also holds messages other partners forwarded to this one. */
  people: Partner[];
  channelId: string;
  teamId: string;
  maximized: boolean;
  onToggleMax: () => void;
  /** Ctrl+K search hit in this partner's own thread: scroll to it once it is showing. */
  focus?: MessageFocus | null;
  onFocusDone?: (focus: MessageFocus) => void;
  /** This column's quote (kept by ParallelView, so it survives switching/maximizing columns). */
  quote: MessageQuote | null;
  onQuote: (quote: MessageQuote | null) => void;
  /** This column's attachment list (kept by ParallelView, so it survives maximizing/switching columns). */
  attachments: AttachmentDraftController;
  /** Items waiting on the user for this partner in this team (#48). */
  waiting?: number;
}) {
  const { t } = useI18n();
  const [sendKey] = useSendKey();
  const shownName = teamDisplayName(channel, partner);
  const direct = useChannelHistory(channelId);
  const history = useColumnHistory(roomHistory, direct, partner.id);
  const draft = useServerDraft(channelId, () => { att.take(); onQuote(null); });
  // S125 (#36): text carried over from the home team picker lands in this column's draft.
  useCarriedDraft(channelId, draft);
  // S125 (#34): touch long-press on a line pops up its 「引用」 button.
  const longPress = useLongPressQuote(true);
  const pressTarget = longPress.point ? history.messages.find((m) => (!roomHistory || m.channelId === channel?.id) && m.id === longPress.point!.mid) ?? null : null;
  const pickPressQuote = () => {
    if (!pressTarget) return;
    longPress.dismiss();
    onQuote(quoteFromMessage(pressTarget));
  };
  // S384: quote just the selected words (archived private lines carry data-noquote).
  const pickSelection = ({ messageId, text }: TextPick) => {
    const m = history.messages.find((x) => x.id === messageId);
    if (m) onQuote(quoteFromMessage(m, text));
  };
  const att = useAttachmentDraft(attachments);
  const { dragging, dropProps } = useFileDrop(att.addFiles);
  const readyAttachments = att.items.filter((item) => !item.expired).length;
  const myName = useDisplayName();
  const privateActivity = useActivity(channelId);
  const liveActivity = [privateActivity, roomActivity].filter((a): a is DirectActivity => !!a)
    .sort((a, b) => Number(b.phase === 'running') - Number(a.phase === 'running') ||
      Number(b.queued > 0) - Number(a.queued > 0) || Number(a.phase === 'idle') - Number(b.phase === 'idle') || b.seq - a.seq)[0] ?? null;
  // S77: prioritizeRun answers replay the same DirectActivity that SSE pushes; the newer seq wins.
  const [activityAnswer, setActivityAnswer] = useState<DirectActivity | null>(null);
  const activity = liveActivity && activityAnswer && liveActivity.channelId === activityAnswer.channelId ? (liveActivity.seq >= activityAnswer.seq ? liveActivity : activityAnswer) : (liveActivity ?? activityAnswer);
  const body = useRef<HTMLDivElement>(null);
  const running = activity?.phase === 'running';
  const queued = activity?.queued ?? 0;
  const trailAt = activity && (activity.thinkingSeconds > 0 || activity.steps.length > 0) ? activity.messageId : null;
  const trailShown = trailAt !== null && history.messages.some((m) => m.id === trailAt);
  const why = failureReason(activity);
  // Runs recorded before S410 carry no code; this app still knows which ones it stopped.
  const stopCode = activity?.phase === 'interrupted' ? interruptReason(activity) : 'unknown';
  const stopReason = stopCode === 'unknown' && activity?.messageId && wasUserStopped(activity.messageId) ? 'user' : stopCode;
  // S160a (#16): an interrupted run that already wrote its part leaves that reply in the feed
  // with its own note; the old footer line only shows when nothing was written.
  const partialReply = interruptedReplyOf(activity, history.messages);
  // S160a (#16) same-session restore, and S182 (#27) the reopened-app notice, live in one hook.
  const resend = useInterruptedResend(activity, history.messages, draft, { direct: channelId, partner: partner.id });
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const putBackInterrupted = () => {
    if (!resend || !draft.restoreInterrupted(resend.text)) return;
    inputRef.current?.focus();
  };

  // S77: 「排队中 N」 opens the queue; S131 moved the list into the shared QueueBox (team room uses it too).
  const queue = activity?.queue ?? [];
  useEffect(() => {
    setActivityAnswer(null);
  }, [channelId]);

  // 电脑任务: one send through main's desktop-control path (main asks before each action). It is
  // one-off: on success the box goes back to normal; a refusal fails the send and is never resent
  // as a normal message.
  const control = useDesktopControl();
  const taskAllowed = canSendDesktopTask(partner.id, control);
  const [taskMode, setTaskMode] = useState(false);
  // The same text after a failed task can only go out as a task again (same request id).
  const [taskFailed, setTaskFailed] = useState<{ text: string; code: string } | null>(null);
  const retryTask = taskFailed !== null && taskFailed.text === draft.text.trim();
  const asTask = (taskMode || retryTask) && taskAllowed;
  const taskBlocked = retryTask && !taskAllowed;
  // 急停 stays from a desktop task's send until its run has started and ended.
  const [taskLive, setTaskLive] = useState(false);
  const taskRan = useRef(false);
  useEffect(() => {
    if (!taskLive) return;
    if (running) taskRan.current = true;
    else if (taskRan.current) {
      taskRan.current = false;
      setTaskLive(false);
    }
  }, [taskLive, running]);
  // S214 B2: the last completed desktop task's trace (kept only in main-process memory). Offered
  // after the task ends, and only when it has at least one successful step (lastTrace returns
  // null otherwise, so the entry never shows for an empty or failed-only trace).
  const [trace, setTrace] = useState<DesktopTrace | null>(null);
  const [traceOpen, setTraceOpen] = useState(false);
  const refreshTrace = useCallback(async () => {
    const bridge = desktopTaskBridge();
    if (!bridge?.lastTrace) {
      setTrace(null);
      return;
    }
    try {
      const res = await bridge.lastTrace(channelId);
      setTrace(res?.ok ? (res.data ?? null) : null);
    } catch {
      setTrace(null);
    }
  }, [channelId]);
  useEffect(() => {
    setTraceOpen(false);
    void refreshTrace();
  }, [refreshTrace]);
  useEffect(() => {
    if (!taskLive) void refreshTrace();
  }, [taskLive, refreshTrace]);
  // A task's per-action approvals are written to this private channel, not the team's, so the
  // column shows them itself (API partners only; other columns never get any).
  const directAsks = useCollaboration(desktopTaskPartner(partner.id) ? channelId : null).data?.approvals ?? [];
  const approvals = [...directAsks, ...(roomApprovals ?? []).filter(a => a.partnerId === partner.id)];
  const [halt, setHalt] = useState<'idle' | 'stopping' | 'failed'>('idle');
  const emergencyStop = async () => {
    const bridge = desktopTaskBridge();
    if (!bridge || halt === 'stopping') return;
    setHalt('stopping');
    let stopped = false;
    try {
      stopped = await bridge.stop();
    } catch {
      stopped = false;
    }
    setHalt(stopped ? 'idle' : 'failed');
    if (stopped) setTaskLive(false);
  };

  // Stop the running reply. Both states belong to one run: a late answer about an earlier run
  // never shows on (or blocks) the next one. A miss (409) usually means it finished first.
  const [stopping, setStopping] = useState<string | null>(null);
  const [stopFailed, setStopFailed] = useState<string | null>(null);
  const runId = running ? (activity?.runId ?? null) : null;
  const stop = async () => {
    const bridge = serviceBridge();
    if (!runId || !bridge?.interrupt || stopping === runId) return;
    setStopping(runId);
    setStopFailed((cur) => (cur === runId ? null : cur));
    try {
      const r = await bridge.interrupt(runId);
      if (!r.ok) setStopFailed(runId);
      // S182 (#27): the user stopped this run on purpose — never offer it for sending again.
      else rememberUserStopped([activity?.messageId]);
    } catch {
      setStopFailed(runId);
    } finally {
      setStopping((cur) => (cur === runId ? null : cur));
    }
  };

  // Opens at the newest line and follows new ones while you are at the bottom; loading older
  // lines keeps the one you were reading in place.
  const atBottom = useRef(true);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const lastAutoTop = useRef(0);
  const focusApi = useMessageFocus({
    focus: focus ?? null,
    channelId,
    history: direct,
    scrollRef: body,
    onFound: () => {
      atBottom.current = false;
    },
    onDone: onFocusDone,
  });
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    if (focusApi.searching()) {
      // Pulling in older pages to reach a search hit: leave the scroll position alone.
      anchor.current = null;
      return;
    }
    if (anchor.current) {
      el.scrollTop = el.scrollHeight - anchor.current.height + anchor.current.top;
      anchor.current = null;
    } else if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
    lastAutoTop.current = el.scrollTop;
  }, [history.messages, activity?.seq]);
  const onScroll = () => {
    const el = body.current;
    if (!el) return;
    if (Math.abs(el.scrollTop - lastAutoTop.current) > 1) focusApi.cancel(); // the reader moved the view
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };
  const loadOlder = () => {
    const el = body.current;
    if (el) anchor.current = { height: el.scrollHeight, top: el.scrollTop };
    void history.loadOlder().then(() => {
      if (anchor.current && body.current && body.current.scrollHeight === anchor.current.height) anchor.current = null;
    });
  };

  const dispatchBlocked = useDispatchBlocked();
  const needsCheck = draft.sendIssue === 'team.sendUnknown';
  // S485: in a team, a message for a busy partner can wait in the draft box, as in the chat view.
  const wait = !!roomHistory && !!channel && !asTask && !needsCheck && !draft.sendIssue && isActive(roomActivity);
  const hasDraft = !!draft.text.trim() || readyAttachments > 0;
  const send = async (hold = false) => {
    if (needsCheck) {
      if ((await draft.checkSend()).ok) {
        att.take();
        onQuote(null);
      }
      return;
    }
    if (dispatchBlocked) return;
    const text = draft.text.trim();
    // S96: expired tokens are not sent; those chips stay on screen marked 「已过期，重新选择」.
    const tokens = att.items.filter((item) => !item.expired).map((item) => item.token);
    // Attachments alone can be a message; a desktop task still needs its text.
    const attachOnly = !asTask && tokens.length > 0;
    if ((!text && !attachOnly) || draft.sending || draft.conflict !== null || taskBlocked) return;
    if (asTask) {
      const bridge = desktopTaskBridge();
      if (!bridge) return;
      const res = await draft.send(text, (requestId, composed, rev) => bridge.send(channelId, requestId, composed, rev));
      setTaskFailed(res.ok ? null : { text, code: res.code });
      if (res.ok) {
        setTaskMode(false);
        setHalt('idle');
        taskRan.current = false;
        setTaskLive(true);
      }
      return;
    }
    if (hold && channel) {
      holdDraft(channel.id, {
        text, to: [partner.id], names: [],
        quote: quote ? { id: quote.id, authorName: quote.authorName, text: quote.text, ...(quote.excerpt ? { excerpt: quote.excerpt } : {}) } : null,
        files: att.items.filter((item) => !item.expired).map(({ token, name, ext, size, kind }) => ({ token, name, ext, size, kind })),
      });
      draft.setText('');
      att.take();
      onQuote(null);
      return;
    }
    const res = await draft.send(text, (requestId, composed, rev) =>
      roomHistory
        ? roomHistory.send(composed, null, requestId, [partner.id], quote?.id ?? null, tokens.length ? tokens : null, ...(quote?.excerpt ? [quote.excerpt] : []))
        : direct.send(composed, rev, requestId, undefined, quote?.id ?? null, tokens.length ? tokens : null, ...(quote?.excerpt ? [quote.excerpt] : [])),
      { channelId: roomHistory && channel ? channel.id : channelId, recipients: roomHistory ? [partner.id] : undefined, quote, tokens },
    );
    // A successful send consumes the quote and the attachments; a failure keeps both for the retry.
    if (res.ok) {
      att.take();
      onQuote(null);
    } else {
      // S96: main refuses an expired token with UPLOAD_FAILED — flip those chips to 「已过期，重新选择」.
      att.handleSendFailure(res.code);
    }
  };

  return (
    <section className={`pv-col${maximized ? ' max' : ''}`} aria-label={shownName}>
      <ColumnHead partner={partner} teamId={teamId} status={running ? 'working' : partner.status === 'offline' ? 'offline' : 'idle'} waiting={waiting} maximized={maximized} onToggleMax={onToggleMax} name={shownName} />

      <SelectionQuote root={body} onPick={pickSelection} />
      <div className="pv-body" ref={body} data-channel={channelId} role="log" aria-busy={history.loading} onScroll={onScroll} {...longPress.handlers}>
        {direct.error && <div role="alert" className="composer-error">{t('search.readError')}
          <button type="button" className="btn sm" onClick={direct.retry}>{t('team.sync.retry')}</button></div>}
        {roomHistory?.error && <div role="alert" className="composer-error">{t('team.tab.feed')} · {t('team.sync.failed')}
          <button type="button" className="btn sm" onClick={roomHistory.retry}>{t('team.sync.retry')}</button></div>}
        {history.hasOlder ? (
          <button type="button" className="btn sm ghost pv-older" disabled={history.loading} aria-busy={history.loading} onClick={loadOlder}>
            {t('parallel.older')}
          </button>
        ) : null}
        {history.messages.length === 0 && !history.loading ? <div className="pv-empty">{t('parallel.empty', { name: shownName })}</div> : null}
        {history.messages.map((m) => {
          const archived = !!roomHistory && m.channelId === channelId;
          const mine = isOwnAuthor(m.authorId);
          const author = mine || m.imported ? null : people.find((p) => p.id === m.authorId);
          // Same as the chat view: blocks from the team room become hints, a private thread stays as typed.
          const parts = answerParts(m, !mine && channel?.kind === 'team' && m.channelId === channel.id && !!channel.teamId);
          return (
            <div key={m.id} data-mid={m.id} data-noquote={archived || undefined} data-seq={m.channelId === channelId ? m.channelSeq : undefined} className={`msg-row${m.channelId === channelId && focusApi.mark === m.channelSeq ? ' msg-focus' : ''}`}>
              <div className={`pv-line${mine ? ' mine' : ''}`}>
                {/* S86: the quote button sits inside the message card's top-right inner corner. */}
                {!archived && <button type="button" className="btn ghost sm msg-act quote-act" title={t('quote.action')} onClick={() => onQuote(quoteFromMessage(m))}>
                  {t('quote.action')}
                </button>}
                <div className="pv-who">
                  <span className="pv-name" style={author ? { color: author.color } : undefined}>
                    {archived ? m.authorName : mine ? myName : (author ? teamDisplayName(channel, author) : m.authorName || t('team.unknownAuthor'))}
                  </span>
                  <span className="pv-time num">{hm(m.createdAt)}</span>
                  {archived && <small>{t('search.archive')}</small>}
                </div>
                {m.replyTo ? <QuotedMessage quote={m.replyTo} onJump={() => focusMessage(m.channelId, m.replyTo!.channelSeq)} /> : null}
                {m.interrupted ? <div className="interrupted-note">{t('parallel.interruptedNote')}</div> : null}
                {parts.body.trim() ? <Markdown className="pv-text" text={parts.body} /> : null}
                {m.attachments && m.attachments.length > 0 ? (
                  <AttachmentChips className="msg-attachments" items={m.attachments.map(attachmentToRef)} />
                ) : null}
                {channel && parts.questions > 0 ? (
                  <button type="button" className="btn ghost sm msg-qhint" onClick={() => openTeam(channel.id, { view: 'chat', teamId: channel.teamId, tab: 'asks' })}>
                    {parts.questions === 1 ? t('team.question.hint') : t('team.question.hintN', { n: parts.questions })}
                  </button>
                ) : null}
                {channel && parts.submissions > 0 ? (
                  <button type="button" className="btn ghost sm msg-qhint" onClick={() => openTeam(channel.id, { view: 'chat', teamId: channel.teamId, tab: 'files' })}>
                    {t('team.submission.hint')}
                  </button>
                ) : null}
                {channel?.teamId && parts.proposals.length > 0 ? (
                  <MemoryProposalCards messageId={m.id} proposals={parts.proposals} teamId={channel.teamId} />
                ) : null}
              </div>
              {m.id === trailAt && activity ? <ActivityTrail activity={activity} replyId={`pv-${channelId}-${m.id}`} /> : null}
            </div>
          );
        })}
        {activity && trailAt !== null && !trailShown && !history.hasOlder ? (
          <ActivityTrail activity={activity} replyId={`pv-${channelId}-tail`} />
        ) : null}
      </div>

      {longPress.point && pressTarget ? (
        <QuotePop
          x={longPress.point.x}
          y={longPress.point.y}
          label={t('quote.action')}
          onPick={pickPressQuote}
          onDismiss={longPress.dismiss}
        />
      ) : null}

      <footer className={`pv-foot${dragging ? ' att-drop-over' : ''}`} {...dropProps}>
        {running || queued > 0 || activity?.phase === 'failed' || activity?.phase === 'interrupted' ? (
          <div className="pv-status">
            {running ? <span className="pv-spinner" aria-hidden="true" /> : null}
            {running ? t('parallel.working') : null}
            {queued > 0 ? (
              <QueueBox
                queue={queue}
                messages={history.messages}
                idPrefix={`pv-queue-${channelId}`}
                resetKey={channelId}
                label={t('parallel.queued', { count: queued })}
                onPrioritized={setActivityAnswer}
              />
            ) : null}
            {activity?.phase === 'failed' && !why ? <span className="composer-error">{t('parallel.failed')}</span> : null}
            {activity?.phase === 'interrupted' ? (
              partialReply ? (
                <span className="interrupted-badge">{t('parallel.interruptedBadge')} · {t(`interrupted.why.${stopReason}`)}</span>
              ) : (
                <span className="pv-interrupted-note">{t('parallel.interrupted')} · {t(`interrupted.why.${stopReason}`)}</span>
              )
            ) : null}
            {stopFailed !== null && stopFailed === activity?.runId ? <span className="composer-error" role="alert">{t('parallel.stopFailed')}</span> : null}
            {runId ? (
              <button type="button" className="btn sm danger-soft pv-stop" disabled={stopping === runId} onClick={() => void stop()}>
                {t('parallel.stop')}
              </button>
            ) : null}
          </div>
        ) : null}
        {why ? <FailureHint reason={why} /> : null}
        {approvals.length > 0 ? (
          <div className="pv-asks">
            {approvals.map((a) => (
              <ApprovalCard key={a.id} a={a} partners={people} channel={channel} />
            ))}
          </div>
        ) : null}
        {taskLive ? (
          <div className="pv-status pv-halt-row">
            <span>{t('parallel.taskLive', { name: shownName })}</span>
            {halt === 'failed' ? <span className="composer-error" role="alert">{t('parallel.haltFailed')}</span> : null}
            <button type="button" className="btn sm danger pv-stop" disabled={halt === 'stopping'} onClick={() => void emergencyStop()}>
              {t('parallel.halt')}
            </button>
          </div>
        ) : null}
        {trace && !taskLive ? (
          <div className="pv-status pv-trace-offer">
            <button type="button" className="btn sm" onClick={() => setTraceOpen(true)}>
              {t('parallel.traceOffer')}
            </button>
          </div>
        ) : null}
        {att.error ? (
          <div className="composer-error pv-task-error" role="alert">
            {t(attachmentErrorKey(att.error))}
          </div>
        ) : null}
        {!retryTask && draft.sendIssue && !att.error ? (
          <div className="composer-error pv-task-error" role="alert">{t(draft.sendIssue)}</div>
        ) : null}
        {retryTask && draft.sendFailed ? (
          <div className="composer-error pv-task-error" role="alert">
            {t(TASK_ERRORS[taskFailed.code] ?? 'parallel.taskFailed')}
          </div>
        ) : null}
        {draft.conflict !== null ? (
          <div className="draft-conflict" role="alert">
            <span>{t('team.draftConflict')}</span>
            <span className="draft-conflict-theirs">{draft.conflict || t('team.draftConflictEmpty')}</span>
            <span className="draft-conflict-actions">
              <button type="button" className="btn sm" onClick={() => void draft.resolveConflict('theirs')}>
                {t('team.useTheirs')}
              </button>
              <button type="button" className="btn sm primary" onClick={() => void draft.resolveConflict('mine')}>
                {t('team.keepMine')}
              </button>
            </span>
          </div>
        ) : null}
        {roomHistory && channel ? <DraftBox channelId={channel.id} only={partner.id} everyone={channel.members?.length ?? people.length} nameOf={(id) => { const p = people.find((x) => x.id === id); return p ? teamDisplayName(channel, p) : id; }} /> : null}
        {quote ? <QuoteBar quote={quote} onCancel={() => onQuote(null)} /> : null}
        <AttachmentUnsentNotice items={att.unsent} onReselect={att.pick} onDismiss={att.dismissUnsent} />
        <AttachmentChips items={att.items} onRemove={att.remove} onRepick={(token) => void att.repick(token)} />
        <AttachmentPromptActions
          items={att.items}
          disabled={draft.sending || needsCheck || draft.conflict !== null || asTask}
          onPrompt={(prompt) => draft.setText(appendPromptToDraft(draft.text, prompt))}
        />
        <InterruptedNotice
          key={channelId}
          activities={[activity]}
          messages={history.messages}
          column={{ direct: channelId, partner: partner.id }}
          hidden={draft.sending || draft.conflict !== null || draft.text.trim() !== ''}
          nameOf={() => shownName}
          send={(text, requestId, to, reply) => history.send(text, null, requestId, roomHistory ? to : null,
            !roomHistory || history.messages.some((m) => m.id === reply && m.channelId === channel?.id) ? reply : null)}
          resend={resend}
          onPutBack={putBackInterrupted}
        />
        <div className="pv-input" data-wait={wait && hasDraft ? '' : undefined}>
          <textarea
            ref={inputRef}
            className="composer-textarea"
            rows={2}
            value={draft.text}
            readOnly={draft.sending || needsCheck}
            placeholder={t(asTask ? 'parallel.taskPlaceholder' : 'parallel.placeholder', { name: shownName })}
            aria-label={t(asTask ? 'parallel.taskPlaceholder' : 'parallel.placeholder', { name: shownName })}
            onChange={(e) => draft.setText(e.target.value)}
            onKeyDown={(e) => {
              handleSendKey(e, sendKey, () => void send(wait));
            }}
          />
          {taskAllowed ? (
            <button
              type="button"
              className={`btn sm pv-task${asTask ? ' on' : ''}`}
              aria-pressed={asTask}
              title={t('parallel.taskHint', { name: shownName })}
              disabled={draft.sending || needsCheck || retryTask}
              onClick={() => setTaskMode(!taskMode)}
            >
              {retryTask ? (
                // Locked on (not off): this text can only go out as a task again.
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <rect x="5" y="11" width="14" height="10" rx="2" />
                  <path d="M8 11V8a4 4 0 0 1 8 0v3" />
                </svg>
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="12" rx="2" />
                  <path d="M8 20h8M12 16v4" />
                </svg>
              )}
              {t('parallel.task')}
            </button>
          ) : null}
          <AttachButton onPick={att.pick} disabled={draft.sending || needsCheck || draft.conflict !== null || asTask} />
          {wait && hasDraft ? (
            <button type="button" className="btn ghost sm" onClick={() => void send()} disabled={draft.sending || dispatchBlocked || draft.conflict !== null}>{t('box.sendNow')}</button>
          ) : null}
          <button
            type="button"
            className="btn sm primary"
            onClick={() => void send(wait)}
            disabled={draft.sending || (!needsCheck && (dispatchBlocked || (!draft.text.trim() && !(readyAttachments > 0 && !asTask)) || draft.conflict !== null || taskBlocked))}
          >
            {needsCheck ? t('team.checkSend') : draft.sendFailed ? t('team.retry') : wait && hasDraft ? t('box.hold') : t('parallel.send')}
          </button>
        </div>
        <div className="pv-under">
          {channel && <PermissionMenu team={channel} partners={people} only={partner.id} />}
          <div className="pv-hint">{t(sendKeyHintKey(sendKey))}</div>
        </div>
      </footer>
      {trace && traceOpen ? (
        <DesktopTraceDialog
          channelId={channelId}
          trace={trace}
          onClose={() => setTraceOpen(false)}
          onDiscarded={() => {
            setTraceOpen(false);
            setTrace(null);
          }}
        />
      ) : null}
    </section>
  );
}

/**
 * Parallel view: one column per partner showing that partner's own work in this team
 * (thinking, steps, replies) with its own input. Phones show one column with partner tabs.
 */
export function ParallelView({
  teamId,
  channel = null,
  partnerIds,
  roomHistory,
  roomApprovals,
  directs = [],
  streams = SAMPLE_STREAMS,
  focus = null,
  onFocusDone,
}: {
  teamId: string;
  /** S84: the team channel (for member nicknames); pass null outside a team (gallery). */
  channel?: Channel | null;
  partnerIds?: string[];
  directs?: Channel[];
  roomHistory?: ChannelHistory;
  roomApprovals?: PendingApproval[];
  streams?: PartnerStream[];
  /** Ctrl+K search hit in one partner's own thread: scroll to it in that partner's column. */
  focus?: MessageFocus | null;
  onFocusDone?: (focus: MessageFocus) => void;
}) {
  const { t } = useI18n();
  const all = usePartners(useAllPartners(), teamId);
  const activities = useTeamActivities(channel?.id ?? null);
  const partners = partnerIds ? all.filter((p) => partnerIds.includes(p.id)) : all;
  // S136 (#48): columns show「等你确认·N」for partners with items waiting on the user in this team.
  const waiting = useWaitingByPartner(channel ? [channel.id] : []);
  const [maxed, setMaxed] = useState<string | null>(null);
  const [phoneTab, setPhoneTab] = useState(partners[0]?.id ?? '');
  // S387: as many columns as fit; the rest wait as chips above, with what they are waiting on.
  const root = useRef<HTMLDivElement>(null);
  const fit = useColumnCount(root);
  const [opened, setOpened] = useState<string[]>([]);
  const openIds = fillColumns(partners.map((p) => p.id), opened, fit);
  const shown = maxed ? partners.filter((p) => p.id === maxed) : openIds.map((id) => partners.find((p) => p.id === id)!);
  const tucked = maxed ? [] : partners.filter((p) => !openIds.includes(p.id));
  const isBusy = (id: string) => activities.some((a) => a.partnerId === id && a.phase === 'running');
  const bringIn = (id: string) => setOpened(swapIn(openIds, id, (other) => isBusy(other) || (waiting[other] ?? 0) > 0));
  // S390: freeze the room cursor when a column goes out of view. The channel
  // snapshot covers a first page still in flight. Backfill and clock skew never move it.
  const hiddenKey = partners.filter(p => !shown.includes(p)).map(p => p.id).join();
  const latest = Math.max(channel?.channelSeq ?? 0, roomHistory?.messages.at(-1)?.channelSeq ?? 0);
  const [since, setSince] = useState<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const ids = hiddenKey ? hiddenKey.split(',') : [];
    setSince(prev => ids.length === prev.size && ids.every(id => prev.has(id))
      ? prev
      : new Map(ids.map(id => [id, prev.get(id) ?? latest])));
  }, [hiddenKey, latest]);
  const fresh = (id: string) => {
    const seen = since.get(id);
    if (seen === undefined) return 0;
    return roomHistory?.messages.filter(m => m.authorId === id && m.channelSeq > seen).length ?? 0;
  };
  // A search hit in a tucked-away partner's own thread opens that column.
  const focusPartner = focus ? directs.find((d) => d.id === focus.channelId && d.teamId === teamId)?.partnerId : undefined;
  useEffect(() => {
    if (focusPartner && !openIds.includes(focusPartner) && partners.some((p) => p.id === focusPartner)) bringIn(focusPartner);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusPartner, fit]);
  // One quote per column, kept here so maximizing or switching columns does not drop it.
  const [quotes, setQuotes] = useState<Record<string, MessageQuote | null>>({});

  return (
    <div className="pv" ref={root}>
      {tucked.length > 0 ? (
        <div className="pv-more" role="group" aria-label={t('parallel.others')}>
          {tucked.map((p) => {
            const asks = waiting[p.id] ?? 0;
            const news = fresh(p.id);
            const note = asks > 0 ? statusText(partnerStatusView(p.status, asks), t) : news > 0 ? t('parallel.newCount', { count: news }) : isBusy(p.id) ? t('parallel.working') : '';
            return (
              <button key={p.id} type="button" className="target-chip" onClick={() => bringIn(p.id)}>
                <PartnerBadge partner={p} /> {teamDisplayName(channel, p)}
                {note ? <span className={`pv-more-note${asks > 0 ? ' waiting' : ''}`}>{note}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="pv-tabs" role="tablist">
        {partners.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={phoneTab === p.id}
            className={`target-chip${phoneTab === p.id ? ' active' : ''}`}
            onClick={() => setPhoneTab(p.id)}
          >
            <PartnerBadge partner={p} /> {teamDisplayName(channel, p)}
          </button>
        ))}
      </div>
      <div className="pv-grid" style={{ ['--pv-cols' as string]: shown.length }}>
        {shown.map((p) => (
          <div key={p.id} className={`pv-slot${phoneTab === p.id ? ' phone-current' : ''}`}>
            {(() => {
              const direct = directs.find((d) => d.teamId === teamId && d.partnerId === p.id);
              const toggle = () => setMaxed(maxed === p.id ? null : p.id);
              return direct ? (
                <LiveColumn
                  partner={p}
                  channel={channel}
                  people={all}
                  channelId={direct.id}
                  roomHistory={roomHistory}
                  roomApprovals={roomApprovals}
                  roomActivity={activities.find(a => a.partnerId === p.id && a.channelId === channel?.id)}
                  teamId={teamId}
                  maximized={maxed === p.id}
                  onToggleMax={toggle}
                  focus={focus && focus.channelId === direct.id ? focus : null}
                  onFocusDone={onFocusDone}
                  quote={quotes[p.id] ?? null}
                  onQuote={(q) => setQuotes((prev) => ({ ...prev, [p.id]: q }))}
                  attachments={attachmentDraftFor(channelAttachmentScope(direct.id))}
                  waiting={waiting[p.id] ?? 0}
                />
              ) : (
                <SampleColumn
                  partner={p}
                  channel={channel}
                  stream={streams.find((s) => s.partnerId === p.id) ?? { partnerId: p.id, items: [], queued: 0 }}
                  teamId={teamId}
                  maximized={maxed === p.id}
                  onToggleMax={toggle}
                  waiting={waiting[p.id] ?? 0}
                />
              );
            })()}
          </div>
        ))}
      </div>
    </div>
  );
}
