// S103: reading round summaries (protocol「轮次总结」/ research/summary-design.md §5).
// Pure helpers only: splitting a summary body into its three sections (tolerant of heading
// variants), counting lines for the collapse threshold, the short lead text used in「待你拍板」,
// and the plain-language copy for the service's summary failure reasons.

import type { ActivityPhase, DirectActivity, Message, SummaryRow } from '../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';

export type SummarySectionKey = 'conclusion' | 'undecided' | 'next';

export interface SummarySection {
  key: SummarySectionKey;
  body: string;
}

export interface ParsedSummary {
  /** Text before the first recognised heading; only shown when sections exist and it isn't blank. */
  preamble: string;
  sections: SummarySection[];
  /** False when no recognised heading was found — render the whole body as Markdown. */
  hasSections: boolean;
}

/** Fixed order the three sections are rendered in. */
export const SUMMARY_SECTION_ORDER: SummarySectionKey[] = ['conclusion', 'undecided', 'next'];

export const SUMMARY_SECTION_KEYS: Record<SummarySectionKey, MessageKey> = {
  conclusion: 'summary.section.conclusion',
  undecided: 'summary.section.undecided',
  next: 'summary.section.next',
};

// Tolerates `#` to `####`, leading/trailing whitespace, optional space after the hashes, and
// half/full-width colons (with or without content on the same line). Also accepts the traditional
// forms of the three titles in case a partner writes them.
const HEADING = /^\s{0,3}#{1,4}\s*(结论|結論|还没决定的事|還沒決定的事|下一步)\s*(?:[:：]\s*)?(.*?)\s*$/;

const SECTION_OF: Record<string, SummarySectionKey> = {
  结论: 'conclusion',
  結論: 'conclusion',
  还没决定的事: 'undecided',
  還沒決定的事: 'undecided',
  下一步: 'next',
};

/**
 * Split a summary body into its three sections. Headings written as `#`..`####` + one of the fixed
 * titles (any surround whitespace, `:` or `：`) start a section; everything else stays as Markdown
 * inside the current section. No heading at all → `hasSections: false` and the whole body is the
 * preamble (the card renders it as one Markdown block). Duplicate headings keep the first one.
 */
export function parseSummary(body: string | null | undefined): ParsedSummary {
  const text = String(body ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const pre: string[] = [];
  const found: { key: SummarySectionKey; lines: string[] }[] = [];
  const seen = new Set<SummarySectionKey>();
  let cur: { key: SummarySectionKey; lines: string[] } | null = null;
  let started = false;
  for (const line of lines) {
    const m = HEADING.exec(line);
    const key = m ? SECTION_OF[m[1]] : undefined;
    if (m && key) {
      started = true;
      // A repeated title is dropped (its lines are ignored until the next heading).
      if (seen.has(key)) {
        cur = null;
        continue;
      }
      seen.add(key);
      cur = { key, lines: m[2] ? [m[2]] : [] };
      found.push(cur);
    } else if (cur) {
      cur.lines.push(line);
    } else if (!started) {
      pre.push(line);
    }
  }
  return {
    preamble: pre.join('\n').trim(),
    sections: found.map((s) => ({ key: s.key, body: s.lines.join('\n').trim() })),
    hasSections: found.length > 0,
  };
}

/** Number of non-empty lines in a body. */
export function summaryLineCount(body: string | null | undefined): number {
  return String(body ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '').length;
}

/** Whole-card line threshold: longer cards start collapsed (design §5.1). */
export const SUMMARY_COLLAPSE_LINES = 4;

/** Whether a summary card should offer the「全文」toggle. */
export function isSummaryCollapsible(body: string | null | undefined): boolean {
  return summaryLineCount(body) > SUMMARY_COLLAPSE_LINES;
}

/**
 * Lines shown while collapsed: the first few non-empty lines of the「结论」section; if there is no
 * conclusion section (or it's blank) the first lines of the body.
 */
export function summaryCollapsedLines(body: string | null | undefined, maxLines = 2): string[] {
  const parsed = parseSummary(body);
  const conclusion = parsed.sections.find((s) => s.key === 'conclusion');
  const source = conclusion && conclusion.body.trim() ? conclusion.body : parsed.preamble || String(body ?? '');
  return source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .slice(0, maxLines);
}

const EMPTY_LINE = /^(无|無|没有|沒有|none|nothing|n\/a|-)\.?$/i;

/** Strip markdown decorations from a single line for the short lead text. */
function plainLine(line: string): string {
  return line
    .replace(/^\s{0,3}#{1,6}\s*/, '')
    .replace(/^\s{0,3}>\s?/, '')
    .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, '')
    .replace(/`{1,3}|\*\*|__|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstMeaningful(text: string): string {
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = plainLine(raw);
    if (line && !EMPTY_LINE.test(line)) return line;
  }
  return '';
}

/**
 * Short text for「待你拍板」/ nav bars: the first line of the「结论」section (skipping a lone「无」),
 * else the first non-empty line of the body, truncated to `max` characters with an ellipsis.
 */
export function summaryLead(body: string | null | undefined, max = 40): string {
  const parsed = parseSummary(body);
  let line = '';
  if (parsed.hasSections) {
    for (const key of SUMMARY_SECTION_ORDER) {
      const sec = parsed.sections.find((s) => s.key === key);
      if (!sec) continue;
      const found = firstMeaningful(sec.body);
      if (found) {
        line = found;
        break;
      }
    }
    if (!line) line = firstMeaningful(parsed.preamble);
  } else {
    line = firstMeaningful(parsed.preamble);
  }
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

// ── Failure reasons ──

export type SummaryFailureReason = 'provider_failed' | 'interrupted' | 'partner_removed_from_team' | 'partner_forgotten';

export const SUMMARY_FAILURE_REASONS: SummaryFailureReason[] = [
  'provider_failed',
  'interrupted',
  'partner_removed_from_team',
  'partner_forgotten',
];

const FAILURE_KEYS: Record<SummaryFailureReason, MessageKey> = {
  provider_failed: 'summary.fail.provider_failed',
  interrupted: 'summary.fail.interrupted',
  partner_removed_from_team: 'summary.fail.partner_removed_from_team',
  partner_forgotten: 'summary.fail.partner_forgotten',
};

/** i18n key for a summary_job failure_reason (unknown / missing → a generic plain sentence). */
export function summaryFailureKey(reason: string | null | undefined): MessageKey {
  if (reason && reason in FAILURE_KEYS) return FAILURE_KEYS[reason as SummaryFailureReason];
  return 'summary.fail.generic';
}

/**
 * The service's summary_job failure_reason is not carried by DirectActivity, so the renderer
 * derives the plain reason from what the lane shows plus visible clues:
 * - the author partner left the team → partner_removed_from_team;
 * - a memory-cleared system notice for that partner appeared after the request → partner_forgotten;
 * - the lane was interrupted → interrupted;
 * - a failed run whose last provider step is `provider.interrupted` → interrupted;
 * - any other failed run → provider_failed.
 */
export function inferSummaryFailure(input: {
  phase: ActivityPhase;
  partnerInTeam: boolean;
  forgottenSinceStart?: boolean;
  steps?: string[];
}): SummaryFailureReason | null {
  const { phase } = input;
  if (phase !== 'failed' && phase !== 'interrupted') return null;
  if (!input.partnerInTeam) return 'partner_removed_from_team';
  if (input.forgottenSinceStart) return 'partner_forgotten';
  if (phase === 'interrupted') return 'interrupted';
  const steps = input.steps ?? [];
  const last = steps[steps.length - 1] ?? '';
  if (last === 'provider.interrupted') return 'interrupted';
  return 'provider_failed';
}

/** True when this summary row can be shown and counted (the service omits messageId for hidden ones). */
export function visibleSummary(row: SummaryRow | null | undefined): row is SummaryRow & { messageId: string } {
  return !!row && typeof row.messageId === 'string' && row.messageId !== '';
}

/** Fresh requestId for svc:requestSummary / svc:markSummaryRead (uuid when available). */
export function newRequestId(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The latest unread summary of a collaboration snapshot (summaries are newest first). */
export function latestUnreadSummary(summaries: SummaryRow[] | null | undefined): (SummaryRow & { messageId: string }) | null {
  const list = summaries ?? [];
  for (const row of list) if (visibleSummary(row) && row.readAt == null) return row;
  return null;
}

/** Number of unread summaries in a collaboration snapshot (old services without the field → 0). */
export function unreadSummaryCount(c: { unreadSummaries?: number } | null | undefined): number {
  const n = c?.unreadSummaries;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Unread summaries count as ONE item everywhere a number is shown (drawer tab「给你的 (N)」,
 * nav「团队 N」, home「待你拍板 · N」): 「看过了」 marks the latest and every earlier unread version
 * read together, so they fold away as one item. Old services without the field → 0.
 */
export function summaryAskCount(c: { unreadSummaries?: number } | null | undefined): number {
  return unreadSummaryCount(c) > 0 ? 1 : 0;
}

const PREVIEW_TITLES: Record<SummarySectionKey, string> = {
  conclusion: '结论',
  undecided: '还没决定的事',
  next: '下一步',
};

/**
 * Flatten a summary into a one-line preview for team cards on the home screen: every section
 * title is followed by a full-width colon, e.g. 「结论：先合入 S96… 还没决定的事：无 下一步：…」.
 * `titles` lets the caller pass localized titles (see SUMMARY_SECTION_KEYS).
 */
export function summaryPreview(
  body: string | null | undefined,
  titles?: Partial<Record<SummarySectionKey, string>>,
): string {
  const parsed = parseSummary(body);
  const flat = (text: string): string =>
    String(text ?? '')
      .split(/\r?\n/)
      .map(plainLine)
      .filter((l) => l !== '')
      .join(' ');
  if (!parsed.hasSections) return flat(parsed.preamble);
  const parts: string[] = [];
  const pre = flat(parsed.preamble);
  if (pre) parts.push(pre);
  for (const key of SUMMARY_SECTION_ORDER) {
    const sec = parsed.sections.find((s) => s.key === key);
    if (!sec) continue;
    const title = titles?.[key] ?? PREVIEW_TITLES[key];
    const text = flat(sec.body);
    parts.push(`${title}：${text}`);
  }
  return parts.join(' ');
}

/** Find the summary row that belongs to a chat message (by messageId). */
export function summaryForMessage(summaries: SummaryRow[] | null | undefined, messageId: string): SummaryRow | null {
  for (const row of summaries ?? []) if (row.messageId === messageId) return row;
  return null;
}

// ── Live status of a running / failed summary (TeamLiveStatus) ──

export interface SummaryLaneContext {
  /** Message ids of kind="summary_request" in the channel (a summary run's messageId matches one). */
  requestIds: Set<string>;
  /** Partner ids that are still on the team. */
  memberIds: Set<string>;
  /** Partner ids whose 「…的记忆已清空」 notice appeared after the latest summary request. */
  forgottenIds: Set<string>;
}

/** Build the lane context from the channel's loaded messages and current team members. */
export function summaryLaneContext(messages: Message[], memberIds: Iterable<string>): SummaryLaneContext {
  const requestIds = new Set<string>();
  const forgottenIds = new Set<string>();
  let lastRequestSeq = -1;
  for (const m of messages) {
    if (m.kind === 'summary_request') {
      requestIds.add(m.id);
      if (typeof m.channelSeq === 'number' && m.channelSeq > lastRequestSeq) lastRequestSeq = m.channelSeq;
    }
  }
  if (lastRequestSeq >= 0) {
    for (const m of messages) {
      if (
        m.authorId === 'system' &&
        typeof m.channelSeq === 'number' &&
        m.channelSeq > lastRequestSeq &&
        typeof m.avatar === 'string' &&
        m.avatar !== '' &&
        m.text.endsWith('的记忆已清空')
      ) {
        forgottenIds.add(m.avatar);
      }
    }
  }
  return { requestIds, memberIds: new Set(memberIds), forgottenIds };
}

/** The summary request message id carried by this activity lane (current run or first queued run). */
export function summaryRequestOfActivity(a: DirectActivity, ctx: SummaryLaneContext | null | undefined): string | null {
  if (!ctx) return null;
  if (a.messageId && ctx.requestIds.has(a.messageId)) return a.messageId;
  for (const q of a.queue ?? []) if (q.messageId && ctx.requestIds.has(q.messageId)) return q.messageId;
  return null;
}
