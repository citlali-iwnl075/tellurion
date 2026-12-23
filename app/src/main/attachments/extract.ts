import { basename } from 'node:path';
import { PDF_PARTIAL_MARKER, extractPdf } from '../knowledge/pdf';
import { OFFICE_PARTIAL_MARKER, extractOffice } from '../knowledge/office';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_EXCERPT_BYTES,
  attachmentType,
  extensionOf,
  fail,
  ok,
  type AttachmentKind,
  type AttachmentResult,
} from './limits';
import {
  hasZipSignature,
  normalizeInputPath,
  readRegularFile,
  textLooksRight,
} from './validate';

/**
 * Excerpt extraction for attachments (design: `research/attach-quote-design.md`
 * §2.4 / A2, tightened in S59). Partners never read files themselves (all CLI
 * tools are disabled, API partners only get text), so every attachment is
 * turned into text here and handed to the prompt later by A5.
 *
 * `extractBuffer(name, bytes)` is the core and never touches the file system;
 * `extractAttachment(path, options)` is a thin wrapper that reads the file
 * once through `readRegularFile` and hands the bytes to the core. Callers
 * that also need validation / sha256 should use `inspectAttachment` in
 * `./inspect.ts`, which reads once and runs validation + extraction on the
 * very same bytes.
 *
 *  - text / code: read directly as UTF-8 (valid UTF-8, no NUL and not a
 *    renamed executable / PDF / zip, checked by `textLooksRight`).
 *  - office (docx / xlsx / pptx, S433): same worker-thread path as PDF
 *    (`../knowledge/office.ts`), same excerpt budget; sentences from
 *    paragraphs / sheets / slides are joined with a blank line. When anything
 *    had to be left out the text ends with `[Office 只读了前面一部分]` and
 *    `truncated` is true. Encrypted / damaged files fail with
 *    `OFFICE_ENCRYPTED` / `OFFICE_CORRUPT`, text-less ones with `OFFICE_NO_TEXT`.
 *  - image: no text (`text: null`); pixel size is read from the file header
 *    when it can be parsed, just by hand (png / jpeg / gif / webp / bmp), no
 *    added packages. If the header cannot be parsed the size is simply omitted.
 *  - pdf (S426): pdfjs-dist legacy build in a worker (`../knowledge/pdf.ts`),
 *    pages joined with a blank line. The text budget is the normal excerpt cap
 *    (minus room for the partial marker), so a long PDF stops at the same
 *    limit as every other file; when anything had to be left out the text ends
 *    with `[PDF 只读了前面一部分]` and `truncated` is true. Encrypted, damaged
 *    and text-less PDFs fail with `PDF_ENCRYPTED` / `PDF_CORRUPT` /
 *    `PDF_NO_TEXT` so the picker can tell the user before sending.
 *
 * Every file yields at most `maxExcerptBytes` (default MAX_EXCERPT_BYTES = 32
 * KiB) of UTF-8 text, cut on a code point boundary (`truncateUtf8`), and
 * `truncated` tells whether anything was cut. `chars` is the length, in
 * characters (code points), of the full extracted text before truncation.
 */

export interface ExtractAttachmentOptions {
  /** Per-file size cap; defaults to MAX_ATTACHMENT_BYTES. */
  maxFileBytes?: number;
  /** Per-file text cap in UTF-8 bytes; defaults to MAX_EXCERPT_BYTES. */
  maxExcerptBytes?: number;
}

export interface ExtractedAttachment {
  kind: AttachmentKind;
  /** Extracted text, cut to the excerpt limit; `null` for images. */
  text: string | null;
  /** True when the full extracted text was longer than the excerpt limit. */
  truncated: boolean;
  /** Characters (code points) in the full extracted text before truncation; 0 for images. */
  chars: number;
  /** Image pixel width, only when the header could be parsed. */
  width?: number;
  /** Image pixel height, only when the header could be parsed. */
  height?: number;
}

export type ExtractResult = AttachmentResult<ExtractedAttachment>;

/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a code point
 * (or a surrogate pair). Returns `truncated: true` when something was cut.
 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (Buffer.byteLength(text, 'utf8') <= limit) return { text, truncated: false };
  if (limit === 0) return { text: '', truncated: text.length > 0 };
  let used = 0;
  let i = 0;
  while (i < text.length) {
    const code = text.codePointAt(i) ?? 0;
    const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used + width > limit) break;
    used += width;
    i += code > 0xffff ? 2 : 1;
  }
  return { text: text.slice(0, i), truncated: i < text.length };
}

/** Count characters (code points) without allocating an array of them. */
function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function finishText(kind: AttachmentKind, text: string, maxExcerptBytes: number): ExtractResult {
  const chars = codePointLength(text);
  const cut = truncateUtf8(text, maxExcerptBytes);
  return ok({ kind, text: cut.text, truncated: cut.truncated, chars });
}

/* -------------------------------------------------------------------------- */
/* Image headers (no packages)                                                */
/* -------------------------------------------------------------------------- */

interface ImageSize {
  width: number;
  height: number;
}

function jpegSize(bytes: Buffer): ImageSize | undefined {
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1] ?? 0;
    if (marker === 0xff) {
      i += 1; // fill byte before the marker
      continue;
    }
    // Standalone markers without a length field.
    if (marker === 0x01 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xda) return undefined; // start of scan before any SOF
    if (i + 4 > bytes.length) return undefined;
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2) return undefined;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 9 > bytes.length) return undefined;
      const height = bytes.readUInt16BE(i + 5);
      const width = bytes.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    i += 2 + length;
  }
  return undefined;
}

function webpSize(bytes: Buffer): ImageSize | undefined {
  if (bytes.length < 16) return undefined;
  const chunk = bytes.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    if (bytes.length < 30) return undefined;
    const width = 1 + (bytes[24] ?? 0) + ((bytes[25] ?? 0) << 8) + ((bytes[26] ?? 0) << 16);
    const height = 1 + (bytes[27] ?? 0) + ((bytes[28] ?? 0) << 8) + ((bytes[29] ?? 0) << 16);
    return { width, height };
  }
  if (chunk === 'VP8L') {
    if (bytes.length < 25 || bytes[20] !== 0x2f) return undefined;
    const bits = bytes.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    if (bytes.length < 30) return undefined;
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined;
    const width = bytes.readUInt16LE(26) & 0x3fff;
    const height = bytes.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  return undefined;
}

function imageSize(ext: string, bytes: Buffer): ImageSize | undefined {
  let size: ImageSize | undefined;
  switch (ext) {
    case 'png':
      if (bytes.length >= 24 && bytes.toString('latin1', 12, 16) === 'IHDR') {
        size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
      }
      break;
    case 'jpg':
    case 'jpeg':
      size = jpegSize(bytes);
      break;
    case 'gif':
      if (bytes.length >= 10) size = { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
      break;
    case 'webp':
      size = webpSize(bytes);
      break;
    case 'bmp':
      if (bytes.length >= 26) {
        const dib = bytes.readUInt32LE(14);
        if (dib === 12) {
          size = { width: bytes.readUInt16LE(18), height: bytes.readUInt16LE(20) };
        } else if (dib >= 40) {
          size = { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) };
        }
      }
      break;
    default:
      break;
  }
  if (!size) return undefined;
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height)) return undefined;
  if (size.width <= 0 || size.height <= 0 || size.width > 1_000_000 || size.height > 1_000_000) return undefined;
  return size;
}

/* -------------------------------------------------------------------------- */
/* Core: works on bytes already in memory                                     */
/* -------------------------------------------------------------------------- */

/**
 * Extract the excerpt from bytes that are already in memory. Never reads the
 * file system. Order of checks matches `validateBytes`: extension whitelist →
 * size → content.
 */
export async function extractBuffer(
  name: string,
  bytes: Buffer,
  options: ExtractAttachmentOptions = {}
): Promise<ExtractResult> {
  const maxFileBytes = options.maxFileBytes ?? MAX_ATTACHMENT_BYTES;
  const maxExcerptBytes = options.maxExcerptBytes ?? MAX_EXCERPT_BYTES;

  const type = attachmentType(name);
  if (!type) return fail('UNSUPPORTED_TYPE');
  if (bytes.length > maxFileBytes) return fail('TOO_LARGE');
  const ext = extensionOf(name);

  if (type.kind === 'image') {
    const dims = imageSize(ext, bytes);
    return ok({
      kind: 'image',
      text: null,
      truncated: false,
      chars: 0,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    });
  }

  // S250: video is carried for the preview card only — no text and no pixel size
  // (the container signature is checked by validateBytes in inspectAttachment).
  if (type.kind === 'video') {
    return ok({ kind: 'video', text: null, truncated: false, chars: 0 });
  }

  if (type.kind === 'text') {
    if (!textLooksRight(bytes)) return fail('CONTENT_MISMATCH');
    return finishText('text', bytes.toString('utf8'), maxExcerptBytes);
  }

  // pdf (S426): text only, read in a worker by the knowledge PDF helper.
  if (type.kind === 'pdf') {
    // Leave room for the partial marker that pdf.ts appends when it stops early.
    const markerBytes = Buffer.byteLength(`\n${PDF_PARTIAL_MARKER}`, 'utf8');
    const textBudget = Math.max(0, maxExcerptBytes - markerBytes);
    const result = await extractPdf(new Uint8Array(bytes), {
      maxBytes: bytes.length,
      maxTextBytes: textBudget,
    });
    if (!result.ok) {
      if (result.code === 'PDF_ENCRYPTED') return fail('PDF_ENCRYPTED');
      if (result.code === 'PDF_CORRUPT') return fail('PDF_CORRUPT');
      if (result.code === 'PDF_NO_TEXT') return fail('PDF_NO_TEXT');
      if (result.code === 'PDF_TOO_LARGE') return fail('TOO_LARGE');
      return fail('UNREADABLE');
    }
    let text = result.pages.map((page) => page.text).join('\n\n');
    // pdf.ts already appends the marker when it stopped early; drop it here so
    // the marker (plus its newline) fits inside `maxExcerptBytes` exactly and
    // page separators cannot push the text over the limit.
    if (result.partial && text.endsWith(PDF_PARTIAL_MARKER)) {
      text = text.slice(0, -PDF_PARTIAL_MARKER.length).trimEnd();
    }
    const chars = codePointLength(text);
    const cut = truncateUtf8(text, textBudget);
    const truncated = result.partial || cut.truncated;
    const outText = truncated
      ? cut.text
        ? `${cut.text}\n${PDF_PARTIAL_MARKER}`
        : PDF_PARTIAL_MARKER
      : cut.text;
    return ok({
      kind: 'pdf',
      text: outText,
      truncated,
      chars,
    });
  }

  // office (S433): text only, read in a worker by the knowledge Office helper —
  // same shape as PDF above and the same excerpt budget.
  if (!hasZipSignature(bytes)) return fail('CONTENT_MISMATCH');
  const officeMarkerBytes = Buffer.byteLength(`\n${OFFICE_PARTIAL_MARKER}`, 'utf8');
  const officeBudget = Math.max(1, maxExcerptBytes - officeMarkerBytes);
  const officeResult = await extractOffice(new Uint8Array(bytes), ext, {
    maxBytes: bytes.length,
    maxTextBytes: officeBudget,
  });
  if (!officeResult.ok) {
    if (officeResult.code === 'OFFICE_ENCRYPTED') return fail('OFFICE_ENCRYPTED');
    if (officeResult.code === 'OFFICE_CORRUPT') return fail('OFFICE_CORRUPT');
    if (officeResult.code === 'OFFICE_TOO_LARGE') return fail('TOO_LARGE');
    return fail('UNREADABLE');
  }
  let officeText = officeResult.sections.map((section) => section.text).join('\n\n');
  if (officeResult.partial && officeText.endsWith(OFFICE_PARTIAL_MARKER)) {
    officeText = officeText.slice(0, -OFFICE_PARTIAL_MARKER.length).trimEnd();
  }
  if (!officeText.trim()) return fail('OFFICE_NO_TEXT');
  const officeChars = codePointLength(officeText);
  const officeCut = truncateUtf8(officeText, officeBudget);
  const officeTruncated = officeResult.partial || officeCut.truncated;
  const officeOut = officeTruncated
    ? officeCut.text
      ? `${officeCut.text}\n${OFFICE_PARTIAL_MARKER}`
      : OFFICE_PARTIAL_MARKER
    : officeCut.text;
  return ok({ kind: 'office', text: officeOut, truncated: officeTruncated, chars: officeChars });
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Thin wrapper kept for callers that only have a path: reads the file once
 * through `readRegularFile` and hands the bytes to `extractBuffer`. For the
 * full "validate + hash + extract from one read" path use `inspectAttachment`.
 */
export async function extractAttachment(
  filePath: string,
  options: ExtractAttachmentOptions = {}
): Promise<ExtractResult> {
  const input = normalizeInputPath(filePath);
  if (!input) return fail('INVALID_PATH');
  const maxFileBytes = options.maxFileBytes ?? MAX_ATTACHMENT_BYTES;
  const read = await readRegularFile(input, maxFileBytes);
  if (!read.ok) return read;
  return extractBuffer(basename(input), read.data, { ...options, maxFileBytes });
}
