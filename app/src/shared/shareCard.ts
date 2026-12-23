// S162 (#42): "分享卡" poster payload shared by renderer, preload and main.
// Main never trusts the renderer: every value that crosses IPC is checked here and anything
// unexpected is rejected as INVALID (never coerced or truncated).

export type ShareCardTheme = 'light' | 'dark';

export const SHARE_CARD_THEMES: readonly ShareCardTheme[] = ['light', 'dark'];

/** Logical width of the poster in CSS pixels (height follows the content). */
export const SHARE_CARD_WIDTH = 390;
export const SHARE_CARD_MAX_TITLE = 300;
export const SHARE_CARD_MAX_TEXT = 200_000;
export const SHARE_CARD_MAX_CHIPS = 40;
export const SHARE_CARD_MAX_CHIP_TEXT = 60;
export const SHARE_CARD_MAX_SIDE = 12_000;
export const SHARE_CARD_MAX_FILE_NAME = 80;
/** Upper bound of the `复制文字` text: a maximum-length question quoted line by line (at most 2× plus the note), a blank line and a maximum-length answer. */
export const SHARE_CARD_MAX_COPY_TEXT = SHARE_CARD_MAX_TEXT * 3 + 1000;

/** One small capsule in the "what it did" row. `count` 0 means no number is drawn. */
export interface ShareCardChip {
  text: string;
  count: number;
}

export interface ShareCardProcess {
  title: string;
  chips: ShareCardChip[];
}

export interface ShareCardPayload {
  version: 1;
  title: string;
  speaker: string;
  dateLabel: string;
  /** "model · effort" pill; null hides the pill. */
  meta: string | null;
  /** Redacted question text; null when the reply had no earlier user message. */
  question: string | null;
  /** Small note under the question bubble (e.g. attachments count); null hides it. */
  questionNote: string | null;
  /** Redacted answer body (Markdown). */
  answer: string;
  process: ShareCardProcess | null;
}

export interface ShareCardOptions {
  theme: ShareCardTheme;
  showQuestion: boolean;
  showProcess: boolean;
}

export const DEFAULT_SHARE_CARD_OPTIONS: ShareCardOptions = {
  theme: 'light',
  showQuestion: true,
  showProcess: true,
};

export interface ShareCardSize {
  width: number;
  height: number;
}

/** True only when a well-formed size was rejected because the poster is taller than SHARE_CARD_MAX_SIDE. */
export function shareCardIsTooLarge(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  const { width, height } = o;
  if (typeof width !== 'number' || typeof height !== 'number') return false;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
  return Math.round(width) === SHARE_CARD_WIDTH && Math.round(height) > SHARE_CARD_MAX_SIDE;
}

export type ShareCardErrorCode =
  | 'FORBIDDEN'
  | 'INVALID'
  | 'BUSY'
  | 'CANCELLED'
  | 'TOO_LARGE'
  | 'UNAVAILABLE'
  | 'FAILED';

export type ShareCardResult = { ok: true; data: null } | { ok: false; code: ShareCardErrorCode };

/** What the hidden render window (?window=share-card) needs for one capture. */
export interface ShareCardRenderTask {
  payload: ShareCardPayload;
  options: ShareCardOptions;
}

export type ShareCardTaskResult =
  | { ok: true; data: ShareCardRenderTask }
  | { ok: false; code: ShareCardErrorCode };

export interface ShareCardBridge {
  /** Main window: save dialog, then render the poster and write the PNG. */
  save(payload: unknown, options: unknown, fileName: unknown): Promise<ShareCardResult>;
  /** Main window: render the poster and put the PNG on the clipboard. */
  copyImage(payload: unknown, options: unknown): Promise<ShareCardResult>;
  /** Main window: plain-text copy of the share (Markdown draft). */
  copyText(text: unknown): Promise<ShareCardResult>;
  /** Hidden render window: the payload and options main is currently rendering. */
  payload(): Promise<ShareCardTaskResult>;
  /** Hidden render window: measured CSS size of the poster; main captures after this. */
  ready(size: unknown): Promise<ShareCardResult>;
}

export function isShareCardTheme(value: unknown): value is ShareCardTheme {
  return value === 'light' || value === 'dark';
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  return value;
}

function nullableText(value: unknown, max: number): { ok: true; value: string | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  const checked = text(value, max);
  return checked === null ? { ok: false } : { ok: true, value: checked };
}

export function parseShareCardPayload(raw: unknown): ShareCardPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.version !== 1) return null;
  const title = text(o.title, SHARE_CARD_MAX_TITLE);
  const speaker = text(o.speaker, 120);
  const dateLabel = text(o.dateLabel, 60);
  const answer = text(o.answer, SHARE_CARD_MAX_TEXT);
  if (title === null || title.length === 0 || speaker === null || dateLabel === null || answer === null) return null;
  const meta = nullableText(o.meta, 120);
  const question = nullableText(o.question, SHARE_CARD_MAX_TEXT);
  const questionNote = nullableText(o.questionNote, 120);
  if (!meta.ok || !question.ok || !questionNote.ok) return null;
  if (question.value === null && questionNote.value !== null) return null;

  let process: ShareCardProcess | null = null;
  if (o.process !== null) {
    if (!o.process || typeof o.process !== 'object' || Array.isArray(o.process)) return null;
    const p = o.process as Record<string, unknown>;
    const processTitle = text(p.title, SHARE_CARD_MAX_CHIP_TEXT);
    const chipsRaw = p.chips;
    if (processTitle === null || processTitle.length === 0) return null;
    if (!Array.isArray(chipsRaw) || chipsRaw.length > SHARE_CARD_MAX_CHIPS) return null;
    const chips: ShareCardChip[] = [];
    for (const item of chipsRaw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const c = item as Record<string, unknown>;
      const chipText = text(c.text, SHARE_CARD_MAX_CHIP_TEXT);
      const count = c.count;
      if (chipText === null || chipText.length === 0) return null;
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 9999) return null;
      chips.push({ text: chipText, count });
    }
    process = { title: processTitle, chips };
  }

  return {
    version: 1,
    title,
    speaker,
    dateLabel,
    meta: meta.value,
    question: question.value,
    questionNote: questionNote.value,
    answer,
    process,
  };
}

export function parseShareCardOptions(raw: unknown): ShareCardOptions | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!isShareCardTheme(o.theme)) return null;
  if (typeof o.showQuestion !== 'boolean' || typeof o.showProcess !== 'boolean') return null;
  return { theme: o.theme, showQuestion: o.showQuestion, showProcess: o.showProcess };
}

export function parseShareCardSize(raw: unknown): ShareCardSize | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const { width, height } = o;
  if (typeof width !== 'number' || !Number.isFinite(width) || typeof height !== 'number' || !Number.isFinite(height)) {
    return null;
  }
  const w = Math.round(width);
  const h = Math.round(height);
  if (w !== SHARE_CARD_WIDTH || h < 1 || h > SHARE_CARD_MAX_SIDE) return null;
  return { width: w, height: h };
}

/** Default file name for the save dialog: no path separators or control characters, always ends with .png. */
export function sanitizeShareFileName(raw: unknown): string {
  const base = typeof raw === 'string' ? raw : '';
  // Only the last path segment survives: `..\..\evil/name` becomes `name.png`.
  const segments = base.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.' && s !== '..');
  const last = segments.length > 0 ? segments[segments.length - 1] : '';
  // eslint-disable-next-line no-control-regex
  let name = last.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  name = name.replace(/^\.+/, '').trim();
  if (!name) return 'Tellurion-share.png';
  if (!/\.png$/i.test(name)) name = `${name}.png`;
  if (name.length > SHARE_CARD_MAX_FILE_NAME) name = `${name.slice(0, SHARE_CARD_MAX_FILE_NAME - 4).trimEnd()}.png`;
  return name;
}

export function isShareCardErrorCode(value: unknown): value is ShareCardErrorCode {
  return (
    value === 'FORBIDDEN' ||
    value === 'INVALID' ||
    value === 'BUSY' ||
    value === 'CANCELLED' ||
    value === 'TOO_LARGE' ||
    value === 'UNAVAILABLE' ||
    value === 'FAILED'
  );
}
