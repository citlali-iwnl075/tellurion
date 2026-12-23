import { partnerHealthBridge } from '@/lib/partnerHealth';
import { PermissionMenu } from '@/components/PermissionMenu';
import { CommandAccess } from '@/components/CommandAccess';
import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { TopBarTeamSlot } from '@/lib/topbarSlot';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { Partner } from '@/mock/data';
import { useAllPartners } from '@/lib/customPartners';
import { usePartners } from '@/lib/partnerSettings';
import { useRoomTimeline } from '@/lib/teamTimeline';
import { useChannelGoal, useChannelHistory, useTeamActivities } from '@/lib/service';
import { useServerDraft } from '@/lib/drafts';
import { newestInterrupted, useInterruptedResend } from '@/lib/interruptedResend';
import { appendSpoken } from '@/lib/stt';
import { handleSendKey, sendKeyHintKey, useSendKey } from '@/lib/sendKey';
import { VoiceButton } from '@/components/VoiceButton';
import { TranscribeFileButton } from '@/components/TranscribeFileButton';
import { PartnerChipBar } from '@/components/PartnerCard';
import { TeamList, teamTags, useTeamList } from '@/components/TeamList';
import { TeamQuotaBoard } from '@/components/TeamQuota';
import { AwaySummaryCard } from '@/components/AwaySummaryCard';
import { PartnerBadge } from '@/components/Partner';
import { ChatFeed, type SummaryReadState } from './team/ChatFeed';
import { SendToMenu } from './team/SendToMenu';
import { applyMention, mentionQueryAt, planSend, prefixMentions, mentionProblemLine, type MentionMember, type MentionQuery } from '@/lib/mentions';
import { quotaReminderFor } from '@/lib/quotaReminder';
import { ProgressPanel } from './team/ProgressPanel';
import { TaskLanes } from './team/TaskLanes';
import { TeamLiveStatus } from './team/TeamLiveStatus';
import { GoalPanel } from './team/GoalPanel';
import { demoGoal, goalFromView, type GoalItem } from './team/goalModel';
import { MAX_RECIPIENTS } from '../../../shared/recipientLimit';

// S222 G0: the goal panel is a picture only until the service has goals (?goalDemo=1, no host).
const GOAL_DEMO = typeof location !== 'undefined' && new URLSearchParams(location.search).get('goalDemo') === '1';
import { StopTeamButton } from './team/StopTeamButton';
import { SummaryStart } from './team/SummaryStart';
import { DRAWER_TABS, TeamDrawerBody, type DrawerTab } from './team/TeamDrawer';
import { ParallelView, TeamViewToggle, useTeamView } from './team/ParallelView';
import { CURRENT_TEAM_KEY, newestTeam, onTeamScreenOpen, readTeamDrawerCollapsed, rememberTeamDrawerCollapsed, teamDisplayName, teamMembers, useLatestMessagesState, useTeams, type MessageFocus } from '@/lib/teams';
import { NewTeamDialog } from '@/components/NewTeamDialog';
import { refreshCollaboration, useCollaboration } from '@/lib/collaboration';
import { collisionGroupKey, loadSeenCollisions, rememberSeenCollisions } from '@/lib/collisionSeen';
import { serviceBridge } from '@/lib/service';
import { useAwaySummary } from '@/lib/awaySummary';
import { newRequestId, summaryAskCount, summaryLaneContext } from '@/lib/summary';
import { QuoteBar } from '@/components/QuoteBar';
import { DraftBox } from '@/components/DraftBox';
import { holdDraft, isActive } from '@/lib/draftBox';
import { AttachButton, useFileDrop } from '@/components/AttachButton';
import { AttachmentChips } from '@/components/AttachmentChips';
import { AttachmentPromptActions } from '@/components/AttachmentPromptActions';
import { AttachmentUnsentNotice } from '@/components/AttachmentUnsentNotice';
import { InterruptedNotice } from '@/components/InterruptedNotice';
import { appendPromptToDraft } from '@/lib/composerPrefill';
import { useCarriedDraft } from '@/lib/useCarriedDraft';
import { attachmentErrorKey, useAttachmentDraft } from '@/lib/attachments';
import { attachmentDraftFor, channelAttachmentScope } from '@/lib/attachmentScopes';
import { LegacyFolderNotice } from '@/components/LegacyFolderNotice';
import type { Channel, MessageQuote } from '../../../../../protocol/index';

interface ReplyRequest {
  channelId: string;
  partner: Partner;
}

function Composer({ channelId, channel, partners, history, replyTo, onReplyUsed, quote, onQuoteCancel, onQuoteSent, summaryStart, targets, onTargets }: { channelId: string; channel?: Channel | null; partners: Partner[]; history: ReturnType<typeof useChannelHistory>; replyTo: Partner | null; onReplyUsed: () => void; quote: MessageQuote | null; onQuoteCancel: () => void; onQuoteSent: () => void; summaryStart?: ReactNode; targets: string[]; onTargets: (update: string[] | ((cur: string[]) => string[])) => void }) {
  const { t } = useI18n();
  const draft = useServerDraft(channelId, () => { att.take(); onQuoteSent(); });
  // S125 (#36): text carried over from the home team picker is appended below this team's draft.
  useCarriedDraft(channelId, draft);
  // S117: targets live in TeamScreen (keyed by channel, memory only) so switching parallel <-> chat
  // keeps「发给」; empty = everyone. Picking partners prefixes @names (the service routes by recipientIds).
  const [sendKey] = useSendKey();
  const box = useRef<HTMLTextAreaElement>(null);
  // S182 (#27): 重开时检查未送达讯息——看每位伙伴的 activity，挑最新一条被中断的。
  const teamActivities = useTeamActivities(channelId);
  const interruptedRun = useMemo(() => newestInterrupted(teamActivities), [teamActivities]);
  const resend = useInterruptedResend(interruptedRun, history.messages, draft);
  const putBackInterrupted = () => {
    if (!resend || !draft.restoreInterrupted(resend.text)) return;
    box.current?.focus();
  };
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionMatches = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return partners
      .filter((p) => {
        if (!q) return true;
        const shown = teamDisplayName(channel, p).toLowerCase();
        const plain = `${p.nickname} ${p.product}`.toLowerCase();
        return shown.includes(q) || plain.includes(q);
      })
      .slice(0, 6);
  }, [mention, partners, channel]);
  const activeMention = Math.min(mentionIndex, Math.max(0, mentionMatches.length - 1));
  // S96: shared per-channel list (scope ch-<channelId>, same key as the text draft mirror), so
  // switching screens / views / teams keeps the chips and their tokens.
  const att = useAttachmentDraft(attachmentDraftFor(channelAttachmentScope(channelId)));
  const { dragging, dropProps } = useFileDrop(att.addFiles);
  const readyAttachments = att.items.filter((item) => !item.expired).length;
  // S142 (#4): leading "@name" / "＠name" in the draft resolves to recipients. An unknown name, a
  // name several partners share, or one that disagrees with「发给」blocks the send and keeps the draft.
  const mentionMembers = useMemo<MentionMember[]>(
    () => partners.map((p) => ({ id: p.id, name: teamDisplayName(channel, p) })),
    [partners, channel],
  );
  const pickedIds = useMemo(
    () => partners.filter((p) => targets.includes(p.id)).map((p) => p.id),
    [partners, targets],
  );
  const targetsChanged = targets.length !== pickedIds.length;
  const sendPlan = useMemo(
    () => planSend(draft.text, pickedIds, mentionMembers, readyAttachments > 0),
    [draft.text, pickedIds, mentionMembers, readyAttachments],
  );
  const mentionBlock = sendPlan.blocked === 'unknown' || sendPlan.blocked === 'ambiguous' || sendPlan.blocked === 'conflict' ? sendPlan.blocked : null;
  // S256: first-round recipients cap 12 — team member totals are a separate limit and stay as they are.
  const recipientCount = sendPlan.to === 'all' ? partners.length : sendPlan.to.length;
  const overRecipients = recipientCount > MAX_RECIPIENTS;
  // S142b: with no manual「发给」picks, the「发给」trigger text follows the resolved leading @names;
  // while a mention holds the send back (unknown / ambiguous / conflict) it stays as it was.
  const labelTargets = targets.length === 0 && mentionBlock === null && sendPlan.to !== 'all' ? sendPlan.to : targets;
  // While the @ picker is open the user is mid-pick ("@" or "@小" on the way to a name), so stay quiet
  // and let the list speak; the notice appears as soon as the picker closes and the @ is still unclear.
  const mentionProblem = mention ? null : mentionProblemLine(mentionBlock, sendPlan.token);
  // S143 (F2): soft quota reminder for whoever this draft is going to (picked pills, typed @names or everyone).
  // Only a reminder — it never blocks the send, and missing or stale numbers stay silent.
  const hasDraft = draft.text.trim().length > 0 || readyAttachments > 0;
  const quotaReminder = useMemo(() => {
    // Nothing written yet → nothing to warn about (the empty composer stays quiet).
    if (!hasDraft) return null;
    const recipients = sendPlan.to === 'all' ? partners : partners.filter((p) => sendPlan.to !== 'all' && sendPlan.to.includes(p.id));
    return quotaReminderFor(
      recipients.map((p) => ({ id: p.id, name: teamDisplayName(channel, p), quota: p.quota })),
    );
  }, [hasDraft, sendPlan.to, partners, channel]);
  const quotaWindow = quotaReminder
    ? quotaReminder.kind === 'h5'
      ? t('home.windowHours', { hours: 5 })
      : t('home.windowWeek')
    : '';
  const quotaLine = quotaReminder
    ? t('team.quotaRemind', { name: quotaReminder.name, window: quotaWindow, percent: quotaReminder.usedPercent })
    : null;

  // "回复" in this team's drawer: pick that partner once, then forget the request.
  useEffect(() => {
    if (!replyTo) return;
    onTargets([replyTo.id]);
    box.current?.focus();
    onReplyUsed();
  }, [replyTo, onReplyUsed, onTargets]);

  const pickMention = (p: Partner) => {
    if (!mention) return;
    const next = applyMention(draft.text, mention, teamDisplayName(channel, p));
    draft.setText(next.text);
    onTargets((cur) => (cur.includes(p.id) ? cur : [...cur, p.id]));
    setMention(null);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const el = box.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };

  const dispatchBlocked = useDispatchBlocked();
  const needsCheck = draft.sendIssue === 'team.sendUnknown';
  // S482 (#15): someone this is for is busy, so sending puts it in the draft box; "send now" still interrupts.
  const wait = !needsCheck && !draft.sendIssue && mentionBlock === null && teamActivities.some((a) =>
    isActive(a) && (sendPlan.to === 'all' ? partners.some((p) => p.id === a.partnerId) : sendPlan.to.includes(a.partnerId)));
  const send = async (hold = false) => {
    if (needsCheck) {
      if ((await draft.checkSend()).ok) {
        att.take();
        onQuoteSent();
      }
      return;
    }
    if (dispatchBlocked || !partners.length || targetsChanged) return;
    // Expired tokens cannot be sent; those chips stay on screen marked 「已过期，重新选择」.
    const tokens = att.items.filter((item) => !item.expired).map((item) => item.token);
    if (draft.sending || draft.conflict !== null) return;
    // S142 (#4): nothing written, an unclear @, or @ disagreeing with「发给」holds the send back;
    // the draft, the picked partners and the chips all stay as they are.
    if (sendPlan.blocked !== null || overRecipients) return;
    // S84: the @ prefix uses the team's nickname for a partner when one is set.
    // S117: names already typed via the @ picker aren't prefixed twice; stale ids no longer narrow the send.
    // S142: typed leading @names became `sendPlan.to` and were cut out of the body; picked partners win when both agree.
    const recipientIds = sendPlan.to === 'all' ? partners.map((p) => p.id) : sendPlan.to;
    const recipientPartners = partners.filter((p) => sendPlan.to !== 'all' && sendPlan.to.includes(p.id));
    const names = recipientPartners.map((p) => `@${teamDisplayName(channel, p)}`);
    const text = prefixMentions(sendPlan.body, names);
    setMention(null);
    if (hold) {
      holdDraft(channelId, {
        text: sendPlan.body, to: recipientIds, names,
        quote: quote ? { id: quote.id, authorName: quote.authorName, text: quote.text, ...(quote.excerpt ? { excerpt: quote.excerpt } : {}) } : null,
        files: att.items.filter((item) => !item.expired).map(({ token, name, ext, size, kind }) => ({ token, name, ext, size, kind })),
      });
      draft.setText('');
      att.take();
      onQuoteSent();
      return;
    }
    // Queued with this channel's draft saves; the box is read-only until the service answers.
    // Everyone = every member, listed explicitly (the service only archives a send without recipients).
    const res = await draft.send(text, (requestId, composed, draftRevision) =>
      history.send(composed, draftRevision, requestId, recipientIds, quote?.id ?? null, tokens.length ? tokens : null, ...(quote?.excerpt ? [quote.excerpt] : [])),
      { channelId, recipients: recipientIds, quote, tokens },
    );
    // A successful send (a new one or a retry) consumes the quote and the attachments; a failure keeps both for the retry.
    if (res.ok) {
      att.take();
      onQuoteSent();
    } else {
      // S96: main refuses an expired token with UPLOAD_FAILED — flip those chips to 「已过期，重新选择」.
      att.handleSendFailure(res.code);
    }
  };

  return (
    <div className={`team-composer${dragging ? ' att-drop-over' : ''}`} {...dropProps}>
      <DraftBox channelId={channelId} everyone={partners.length} nameOf={(id) => { const p = partners.find((x) => x.id === id); return p ? teamDisplayName(channel, p) : id; }} />
      <div className="composer-inner">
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
        {quote ? <QuoteBar quote={quote} onCancel={onQuoteCancel} /> : null}
        <AttachmentUnsentNotice items={att.unsent} onReselect={att.pick} onDismiss={att.dismissUnsent} />
        <AttachmentChips items={att.items} onRemove={att.remove} onRepick={(token) => void att.repick(token)} />
        <AttachmentPromptActions
          items={att.items}
          disabled={draft.sending || needsCheck || draft.conflict !== null}
          onPrompt={(prompt) => draft.setText(appendPromptToDraft(draft.text, prompt))}
        />
        <InterruptedNotice
          key={channelId}
          activities={teamActivities}
          messages={history.messages}
          hidden={draft.sending || draft.conflict !== null || draft.text.trim() !== ''}
          nameOf={(id) => { const p = partners.find((x) => x.id === id); return p ? teamDisplayName(channel, p) : id; }}
          send={(text, requestId, to, reply) => history.send(text, null, requestId, to, reply)}
          resend={resend}
          onPutBack={putBackInterrupted}
        />
        <textarea
          ref={box}
          readOnly={draft.sending || needsCheck}
          className="composer-textarea team-textarea"
          rows={2}
          value={draft.text}
          placeholder={t('team.placeholder')}
          aria-label={t('team.placeholder')}
          onChange={(e) => {
            draft.setText(e.target.value);
            const q = mentionQueryAt(e.target.value, e.target.selectionStart ?? e.target.value.length);
            setMention(q);
            setMentionIndex(0);
          }}
          onKeyDown={(e) => {
            if (mention && mentionMatches.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % mentionMatches.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pickMention(mentionMatches[activeMention]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                setMention(null);
                return;
              }
            }
            handleSendKey(e, sendKey, () => void send(wait));
          }}
        />
        {mention && mentionMatches.length > 0 ? (
          <div className="mention-menu" role="listbox" aria-label={t('team.mentionPick')}>
            {mentionMatches.map((p, i) => (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={i === activeMention}
                className={`mention-item${i === activeMention ? ' active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pickMention(p)}
              >
                <span className="mention-avatar">
                  <PartnerBadge partner={p} />
                </span>
                <span className="mention-name">{teamDisplayName(channel, p)}</span>
                {targets.includes(p.id) ? (
                  <svg className="mention-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        <div className="spot-bar">
          <span className={`composer-hint${draft.sendFailed || att.error || mentionProblem || overRecipients || quotaLine ? '' : ' keys-hint'}`}>
            {needsCheck ? (
              <span className="composer-error" role="alert">{t('team.sendUnknown')}</span>
            ) : !partners.length ? (
              <span role="status">{t('partnerAccess.emptyTeam')}</span>
            ) : targetsChanged ? (
              <span className="composer-error" role="alert">{t('partnerAccess.changed')}</span>
            ) : att.error ? (
              <span className="composer-error" role="alert">
                {t(attachmentErrorKey(att.error))}
              </span>
            ) : mentionProblem ? (
              <span className="composer-error" role="alert">
                {t(mentionProblem.key, mentionProblem.name === undefined ? undefined : { name: mentionProblem.name })}
              </span>
            ) : overRecipients ? (
              <span className="composer-error" role="alert">
                {t('recipient.limit')}
              </span>
            ) : draft.sendIssue ? (
              <span className="composer-error" role="alert">{t(draft.sendIssue)}</span>
            ) : quotaLine ? (
              <span className="composer-quota">{quotaLine}</span>
            ) : (
              t(sendKeyHintKey(sendKey))
            )}
          </span>
          {channel && <PermissionMenu team={channel} partners={partners} />}
          {partners.length > 0 && <SendToMenu channel={channel} partners={partners} targets={targets} onChange={onTargets} labelTargets={labelTargets} />}
          <div className="spot-tools">
            <AttachButton onPick={att.pick} disabled={draft.sending || needsCheck || draft.conflict !== null} />
            <TranscribeFileButton disabled={draft.sending || needsCheck || draft.conflict !== null} onInsert={(text) => draft.setText(appendSpoken(draft.text, text))} />
            <VoiceButton disabled={draft.sending || needsCheck || draft.conflict !== null} onText={(text) => draft.setText(appendSpoken(draft.text, text))} />
            {summaryStart}
            {wait && hasDraft ? <button type="button" className="btn ghost sm" onClick={() => void send()} disabled={draft.sending || dispatchBlocked || targetsChanged || draft.conflict !== null}>{t('box.sendNow')}</button> : null}
            <button type="button" className="btn primary sm" onClick={() => void send(wait)} disabled={draft.sending || (!needsCheck && (dispatchBlocked || !partners.length || targetsChanged || (!draft.text.trim() && readyAttachments === 0) || draft.conflict !== null))}>
              {needsCheck ? t('team.checkSend') : draft.sendFailed ? t('team.retry') : wait && hasDraft ? t('box.hold') : t('team.send')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function TeamScreen({ isPhone = document.documentElement.dataset.device === 'phone', isTablet = false }: { isPhone?: boolean; isTablet?: boolean }) {
  const { t } = useI18n();
  // S188/S200: the title bar's `.tb-team` slot; null when TeamScreen runs by itself (tests, previews)
  // or on a phone (narrow title bar — the tools row then stays in place above the room).
  const teamSlot = useContext(TopBarTeamSlot);
  const { teams, directs, archivedDirects = [], ownDevice, error } = useTeams();
  const list = useTeamList(isTablet, isPhone);
  const tags = useMemo(() => teamTags(teams ?? [], t), [teams, t]);
  const [current, setCurrent] = useState<string | null>(() => localStorage.getItem(CURRENT_TEAM_KEY));
  // Nothing picked yet (or the picked team is gone): open the team that talked most recently.
  const picked = teams?.find((c) => c.id === current) ?? null;
  const { latest, loaded } = useLatestMessagesState(teams && !picked ? teams.map((c) => c.id) : []);
  const team = picked ?? (teams && loaded ? newestTeam(teams, latest) : null);
  const teamId = team?.teamId ?? 'none';
  const partners = usePartners(useAllPartners(), teamId);
  const members = teamMembers(team, partners);
  const history = useChannelHistory(team?.id ?? null);
  const threads = [...directs, ...archivedDirects].filter(d => d.teamId === teamId);
  const feed = useRoomTimeline(history, threads.map(d => d.id));
  const { data: collab, error: collabError, loadMoreBoard, retry: retryCollab } = useCollaboration(team?.id ?? null);
  // S237 (G3a): real goal board of the open team channel — read once on entering, then refetched on
  // messageCreated / activityChanged / collaborationChanged events (no timer). A failed read hides it.
  const channelGoal = useChannelGoal(GOAL_DEMO ? null : (team?.id ?? null));
  const liveGoal = useMemo(
    () => (channelGoal.view ? goalFromView(channelGoal.view, Date.now()) : null),
    [channelGoal.view],
  );
  const demo = useMemo(() => (GOAL_DEMO ? demoGoal() : null), []);
  // S241: the goal panel's "add item" and "补一句" now write to the real channel unless they are left out (demo).
  // Add item = a plain top-level task through the same IPC the drawer uses; a failed write returns false so the
  // panel keeps the form open with the text. Both re-read the goal after a successful write.
  const refreshGoal = channelGoal.refresh;
  const addGoalItem = useCallback(
    async (title: string): Promise<boolean> => {
      const b = serviceBridge();
      if (!team || !b || !b.createTask) return false;
      try {
        const r = await b.createTask(team.id, newRequestId(), title, null, null, null);
        if (!r.ok) return false;
        await refreshGoal();
        return true;
      } catch {
        return false;
      }
    },
    [team, refreshGoal],
  );
  // 补一句 = one directed message in the channel to the item's owner (same shape as the composer sends),
  // then re-read the goal. No owner / failed send returns false and the panel shows nothing.
  const steerGoalItem = useCallback(
    async (item: GoalItem, text: string): Promise<boolean> => {
      if (!team || !item.ownerId) return false;
      const owner = members.find((p) => p.id === item.ownerId);
      if (!owner) return false;
      const body = prefixMentions(text, [`@${teamDisplayName(team, owner)}`]);
      try {
        const r = await history.send(body, null, newRequestId(), [owner.id]);
        if (!r.ok) return false;
        await refreshGoal();
        return true;
      } catch {
        return false;
      }
    },
    [team, members, history, refreshGoal],
  );
  const [savedView, saveView] = useTeamView(teamId);
  // A drawer link temporarily needs chat, even if this room normally opens in parallel or tasks.
  const [jump, setJump] = useState<{ id: string; expand: boolean } | null>(null);
  const visiting = jump && jump.id === team?.id ? jump : null;
  const setView = (v: typeof savedView) => {
    setJump(null);
    saveView(v);
  };
  const view = visiting || (isPhone && savedView === 'tasks') ? 'chat' : savedView;
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('asks');
  const [phoneTab, setPhoneTab] = useState<'feed' | DrawerTab>('feed');
  const [collapsed, setCollapsed] = useState(readTeamDrawerCollapsed);
  const drawerHidden = !isPhone && collapsed && !visiting?.expand;
  const drawerLabel = t(drawerHidden ? 'team.sideExpand' : 'team.sideCollapse');
  const changeDrawer = (next: boolean) => {
    if (visiting?.expand) setJump({ ...visiting, expand: false });
    setCollapsed(next);
    rememberTeamDrawerCollapsed(next);
  };
  const revealTab = (tab: DrawerTab, channelId = team?.id) => {
    if (channelId) setJump({ id: channelId, expand: !isPhone });
    setDrawerTab(tab);
    if (isPhone) setPhoneTab(tab);
  };
  // S181 (#20): a new file collision shows a notice above the feed; ones already there when
  // the channel opens only get the dot on the 提交 tab and the card inside it. Each group
  // (file + partners) is announced once and remembered on this machine, so refreshing or
  // reopening never brings a notice back after the user has seen or dismissed it.
  const [collisionNotice, setCollisionNotice] = useState<string[]>([]);
  const seenCollisions = useRef<{ teamId: string; keys: Set<string> } | null>(null);
  useEffect(() => {
    if (!collab || !team?.id) return;
    const teamId = team.id;
    const list = collab.collisions ?? [];
    const keys = list.map(collisionGroupKey);
    const seen = seenCollisions.current;
    if (!seen || seen.teamId !== teamId) {
      // First look at this channel: mark what is already there as known without a banner.
      rememberSeenCollisions(teamId, keys);
      seenCollisions.current = { teamId, keys: new Set(keys) };
      setCollisionNotice([]);
      return;
    }
    const stored = loadSeenCollisions(teamId);
    const fresh = list.filter((c) => {
      const k = collisionGroupKey(c);
      return !seen.keys.has(k) && !stored.has(k);
    });
    seen.keys = new Set(keys);
    if (fresh.length === 0) return;
    rememberSeenCollisions(teamId, fresh.map(collisionGroupKey));
    const freshPaths = fresh.map((c) => c.path);
    const alive = new Set(list.map((c) => c.path));
    setCollisionNotice((prev) => [...prev, ...freshPaths].filter((p, i, arr) => arr.indexOf(p) === i && alive.has(p)));
  }, [collab, team?.id]);
  const [replyTo, setReplyTo] = useState<ReplyRequest | null>(null);
  const replyUsed = useCallback(() => setReplyTo(null), []);
  // One quote for this channel's composer: cleared when the channel changes or the send goes through.
  const [quote, setQuote] = useState<MessageQuote | null>(null);
  const quoteCancel = useCallback(() => setQuote(null), []);
  const quoteSent = useCallback(() => setQuote(null), []);
  // S117:「发给」selection per channel, kept in memory only (like the old RoomInputProvider):
  // switching between the parallel view and the chat room keeps it; a reload starts at everyone.
  const [targetsByChannel, setTargetsByChannel] = useState<Record<string, string[]>>({});
  const channelTargets = targetsByChannel[teamId] ?? [];
  const setChannelTargets = useCallback(
    (update: string[] | ((cur: string[]) => string[])) => {
      setTargetsByChannel((all) => {
        const cur = all[teamId] ?? [];
        const next = typeof update === 'function' ? update(cur) : update;
        if (next === cur) return all;
        return { ...all, [teamId]: next };
      });
    },
    [teamId],
  );
  // A Ctrl+K search hit asks the feed to scroll to one message and briefly highlight it.
  const [focus, setFocus] = useState<MessageFocus | null>(null);
  const focusDone = useCallback((f: MessageFocus) => setFocus((cur) => (cur === f ? null : cur)), []);
  // Search (Ctrl+K) can open another team, or another view, while this screen is showing.
  const live = useRef({ teamId, setView, revealTab });
  live.current = { teamId, setView, revealTab };
  useEffect(
    () =>
      onTeamScreenOpen((req) => {
        setCurrent(req.channelId);
        if (req.view && req.teamId === live.current.teamId) live.current.setView(req.view);
        // S103/S130:「给你的」or「提交」tab jumps (unread summary, 「交了一份成果」hint).
        if (req.tab === 'asks' || req.tab === 'files') {
          live.current.revealTab(req.tab, req.channelId);
        } else {
          setJump(null);
          setPhoneTab('feed');
        }
        setFocus(req.focus ?? null);
        setQuote(null);
      }),
    [],
  );
  // S103: per-round mark-read state (chat card + drawer card) for the current channel.
  const [summaryReadStates, setSummaryReadStates] = useState<Record<string, SummaryReadState>>({});
  const [summaryMarking, setSummaryMarking] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<{ roundId: string; message: string } | null>(null);
  useEffect(() => {
    setSummaryReadStates({});
    setSummaryMarking(null);
    setSummaryError(null);
  }, [team?.id]);

  const reading = view === 'chat' && (!isPhone || phoneTab === 'feed') ? team?.id ?? null : null;
  useEffect(() => {
    const bridge = partnerHealthBridge();
    bridge?.viewing?.(reading);
    return () => bridge?.viewing?.(null);
  }, [reading]);

  // S157 (#44): "while you were away" summary above the feed (paused while the parallel view is showing).
  const awayNameFor = useCallback(
    (authorId: string, fallback?: string) => {
      const partner = partners.find((p) => p.id === authorId);
      return (partner ? teamDisplayName(team, partner) : '') || fallback || authorId;
    },
    [partners, team],
  );
  const away = useAwaySummary({
    channelId: team?.id ?? null,
    visible: view === 'chat' && (!isPhone || phoneTab === 'feed'),
    present: view !== 'chat' || !isPhone || phoneTab === 'feed',
    historyReady: !history.loading && history.error === null,
    messages: history.messages,
    hasOlder: history.hasOlder,
    collab: collab ?? null,
    collabReady: collab !== null || collabError !== null,
    nameFor: awayNameFor,
  });

  const [newTeamOpen, setNewTeamOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [rowEdit, setRowEdit] = useState<Channel | null>(null);

  const pick = (id: string) => {
    if (isTablet) list.change(false);
    if (id === team?.id) return;
    try { localStorage.setItem(CURRENT_TEAM_KEY, id); } catch { /* Session only. */ }
    setJump(null);
    setPhoneTab('feed');
    setCurrent(id);
    setFocus(null);
    setQuote(null);
  };
  const created = (c: Channel) => {
    setNewTeamOpen(false);
    pick(c.id);
  };

  // A dropped service keeps the conversation on screen; ServiceNotice says what is going on.
  if (error && !teams) return <div className="team-state">{t('team.offline')}</div>;
  if (!teams || (!picked && teams.length > 0 && !loaded)) return <div className="team-state">{t('team.loading')}</div>;
  if (!team)
    return (
      <div className="team-state">
        <p>{t('team.noTeams')}</p>
        <button type="button" className="btn primary sm" onClick={() => setNewTeamOpen(true)}>
          + {t('home.newTeam')}
        </button>
        {newTeamOpen ? <NewTeamDialog onClose={() => setNewTeamOpen(false)} onCreated={created} /> : null}
      </div>
    );

  // S103b: unread summaries count as ONE item here too, so the tab, nav badge and home「待你拍板」agree.
  const askCount = collab ? collab.approvals.length + collab.questions.length + summaryAskCount(collab) : 0;
  const tabLabel = (tab: DrawerTab) => (tab === 'asks' ? t('team.tab.asks', { count: askCount }) : t(`team.tab.${tab}` as MessageKey));

  // S103: mark a round's latest summary (and earlier unread versions) read. Exactly 3 arguments —
  // the preload bridge enforces the arity. On failure a plain sentence sits beside the button and
  // the button stays enabled so it can be retried.
  const markSummaryRead = async (roundId: string) => {
    const channelId = team.id;
    const bridge = serviceBridge();
    const fn = bridge?.markSummaryRead;
    const fail = () => {
      const message = t('summary.readFailed');
      setSummaryReadStates((s) => ({ ...s, [roundId]: { marking: false, error: message } }));
      setSummaryError({ roundId, message });
      setSummaryMarking((cur) => (cur === roundId ? null : cur));
    };
    if (!fn) {
      fail();
      return;
    }
    setSummaryReadStates((s) => ({ ...s, [roundId]: { marking: true, error: null } }));
    setSummaryMarking(roundId);
    setSummaryError(null);
    let failed = false;
    try {
      const res = await fn.call(bridge, channelId, roundId, newRequestId());
      failed = !res.ok;
    } catch {
      failed = true;
    }
    if (failed) {
      fail();
      return;
    }
    setSummaryReadStates((s) => ({ ...s, [roundId]: { marking: false, error: null } }));
    setSummaryMarking((cur) => (cur === roundId ? null : cur));
    refreshCollaboration();
  };
  const summaryContext = summaryLaneContext(history.messages, members.map((p) => p.id));

  // S157 (#44):「看提交」opens the submissions drawer tab (and on phones switches to that tab) and hides the card.
  const viewAwaySubmissions = () => {
    revealTab('files');
    away.dismiss();
  };
  // S181 (#20): collisions currently listed, and only those still present stay in the notice.
  const collisions = collab?.collisions ?? [];
  const noticePaths = collisionNotice.filter((p) => collisions.some((c) => c.path === p));
  const viewCollisions = () => {
    revealTab('files');
    setCollisionNotice([]);
  };

  // S188/S200: the tools row moves into the title bar (`.tb-team`) when a slot is available; the
  // team dialogs stay in the page so the title bar's glass backdrop never clips them.
  const label = tags.has(team.id) ? team.name + ' · ' + tags.get(team.id) : team.name;
  const listLabel = t(list.open ? 'team.listClose' : 'team.listOpen');
  const teamTop = (
    <div className="team-top">
      {isPhone ? <label className="team-picker">
        <span className="sr-only">{t('team.pick')}</span>
        <select value={team.id} onChange={(e) => pick(e.target.value)}>
          {teams.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label> : <>
        <button className="btn ghost sm tl-toggle" type="button" aria-label={listLabel} title={listLabel}
          aria-expanded={list.open} aria-controls={list.open ? 'team-list' : undefined} onClick={() => list.change(!list.open)}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="3" /><path d="M9 4v16"/>
            <path d={list.open ? 'M16 9l-3 3 3 3' : 'M14 9l3 3-3 3'} />
          </svg>
        </button>
        <bdi className="tl-current" title={label}>{label}</bdi>
      </>}
      {!list.open && <button type="button" className="btn ghost sm team-new" aria-label={t('home.newTeam')} title={t('home.newTeam')} onClick={() => setNewTeamOpen(true)}>
        +
      </button>}
      <button type="button" className="btn ghost sm team-new" aria-label={t('editTeam.title')} title={t('editTeam.title')} onClick={() => setEditOpen(true)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
        </svg>
      </button>
      <PartnerChipBar partners={members} teamId={teamId} channel={team} />
      <span style={{ flex: 1 }} />
      <StopTeamButton channelId={team.id} teamId={teamId} extraChannelIds={directs.filter((d) => d.teamId === teamId).map((d) => d.id)} />
      <TeamViewToggle view={view} onChange={setView} tasks={!isPhone} />
    </div>
  );

  return (
    <div className="team-screen">
      {teamSlot ? createPortal(teamTop, teamSlot) : teamTop}
      <LegacyFolderNotice team={team} />
      <CommandAccess key={`access-${team.id}`} team={team} partners={partners} threads={threads} />
      {newTeamOpen ? <NewTeamDialog onClose={() => setNewTeamOpen(false)} onCreated={created} /> : null}
      {rowEdit ? <NewTeamDialog key={`row-${rowEdit.id}`} team={rowEdit} onClose={() => setRowEdit(null)} onCreated={() => setRowEdit(null)} /> : null}
      {editOpen ? <NewTeamDialog key={`edit-${team.id}`} team={team} onClose={() => setEditOpen(false)} onCreated={() => setEditOpen(false)} /> : null}

      <div className="team-workspace">
      {list.open && <TeamList teams={teams} active={team.id} tags={tags} partners={partners} tablet={isTablet}
        close={() => list.change(false)} select={pick} create={() => {
          if (isTablet) list.change(false);
          setNewTeamOpen(true);
        }} edit={(chosen) => {
          if (isTablet) list.change(false);
          setRowEdit(chosen);
        }} />}
      {view === 'tasks' ? (
        <div className="team-tasks">
          <TaskLanes key={'tl-' + team.id} channel={team} partners={members} view={channelGoal.view} />
        </div>
      ) : view === 'parallel' && members.length > 0 ? (
        <div className="team-parallel">
          <ParallelView key={teamId} teamId={teamId} channel={team} partnerIds={members.map((p) => p.id)} roomHistory={history} roomApprovals={collab?.approvals} directs={directs} focus={focus} onFocusDone={focusDone} />
        </div>
      ) : (
        <>
          <div className="phone-drawer-bar" role="tablist">
            {(['feed', ...DRAWER_TABS] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={phoneTab === tab}
                className={`dtab${phoneTab === tab ? ' active' : ''}`}
                onClick={() => setPhoneTab(tab)}
              >
                {tab === 'feed' ? t('team.tab.feed') : tabLabel(tab)}
                {tab === 'files' && collisions.length > 0 ? (
                  <span className="dtab-warn" aria-hidden="true" title={t('collab.collisionBadge', { count: collisions.length })} />
                ) : null}
              </button>
            ))}
          </div>
          <div className={`team-layout${isPhone && phoneTab !== 'feed' ? ' phone-drawer-open' : ''}${drawerHidden ? ' drawer-collapsed' : ''}`}>
            <div className="team-main">
              <TeamQuotaBoard partners={members} channel={team} />
              {members.length > 0 && (
                <ProgressPanel key={'pp-' + team.id} channel={team} partners={members} view={channelGoal.view}
                  askCount={askCount} onOpenAsks={() => revealTab('asks')} />
              )}
              {GOAL_DEMO && demo ? <GoalPanel key={'demo-' + team.id} goal={demo} partners={members} /> : null}
              {!GOAL_DEMO && liveGoal ? (
                <GoalPanel
                  key={'live-' + team.id}
                  goal={liveGoal}
                  partners={members}
                  demo={false}
                  onSetAutopilot={(next) => channelGoal.setAutopilot(next)}
                  onSetTitle={(title) => channelGoal.setTitle(title)}
                  onAddItem={addGoalItem}
                  onSteer={steerGoalItem}
                />
              ) : null}
              {noticePaths.length > 0 ? (
                <div className="collision-banner" role="status">
                  <span className="sdot" style={{ background: 'var(--warn)' }} />
                  <span className="collision-banner-text">
                    {t('collab.collisionBanner', { files: noticePaths.join(t('collab.collisionSep')) })}
                  </span>
                  <button type="button" className="btn sm" onClick={viewCollisions}>
                    {t('collab.collisionView')}
                  </button>
                  <button type="button" className="btn ghost sm" aria-label={t('collab.collisionDismiss')} onClick={() => setCollisionNotice([])}>
                    ×
                  </button>
                </div>
              ) : null}
              {away.summary ? (
                <AwaySummaryCard summary={away.summary} onViewSubmissions={viewAwaySubmissions} onDismiss={away.dismiss} />
              ) : null}
              {feed.failed.length > 0 && <div role="alert" className="composer-error">
                {t('search.readError')} · {threads.filter(d => feed.failed.includes(d.id)).map(d => d.name).join(', ')}
                <button className="btn sm" type="button" disabled={feed.loading} onClick={feed.retry}>{t('team.sync.retry')}</button>
              </div>}
              {history.error && <div role="alert" className="composer-error">{t('team.tab.feed')} · {t('team.sync.failed')}
                <button className="btn sm" type="button" onClick={history.retry}>{t('team.sync.retry')}</button></div>}
              <ChatFeed
                history={feed}
                focusHistory={history}
                threadNames={new Map(threads.map(d => [d.id, d.name]))}
                partners={partners}
                ownDevice={ownDevice}
                channelId={team.id}
                channel={team}
                focus={focus}
                onFocusDone={focusDone}
                onQuote={setQuote}
                summaries={collab?.summaries ?? null}
                onMarkRead={(roundId) => void markSummaryRead(roundId)}
                readStates={summaryReadStates}
              />
              <TeamLiveStatus channel={team} partners={members} summary={summaryContext} messages={history.messages} />
              <Composer
                key={team.id}
                channelId={team.id}
                channel={team}
                partners={members}
                history={history}
                replyTo={replyTo?.channelId === team.id ? replyTo.partner : null}
                onReplyUsed={replyUsed}
                quote={quote}
                onQuoteCancel={quoteCancel}
                onQuoteSent={quoteSent}
                targets={channelTargets}
                onTargets={setChannelTargets}
                summaryStart={
                  team.teamId && members.length > 0 ? (
                    <SummaryStart
                      key={team.id}
                      channel={team}
                      channelId={team.id}
                      members={members}
                      messages={history.messages}
                      summaries={collab?.summaries ?? null}
                    />
                  ) : undefined
                }
              />
            </div>
            {!isPhone && (
              <button
                type="button"
                className="team-drawer-toggle"
                title={drawerLabel}
                aria-label={drawerLabel}
                aria-controls="team-drawer"
                aria-expanded={!drawerHidden}
                onClick={() => changeDrawer(!drawerHidden)}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="3" />
                  <path d="M15 4v16" />
                  <path d={drawerHidden ? 'M11 9l-3 3 3 3' : 'M8 9l3 3-3 3'} />
                </svg>
              </button>
            )}
            <aside id="team-drawer" className="team-drawer" hidden={drawerHidden}>
              <div className="drawer-tabs" role="tablist">
                {DRAWER_TABS.map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    role="tab"
                    aria-selected={drawerTab === tab}
                    className={`dtab${drawerTab === tab ? ' active' : ''}`}
                    onClick={() => setDrawerTab(tab)}
                  >
                    {tabLabel(tab)}
                    {tab === 'files' && collisions.length > 0 ? (
                      <span className="dtab-warn" aria-hidden="true" title={t('collab.collisionBadge', { count: collisions.length })} />
                    ) : null}
                  </button>
                ))}
              </div>
              <TeamDrawerBody
                tab={isPhone && phoneTab !== 'feed' ? phoneTab : drawerTab}
                partners={partners}
                collab={collab}
                onMoreBoard={() => void loadMoreBoard()}
                syncError={!!collabError}
                onRetrySync={retryCollab}
                channelId={team?.id ?? ''}
                channel={team}
                assignees={members}
                onMarkSummaryRead={(roundId) => void markSummaryRead(roundId)}
                summaryMarking={summaryMarking}
                summaryError={summaryError}
                goalTasks={channelGoal.view?.tasks ?? null}
              />
            </aside>
          </div>
        </>
      )}
      </div>
    </div>
  );
}
