// S162 (#42): build the "分享卡" poster content from a partner reply (pure, no DOM, offline testable).

import type { Channel, Message, RunSteps } from '../../../../../protocol/index';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { stepKey } from '@/lib/activity';
import { parseMemoryProposals } from '@/lib/memoryProposals';
import { stripQuestionBlocks } from '@/lib/questionBlocks';
import { stripSubmissionBlocks } from '@/lib/submissionBlocks';
import {
  SHARE_CARD_MAX_CHIP_TEXT,
  SHARE_CARD_MAX_CHIPS,
  SHARE_CARD_MAX_TITLE,
  SHARE_CARD_MAX_TEXT,
  type ShareCardChip,
  type ShareCardPayload,
  type ShareCardProcess,
} from '../../../shared/shareCard';

export type ShareT = (key: MessageKey, vars?: Record<string, string | number>) => string;

const TITLE_LINE_MAX = 80;

// --- redaction -------------------------------------------------------------------------------
// The poster is meant to be posted publicly, so anything that looks like a credential or a
// personal home directory is masked before it ever reaches the card or the copied text.

/** `C:\Users\<name>` / `C:/Users/<name>` → `~` (the rest of the path is kept). */
const WIN_HOME = /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>|:*?]+/gi;
/** `/Users/<name>` and `/home/<name>` → `~` (only when not part of a longer path like `/opt/home/x`). */
const UNIX_HOME = /(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[^/\s"'<>:]+/g;
/** `https://user:pass@host` → `https://***@host`. */
const URL_CREDENTIAL = /\b([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi;
/** `Authorization: Bearer xxx` / `Authorization=Basic xxx` → `Authorization: ***`. */
const AUTH_HEADER = /\b(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"'&,;)}\]]+/gi;
/** `Bearer xxx` / `Basic xxx` → `Bearer ***`. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
/** `api_key: xxx`, `token=xxx`, `password: xxx` … → `api_key: ***`. */
const NAMED_SECRET =
  /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|token|password|passwd|pwd)\b(\s*["']?\s*[:=]\s*["']?)([^\s"'&,;)}\]]+)["']?/gi;
/** Well-known key shapes → keep the prefix, mask the rest. */
const KEY_SHAPE =
  /\b(sk-(?:(?:ant|proj)-)?|sk_live_|sk_test_|ghp_|gho_|ghu_|github_pat_|xox[baprs]-|hf_|npm_|glpat-)[A-Za-z0-9_-]{6,}/g;
const GOOGLE_KEY = /\bAIza[0-9A-Za-z_-]{20,}/g;
const AWS_KEY = /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g;

export function redactShareText(text: string): string {
  return text
    .replace(URL_CREDENTIAL, '$1***@')
    .replace(AUTH_HEADER, '$1***')
    .replace(AUTH_SCHEME, '$1 ***')
    .replace(NAMED_SECRET, (_match: string, name: string, sep: string) => `${name}${sep.replace(/["']/g, '')}***`)
    .replace(KEY_SHAPE, '$1***')
    .replace(GOOGLE_KEY, 'AIza***')
    .replace(AWS_KEY, '$1***')
    .replace(WIN_HOME, '~')
    .replace(UNIX_HOME, '~');
}

// --- content ---------------------------------------------------------------------------------

/** A reply in a team room without its 【提问】/【提交】/【记忆提议】 blocks, and what those were. */
export function answerParts(m: Pick<Message, 'text' | 'imported'>, inTeamRoom: boolean) {
  if (!inTeamRoom || m.imported) return { body: m.text, questions: 0, submissions: 0, proposals: [] };
  const asked = stripQuestionBlocks(m.text);
  const submitted = stripSubmissionBlocks(asked.body);
  const parsed = parseMemoryProposals(submitted.body);
  return {
    body: parsed ? parsed.body : submitted.body,
    questions: asked.count,
    submissions: submitted.count,
    proposals: parsed ? parsed.proposals : [],
  };
}

/** The reply text as the feed shows it. */
export function visibleAnswerText(m: Pick<Message, 'text' | 'imported'>, channel: Channel | null): string {
  return answerParts(m, channel?.kind === 'team' && !!channel.teamId).body;
}

/** First non-empty line of the question, spaces collapsed, at most ~80 characters. */
export function firstLineTitle(text: string, max: number = TITLE_LINE_MAX): string {
  const line = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l.length > 0) ?? '';
  const chars = Array.from(line);
  if (chars.length <= max) return line;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** Chip text is validated in UTF-16 units by main (parseShareCardPayload); never split a surrogate pair. */
function clipChipText(label: string): string {
  let out = '';
  for (const ch of label) {
    if (out.length + ch.length > SHARE_CARD_MAX_CHIP_TEXT) break;
    out += ch;
  }
  return out;
}

/** "What it did": the thinking time plus each step label with how often it appeared. */
export function processOfRun(run: Pick<RunSteps, 'thinkingSeconds' | 'steps'> | null, t: ShareT): ShareCardProcess | null {
  if (!run) return null;
  const chips: ShareCardChip[] = [];
  const thinking = typeof run.thinkingSeconds === 'number' && run.thinkingSeconds > 0 ? t('share.thinking', { n: Math.round(run.thinkingSeconds) }) : null;
  if (thinking) chips.push({ text: thinking, count: 0 });
  const counts = new Map<string, number>();
  for (const step of run.steps ?? []) {
    const key = stepKey(step);
    const label = key ? t(key) : step;
    if (!label) continue;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  for (const [label, count] of counts) {
    if (chips.length >= SHARE_CARD_MAX_CHIPS) break;
    chips.push({ text: clipChipText(label), count });
  }
  return chips.length > 0 ? { title: t('share.processTitle'), chips } : null;
}

export interface ShareCardInput {
  /** The partner reply being shared. */
  answer: Message;
  /** The nearest earlier message written by the user, if any. */
  question: Message | null;
  /** Display name of the partner (team nickname or partner name). */
  speaker: string;
  /** Already-formatted "model · effort" pill, or null. */
  meta: string | null;
  run: Pick<RunSteps, 'thinkingSeconds' | 'steps'> | null;
  /** Date shown on the card (localized long date). */
  dateLabel: string;
  /** Channel of the conversation, used only to strip team-only blocks from the answer. */
  channel: Channel | null;
  t: ShareT;
}

export function buildSharePayload(input: ShareCardInput): ShareCardPayload {
  const { answer, question, speaker, dateLabel, t } = input;
  const questionText = question ? redactShareText(question.text).trim() : '';
  const questionOut = questionText ? questionText.slice(0, SHARE_CARD_MAX_TEXT) : null;
  const attachments = question?.attachments?.length ?? 0;
  const questionNote = questionOut && attachments > 0 ? t('share.attachments', { n: attachments }) : null;
  const answerOut = redactShareText(visibleAnswerText(answer, input.channel)).trim().slice(0, SHARE_CARD_MAX_TEXT);
  const fallbackTitle = `${speaker} · ${dateLabel}`;
  const title = (questionOut ? firstLineTitle(questionOut) : '') || fallbackTitle;
  const meta = input.meta ? input.meta.trim() || null : null;
  return {
    version: 1,
    title: title.slice(0, SHARE_CARD_MAX_TITLE),
    speaker,
    dateLabel,
    meta,
    question: questionOut,
    questionNote,
    answer: answerOut,
    process: processOfRun(input.run, t),
  };
}

/** 「复制文字」: a plain Markdown draft — the question quoted, then the (redacted) answer. */
export function shareCopyText(payload: ShareCardPayload): string {
  const parts: string[] = [];
  if (payload.question) {
    const quote = payload.question
      .split(/\r?\n/)
      .map((l) => (l.length > 0 ? `> ${l}` : '>'))
      .join('\n');
    parts.push(payload.questionNote ? `${quote}\n>\n> ${payload.questionNote}` : quote);
  }
  parts.push(payload.answer);
  return parts.join('\n\n');
}

/** `YYYYMMDD-HHmm` in local time, used in the suggested file name. */
export function shareFileStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** e.g. `分享卡-20261218-1530.png`; main sanitizes it again before showing the save dialog. */
export function shareFileName(stamp: string, t: ShareT): string {
  return t('share.fileName', { stamp });
}

export interface ShareDialogContent {
  payload: ShareCardPayload;
  text: string;
  fileName: string;
}

// --- question pairing ------------------------------------------------------------------------

const OWNER_ID = 'owner';
const SYSTEM_ID = 'system';

/**
 * S162 (#42): for each partner reply, the nearest earlier message the user wrote. System notices
 * and summary rows are skipped so a `summary_request` written by the owner never becomes the
 * question of the reply that follows it.
 */
export function shareQuestions(messages: Message[]): Map<string, Message> {
  const map = new Map<string, Message>();
  let own: Message | null = null;
  for (const msg of messages) {
    if (msg.authorId === SYSTEM_ID) continue;
    if (msg.kind === 'summary' || msg.kind === 'summary_request') continue;
    if (msg.authorId === OWNER_ID) {
      own = msg;
      continue;
    }
    if (own) map.set(msg.id, own);
  }
  return map;
}

/** Everything the dialog (and the hidden render window) needs for one reply. */
export function buildShareContent(input: ShareCardInput, when: Date = new Date()): ShareDialogContent {
  const payload = buildSharePayload(input);
  return { payload, text: shareCopyText(payload), fileName: shareFileName(shareFileStamp(when), input.t) };
}
