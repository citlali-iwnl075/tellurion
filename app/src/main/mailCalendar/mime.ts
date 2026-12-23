/**
 * Tolerant, pure MIME parser for read-only mail summaries.
 *
 * - Extracts From, Subject, Date, plain-text body, attachment names and sizes.
 *   Attachment payloads are never returned (only their decoded byte size).
 * - Supports RFC 2047 encoded words, quoted-printable, base64, UTF-8 / GB18030 /
 *   Big5 / Shift_JIS (through TextDecoder), multipart nesting up to 5 levels.
 * - When a message only has HTML, the HTML is converted to plain text locally:
 *   script/style/head and visually hidden elements are dropped, entities decoded,
 *   and no remote content is ever requested.
 */
import { decodeCharsetBytes } from './charset';

export const MAX_MIME_DEPTH = 5;

export interface MimeAttachment {
  filename: string;
  /** Decoded payload size in bytes (content is never returned). */
  size: number;
  contentType: string;
}

export interface ParsedMime {
  from: string;
  subject: string;
  /** ISO timestamp parsed from the Date header, or null when missing/invalid. */
  date: string | null;
  text: string;
  attachments: MimeAttachment[];
  /** True when `text` was produced by converting the HTML alternative. */
  htmlOnly: boolean;
}

export interface ParseMimeOptions {
  /** Override the multipart depth limit (clamped to 1..{@link MAX_MIME_DEPTH}). */
  maxDepth?: number;
}

// ---------------------------------------------------------------------------
// charset + transfer decoding

function decodeTransfer(body: Buffer, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === 'base64') return decodeBase64Bytes(body);
  if (enc === 'quoted-printable') return decodeQuotedPrintableBytes(body);
  return body;
}

function decodeBase64Bytes(body: Buffer): Buffer {
  const cleaned = body
    .toString('latin1')
    .replace(/[^A-Za-z0-9+/=]/g, '');
  return Buffer.from(cleaned, 'base64');
}

function decodeQuotedPrintableBytes(body: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const b = body[i];
    if (b !== 0x3d) {
      out.push(b);
      continue;
    }
    // soft line break: "=" followed by CRLF or LF
    if (body[i + 1] === 0x0d && body[i + 2] === 0x0a) {
      i += 2;
      continue;
    }
    if (body[i + 1] === 0x0a) {
      i += 1;
      continue;
    }
    const hi = hexValue(body[i + 1]);
    const lo = hexValue(body[i + 2]);
    if (hi >= 0 && lo >= 0) {
      out.push(hi * 16 + lo);
      i += 2;
      continue;
    }
    // Malformed escape: keep the "=" literally.
    out.push(b);
  }
  return Buffer.from(out);
}

function hexValue(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return -1;
}

function decodeQEncoding(data: string): Buffer {
  const out: number[] = [];
  for (let i = 0; i < data.length; i++) {
    const ch = data[i];
    if (ch === '_') {
      out.push(0x20);
      continue;
    }
    if (ch === '=') {
      const hi = hexValue(data.charCodeAt(i + 1));
      const lo = hexValue(data.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        out.push(hi * 16 + lo);
        i += 2;
        continue;
      }
    }
    out.push(data.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

// ---------------------------------------------------------------------------
// RFC 2047 encoded words

const ENCODED_WORD_SOURCE = '=\\?([^?\\s]+)\\?([bBqQ])\\?([^?\\s]*)\\?=';

/** Decode RFC 2047 words, also joining adjacent words that split a multibyte char. */
export function decodeEncodedWords(input: string): string {
  if (!input.includes('=?')) return input;
  const re = new RegExp(ENCODED_WORD_SOURCE, 'g');
  let out = '';
  let last = 0;
  let pendingCharset: string | null = null;
  let pendingBytes: number[] = [];
  let pendingIsWord = false;
  const flush = () => {
    if (pendingCharset !== null) {
      out += decodeCharsetBytes(Buffer.from(pendingBytes), pendingCharset);
      pendingCharset = null;
      pendingBytes = [];
    }
  };
  let m: RegExpExecArray | null;
  while ((m = re.exec(input)) !== null) {
    const between = input.slice(last, m.index);
    const adjacent = pendingIsWord && /^[ \t\r\n]*$/.test(between);
    if (!adjacent) {
      flush();
      out += between;
      pendingIsWord = false;
    }
    const charset = m[1].split('*')[0];
    const encoding = m[2].toLowerCase();
    const data = m[3];
    const bytes = encoding === 'b' ? decodeBase64Bytes(Buffer.from(data, 'latin1')) : decodeQEncoding(data);
    if (pendingCharset === null) {
      pendingCharset = charset;
    } else if (pendingCharset.toLowerCase() !== charset.toLowerCase()) {
      flush();
      pendingCharset = charset;
    }
    for (const b of bytes) pendingBytes.push(b);
    pendingIsWord = true;
    last = m.index + m[0].length;
  }
  flush();
  out += input.slice(last);
  return out;
}

function decodeHeaderRaw(rawLatin1: string): string {
  // Raw 8-bit header bytes are common; treat them as UTF-8 when present.
  let text = rawLatin1;
  if (/[^\x00-\x7f]/.test(rawLatin1)) {
    text = Buffer.from(rawLatin1, 'latin1').toString('utf8');
  }
  return decodeEncodedWords(text).trim();
}

// ---------------------------------------------------------------------------
// header parsing

interface RawHeader {
  name: string;
  value: string; // raw latin1, unfolded
}

function splitHeaderBody(entity: Buffer): { headers: Buffer; body: Buffer } {
  for (let i = 0; i + 3 < entity.length; i++) {
    if (entity[i] === 0x0d && entity[i + 1] === 0x0a && entity[i + 2] === 0x0d && entity[i + 3] === 0x0a) {
      return { headers: entity.subarray(0, i), body: entity.subarray(i + 4) };
    }
  }
  for (let i = 0; i + 1 < entity.length; i++) {
    if (entity[i] === 0x0a && entity[i + 1] === 0x0a) {
      return { headers: entity.subarray(0, i), body: entity.subarray(i + 2) };
    }
  }
  return { headers: entity, body: Buffer.alloc(0) };
}

function parseHeaders(headerBytes: Buffer): RawHeader[] {
  const text = headerBytes.toString('latin1');
  const lines = text.split(/\r\n|\n/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += line;
    } else {
      unfolded.push(line);
    }
  }
  const headers: RawHeader[] = [];
  for (const line of unfolded) {
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({ name: line.slice(0, colon).trim().toLowerCase(), value: line.slice(colon + 1) });
  }
  return headers;
}

function firstHeader(headers: RawHeader[], name: string): string | null {
  const found = headers.find((h) => h.name === name);
  return found ? found.value : null;
}

interface ParsedHeaderValue {
  value: string;
  params: Record<string, string>;
}

function parseHeaderParams(raw: string | null): ParsedHeaderValue {
  if (!raw) return { value: '', params: {} };
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < raw.length) {
        current += ch + raw[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') inQuotes = false;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === ';') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);

  const value = segments[0].trim().toLowerCase();
  const rawParams: Record<string, string> = Object.create(null);
  if (segments.length > 128) return { value, params: {} };
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i].trim();
    if (!seg) continue;
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const key = seg.slice(0, eq).trim().toLowerCase();
    let val = seg.slice(eq + 1).trim();
    if (val.startsWith('"')) {
      val = unquote(val);
    }
    rawParams[key] = val;
  }

  const params: Record<string, string> = Object.create(null);
  const handled = new Set<string>();
  for (const key of Object.keys(rawParams)) {
    const cont = /^([^*]+)\*(\d+)(\*?)$/.exec(key);
    if (cont) {
      const base = cont[1];
      if (handled.has(`cont:${base}`)) continue;
      handled.add(`cont:${base}`);
      const pieces: Array<{ index: number; value: string; extended: boolean }> = [];
      for (const k of Object.keys(rawParams)) {
        const c = /^([^*]+)\*(\d+)(\*?)$/.exec(k);
        if (c && c[1] === base) pieces.push({ index: Number(c[2]), value: rawParams[k], extended: c[3] === '*' });
      }
      pieces.sort((a, b) => a.index - b.index);
      let charset = 'utf-8';
      let first = true;
      const byteParts: number[] = [];
      for (const piece of pieces) {
        let text = piece.value;
        if (first && piece.extended) {
          const parsed = splitRfc2231(text);
          if (parsed) {
            charset = parsed.charset || charset;
            text = parsed.value;
          }
        }
        first = false;
        if (piece.extended) {
          for (const b of percentDecodeToBytes(text)) byteParts.push(b);
        } else {
          for (const b of Buffer.from(text, 'latin1')) byteParts.push(b);
        }
      }
      params[base] = decodeCharsetBytes(Buffer.from(byteParts), charset);
      continue;
    }
    if (key.endsWith('*')) {
      const base = key.slice(0, -1);
      if (handled.has(`cont:${base}`)) continue;
      const parsed = splitRfc2231(rawParams[key]);
      if (parsed) {
        params[base] = decodeCharsetBytes(percentDecodeToBytes(parsed.value), parsed.charset || 'utf-8');
      } else {
        params[base] = decodeHeaderRaw(rawParams[key]);
      }
      continue;
    }
    if (key.includes('*')) continue; // stray continuation already handled or ignored
    params[key] = decodeHeaderRaw(rawParams[key]);
  }
  return { value, params };
}

function unquote(value: string): string {
  let v = value.trim();
  if (v.startsWith('"')) v = v.slice(1);
  if (v.endsWith('"')) v = v.slice(0, -1);
  // Remove DQUOTE escaping left over from the splitter.
  let out = '';
  for (let i = 0; i < v.length; i++) {
    if (v[i] === '\\' && i + 1 < v.length) {
      out += v[i + 1];
      i += 1;
    } else {
      out += v[i];
    }
  }
  return out;
}

function splitRfc2231(value: string): { charset: string; value: string } | null {
  const first = value.indexOf("'");
  if (first < 0) return null;
  const second = value.indexOf("'", first + 1);
  if (second < 0) return null;
  return { charset: value.slice(0, first), value: value.slice(second + 1) };
}

function percentDecodeToBytes(text: string): Buffer {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '%' && i + 2 < text.length) {
      const hi = hexValue(text.charCodeAt(i + 1));
      const lo = hexValue(text.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        out.push(hi * 16 + lo);
        i += 2;
        continue;
      }
    }
    out.push(text.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

function resolveFilename(disposition: ParsedHeaderValue, contentType: ParsedHeaderValue): string | null {
  const fromDisposition = disposition.params['filename'];
  if (fromDisposition && fromDisposition.length > 0) return fromDisposition;
  const fromType = contentType.params['name'];
  if (fromType && fromType.length > 0) return fromType;
  return null;
}

// ---------------------------------------------------------------------------
// multipart splitting

export function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  if (!boundary) return [];
  const marker = Buffer.from(`--${boundary}`, 'latin1');
  const parts: Buffer[] = [];
  let currentStart: number | null = null;
  let pos = 0;
  while (pos <= body.length && parts.length < 256) {
    const idx = body.indexOf(marker, pos);
    if (idx < 0) break;
    if (idx !== 0 && body[idx - 1] !== 0x0a) {
      pos = idx + marker.length;
      continue;
    }
    let p = idx + marker.length;
    let closing = false;
    if (body[p] === 0x2d && body[p + 1] === 0x2d) {
      closing = true;
      p += 2;
    }
    while (p < body.length && (body[p] === 0x20 || body[p] === 0x09)) p++;
    let lineEnd: number;
    if (body[p] === 0x0d && body[p + 1] === 0x0a) lineEnd = p + 2;
    else if (body[p] === 0x0a) lineEnd = p + 1;
    else if (closing && p >= body.length) lineEnd = p;
    else {
      pos = idx + marker.length;
      continue;
    }
    if (currentStart !== null) {
      let end = idx;
      if (end >= 2 && body[end - 2] === 0x0d && body[end - 1] === 0x0a) end -= 2;
      else if (end >= 1 && body[end - 1] === 0x0a) end -= 1;
      if (end < currentStart) end = currentStart;
      parts.push(body.subarray(currentStart, end));
    }
    if (closing) {
      currentStart = null;
      break;
    }
    currentStart = lineEnd;
    pos = Math.max(lineEnd, idx + marker.length);
  }
  if (currentStart !== null && currentStart <= body.length) {
    parts.push(body.subarray(currentStart));
  }
  return parts;
}

// ---------------------------------------------------------------------------
// HTML -> text (local only, never loads remote content)

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'aside',
  'nav',
  'blockquote',
  'pre',
  'table',
  'ul',
  'ol',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'dt',
  'dd',
  'figure',
  'figcaption',
  'address',
]);

const RAW_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'title', 'svg']);

function isHiddenAttrs(attrs: string): boolean {
  if (/(?:^|\s)hidden(?:\s|=|\/|$)/i.test(attrs)) return true;
  const styleMatch = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  if (!styleMatch) return false;
  const style = (styleMatch[1] ?? styleMatch[2] ?? styleMatch[3] ?? '').replace(/\s+/g, '').toLowerCase();
  if (!style) return false;
  return style.includes('display:none') || style.includes('visibility:hidden');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  times: '×',
  divide: '÷',
  laquo: '«',
  raquo: '»',
  euro: '€',
  pound: '£',
  yen: '¥',
  deg: '°',
  plusmn: '±',
  shy: '',
  zwj: '',
  zwnj: '',
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);?/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
      if (code >= 0xd800 && code <= 0xdfff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named !== undefined ? named : whole;
  });
}

export function htmlToText(html: string): string {
  const input = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const out: string[] = [];
  const hiddenStack: boolean[] = [];
  let suppressed = 0;
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]{0,127})(?=[\s/>])((?:"[^"<]*"|'[^'<]*'|[^'"<>])*)>/g;
  let lastIndex = 0;
  const emit = (raw: string) => {
    if (suppressed > 0 || raw.length === 0) return;
    out.push(decodeHtmlEntities(raw));
  };
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(input)) !== null) {
    emit(input.slice(lastIndex, m.index));
    lastIndex = tagRe.lastIndex;
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] ?? '';
    if (closing) {
      const wasHidden = hiddenStack.pop() ?? false;
      if (wasHidden && suppressed > 0) suppressed -= 1;
      if (suppressed === 0) {
        if (tag === 'li') out.push('\n');
        else if (tag === 'td' || tag === 'th') out.push(' ');
        else if (BLOCK_TAGS.has(tag)) out.push('\n');
      }
      continue;
    }
    if (RAW_SKIP_TAGS.has(tag)) {
      // Skip the entire raw-text element up to its matching close tag.
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = input.slice(lastIndex);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch) {
        lastIndex = lastIndex + closeMatch.index + closeMatch[0].length;
        tagRe.lastIndex = lastIndex;
      } else {
        lastIndex = input.length;
        tagRe.lastIndex = lastIndex;
      }
      continue;
    }
    const selfClosing = VOID_TAGS.has(tag) || /\/\s*$/.test(attrs);
    const hidden = isHiddenAttrs(attrs);
    if (!selfClosing) {
      hiddenStack.push(hidden);
      if (hidden) suppressed += 1;
    }
    if (suppressed === 0 && !hidden) {
      if (tag === 'br') out.push('\n');
      else if (tag === 'hr') out.push('\n');
      else if (tag === 'li') out.push('\n- ');
      else if (tag === 'td' || tag === 'th') out.push(' ');
      else if (BLOCK_TAGS.has(tag)) out.push('\n');
    }
  }
  emit(input.slice(lastIndex));
  return out.join('');
}

export function normalizePlainText(text: string): string {
  const lines = text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd());
  return lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------------------------------------------------------------------------
// entity walker

interface WalkState {
  textParts: string[];
  htmlParts: string[];
  attachments: MimeAttachment[];
}

function walkEntity(entity: Buffer, depth: number, maxDepth: number, state: WalkState): void {
  const { headers: headerBytes, body } = splitHeaderBody(entity);
  const headers = parseHeaders(headerBytes);
  const contentType = parseHeaderParams(firstHeader(headers, 'content-type'));
  const cte = (firstHeader(headers, 'content-transfer-encoding') ?? '7bit').trim().toLowerCase();

  const type = contentType.value || 'text/plain';
  if (type.startsWith('multipart/')) {
    const boundary = contentType.params['boundary'];
    if (!boundary || depth >= maxDepth) return;
    const parts = splitMultipart(body, boundary);
    for (const part of parts) walkEntity(part, depth + 1, maxDepth, state);
    return;
  }

  const disposition = parseHeaderParams(firstHeader(headers, 'content-disposition'));
  const filename = resolveFilename(disposition, contentType);
  const decoded = decodeTransfer(body, cte);

  const isAttachment = disposition.value === 'attachment' || (filename !== null && filename.length > 0);
  if (isAttachment) {
    state.attachments.push({
      filename: filename && filename.length > 0 ? filename : fallbackFilename(type),
      size: decoded.length,
      contentType: type,
    });
    return;
  }

  if (type === 'text/plain') {
    state.textParts.push(decodeCharsetBytes(decoded, contentType.params['charset']));
    return;
  }
  if (type === 'text/html') {
    state.htmlParts.push(decodeCharsetBytes(decoded, contentType.params['charset']));
    return;
  }
  if (type.startsWith('message/')) {
    state.attachments.push({ filename: filename || 'message.eml', size: decoded.length, contentType: type });
  }
  // Other inline parts (images, calendar bodies, ...) are ignored for summaries.
}

function fallbackFilename(type: string): string {
  if (type === 'message/rfc822') return 'message.eml';
  return 'attachment';
}

// ---------------------------------------------------------------------------
// public API

export function parseMime(raw: Uint8Array | Buffer, options: ParseMimeOptions = {}): ParsedMime {
  if (raw.byteLength > 256 * 1024) throw new RangeError('TOO_LARGE');
  const entity = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  let maxDepth = MAX_MIME_DEPTH;
  if (typeof options.maxDepth === 'number' && Number.isFinite(options.maxDepth)) {
    maxDepth = Math.min(MAX_MIME_DEPTH, Math.max(1, Math.floor(options.maxDepth)));
  }

  const top = splitHeaderBody(entity);
  const topHeaders = parseHeaders(top.headers);

  const state: WalkState = { textParts: [], htmlParts: [], attachments: [] };
  walkEntity(entity, 0, maxDepth, state);

  let text = state.textParts.join('\n');
  let htmlOnly = false;
  if (state.textParts.every((part) => part.trim().length === 0) && state.htmlParts.length > 0) {
    text = state.htmlParts.map((html) => htmlToText(html)).join('\n');
    htmlOnly = true;
  }
  text = normalizePlainText(text);

  const fromRaw = firstHeader(topHeaders, 'from');
  const subjectRaw = firstHeader(topHeaders, 'subject');
  const dateRaw = firstHeader(topHeaders, 'date');

  let date: string | null = null;
  if (dateRaw) {
    const cleaned = dateRaw
      .replace(/\([^()]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const parsed = Date.parse(cleaned);
    if (!Number.isNaN(parsed)) date = new Date(parsed).toISOString();
  }

  return {
    from: fromRaw ? decodeHeaderRaw(fromRaw) : '',
    subject: subjectRaw ? decodeHeaderRaw(subjectRaw) : '',
    date,
    text,
    attachments: state.attachments,
    htmlOnly,
  };
}
