import { modelName, useModelName } from '@/lib/modelNames';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '@/i18n';
import { isOwnAuthor } from '@/lib/service';
import type { Channel, Message, MessageQuote, RunSteps, SummaryRow } from '../../../../../../protocol/index';
import { PARTNERS, type Partner } from '@/mock/data';
import { UserBadge, useDisplayName } from '@/components/Profile';
import { PartnerBadge, useEffortLabel } from '@/components/Partner';
import { Markdown } from '@/components/Markdown';
import { SummaryCard } from '@/components/SummaryCard';
import { summaryForMessage } from '@/lib/summary';
import { QuotedMessage } from '@/components/QuoteBar';
import { SelectionQuote, type TextPick } from '@/components/SelectionQuote';
import { AttachmentChips } from '@/components/AttachmentChips';
import { QuotePop } from '@/components/QuotePop';
import { attachmentToRef } from '@/lib/attachments';
import { useLongPressQuote } from '@/lib/useLongPressQuote';
import type { ChannelHistory } from '@/lib/service';
import { useReplySteps } from '@/lib/replySteps';
import { focusMessage, openTeam, quoteFromMessage, teamDisplayName, type MessageFocus } from '@/lib/teams';
import { ReplyStepsPanel, ReplyStepsToggle } from './ReplySteps';
import { computeWindow, indexAtOffset, offsetsOf, type FeedWindow } from './feedWindow';
import { parseMemoryProposals } from '@/lib/memoryProposals';
import { stripQuestionBlocks } from '@/lib/questionBlocks';
import { stripSubmissionBlocks } from '@/lib/submissionBlocks';
import { responderModelLabel } from '@/lib/responderLabel';
import { crossTeamInfo } from '@/lib/crossTeam';
import { MemoryProposalCards } from './MemoryProposalCards';
import { ShareDialog } from '@/components/ShareDialog';
import { SaveSkillDialog } from '@/components/SaveSkillDialog';
import { useFallbackText } from '@/lib/fallbackText';
import { buildShareContent, shareQuestions, type ShareDialogContent } from '@/lib/shareCard';
import type { ShareCardTheme } from '../../../../shared/shareCard';

/** authorId of notices the service writes itself (e.g. 清空记忆); avatar holds the partner it is about. */
const SYSTEM_ID = 'system';
const MEMORY_CLEARED = /的记忆已清空$/;

const LOAD_AT = 120; // px from the top
const STICK = 80; // px from the bottom counts as "at the bottom"

// S111: long rooms only keep the rows near the viewport mounted. Rooms shorter than this (or
// environments without ResizeObserver / layout, such as jsdom tests) keep rendering every row.
const VIRTUAL_MIN = 24; // messages
const ROW_H = 80; // fallback row height until a row has been measured (measured average ≈ 80px)
const OVERSCAN = 600; // px mounted above and below the viewport

function hm(ms: number) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** S229: dispatch labels shown after the speaker name of a peer message — who it was sent to and
 *  who the reply reports back to. Ids resolve to the channel nickname like the speaker name does. */
type PeerTranslator = ReturnType<typeof useI18n>['t'];
function peerTagLabels(m: Message, channel: Channel | null, byId: Map<string, Partner>, t: PeerTranslator): string[] {
  const peer = m.peer;
  if (!peer) return [];
  const nameOf = (id: string) => {
    const p = byId.get(id);
    return p ? teamDisplayName(channel, p) : id;
  };
  const names = (ids: string[] | undefined) =>
    (ids ?? [])
      .filter((id) => typeof id === 'string' && id)
      .map(nameOf)
      .join(t('skills.listSeparator'));
  const labels: string[] = [];
  if (peer.all) labels.push(t('team.peer.toAll'));
  else {
    const to = names(peer.to);
    if (to) labels.push(t('team.peer.to', { name: to }));
  }
  const report = names(peer.reportTo);
  if (report) labels.push(t('team.peer.reportTo', { name: report }));
  return labels;
}

/** How many older pages a focus request may pull in before giving up quietly. */
export const FOCUS_MAX_PAGES = 20;
/** How long the message jumped to stays highlighted. */
export const FOCUS_MS = 2000;

interface FocusWork {
  focus: MessageFocus;
  pages: number;
  phase: 'searching' | 'done';
  inflight: boolean;
}

export interface MessageFocusApi {
  /** channelSeq of the message currently highlighted, if any. */
  mark: number | null;
  /** Still loading older pages to find the target? */
  searching(): boolean;
  /** The reader scrolled or started typing: stop looking and never pull the view back. */
  cancel(): void;
}

/**
 * Scroll one message into view (a Ctrl+K search hit). If its page is not loaded yet, pull older
 * pages until it shows up — at most FOCUS_MAX_PAGES, then quietly give up. Once found, the message
 * is highlighted for about FOCUS_MS. Scrolling or typing stops the search.
 */
export function useMessageFocus({
  focus,
  channelId,
  history,
  scrollRef,
  onFound,
  onDone,
}: {
  focus: MessageFocus | null;
  channelId: string | null;
  history: Pick<ChannelHistory, 'messages' | 'hasOlder' | 'loading' | 'loadOlder'>;
  scrollRef: { readonly current: HTMLElement | null };
  /** Called right before the jump, e.g. to stop following new messages. */
  onFound?: () => void;
  /** Called once the request is finished (found, gave up or cancelled). */
  onDone?: (focus: MessageFocus) => void;
}): MessageFocusApi {
  const [mark, setMark] = useState<{ seq: number; nonce: number } | null>(null);
  const work = useRef<FocusWork | null>(null);
  const [round, setRound] = useState(0);
  const hist = useRef(history);
  hist.current = history;
  const foundCb = useRef(onFound);
  foundCb.current = onFound;
  const doneCb = useRef(onDone);
  doneCb.current = onDone;

  const finish = useCallback((f: MessageFocus) => {
    doneCb.current?.(f);
  }, []);

  const cancel = useCallback(() => {
    const w = work.current;
    if (!w || w.phase !== 'searching') return;
    work.current = null;
    doneCb.current?.(w.focus);
  }, []);

  // A new request (or another channel) starts a new search.
  useEffect(() => {
    const w = work.current;
    if (w && w.focus.channelId !== channelId) {
      work.current = null;
      if (w.phase === 'searching') doneCb.current?.(w.focus);
    }
    if (!focus || !channelId || focus.channelId !== channelId) return;
    work.current = { focus, pages: 0, phase: 'searching', inflight: false };
    setRound((n) => n + 1);
  }, [focus, channelId]);

  // Typing in a text box (the composer) stops the search while it is still running.
  useEffect(() => {
    const typed = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (t.tagName !== 'INPUT' && t.tagName !== 'TEXTAREA' && !t.isContentEditable) return;
      cancel();
    };
    const keyed = (e: KeyboardEvent) => {
      if (e.key.length === 1 || e.key === 'Enter' || e.key === 'Backspace') typed(e);
    };
    document.addEventListener('input', typed, true);
    document.addEventListener('keydown', keyed, true);
    return () => {
      document.removeEventListener('input', typed, true);
      document.removeEventListener('keydown', keyed, true);
    };
  }, [cancel]);

  // One step per render: already here → jump; otherwise pull the next older page.
  useEffect(() => {
    const w = work.current;
    if (!w || w.phase !== 'searching') return;
    const target = hist.current.messages.find((m) => m.channelId === w.focus.channelId && m.channelSeq === w.focus.channelSeq);
    if (target) {
      w.phase = 'done';
      work.current = null;
      foundCb.current?.();
      setMark((cur) => ({ seq: target.channelSeq, nonce: (cur?.nonce ?? 0) + 1 }));
      const node = scrollRef.current?.querySelector<HTMLElement>(`[data-seq="${target.channelSeq}"]`);
      node?.scrollIntoView?.({ block: 'center' });
      finish(w.focus);
      return;
    }
    if (hist.current.loading || w.inflight) return;
    if (w.pages >= FOCUS_MAX_PAGES || !hist.current.hasOlder) {
      w.phase = 'done';
      work.current = null;
      finish(w.focus);
      return;
    }
    w.pages += 1;
    w.inflight = true;
    void Promise.resolve()
      .then(() => hist.current.loadOlder())
      .catch(() => {})
      .finally(() => {
        w.inflight = false;
        setRound((n) => n + 1);
      });
  }, [round, history.messages, history.loading, history.hasOlder, channelId, scrollRef, finish]);

  // The highlight fades away on its own.
  useEffect(() => {
    if (!mark) return;
    const timer = setTimeout(() => setMark(null), FOCUS_MS);
    return () => clearTimeout(timer);
  }, [mark]);

  return useMemo(() => ({ mark: mark?.seq ?? null, searching: () => work.current?.phase === 'searching', cancel }), [mark, cancel]);
}

/**
 * Script-style feed (no bubbles). Scrolling near the top loads older pages and keeps what you were
 * reading in place; new messages scroll down only if you were already at the bottom.
 */
/**
 * S88b: one partner reply row. Owns the steps-expanded state so the summary toggle can sit in the
 * top row next to the time (no extra line when collapsed) while the card still renders below the
 * reply text. An imported reply uses the old display name. Only its badge can come from a known brand.
 */
/** S111: memoized so a long room only re-renders the rows whose own props changed (a new message,
 *  a page of older ones, focus mark / day divider), instead of every mounted reply. */
const PartnerEntry = memo(function PartnerEntry({
  m,
  partner,
  channel,
  byId,
  run,
  focused,
  day,
  onQuote,
  onShare,
  onSaveSkill,
}: {
  m: Message;
  partner: Partner | undefined;
  channel: Channel | null;
  byId: Map<string, Partner>;
  run: RunSteps | null;
  focused: boolean;
  day: string | null;
  onQuote: ((quote: MessageQuote) => void) | null;
  /** S162 (#42): open the share dialog for this reply. */
  onShare: ((m: Message) => void) | null;
  /** S194 (#122): open the 「存成技能」 form prefilled with this reply. */
  onSaveSkill: ((m: Message) => void) | null;
}) {
  const { t } = useI18n();
  const tx = useFallbackText();
  const saveSkillLabel = tx('skills.save.action', '存成技能');
  const effortLabel = useEffortLabel();
  const labelModel = useModelName();
  const [stepsOpen, setStepsOpen] = useState(false);
  const toggleSteps = () => setStepsOpen((v) => !v);
  // Imports store a provider tag, never a path to a legacy picture. The badge is visual only.
  const badge = partner ?? (m.imported ? PARTNERS.find(p => p.provider === m.avatar) : undefined);
  const speaker = partner ? teamDisplayName(channel, partner) : m.authorName || t('team.unknownAuthor');
  const peerTags = peerTagLabels(m, channel, byId, t);
  // S114: in a team feed a partner reply may carry 【记忆提议】…【/记忆提议】 blocks; they are taken
  // out of the body and drawn as cards below it. Direct chats are left exactly as typed.
  // The old app's text is history, never an actionable block from this room.
  const teamId = !m.imported && channel && channel.kind === 'team' ? channel.teamId || '' : '';
  // S127: valid 【提问】…【/提问】 blocks are taken out of the body; a small hint row takes their
  // place and jumps to the 「给你的」 drawer tab. Malformed blocks stay in the body as typed.
  const asked = useMemo(() => (teamId ? stripQuestionBlocks(m.text) : null), [m.text, teamId]);
  // S130: same for 【提交】…【/提交】 blocks — stripped, replaced by a 「交了一份成果」 hint to the 「提交」tab.
  const submitted = useMemo(() => (teamId ? stripSubmissionBlocks(asked ? asked.body : m.text) : null), [teamId, asked]);
  const parsed = useMemo(
    () => (teamId ? parseMemoryProposals(submitted ? submitted.body : asked ? asked.body : m.text) : null),
    [m.text, teamId, asked, submitted],
  );
  const openAsked = () => {
    if (channel) openTeam(channel.id, { tab: 'asks' });
  };
  const openSubmitted = () => {
    if (channel) openTeam(channel.id, { tab: 'files' });
  };
  return (
    <div data-mid={m.id} data-seq={m.channelSeq} className={`msg-row${focused ? ' msg-focus' : ''}`}>
      {day ? <div className="feed-day">{day}</div> : null}
      <div className={partner ? 'script-entry' : 'script-entry script-other'} style={partner ? { borderLeftColor: partner.color } : undefined}>
        {onQuote || onShare || onSaveSkill ? (
          <div className="msg-acts">
            {onQuote ? (
              <button type="button" className="btn ghost sm msg-act quote-act" title={t('quote.action')} onClick={() => onQuote(quoteFromMessage(m))}>
                {t('quote.action')}
              </button>
            ) : null}
            {onShare ? (
              <button type="button" className="btn ghost sm msg-act" title={t('share.action')} onClick={() => onShare(m)}>
                {t('share.action')}
              </button>
            ) : null}
            {onSaveSkill ? (
              <button type="button" className="btn ghost sm msg-act" title={saveSkillLabel} onClick={() => onSaveSkill(m)}>
                {saveSkillLabel}
              </button>
            ) : null}
          </div>
        ) : null}
        {badge ? (
          <PartnerBadge partner={badge} size="md" />
        ) : (
          <span className="p-badge md p-other" aria-hidden="true">
            {[...(m.authorName || '?')][0]}
          </span>
        )}
        <div className="script-body">
          <div className="script-meta">
            <span className="script-speaker">{speaker}</span>
            {peerTags.map((label) => (
              <span key={label} className="pill pill-peer">
                {label}
              </span>
            ))}
            {partner ? (
              <span className="pill">
                {labelModel(partner.model)} · {effortLabel(partner.effort)}
              </span>
            ) : null}
            <span className="script-time num">{hm(m.createdAt)}</span>
            <ReplyStepsToggle run={run} open={stepsOpen} onToggle={toggleSteps} />
          </div>
          {m.replyTo ? <QuotedMessage quote={m.replyTo} onJump={() => focusMessage(m.channelId, m.replyTo!.channelSeq)} /> : null}
          {m.interrupted ? <div className="interrupted-note">{t('parallel.interruptedNote')}</div> : null}
          {messageBody(m, parsed ? parsed.body : submitted ? submitted.body : asked ? asked.body : m.text)}
          {asked && asked.count > 0 ? (
            <button type="button" className="btn ghost sm msg-qhint" onClick={openAsked}>
              {asked.count === 1 ? t('team.question.hint') : t('team.question.hintN', { n: asked.count })}
            </button>
          ) : null}
          {submitted && submitted.count > 0 ? (
            <button type="button" className="btn ghost sm msg-qhint msg-subhint" onClick={openSubmitted}>
              {t('team.submission.hint')}
            </button>
          ) : null}
          {parsed && parsed.proposals.length > 0 ? (
            <MemoryProposalCards messageId={m.id} proposals={parsed.proposals} teamId={teamId} />
          ) : null}
          <ReplyStepsPanel run={run} open={stepsOpen} />
        </div>
      </div>
    </div>
  );
});

// Attachments-only messages skip the Markdown block entirely so no empty body is left behind.
// S114: `text` is the visible body (memory-proposal blocks removed when there are any).
function messageBody(m: Message, text: string = m.text): ReactNode {
  return (
    <>
      {text.trim() ? <Markdown className="script-text" text={text} /> : null}
      {m.attachments && m.attachments.length > 0 ? (
        <AttachmentChips className="msg-attachments" items={m.attachments.map(attachmentToRef)} />
      ) : null}
    </>
  );
}

/** Per-round mark-read state passed down from TeamScreen (in-flight flag + plain error text). */
/** S111: partner objects are re-created on every screen render; compare the displayed fields. */
function samePartner(a: Partner, b: Partner): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface SummaryReadState {
  marking: boolean;
  error: string | null;
}

export function ChatFeed({
  history,
  focusHistory = history,
  partners,
  ownDevice,
  channelId = null,
  threadNames,
  channel = null,
  focus = null,
  onFocusDone,
  onQuote,
  summaries = null,
  onMarkRead,
  readStates,
}: {
  history: ChannelHistory;
  focusHistory?: ChannelHistory;
  partners: Partner[];
  ownDevice: string | null;
  /** This team's channel id (a focus request only applies to its own channel). */
  channelId?: string | null;
  threadNames?: Map<string, string>;
  /** S84: the team channel, so speakers show the team's nickname for a partner when one is set. */
  channel?: Channel | null;
  /** Ctrl+K search hit: scroll to this message once it is showing. */
  focus?: MessageFocus | null;
  onFocusDone?: (focus: MessageFocus) => void;
  /** The reader pressed 「引用」 on a message (the composer puts up its quote bar). */
  onQuote?: (quote: MessageQuote) => void;
  /** S103: collaboration.summaries — matched to kind="summary" messages by messageId. */
  summaries?: SummaryRow[] | null;
  /** S103: mark a round's latest summary (and earlier unread versions) read. */
  onMarkRead?: (roundId: string) => void;
  /** S103: mark-read state per roundId for the cards in this feed. */
  readStates?: Record<string, SummaryReadState>;
}) {
  const { t, locale } = useI18n();
  const myName = useDisplayName();
  const ref = useRef<HTMLDivElement>(null);
  // S111: bookmark for an older page that is being fetched: which message was the first one when
  // the request started. If a prepend arrives, the first message changes and we keep the reader's
  // place by shifting scrollTop by exactly the height that was added above.
  const anchor = useRef<{ firstId: string | null; dividerH: number } | null>(null);
  // Height / first message id as of the last committed render, to measure how much a prepend added.
  const lastSeen = useRef<{ height: number; firstId: string | null; lastId?: string } | null>(null);
  const atBottom = useRef(true);
  const lastAutoTop = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const { messages, hasOlder, loading, error, loadOlder } = history;
  const firstId = messages[0]?.id ?? null;
  // S427: the older page did not arrive (history.error is set only when loadOlder failed, since
  // hasOlder is still true then). Say so at the top of the list instead of silently dropping it.
  const olderFailed = error !== null && hasOlder;
  // S111: usePartners() hands out fresh objects on every screen render. Keep the same object per
  // partner while its displayed fields are unchanged, so memoized rows in a long room stay put.
  const prevPartners = useRef<Partner[]>([]);
  const stablePartners = useMemo(() => {
    const prev = new Map(prevPartners.current.map((p) => [p.id, p]));
    const next = partners.map((p) => {
      const old = prev.get(p.id);
      return old && samePartner(old, p) ? old : p;
    });
    prevPartners.current = next;
    return next;
  }, [partners]);
  const byId = useMemo(() => new Map(stablePartners.map((p) => [p.id, p])), [stablePartners]);
  const dayFmt = new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'short' });
  const focusApi = useMessageFocus({
    focus,
    channelId: channelId ?? focus?.channelId ?? null,
    history: focusHistory,
    scrollRef: ref,
    onFound: () => {
      atBottom.current = false;
      setShowJump(false);
    },
    onDone: onFocusDone,
  });
  // S88: finished run steps for the partner replies in view — deduped, queried in batches and cached.
  // S103: summary cards (and summary requests) are not partner replies, so leave them out.
  // S213: cross-team messages are notices forwarded from another team, not replies of this room.
  const replyIds = useMemo(
    () =>
      messages
        .filter((m) => (!channelId || m.channelId === channelId) && !isOwnAuthor(m.authorId) && m.authorId !== SYSTEM_ID && m.kind !== 'summary' && m.kind !== 'summary_request' && m.kind !== 'cross_team')
        .map((m) => m.id),
    [messages, channelId],
  );
  const replySteps = useReplySteps(channelId, replyIds);

  // S162 (#42): share card. The question shown on the poster is the nearest earlier message the
  // user wrote (system notices and summary rows are skipped); the poster itself is built on click.
  const effortLabel = useEffortLabel();
  const questionOf = useMemo(() => shareQuestions(messages.filter(m => !channelId || m.channelId === channelId)), [messages, channelId]);
  const [shareOpen, setShareOpen] = useState<{ content: ShareDialogContent; initialTheme: ShareCardTheme } | null>(null);
  // S194 (#122): 「存成技能」 — the dialog gets the reply text prefilled as the skill content.
  const [saveSkillText, setSaveSkillText] = useState<string | null>(null);
  const openSaveSkill = useCallback((m: Message) => setSaveSkillText(m.text), []);
  // S162 self-review (b): read the latest room state from a ref so `openShare` keeps one identity —
  // a new dependency object on every message/step would re-render every memoised PartnerEntry.
  const shareCtx = useRef({ byId, channel, effortLabel, locale, questionOf, replySteps, t });
  shareCtx.current = { byId, channel, effortLabel, locale, questionOf, replySteps, t };
  const openShare = useCallback((m: Message) => {
    const ctx = shareCtx.current;
    const partner = m.imported ? undefined : ctx.byId.get(m.authorId);
    const speaker = partner ? teamDisplayName(ctx.channel, partner) : m.authorName || ctx.t('team.unknownAuthor');
    const dateLabel = new Intl.DateTimeFormat(ctx.locale, { year: 'numeric', month: 'long', day: 'numeric' }).format(
      new Date(m.createdAt),
    );
    const meta = partner ? `${modelName(partner.model)} · ${ctx.effortLabel(partner.effort)}` : null;
    const content = buildShareContent({
      answer: m,
      question: ctx.questionOf.get(m.id) ?? null,
      speaker,
      meta,
      run: ctx.replySteps[m.id] ?? null,
      dateLabel,
      channel: ctx.channel,
      t: ctx.t,
    });
    const initialTheme: ShareCardTheme = document.documentElement.dataset['theme'] === 'dark' ? 'dark' : 'light';
    setShareOpen({ content, initialTheme });
  }, []);

  const mark = focusApi.mark;

  // S111: simple variable-height windowing for long rooms --------------------------------
  // Rows keep their measured height (by message id); rows never mounted yet fall back to ROW_H
  // until they are rendered and the ResizeObserver reports their real height.
  const heights = useRef(new Map<string, number>());
  const gapRef = useRef(14);
  const [win, setWin] = useState<FeedWindow | null>(null);
  const winRef = useRef<FeedWindow | null>(null);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const observedRows = useRef(new Map<Element, string>());
  const roRef = useRef<ResizeObserver | null>(null);
  const winRaf = useRef(0);
  // A scrollTop target computed for a prepended older page while windowed: applying it before the
  // new slice is mounted can be clamped by the old slice's scrollHeight, so it is re-applied right
  // after the window re-render.
  const pendingTop = useRef<number | null>(null);
  // Keep every row mounted while a Ctrl+K focus search runs (it looks rows up by data-seq) and
  // while a found row is highlighted; virtualization resumes once the mark clears, using the
  // heights measured from the fully mounted rows so the switch does not move the view.
  const allowVirtual = !focus && mark === null;
  const allowVirtualRef = useRef(allowVirtual);
  allowVirtualRef.current = allowVirtual;

  const extentsOf = (list: Message[]) => list.map((m) => (heights.current.get(m.id) ?? ROW_H) + gapRef.current);

  const measureMounted = (el: HTMLDivElement) => {
    el.querySelectorAll<HTMLElement>('[data-mid]').forEach((node) => {
      const id = node.dataset.mid;
      if (!id) return;
      const h = node.getBoundingClientRect().height;
      if (h > 0) heights.current.set(id, h);
    });
  };

  const syncRows = (el: HTMLDivElement) => {
    const ro = roRef.current;
    if (!ro) return;
    const seen = new Set<Element>();
    el.querySelectorAll<HTMLElement>('[data-mid]').forEach((node) => {
      seen.add(node);
      if (!observedRows.current.has(node)) {
        observedRows.current.set(node, node.dataset.mid || '');
        ro.observe(node);
      }
    });
    for (const node of Array.from(observedRows.current.keys())) {
      if (!seen.has(node)) {
        ro.unobserve(node);
        observedRows.current.delete(node);
      }
    }
  };

  const refreshWindow = (el: HTMLDivElement, list: Message[], allow = allowVirtualRef.current) => {
    const on = allow && typeof ResizeObserver !== 'undefined' && list.length > VIRTUAL_MIN && el.clientHeight > 0 && !focusApi.searching();
    if (!on) {
      if (winRef.current) {
        winRef.current = null;
        setWin(null);
      }
      return;
    }
    const gap = parseFloat(getComputedStyle(el).rowGap) || 14;
    gapRef.current = gap;
    const next = computeWindow(extentsOf(list), gap, el.scrollTop, el.clientHeight, OVERSCAN);
    const cur = winRef.current;
    if (
      cur &&
      cur.start === next.start &&
      cur.end === next.end &&
      Math.abs(cur.topPad - next.topPad) < 0.5 &&
      Math.abs(cur.bottomPad - next.bottomPad) < 0.5
    ) {
      return;
    }
    winRef.current = next;
    setWin(next);
  };

  // Record real heights of the rows currently in the DOM. When a row above the viewport turns out
  // to be taller / shorter than its estimate (first measurement, image loaded, card expanded),
  // shift scrollTop by the same amount so what the reader sees does not move.
  const settleHeights = (el: HTMLDivElement, list: Message[]) => {
    const oldOffsets = offsetsOf(extentsOf(list));
    const viewRow = indexAtOffset(oldOffsets, el.scrollTop);
    let changed = false;
    el.querySelectorAll<HTMLElement>('[data-mid]').forEach((node) => {
      const id = node.dataset.mid;
      if (!id) return;
      const h = node.getBoundingClientRect().height;
      if (h <= 0) return;
      const old = heights.current.get(id);
      if (old === undefined || Math.abs(old - h) > 0.5) {
        heights.current.set(id, h);
        changed = true;
      }
    });
    if (!changed || !winRef.current) return;
    if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
      lastAutoTop.current = el.scrollTop;
    } else if (viewRow > 0) {
      const shift = offsetsOf(extentsOf(list))[viewRow] - oldOffsets[viewRow];
      if (Math.abs(shift) > 0.5) {
        el.scrollTop = Math.max(0, el.scrollTop + shift);
        lastAutoTop.current = el.scrollTop;
      }
    }
  };

  const afterDom = (el: HTMLDivElement, list: Message[], allow?: boolean) => {
    settleHeights(el, list);
    syncRows(el);
    refreshWindow(el, list, allow);
  };

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const el = ref.current;
      if (!el) return;
      const list = messagesRef.current;
      settleHeights(el, list);
      refreshWindow(el, list);
    });
    roRef.current = ro;
    return () => {
      ro.disconnect();
      roRef.current = null;
      observedRows.current.clear();
      if (winRaf.current) cancelAnimationFrame(winRaf.current);
      winRaf.current = 0;
    };
  }, []);

  // S117: the feed's own box can change height after the first layout (e.g. the composer settles a
  // frame later when a view switch remounts the feed). While the reader is pinned to the newest
  // message, re-pin so the last message stays fully in view; when the reader scrolled away, leave
  // the position alone.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastH = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const node = ref.current;
      if (!node) return;
      const h = node.clientHeight;
      if (h === lastH) return;
      lastH = h;
      if (!atBottom.current || anchor.current || focusApi.searching()) return;
      node.scrollTop = node.scrollHeight;
      lastAutoTop.current = node.scrollTop;
      if (winRef.current && h > 0) refreshWindow(node, messagesRef.current);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useLayoutEffect(() => {
    // S111: another channel shares this feed component; forget the old channel's scroll state.
    anchor.current = null;
    lastSeen.current = null;
    atBottom.current = true;
    lastAutoTop.current = 0;
    heights.current.clear();
    winRef.current = null;
    pendingTop.current = null;
    setWin(null);
    setShowJump(false);
  }, [channelId]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const prev = lastSeen.current;
    const lastId = messages.at(-1)?.id;
    lastSeen.current = { height: el.scrollHeight, firstId, lastId };
    if (focusApi.searching()) {
      // Pulling in older pages to reach a search hit: leave the scroll position alone.
      anchor.current = null;
      afterDom(el, messages);
      return;
    }
    const bookmark = anchor.current;
    if (bookmark && prev && prev.firstId === bookmark.firstId && firstId !== bookmark.firstId) {
      // S111: an older page was prepended. Shift the view down by exactly the height that was
      // added above, so the message the reader was looking at stays where it was on screen.
      anchor.current = null;
      atBottom.current = false;
      if (winRef.current) {
        // Windowed: the prepended block may be mostly unmounted, so measure from the height
        // model (measured rows + estimates) instead of scrollHeight, which still reflects the
        // previous slice of rows at this point in the commit.
        measureMounted(el);
        let k = 0;
        if (bookmark.firstId !== null) {
          const found = messages.findIndex((m) => m.id === bookmark.firstId);
          k = found < 0 ? 0 : found;
        }
        // The old first message always carried the day divider; after prepending it keeps one only
        // if the new message before it is on another day. If the divider disappears above the
        // message body the row shrinks without moving its top, so take that height off the target
        // to keep the body itself at the same spot on screen.
        let loseDay = 0;
        if (k > 0 && bookmark.dividerH > 0) {
          const prevDay = dayFmt.format(new Date(messages[k - 1].createdAt));
          const thisDay = dayFmt.format(new Date(messages[k].createdAt));
          if (prevDay === thisDay) loseDay = bookmark.dividerH;
        }
        const target = el.scrollTop + offsetsOf(extentsOf(messages))[k] - loseDay;
        pendingTop.current = target;
        el.scrollTop = target;
      } else {
        pendingTop.current = null;
        el.scrollTop += el.scrollHeight - prev.height;
      }
      lastAutoTop.current = el.scrollTop;
      afterDom(el, messages);
      return;
    }
    if (atBottom.current) {
      el.scrollTop = el.scrollHeight;
    } else if (lastId && lastId !== prev?.lastId) {
      setShowJump(true);
    }
    lastAutoTop.current = el.scrollTop;
    afterDom(el, messages);
  }, [messages, firstId, channelId]);

  useLayoutEffect(() => {
    // Focus / mark toggles virtualization on or off without touching the scroll rules.
    const el = ref.current;
    if (el) afterDom(el, messagesRef.current, allowVirtual);
  }, [focus, mark, allowVirtual]);

  useLayoutEffect(() => {
    // The mounted slice changed: measure the new rows, observe them and recompute the window.
    const el = ref.current;
    if (!el || !win) return;
    // Apply a prepend target first, then measure: any newly mounted row that turns out taller or
    // shorter than its estimate above the viewport is compensated on top of that target.
    if (pendingTop.current !== null) {
      el.scrollTop = pendingTop.current;
      pendingTop.current = null;
      lastAutoTop.current = el.scrollTop;
    }
    afterDom(el, messagesRef.current);
    if (winRef.current && atBottom.current && !anchor.current) {
      el.scrollTop = el.scrollHeight;
      lastAutoTop.current = el.scrollTop;
    }
  }, [win]);

  useEffect(() => {
    // S111: the older-page request settled without prepending anything (error, or no earlier
    // messages left): drop the bookmark so it cannot affect a later new message.
    if (!loading && anchor.current && anchor.current.firstId === firstId) anchor.current = null;
  }, [loading, firstId, hasOlder]);

  const rowClass = (seq: number) => `msg-row${mark === seq ? ' msg-focus' : ''}`;
  const quoteBtn = (m: Message) =>
    onQuote ? (
      <button type="button" className="btn ghost sm msg-act quote-act" title={t('quote.action')} onClick={() => onQuote(quoteFromMessage(m))}>
        {t('quote.action')}
      </button>
    ) : null;
  const quoted = (m: Message) =>
    m.replyTo ? <QuotedMessage quote={m.replyTo} onJump={() => focusMessage(m.channelId, m.replyTo!.channelSeq)} /> : null;
  const requestOlder = () => {
    const el = ref.current;
    if (!el || !hasOlder || loading || anchor.current) return;
    // S111: remember which message was first; the layout effect waits for the first message to
    // change (the older page landing) before shifting scrollTop, never before.
    let dividerH = 0;
    if (firstId !== null) {
      const firstRow = Array.from(el.querySelectorAll<HTMLElement>('[data-mid]')).find((n) => n.dataset.mid === firstId);
      const dayEl = firstRow ? firstRow.querySelector<HTMLElement>('.feed-day') : null;
      if (dayEl) {
        const cs = getComputedStyle(dayEl);
        dividerH = dayEl.getBoundingClientRect().height + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
      }
    }
    anchor.current = { firstId, dividerH };
    void loadOlder();
  };
  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    if (Math.abs(el.scrollTop - lastAutoTop.current) > 1) focusApi.cancel(); // the reader moved the view
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK;
    if (atBottom.current) setShowJump(false);
    if (el.scrollTop < LOAD_AT) requestOlder();
    if (typeof requestAnimationFrame === 'function' && winRaf.current === 0) {
      winRaf.current = requestAnimationFrame(() => {
        winRaf.current = 0;
        const node = ref.current;
        if (node) refreshWindow(node, messagesRef.current);
      });
    }
  };

  const jump = () => {
    const el = ref.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastAutoTop.current = el.scrollTop;
      if (winRef.current) refreshWindow(el, messagesRef.current);
    }
    atBottom.current = true;
    setShowJump(false);
  };

  // S125 (#34): holding a finger on a message pops up its 「引用」 button (touch screens only).
  const longPress = useLongPressQuote(onQuote != null);
  const pressTarget = longPress.point ? messages.find((m) => (!channelId || m.channelId === channelId) && m.id === longPress.point!.mid) ?? null : null;
  const pickPressQuote = () => {
    if (!pressTarget || !onQuote) return;
    longPress.dismiss();
    onQuote(quoteFromMessage(pressTarget));
  };
  // S384: quote just the selected words (archived private lines carry data-noquote).
  const pickSelection = ({ messageId, text }: TextPick) => {
    const m = messages.find((x) => x.id === messageId);
    if (m && onQuote) onQuote(quoteFromMessage(m, text));
  };

  // S111: which slice of messages is mounted right now (all of them when not windowed).
  const total = messages.length;
  const w = win && allowVirtual ? win : null;
  let sliceStart = 0;
  let sliceEnd = total;
  if (w) {
    sliceStart = Math.max(0, Math.min(w.start, total));
    sliceEnd = Math.min(total, Math.max(w.end, sliceStart));
    if (sliceEnd === sliceStart && total > 0) sliceEnd = Math.min(total, sliceStart + 1);
  }
  const shown = sliceStart === 0 && sliceEnd === total ? messages : messages.slice(sliceStart, sliceEnd);
  let lastDay = w && sliceStart > 0 ? dayFmt.format(new Date(messages[sliceStart - 1].createdAt)) : '';
  return (
    <div className="feed-wrap">
      <div
        ref={ref}
        className="script-feed"
        data-channel={channelId ?? undefined}
        data-total={total}
        style={w ? { overflowAnchor: 'none' } : undefined}
        onScroll={onScroll}
        {...longPress.handlers}
        role="log"
        aria-live="polite"
        aria-busy={loading}
      >
        <div className="feed-top">
          {olderFailed ? (
            <>
              <span role="alert">{t('team.olderFailed')}</span>
              <button type="button" className="link-btn feed-retry" disabled={loading} onClick={requestOlder}>
                {t('team.sync.retry')}
              </button>
            </>
          ) : hasOlder ? (
            loading ? t('team.loadingOlder') : t('team.scrollForOlder')
          ) : messages.length > 0 ? (
            t('team.beginning')
          ) : null}
        </div>
        {messages.length === 0 && !loading ? <div className="feed-empty">{t('team.empty')}</div> : null}
        {w && w.topPad > 0 ? <div className="feed-pad" style={{ height: w.topPad }} aria-hidden="true" /> : null}
        {shown.map((m: Message) => {
          // A matched local partner may have a different name, provider image or model now.
          const partner = m.imported ? undefined : byId.get(m.authorId);
          const day = dayFmt.format(new Date(m.createdAt));
          const showDay = day !== lastDay;
          const divider = showDay ? <div className="feed-day">{day}</div> : null;
          lastDay = day;
          if (channelId && m.channelId !== channelId) {
            return <div key={m.id} data-mid={m.id} data-noquote className="msg-row">
              {divider}
              <div className="script-entry script-other">
                <div className="script-body">
                  <div className="script-meta">
                    <span className="script-speaker">{m.authorName}</span>
                    <span className="script-time num">{hm(m.createdAt)}</span>
                    <span className="feed-device">{t('search.archive')} {threadNames?.get(m.channelId)}</span>
                  </div>
                  {messageBody(m)}
                </div>
              </div>
            </div>;
          }
          // S103: a finished round summary is drawn as a summary card instead of a normal reply.
          // The matching collaboration row supplies version / readAt / createdAt; if it is not in
          // the loaded window the card still shows the message body, just without mark-read.
          if (m.kind === 'summary') {
            const row = summaryForMessage(summaries, m.id);
            // S159: a responder-written summary shows which model actually wrote it.
            // S159: summaries written by the responder model have no partner author (authorPartnerId null).
            const responderSource = row && !row.authorPartnerId ? (row.responder ?? m.avatar ?? null) : null;
            const authorName = responderSource
              ? t('summary.authorResponder')
              : partner
                ? teamDisplayName(channel, partner)
                : m.authorName || t('team.unknownAuthor');
            const state = row ? readStates?.[row.roundId] : undefined;
            return (
              <div key={m.id} data-mid={m.id} data-seq={m.channelSeq} className={rowClass(m.channelSeq)}>
                {divider}
                <div className="script-summary">
                  <SummaryCard
                    summary={
                      row ?? {
                        roundId: '',
                        version: 0,
                        body: m.text,
                        createdAt: m.createdAt,
                        readAt: null,
                      }
                    }
                    authorName={authorName}
                    responder={responderSource}
                    marking={state?.marking ?? false}
                    readError={state?.error ?? null}
                    onMarkRead={row && onMarkRead ? onMarkRead : undefined}
                    noReadAction={!row}
                  />
                </div>
              </div>
            );
          }
          const crossTeam = crossTeamInfo(m);
          if (crossTeam) {
            // S213 (#123 B4): message forwarded from another team. Shown as a notice card with the
            // source snapshot (the source partner is not a member of this channel, so never looked
            // up in byId); a malformed crossTeam field falls through to the ordinary message row.
            const target = crossTeam.targetPartnerId ? byId.get(crossTeam.targetPartnerId) : undefined;
            // S213 rework: a text starting with a full-width opening bracket looks indented because the
            // glyph keeps ~0.6em of blank left bearing; hang it so the body lines share one left edge.
            const hang = /^[「『（【《〈“‘［｛〔]/.test(m.text ?? '');
            return (
              <div key={m.id} data-mid={m.id} data-seq={m.channelSeq} className={rowClass(m.channelSeq)}>
                {divider}
                <div className="cross-team-card" role="note">
                  <span className="cross-team-badge">{t('team.crossTeam.badge')}</span>
                  <div className="cross-team-body">
                    <div className="cross-team-head">
                      <span className="cross-team-from">
                        {t('team.crossTeam.from', { team: crossTeam.sourceTeamName, name: crossTeam.sourcePartnerName })}
                      </span>
                      {target ? (
                        <span className="cross-team-to">{t('team.crossTeam.to', { name: teamDisplayName(channel, target) })}</span>
                      ) : null}
                      <span className="script-time num">{hm(m.createdAt)}</span>
                    </div>
                    <div className={hang ? 'cross-team-text cross-team-hang' : 'cross-team-text'}>{m.text}</div>
                  </div>
                </div>
              </div>
            );
          }
          if (m.kind === 'responder') {
            // S159: progress reply written by the team's responder model (author 'system', avatar = model).
            const responderChip = m.avatar === 'steps' ? t('responder.model.steps') : responderModelLabel(m.avatar);
            return (
              <div key={m.id} data-mid={m.id} data-seq={m.channelSeq} className={rowClass(m.channelSeq)}>
                {divider}
                <div className="feed-notice feed-responder" role="note">
                  <span className="responder-chip">
                    {t('responder.badge')}
                    {responderChip ? ` · ${responderChip}` : ''}
                  </span>
                  <span>{m.text}</span>
                  <span className="script-time num">{hm(m.createdAt)}</span>
                </div>
              </div>
            );
          }
          if (isOwnAuthor(m.authorId)) {
            return (
              <div key={m.id} data-mid={m.id} data-seq={m.channelSeq} className={rowClass(m.channelSeq)}>
                {divider}
                <div className="script-user">
                  {/* S86: the quote button sits inside the message card's top-right inner corner. */}
                  {quoteBtn(m)}
                  <UserBadge />
                  <div className="script-body">
                    <div className="script-meta">
                      <span className="script-speaker">{myName}</span>
                      {!!m.recipientIds?.length && <span className="feed-device">{t('home.sendTo')} {m.recipientIds.map(id => {
                        const target = byId.get(id);
                        return target ? teamDisplayName(channel, target) : t('team.unknownAuthor');
                      }).join(', ')}</span>}
                      <span className="script-time num">{hm(m.createdAt)}</span>
                      {ownDevice && m.deviceId !== ownDevice ? <span className="feed-device">{t('team.otherDevice')}</span> : null}
                    </div>
                    {quoted(m)}
                    {messageBody(m)}
                  </div>
                </div>
              </div>
            );
          }
          if (m.authorId === SYSTEM_ID) {
            // A one-line notice, not a speaker: written in the app's language with the partner's nickname.
            const about = byId.get(m.avatar);
            return (
              <div key={m.id} data-mid={m.id} data-seq={m.channelSeq} className={rowClass(m.channelSeq)}>
                {divider}
                <div className="feed-notice" role="note">
                  {about ? <PartnerBadge partner={about} /> : null}
                  <span>{about && MEMORY_CLEARED.test(m.text) ? t('partner.forgetDone', { name: teamDisplayName(channel, about) }) : m.text}</span>
                  <span className="script-time num">{hm(m.createdAt)}</span>
                </div>
              </div>
            );
          }
          // S88b: partner replies (known or unknown author) share one entry so the steps toggle can
          // live in the top row next to the time while the expanded card stays under the body.
          return (
            <PartnerEntry
              key={m.id}
              m={m}
              partner={partner}
              channel={channel}
              byId={byId}
              run={replySteps[m.id] ?? null}
              focused={mark === m.channelSeq}
              day={showDay ? day : null}
              onQuote={onQuote ?? null}
              onShare={openShare}
              onSaveSkill={openSaveSkill}
            />
          );
        })}
        {w && w.bottomPad > 0 ? <div className="feed-pad" style={{ height: w.bottomPad }} aria-hidden="true" /> : null}
      </div>
      {showJump ? (
        <button type="button" className="btn sm feed-jump" onClick={jump}>
          {t('team.jumpLatest')}
        </button>
      ) : null}
      {onQuote ? <SelectionQuote root={ref} onPick={pickSelection} /> : null}
      {longPress.point && pressTarget && onQuote ? (
        <QuotePop
          x={longPress.point.x}
          y={longPress.point.y}
          label={t('quote.action')}
          onPick={pickPressQuote}
          onDismiss={longPress.dismiss}
        />
      ) : null}
      {shareOpen ? (
        <ShareDialog content={shareOpen.content} initialTheme={shareOpen.initialTheme} onClose={() => setShareOpen(null)} />
      ) : null}
      {saveSkillText !== null ? <SaveSkillDialog text={saveSkillText} onClose={() => setSaveSkillText(null)} /> : null}
    </div>
  );
}
