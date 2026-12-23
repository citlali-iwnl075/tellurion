import { extname } from 'node:path';

/**
 * Attachment limits, error codes and the allowed-extension whitelist
 * (design: `research/attach-quote-design.md` §2.3 and §6, all Q1–Q10 = A).
 *
 * Pure module: no fs, no Electron, safe to import from anywhere in the main
 * process (and from tests).
 *
 * Error codes (returned instead of thrown, never carrying a path or content):
 *  - INVALID_PATH        input is not a non-empty absolute path (or has NUL)
 *  - NOT_FOUND           path does not exist
 *  - NOT_FILE            path is a directory / device / other non-regular file
 *  - SYMLINK             path (or the resolved target) is a symbolic link
 *  - NAME_TOO_LONG       file name is longer than MAX_NAME_CHARS characters
 *  - UNSUPPORTED_TYPE    no extension, or extension not in ATTACHMENT_TYPES
 *                        (this is also what executable types, zip/rar/7z,
 *                        svg and audio get this phase — §6: archives and svg
 *                        rejected; audio is deferred until a kind /
 *                        transcription path exists, see §2.3. S426: PDF is
 *                        accepted now and only its extracted text is kept.)
 *  - TOO_LARGE           a single file is larger than MAX_ATTACHMENT_BYTES
 *  - CONTENT_MISMATCH    content does not match the extension: image magic
 *                        bytes wrong, Office file is not a zip, or a text file
 *                        is not valid UTF-8 / contains NUL / starts with a
 *                        PE, ELF, %PDF- or zip signature
 *  - UNREADABLE          any other fs error
 *  - TOO_MANY_ATTACHMENTS  batch has more than MAX_ATTACHMENTS_PER_MESSAGE
 *  - TOTAL_LARGE         batch total is larger than MAX_MESSAGE_ATTACHMENT_BYTES
 *  - INVALID_SIZE        batch item `bytes` is not a non-negative safe integer
 */

export type AttachmentKind = 'text' | 'office' | 'image' | 'video' | 'pdf';

export type AttachmentErrorCode =
  | 'INVALID_PATH'
  | 'NOT_FOUND'
  | 'NOT_FILE'
  | 'SYMLINK'
  | 'NAME_TOO_LONG'
  | 'UNSUPPORTED_TYPE'
  | 'TOO_LARGE'
  | 'CONTENT_MISMATCH'
  | 'UNREADABLE'
  | 'TOO_MANY_ATTACHMENTS'
  | 'TOTAL_LARGE'
  | 'INVALID_SIZE'
  /** S426: the PDF needs a password, so no text can be read from it. */
  | 'PDF_ENCRYPTED'
  /** S426: the PDF is damaged and cannot be parsed. */
  | 'PDF_CORRUPT'
  /** S426: the PDF has no text layer (for example a scanned image). */
  | 'PDF_NO_TEXT'
  /** S433: the Office file needs a password, so no text can be read from it. */
  | 'OFFICE_ENCRYPTED'
  /** S433: the Office file is damaged and cannot be parsed. */
  | 'OFFICE_CORRUPT'
  /** S433: the Office file has no text to read. */
  | 'OFFICE_NO_TEXT';

/** Result convention used across the main process. */
export type AttachmentResult<T> = { ok: true; data: T } | { ok: false; code: AttachmentErrorCode };

export const ok = <T>(data: T): AttachmentResult<T> => ({ ok: true, data });
export const fail = (code: AttachmentErrorCode): { ok: false; code: AttachmentErrorCode } => ({ ok: false, code });

/* -------------------------------------------------------------------------- */
/* Limits (must match the Rust service constants once A1 lands)                */
/* -------------------------------------------------------------------------- */

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
export const MAX_MESSAGE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/** Extracted text handed to partners per file (UTF-8 bytes, cut on a code point boundary). */
export const MAX_EXCERPT_BYTES = 32 * 1024;
/** Extracted text handed to partners per message, summed over all attachments. */
export const MAX_MESSAGE_EXCERPT_BYTES = 64 * 1024;
/** Display name limit, counted in characters (code points). */
export const MAX_NAME_CHARS = 200;

/* -------------------------------------------------------------------------- */
/* Extension whitelist                                                        */
/* -------------------------------------------------------------------------- */

export interface AttachmentTypeInfo {
  kind: AttachmentKind;
  /** Display/metadata only; the service always serves blobs as octet-stream. */
  mime: string;
}

function entries(kind: AttachmentKind, map: Record<string, string>): Record<string, AttachmentTypeInfo> {
  const out: Record<string, AttachmentTypeInfo> = {};
  for (const [ext, mime] of Object.entries(map)) out[ext] = { kind, mime };
  return out;
}

export const ATTACHMENT_TYPES: Readonly<Record<string, AttachmentTypeInfo>> = Object.freeze({
  ...entries('text', {
    // plain text / data (html/htm are handed to partners as plain text only)
    txt: 'text/plain',
    md: 'text/markdown',
    markdown: 'text/markdown',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    json: 'application/json',
    jsonl: 'application/x-ndjson',
    yaml: 'application/yaml',
    yml: 'application/yaml',
    xml: 'application/xml',
    log: 'text/plain',
    ini: 'text/plain',
    toml: 'application/toml',
    html: 'text/html',
    htm: 'text/html',
    // source code, always treated as plain text and never executed
    ts: 'text/plain',
    tsx: 'text/plain',
    js: 'text/javascript',
    jsx: 'text/javascript',
    mjs: 'text/javascript',
    cjs: 'text/javascript',
    py: 'text/x-python',
    rs: 'text/x-rust',
    go: 'text/x-go',
    java: 'text/x-java',
    kt: 'text/x-kotlin',
    swift: 'text/x-swift',
    c: 'text/x-c',
    h: 'text/x-c',
    cc: 'text/x-c++',
    cpp: 'text/x-c++',
    hpp: 'text/x-c++',
    cs: 'text/x-csharp',
    rb: 'text/x-ruby',
    php: 'text/x-php',
    sh: 'text/x-shellscript',
    sql: 'application/sql',
    css: 'text/css',
    scss: 'text/x-scss',
    vue: 'text/plain',
  }),
  ...entries('office', {
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }),
  ...entries('image', {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
  }),
  // S250: the four video containers the Rust service accepts (service/src/storage.rs, 9a8d65d);
  // same size limits as every other attachment (20 MiB each, 50 MiB per message).
  ...entries('video', {
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    m4v: 'video/x-m4v',
  }),
  // S433: Office (docx/xlsx/pptx) text now comes from the same worker-thread path as PDF
  // (knowledge/office.ts) and shares the same 32 KiB excerpt cap.
  // S426: PDFs are accepted; only the text read out of them (pdf.ts, max 32 KiB) is handed on.
  // The original bytes are still uploaded like any other file (20 MiB cap).
  ...entries('pdf', {
    pdf: 'application/pdf',
  }),
});

/** Lower-case extension without the dot (`'PNG'` → `'png'`), `''` when there is none. */
export function extensionOf(name: string): string {
  const ext = extname(name).toLowerCase();
  return ext.startsWith('.') ? ext.slice(1) : '';
}

/** Type info for a file name / extension, or `null` when not whitelisted. */
export function attachmentType(name: string): AttachmentTypeInfo | null {
  const ext = extensionOf(name);
  if (!Object.hasOwn(ATTACHMENT_TYPES, ext)) return null;
  return ATTACHMENT_TYPES[ext] ?? null;
}

/* -------------------------------------------------------------------------- */
/* Per-message batch check                                                    */
/* -------------------------------------------------------------------------- */

export interface AttachmentSize {
  bytes: number;
}

export type BatchCheckResult =
  | { ok: true; data: { count: number; totalBytes: number } }
  | { ok: false; code: AttachmentErrorCode };

/**
 * Check a batch of attachments against the per-message limits: at most
 * MAX_ATTACHMENTS_PER_MESSAGE files, each at most MAX_ATTACHMENT_BYTES, all
 * together at most MAX_MESSAGE_ATTACHMENT_BYTES. An empty batch is valid.
 */
export function checkBatch(items: readonly AttachmentSize[]): BatchCheckResult {
  if (items.length > MAX_ATTACHMENTS_PER_MESSAGE) return fail('TOO_MANY_ATTACHMENTS');
  let total = 0;
  for (const item of items) {
    const bytes: unknown = item?.bytes;
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return fail('INVALID_SIZE');
    if (bytes > MAX_ATTACHMENT_BYTES) return fail('TOO_LARGE');
    total += bytes;
    if (total > MAX_MESSAGE_ATTACHMENT_BYTES) return fail('TOTAL_LARGE');
  }
  return ok({ count: items.length, totalBytes: total });
}
