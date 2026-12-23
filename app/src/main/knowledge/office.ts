/**
 * S433: Office (DOCX / XLSX / PPTX) text extraction, aligned with S422's
 * `pdf.ts`: the file is parsed in its own worker thread, with hard limits on
 * time and on the amount of text it may hand back, and failures come back as
 * fixed codes (never thrown) so the caller can show a clear reason.
 *
 * Untrusted-input rules (everything here runs on a private copy of the bytes):
 *  - the whole archive is read with Node's built-in `zlib` only (no extra
 *    packages): ZIP central directory + local headers + XML scanned linearly;
 *  - caps: input size, entry count, total declared uncompressed size and the
 *    compression ratio of each entry; inflate is bounded by the declared size;
 *  - encrypted entries (general purpose flag bit 0), ZIP64 / multi-disk
 *    markers, duplicate names and abnormal entry names (absolute, backslash,
 *    drive colon, NUL, `.` / `..` segments) are refused;
 *  - relationship targets must resolve inside the same top-level package
 *    folder (`word/`, `xl/`, `ppt/`), so `../notesSlides/...` works but
 *    escaping the package does not;
 *  - XML is never parsed as a DOM: `<!DOCTYPE` / `<!ENTITY` are refused outright
 *    and the scanners below are plain string walks (no entity expansion);
 *  - the worker stops early at `maxSlides` / `maxSheets` / `maxTextBytes` and
 *    reports why it stopped (`partialReason`); the host adds the partial marker.
 *
 * What is read:
 *  - DOCX: `<w:body>` in document order — paragraphs, tables (`w:tbl` → one
 *    line per row, cells joined with ` | `) and headings (`w:pStyle` that is
 *    `HeadingN` / `Title`, or `w:outlineLvl`) prefixed with `#` markers;
 *  - XLSX: every worksheet in workbook order, cell text as CSV rows including
 *    shared strings and inline strings; formulas keep the stored `<v>` result;
 *  - PPTX: slides in presentation order (`a:t` paragraphs) and the speaker
 *    notes of each slide appended after `[备注]`.
 *
 * Locators: DOCX uses `{ line: 1 }` (the index splits lines later), XLSX uses
 * `{ sheet: <name> }`, PPTX uses the 1-based `{ slide: n }` in presentation
 * order so search hits point at a worksheet or slide.
 */

import type { KnowledgeLocator } from '../../shared/knowledge/types';

export const OFFICE_MAX_BYTES = 50 * 1024 * 1024;
export const OFFICE_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
export const OFFICE_MAX_ENTRIES = 10_000;
export const OFFICE_MAX_RATIO = 200;
export const OFFICE_MAX_TEXT_BYTES = 2 * 1024 * 1024;
export const OFFICE_MAX_SLIDES = 500;
export const OFFICE_MAX_SHEETS = 200;
export const OFFICE_TIMEOUT_MS = 20_000;
export const OFFICE_PARTIAL_MARKER = '[Office 只读了前面一部分]';
export const OFFICE_NOTES_MARKER = '[备注]';

export type OfficeKind = 'docx' | 'xlsx' | 'pptx';

export const OFFICE_KINDS: ReadonlySet<string> = new Set(['docx', 'xlsx', 'pptx']);

export type OfficeErrorCode =
  | 'OFFICE_ENCRYPTED'
  | 'OFFICE_CORRUPT'
  | 'OFFICE_TOO_LARGE'
  | 'OFFICE_UNSUPPORTED';

export type OfficePartialReason = 'text' | 'slides' | 'sheets' | 'timeout' | 'worker';

export interface OfficeExtractedSection {
  locator: KnowledgeLocator;
  text: string;
}

export interface OfficeExtractSuccess {
  ok: true;
  kind: OfficeKind;
  sections: OfficeExtractedSection[];
  partial: boolean;
  partialReason: OfficePartialReason | null;
}

export interface OfficeExtractFailure {
  ok: false;
  code: OfficeErrorCode;
  /** One of the fixed plain messages produced by the worker (never a path / stack). */
  message?: string;
}

export type OfficeExtractResult = OfficeExtractSuccess | OfficeExtractFailure;

/** Minimal surface of a Node `Worker` the host needs (tests inject a fake). */
export interface OfficeWorkerHandle {
  postMessage(message: unknown, transfer?: readonly ArrayBuffer[]): void;
  onMessage(listener: (message: unknown) => void): void;
  onError(listener: (error: Error) => void): void;
  onExit(listener: (code: number) => void): void;
  terminate(): Promise<number> | number | void;
}

export type OfficeWorkerSpawner = (
  script: string,
  workerData: Record<string, unknown>
) => OfficeWorkerHandle;

export interface OfficeExtractOptions {
  maxBytes?: number;
  maxTextBytes?: number;
  maxSlides?: number;
  maxSheets?: number;
  maxEntries?: number;
  maxRatio?: number;
  maxUncompressedBytes?: number;
  timeoutMs?: number;
  spawn?: OfficeWorkerSpawner;
}

/** Worker script (CJS, evaluated by `node:worker_threads`, no Electron imports). */
export const OFFICE_WORKER_SCRIPT = String.raw`'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const zlib = require('node:zlib');
const posix = require('node:path').posix;

for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
  try { console[name] = function () {}; } catch (_) {}
}

const config = workerData || {};
const kind = config.kind;
const maxUncompressedBytes = Number(config.maxUncompressedBytes) > 0 ? Number(config.maxUncompressedBytes) : 128 * 1024 * 1024;
const maxEntries = Number(config.maxEntries) > 0 ? Number(config.maxEntries) : 10000;
const maxRatio = Number(config.maxRatio) > 0 ? Number(config.maxRatio) : 200;
const maxTextBytes = Number(config.maxTextBytes) > 0 ? Number(config.maxTextBytes) : 2 * 1024 * 1024;
const maxSlides = Number(config.maxSlides) > 0 ? Number(config.maxSlides) : 500;
const maxSheets = Number(config.maxSheets) > 0 ? Number(config.maxSheets) : 200;

const MSG_TOO_LARGE = 'Document too large';
const MSG_ZIP = 'Invalid Office zip';
const MSG_XML = 'Invalid Office XML';
const MSG_PART = 'Missing Office part';
const MSG_ENC = 'Encrypted Office document';
const NOTES_MARKER = '[备注]';
const RATIO_MIN_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;

let textRemaining = maxTextBytes;
let partialReason = null;

function fail(code, message) {
  const err = new Error(message || MSG_XML);
  err.officeCode = code;
  err.officeMessage = message || MSG_XML;
  throw err;
}

function post(message) {
  parentPort.postMessage(message);
}

function clipUtf8(text, maxBytes) {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const width = Buffer.byteLength(ch, 'utf8');
    if (used + width > maxBytes) break;
    out += ch;
    used += width;
  }
  return out;
}

function emitSection(locator, text) {
  if (partialReason !== null) return false;
  if (!text) {
    post({ type: 'section', locator: locator, text: '' });
    return true;
  }
  const needed = Buffer.byteLength(text, 'utf8');
  if (needed > textRemaining) {
    const clipped = clipUtf8(text, Math.max(0, textRemaining));
    if (clipped.length > 0) post({ type: 'section', locator: locator, text: clipped });
    textRemaining = 0;
    partialReason = 'text';
    return false;
  }
  textRemaining -= needed;
  post({ type: 'section', locator: locator, text: text });
  return true;
}

/* ----------------------------- ZIP reader ----------------------------- */

function validateEntryName(name) {
  if (!name || name.length > 512) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (name.indexOf('\0') >= 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (name.indexOf('\\') >= 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (name.charAt(0) === '/') fail('OFFICE_CORRUPT', MSG_ZIP);
  if (name.indexOf(':') >= 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) fail('OFFICE_CORRUPT', MSG_ZIP);
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') fail('OFFICE_CORRUPT', MSG_ZIP);
  }
}

function parseZip(buf) {
  if (buf.length < 22) fail('OFFICE_CORRUPT', MSG_ZIP);
  let eocd = -1;
  const lower = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= lower; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entriesDisk = buf.readUInt16LE(eocd + 8);
  const entriesTotal = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || entriesDisk !== entriesTotal) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
  if (entriesTotal > maxEntries) fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
  if (cdOffset + cdSize > eocd) fail('OFFICE_CORRUPT', MSG_ZIP);

  const entries = new Map();
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let declaredTotal = 0;
  for (let n = 0; n < entriesTotal; n++) {
    if (pos + 46 > cdEnd) fail('OFFICE_CORRUPT', MSG_ZIP);
    if (buf.readUInt32LE(pos) !== 0x02014b50) fail('OFFICE_CORRUPT', MSG_ZIP);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd + extraLen + commentLen > cdEnd) fail('OFFICE_CORRUPT', MSG_ZIP);
    const name = buf.toString('utf8', nameStart, nameEnd);
    pos = nameEnd + extraLen + commentLen;
    if (flags & 0x1) fail('OFFICE_ENCRYPTED', MSG_ENC);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
    }
    validateEntryName(name);
    if (name.endsWith('/')) continue;
    if (method !== 0 && method !== 8) fail('OFFICE_CORRUPT', MSG_ZIP);
    if (entries.has(name)) fail('OFFICE_CORRUPT', MSG_ZIP);
    if (compressedSize === 0 && uncompressedSize > 0) fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
    // Ratio cap only applies once an entry is big enough to hurt: tiny XML
    // parts of a healthy file can compress extremely well (repeated tags).
    if (uncompressedSize > RATIO_MIN_UNCOMPRESSED_BYTES && uncompressedSize / Math.max(1, compressedSize) > maxRatio) {
      fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > maxUncompressedBytes) fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
    entries.set(name, {
      name: name,
      method: method,
      compressedSize: compressedSize,
      uncompressedSize: uncompressedSize,
      localOffset: localOffset,
    });
  }
  return entries;
}

function readZipEntry(buf, entries, name) {
  const entry = entries.get(name);
  if (!entry) fail('OFFICE_CORRUPT', MSG_PART);
  const off = entry.localOffset;
  if (off + 30 > buf.length) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (buf.readUInt32LE(off) !== 0x04034b50) fail('OFFICE_CORRUPT', MSG_ZIP);
  const localMethod = buf.readUInt16LE(off + 8);
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  const nameStart = off + 30;
  const dataStart = nameStart + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataStart > buf.length || dataEnd > buf.length) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (localMethod !== entry.method) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (buf.toString('utf8', nameStart, nameStart + nameLen) !== entry.name) fail('OFFICE_CORRUPT', MSG_ZIP);
  const data = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    if (data.length > entry.uncompressedSize) fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
    if (data.length !== entry.uncompressedSize) fail('OFFICE_CORRUPT', MSG_ZIP);
    return data;
  }
  const limit = Math.min(entry.uncompressedSize + 1, maxUncompressedBytes + 1);
  let out;
  try {
    out = zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, limit) });
  } catch (err) {
    const code = err && err.code;
    if (code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength|too large/i.test(String(err && err.message))) {
      fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
    }
    fail('OFFICE_CORRUPT', MSG_ZIP);
  }
  if (out.length > entry.uncompressedSize) fail('OFFICE_TOO_LARGE', MSG_TOO_LARGE);
  if (out.length !== entry.uncompressedSize) fail('OFFICE_CORRUPT', MSG_ZIP);
  return out;
}

// Files may bind the Office namespaces to any prefix (the Open XML SDK writes <x:row>), and strict
// files use other URIs. Everything below matches the usual prefixes, so rename them once here.
const CANONICAL = [
  [/\/wordprocessingml\/(2006\/)?main$/, 'w'],
  [/\/spreadsheetml\/(2006\/)?main$/, ''],
  [/\/presentationml\/(2006\/)?main$/, 'p'],
  [/\/drawingml\/(2006\/)?main$/, 'a'],
  [/\/officeDocument\/(2006\/)?relationships$/, 'r'],
  [/\/package\/2006\/relationships$/, ''],
];

const MAX_TAG_CHARS = 1024 * 1024;
const MAX_PREFIXES = 256;
const RESERVED_PREFIXES = new Set(['w', 'p', 'a', 'r']);

/** The prefix the readers below expect for this binding. */
function canonicalPrefix(prefix, uri) {
  for (const entry of CANONICAL) if (entry[0].test(uri)) return entry[1];
  // Someone else's namespace on one of our prefixes must not be read as ours.
  return RESERVED_PREFIXES.has(prefix) ? '_' + prefix : prefix;
}

/** Comments, CDATA and a '>' inside a value would confuse the readers below just as other prefixes do. */
function needsRewrite(xml) {
  if (xml.indexOf('<!') >= 0 || /=\s*(?:"[^"<>]*>|'[^'<>]*>)/.test(xml)) return true;
  const declaration = /\sxmlns(?::([\w.-]{1,256}))?\s*=\s*(?:"([^"]{0,2048})"|'([^']{0,2048})')/g;
  for (let m = declaration.exec(xml); m; m = declaration.exec(xml)) {
    const prefix = m[1] || '';
    if (canonicalPrefix(prefix, m[2] === undefined ? m[3] : m[2]) !== prefix) return true;
  }
  return false;
}

/** Index of the '>' that ends the tag, skipping quoted values. */
function tagEnd(xml, from) {
  const limit = Math.min(xml.length, from + MAX_TAG_CHARS);
  let quote = 0;
  for (let i = from; i < limit; i++) {
    const code = xml.charCodeAt(i);
    if (quote) { if (code === quote) quote = 0; }
    else if (code === 34 || code === 39) quote = code;
    else if (code === 62) return i;
  }
  fail('OFFICE_CORRUPT', MSG_XML);
}

function renamed(name, scope, isAttribute) {
  const colon = name.indexOf(':');
  const prefix = colon < 0 ? '' : name.slice(0, colon);
  // An attribute without a prefix has no namespace, whatever the default one is.
  if (isAttribute && !prefix) return name;
  const next = scope.get(prefix);
  if (next === undefined || next === prefix) return name;
  const local = name.slice(colon + 1);
  return next ? next + ':' + local : local;
}

/** One pass over the tags, following declarations wherever they appear. */
function canonicalPrefixes(xml) {
  if (!needsRewrite(xml)) return xml;
  const out = [];
  const scopes = [new Map()];
  let from = 0;
  for (;;) {
    const lt = xml.indexOf('<', from);
    if (lt < 0) { out.push(xml.slice(from)); return out.join(''); }
    if (lt > from) out.push(xml.slice(from, lt));
    const mark = xml.charAt(lt + 1);
    if (mark === '!' || mark === '?') {
      const cdata = xml.startsWith('<![CDATA[', lt);
      const closer = cdata ? ']]>' : mark === '?' ? '?>' : '-->';
      const end = xml.indexOf(closer, lt + 2);
      if (end < 0) fail('OFFICE_CORRUPT', MSG_XML);
      if (cdata) out.push(xml.slice(lt + 9, end).replace(/&/g, '&amp;').replace(/</g, '&lt;'));
      from = end + closer.length;
      continue;
    }
    const gt = tagEnd(xml, lt + 1);
    from = gt + 1;
    if (mark === '/') {
      if (scopes.length < 2) fail('OFFICE_CORRUPT', MSG_XML);
      out.push('</', renamed(xml.slice(lt + 2, gt).trim(), scopes.pop(), false), '>');
      continue;
    }
    const selfClosing = xml.charAt(gt - 1) === '/';
    const tag = xml.slice(lt + 1, selfClosing ? gt - 1 : gt);
    const space = tag.search(/\s/);
    const name = space < 0 ? tag : tag.slice(0, space);
    const attrs = [];
    let scope = scopes[scopes.length - 1];
    if (space >= 0) {
      let own = null;
      const pattern = /\s+([^\s=]+)\s*=\s*("[^"]*"|'[^']*')/gy;
      pattern.lastIndex = space;
      for (let m = pattern.exec(tag); m; m = pattern.exec(tag)) {
        if (m[1] === 'xmlns' || m[1].startsWith('xmlns:')) {
          if (!own) own = new Map(scope);
          const prefix = m[1].slice(6);
          own.set(prefix, canonicalPrefix(prefix, m[2].slice(1, -1)));
          if (own.size > MAX_PREFIXES) fail('OFFICE_CORRUPT', MSG_XML);
        } else {
          attrs.push(m[1], m[2].indexOf('>') < 0 ? m[2] : m[2].replace(/>/g, '&gt;'));
        }
      }
      if (own) scope = own;
    }
    out.push('<', renamed(name, scope, false));
    for (let i = 0; i < attrs.length; i += 2) out.push(' ', renamed(attrs[i], scope, true), '=', attrs[i + 1]);
    out.push(selfClosing ? '/>' : '>');
    if (!selfClosing) scopes.push(scope);
  }
}

function readZipText(buf, entries, name) {
  const data = readZipEntry(buf, entries, name);
  let text = data.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (/<!DOCTYPE/i.test(text) || /<!ENTITY/i.test(text)) fail('OFFICE_CORRUPT', MSG_XML);
  return canonicalPrefixes(text);
}

/* ----------------------------- XML helpers ----------------------------- */

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(text) {
  if (text.indexOf('&') < 0) return text;
  return text.replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, function (match, body) {
    if (body.charAt(0) === '#') {
      const hex = body.charAt(1) === 'x' || body.charAt(1) === 'X';
      const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
      try { return String.fromCodePoint(code); } catch (_) { return ''; }
    }
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body)) return NAMED_ENTITIES[body];
    return match;
  });
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^$|()\[\]{}\\]/g, '\\$&');
}

function openingTagPattern(tag) {
  return new RegExp('<' + escapeRegExp(tag) + '(?=[\\s/>])', 'g');
}

function closingTagPattern(tag) {
  return new RegExp('</' + escapeRegExp(tag) + '\\s*>', 'g');
}

function isSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function attribute(attrs, name) {
  let from = 0;
  while (from < attrs.length) {
    const at = attrs.indexOf(name, from);
    if (at < 0) return undefined;
    const before = at === 0 ? ' ' : attrs.charAt(at - 1);
    const after = attrs.charAt(at + name.length);
    if (!isSpace(before) || !(isSpace(after) || after === '=')) {
      from = at + name.length;
      continue;
    }
    let i = at + name.length;
    while (i < attrs.length && isSpace(attrs.charAt(i))) i++;
    if (attrs.charAt(i) !== '=') {
      from = at + name.length;
      continue;
    }
    i++;
    while (i < attrs.length && isSpace(attrs.charAt(i))) i++;
    const quote = attrs.charAt(i);
    if (quote !== '"' && quote !== "'") {
      from = at + name.length;
      continue;
    }
    const end = attrs.indexOf(quote, i + 1);
    if (end < 0) return undefined;
    return decodeEntities(attrs.slice(i + 1, end));
  }
  return undefined;
}

function readElementAt(xml, tag, open) {
  const attrsStart = open.index + open[0].length;
  const gt = xml.indexOf('>', attrsStart);
  if (gt < 0) return null;
  const selfClosing = xml.charAt(gt - 1) === '/';
  const attrs = xml.slice(attrsStart, selfClosing ? gt - 1 : gt);
  if (selfClosing) return { attrs: attrs, body: '', selfClosing: true, end: gt + 1 };
  const closePattern = closingTagPattern(tag);
  closePattern.lastIndex = gt + 1;
  const close = closePattern.exec(xml);
  if (!close) return null;
  return { attrs: attrs, body: xml.slice(gt + 1, close.index), selfClosing: false, end: close.index + close[0].length };
}

function* elements(xml, tag) {
  const openPattern = openingTagPattern(tag);
  let from = 0;
  while (from < xml.length) {
    openPattern.lastIndex = from;
    const open = openPattern.exec(xml);
    if (!open) return;
    const el = readElementAt(xml, tag, open);
    if (!el) return;
    yield el;
    from = el.end;
  }
}

function nextElementOpen(xml, tag, from) {
  const pattern = openingTagPattern(tag);
  pattern.lastIndex = from;
  const open = pattern.exec(xml);
  return open || null;
}

function firstBody(xml, tag) {
  const el = elements(xml, tag).next();
  if (el.done) return undefined;
  return el.value.selfClosing ? '' : el.value.body;
}

function removeElements(xml, tag) {
  const openPattern = openingTagPattern(tag);
  const closePattern = closingTagPattern(tag);
  let out = '';
  let from = 0;
  for (;;) {
    openPattern.lastIndex = from;
    const open = openPattern.exec(xml);
    if (!open) {
      out += xml.slice(from);
      return out;
    }
    out += xml.slice(from, open.index);
    const el = readElementAt(xml, tag, open);
    if (!el) {
      out += xml.slice(open.index);
      return out;
    }
    from = el.end;
  }
}

function paragraphs(xml, prefix) {
  const lines = [];
  for (const paragraph of elements(xml, prefix + ':p')) {
    if (paragraph.selfClosing) continue;
    let text = '';
    for (const run of elements(paragraph.body, prefix + ':t')) {
      if (!run.selfClosing) text += decodeEntities(run.body);
    }
    lines.push(text);
  }
  return lines.join('\n');
}

function relationships(xml) {
  const map = new Map();
  for (const rel of elements(xml, 'Relationship')) {
    const id = attribute(rel.attrs, 'Id');
    const target = attribute(rel.attrs, 'Target');
    if (id && target !== undefined) map.set(id, target);
  }
  return map;
}

/** Resolve a relationship target and require it to stay inside the package folder (top/). */
function packagePath(base, target) {
  if (!target) fail('OFFICE_CORRUPT', MSG_PART);
  if (/[\0\\]/.test(target)) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (target.indexOf(':') >= 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  if (target.indexOf('//') === 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  const resolved = posix.resolve('/' + base, target).slice(1);
  const top = base.split('/')[0];
  if (resolved !== top && resolved.indexOf(top + '/') !== 0) fail('OFFICE_CORRUPT', MSG_ZIP);
  return resolved;
}

/* ----------------------------- DOCX ----------------------------- */

function headingLevel(paragraph) {
  const pPr = firstBody(paragraph.body, 'w:pPr');
  if (pPr === undefined) return 0;
  for (const style of elements(pPr, 'w:pStyle')) {
    const val = attribute(style.attrs, 'w:val') || '';
    const match = /^Heading\s*(\d+)$/i.exec(val);
    if (match) {
      const level = Number(match[1]);
      return level >= 1 && level <= 6 ? level : 0;
    }
    if (/^Title$/i.test(val)) return 1;
  }
  for (const outline of elements(pPr, 'w:outlineLvl')) {
    const raw = attribute(outline.attrs, 'w:val');
    const level = Number(raw);
    if (Number.isInteger(level) && level >= 0 && level <= 5) return level + 1;
  }
  return 0;
}

function paragraphText(paragraph) {
  let text = '';
  for (const run of elements(paragraph.body, 'w:t')) {
    if (!run.selfClosing) text += decodeEntities(run.body);
  }
  return text;
}

function docxTable(tbl, lines) {
  for (const row of elements(tbl, 'w:tr')) {
    if (row.selfClosing) continue;
    const cells = [];
    for (const cell of elements(row.body, 'w:tc')) {
      if (cell.selfClosing) {
        cells.push('');
        continue;
      }
      const parts = [];
      for (const p of elements(cell.body, 'w:p')) {
        if (p.selfClosing) continue;
        const text = paragraphText(p).trim();
        if (text) parts.push(text);
      }
      cells.push(parts.join(' '));
    }
    while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop();
    if (cells.some(function (c) { return c !== ''; })) lines.push(cells.join(' | '));
  }
}

function docxText(xml) {
  let body = firstBody(xml, 'w:body');
  if (body === undefined) body = xml;
  const lines = [];
  let from = 0;
  let pOpen = nextElementOpen(body, 'w:p', 0);
  let tOpen = nextElementOpen(body, 'w:tbl', 0);
  while (from < body.length) {
    // Search again only once passed, or a text without tables is scanned to its end per paragraph.
    if (pOpen && pOpen.index < from) pOpen = nextElementOpen(body, 'w:p', from);
    if (tOpen && tOpen.index < from) tOpen = nextElementOpen(body, 'w:tbl', from);
    if (!pOpen && !tOpen) break;
    if (pOpen && (!tOpen || pOpen.index < tOpen.index)) {
      const el = readElementAt(body, 'w:p', pOpen);
      if (!el) break;
      from = el.end;
      if (el.selfClosing) continue;
      const text = paragraphText(el);
      if (!text.trim()) continue;
      const level = headingLevel(el);
      lines.push(level > 0 ? '#'.repeat(level) + ' ' + text : text);
    } else {
      const el = readElementAt(body, 'w:tbl', tOpen);
      if (!el) break;
      from = el.end;
      if (!el.selfClosing) docxTable(el.body, lines);
    }
  }
  return lines.join('\n');
}

/* ----------------------------- XLSX ----------------------------- */

function parseSharedStrings(xml) {
  const strings = [];
  for (const si of elements(xml, 'si')) {
    if (si.selfClosing) {
      strings.push('');
      continue;
    }
    const cleaned = removeElements(si.body, 'rPh');
    let text = '';
    for (const run of elements(cleaned, 't')) {
      if (!run.selfClosing) text += decodeEntities(run.body);
    }
    strings.push(text);
  }
  return strings;
}

function columnIndex(cellRef, fallback) {
  if (!cellRef) return fallback;
  const letters = /^([A-Za-z]+)/.exec(cellRef);
  if (!letters) return fallback;
  let col = 0;
  const upper = letters[1].toUpperCase();
  for (let i = 0; i < upper.length; i++) col = col * 26 + (upper.charCodeAt(i) - 64);
  return col - 1;
}

const MAX_COLUMNS = 16384;

/** CSV of one sheet, built cell by cell and stopped just past the limit (in bytes). */
function sheetCsv(xml, shared, limit) {
  const out = [];
  let used = 0;
  for (const row of elements(xml, 'row')) {
    if (row.selfClosing) continue;
    const cells = new Map();
    let nextColumn = 0;
    for (const cell of elements(row.body, 'c')) {
      let col = Math.max(columnIndex(attribute(cell.attrs, 'r'), nextColumn), 0);
      if (col >= MAX_COLUMNS) fail('OFFICE_CORRUPT', MSG_XML);
      nextColumn = col + 1;
      const type = attribute(cell.attrs, 't');
      let value = '';
      if (type === 'inlineStr') {
        const inline = firstBody(cell.body, 'is');
        if (inline !== undefined) {
          for (const run of elements(inline, 't')) {
            if (!run.selfClosing) value += decodeEntities(run.body);
          }
        }
      } else {
        const raw = firstBody(cell.body, 'v');
        if (raw !== undefined) {
          const decoded = decodeEntities(raw);
          if (type === 's') {
            const index = Number(decoded);
            if (!Number.isInteger(index) || index < 0 || index >= shared.length) fail('OFFICE_CORRUPT', MSG_XML);
            value = shared[index] === undefined ? '' : shared[index];
          } else if (type === 'b') {
            value = decoded === '1' ? 'TRUE' : 'FALSE';
          } else {
            value = decoded;
          }
        }
      }
      if (value) cells.set(col, value);
      else cells.delete(col);
    }
    let written = -1;
    for (const col of Array.from(cells.keys()).sort(function (a, b) { return a - b; })) {
      const lead = written < 0 ? (used ? '\n' : '') + ','.repeat(col) : ','.repeat(col - written);
      // Shared strings can repeat a long text many times over: never copy more than can be kept.
      const piece = lead + csvCell(cells.get(col).slice(0, limit + 1));
      out.push(piece);
      used += Buffer.byteLength(piece, 'utf8');
      written = col;
      if (used > limit) return out.join('');
    }
  }
  return out.join('');
}

function csvCell(value) {
  return /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

function runXlsx(buf, entries) {
  const workbook = readZipText(buf, entries, 'xl/workbook.xml');
  const relsXml = readZipText(buf, entries, 'xl/_rels/workbook.xml.rels');
  let shared = [];
  if (entries.has('xl/sharedStrings.xml')) shared = parseSharedStrings(readZipText(buf, entries, 'xl/sharedStrings.xml'));
  const rels = relationships(relsXml);
  let count = 0;
  for (const sheet of elements(workbook, 'sheet')) {
    const name = attribute(sheet.attrs, 'name');
    const rid = attribute(sheet.attrs, 'r:id');
    if (!name || !rid) fail('OFFICE_CORRUPT', MSG_XML);
    const target = rels.get(rid);
    if (!target) fail('OFFICE_CORRUPT', 'Missing sheet');
    if (count >= maxSheets) {
      partialReason = 'sheets';
      break;
    }
    count++;
    const path = packagePath('xl', target);
    const sheetXml = readZipText(buf, entries, path);
    emitSection({ sheet: clipUtf8(name, 256) }, sheetCsv(sheetXml, shared, textRemaining));
    if (partialReason !== null) break;
  }
}

/* ----------------------------- PPTX ----------------------------- */

function notesForSlide(buf, entries, slidePath) {
  const slash = slidePath.lastIndexOf('/');
  const dir = slash >= 0 ? slidePath.slice(0, slash) : '';
  const file = slash >= 0 ? slidePath.slice(slash + 1) : slidePath;
  const relsPath = (dir ? dir + '/' : '') + '_rels/' + file + '.rels';
  if (!entries.has(relsPath)) return '';
  const relsXml = readZipText(buf, entries, relsPath);
  for (const rel of elements(relsXml, 'Relationship')) {
    const type = attribute(rel.attrs, 'Type') || '';
    if (!/\/notesSlide$/.test(type)) continue;
    const target = attribute(rel.attrs, 'Target');
    if (!target) continue;
    const path = packagePath(dir, target);
    if (!entries.has(path)) return '';
    const notesXml = readZipText(buf, entries, path);
    const lines = [];
    for (const paragraph of elements(notesXml, 'a:p')) {
      if (paragraph.selfClosing) continue;
      const cleaned = removeElements(paragraph.body, 'a:fld');
      let text = '';
      for (const run of elements(cleaned, 'a:t')) {
        if (!run.selfClosing) text += decodeEntities(run.body);
      }
      if (text.trim()) lines.push(text);
    }
    return lines.join('\n');
  }
  return '';
}

function runPptx(buf, entries) {
  const presentation = readZipText(buf, entries, 'ppt/presentation.xml');
  const relsXml = readZipText(buf, entries, 'ppt/_rels/presentation.xml.rels');
  const rels = relationships(relsXml);
  let count = 0;
  for (const sldId of elements(presentation, 'p:sldId')) {
    const rid = attribute(sldId.attrs, 'r:id');
    const target = rid ? rels.get(rid) : undefined;
    if (!target) fail('OFFICE_CORRUPT', 'Missing slide');
    if (count >= maxSlides) {
      partialReason = 'slides';
      break;
    }
    count++;
    const path = packagePath('ppt', target);
    const slideXml = readZipText(buf, entries, path);
    const slideText = paragraphs(slideXml, 'a');
    const notes = notesForSlide(buf, entries, path);
    let text = slideText;
    if (notes) text = (text ? text + '\n' : '') + NOTES_MARKER + '\n' + notes;
    emitSection({ slide: count }, text);
    if (partialReason !== null) break;
  }
}

/* ----------------------------- entry ----------------------------- */

parentPort.once('message', function (message) {
  try {
    const input = message && message.data;
    if (!input) fail('OFFICE_CORRUPT', MSG_ZIP);
    const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    const entries = parseZip(buf);
    if (kind === 'docx') {
      const xml = readZipText(buf, entries, 'word/document.xml');
      emitSection({ line: 1 }, docxText(xml));
    } else if (kind === 'xlsx') {
      runXlsx(buf, entries);
    } else if (kind === 'pptx') {
      runPptx(buf, entries);
    } else {
      fail('OFFICE_CORRUPT', MSG_ZIP);
    }
    post({ type: 'done', partial: partialReason !== null, partialReason: partialReason });
  } catch (err) {
    if (err && err.officeCode) {
      post({ type: 'error', code: err.officeCode, message: err.officeMessage });
    } else {
      post({ type: 'error', code: 'OFFICE_CORRUPT', message: MSG_XML });
    }
  }
});
`;

/** Fixed worker messages that may be carried out of the worker verbatim. */
const OFFICE_ERROR_MESSAGES: ReadonlySet<string> = new Set([
  'Encrypted Office document',
  'Invalid Office zip',
  'Invalid Office XML',
  'Missing Office part',
  'Missing sheet',
  'Missing slide',
  'Document too large',
]);

const ERROR_CODES: ReadonlySet<string> = new Set([
  'OFFICE_ENCRYPTED',
  'OFFICE_CORRUPT',
  'OFFICE_TOO_LARGE',
  'OFFICE_UNSUPPORTED',
]);

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
  const n = Math.floor(value);
  if (n < 1) return fallback;
  return Math.min(n, fallback);
}

/** Normalize '.DOCX' / 'docx' to an Office kind, or null when not Office Open XML. */
export function officeKindFromExt(ext: string): OfficeKind | null {
  if (typeof ext !== 'string') return null;
  const normalized = ext.trim().replace(/^\./, '').toLowerCase();
  return OFFICE_KINDS.has(normalized) ? (normalized as OfficeKind) : null;
}

function spawnNodeWorker(script: string, workerData: Record<string, unknown>): OfficeWorkerHandle {
  // Required lazily so importing this module from a browser-ish test never touches node:worker_threads.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Worker } = require('node:worker_threads') as typeof import('node:worker_threads');
  const worker = new Worker(script, {
    eval: true,
    workerData,
    resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    stdout: true,
    stderr: true,
  });
  worker.stdout.resume();
  worker.stderr.resume();
  return {
    postMessage: (message, transfer = []) => worker.postMessage(message, transfer),
    onMessage: (listener) => worker.on('message', listener),
    onError: (listener) => worker.on('error', listener),
    onExit: (listener) => worker.on('exit', listener),
    terminate: () => worker.terminate(),
  };
}

/**
 * Extract an Office Open XML document (DOCX / XLSX / PPTX). Never throws and
 * never returns paths or stack traces: every failure is a fixed code.
 */
export async function extractOffice(
  input: Uint8Array | ArrayBuffer,
  ext: string,
  options: OfficeExtractOptions = {}
): Promise<OfficeExtractResult> {
  const kind = officeKindFromExt(ext);
  if (!kind) return { ok: false, code: 'OFFICE_UNSUPPORTED' };

  const maxBytes = positiveInt(options.maxBytes, OFFICE_MAX_BYTES);
  const maxTextBytes = positiveInt(options.maxTextBytes, OFFICE_MAX_TEXT_BYTES);
  const maxSlides = positiveInt(options.maxSlides, OFFICE_MAX_SLIDES);
  const maxSheets = positiveInt(options.maxSheets, OFFICE_MAX_SHEETS);
  const maxEntries = positiveInt(options.maxEntries, OFFICE_MAX_ENTRIES);
  const maxRatio = positiveInt(options.maxRatio, OFFICE_MAX_RATIO);
  const maxUncompressedBytes = positiveInt(options.maxUncompressedBytes, OFFICE_MAX_UNCOMPRESSED_BYTES);
  const timeoutMs = positiveInt(options.timeoutMs, OFFICE_TIMEOUT_MS);

  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength === 0) return { ok: false, code: 'OFFICE_CORRUPT' };
  if (bytes.byteLength > maxBytes) return { ok: false, code: 'OFFICE_TOO_LARGE' };

  const spawn = options.spawn ?? spawnNodeWorker;
  const workerData: Record<string, unknown> = {
    kind,
    maxUncompressedBytes,
    maxEntries,
    maxRatio,
    maxTextBytes,
    maxSlides,
    maxSheets,
  };

  return new Promise<OfficeExtractResult>((resolve) => {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);

    const sections: OfficeExtractedSection[] = [];
    let receivedBytes = 0;
    let partialReason: OfficePartialReason | null = null;
    let failureCode: OfficeErrorCode | null = null;
    let failureMessage: string | undefined;
    let done = false;
    let worker: OfficeWorkerHandle | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finalize = (reasonOnEnd: OfficePartialReason | null) => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      try {
        const terminated = worker?.terminate();
        if (terminated && typeof (terminated as Promise<unknown>).catch === 'function') {
          (terminated as Promise<unknown>).catch(() => {});
        }
      } catch {
        /* ignore */
      }
      resolve(buildResult(kind, failureCode, failureMessage, sections, partialReason ?? reasonOnEnd));
    };

    try {
      worker = spawn(OFFICE_WORKER_SCRIPT, workerData);
    } catch {
      resolve({ ok: false, code: 'OFFICE_CORRUPT' });
      return;
    }

    timer = setTimeout(() => {
      finalize(partialReason ?? 'timeout');
    }, timeoutMs);

    worker.onMessage((message) => {
      if (done) return;
      const msg = message as
        | { type?: string; locator?: KnowledgeLocator; text?: string; partialReason?: OfficePartialReason | null; code?: string; message?: string }
        | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'section') {
        const text = typeof msg.text === 'string' ? msg.text : '';
        const locator = normalizeLocator(msg.locator);
        const size = Buffer.byteLength(text, 'utf8');
        if (receivedBytes + size > maxTextBytes) {
          const clipped = clipUtf8(text, Math.max(0, maxTextBytes - receivedBytes));
          if (clipped || text === '') sections.push({ locator, text: clipped });
          receivedBytes = maxTextBytes;
          partialReason = 'text';
          finalize(null);
          return;
        }
        receivedBytes += size;
        sections.push({ locator, text });
        return;
      }
      if (msg.type === 'done') {
        const reason = normalizePartialReason(msg.partialReason);
        finalize(partialReason ?? reason);
        return;
      }
      if (msg.type === 'error') {
        const code = typeof msg.code === 'string' && ERROR_CODES.has(msg.code) ? (msg.code as OfficeErrorCode) : 'OFFICE_CORRUPT';
        failureCode = code === 'OFFICE_UNSUPPORTED' ? 'OFFICE_CORRUPT' : code;
        failureMessage = typeof msg.message === 'string' && OFFICE_ERROR_MESSAGES.has(msg.message) ? msg.message : undefined;
        finalize(null);
      }
    });
    const onWorkerGone = () => {
      if (done) return;
      if (sections.length === 0) failureCode = 'OFFICE_CORRUPT';
      finalize(sections.length ? 'worker' : null);
    };
    worker.onError(onWorkerGone);
    worker.onExit(onWorkerGone);

    try {
      worker.postMessage({ type: 'run', data: copy }, [copy.buffer]);
    } catch {
      finalize(null);
    }
  });
}

function normalizeLocator(raw: unknown): KnowledgeLocator {
  const loc = (raw ?? {}) as KnowledgeLocator;
  if (typeof loc.sheet === 'string' && loc.sheet.length > 0) return { sheet: loc.sheet };
  if (typeof loc.slide === 'number' && Number.isFinite(loc.slide)) return { slide: Math.max(1, Math.floor(loc.slide)) };
  if (typeof loc.line === 'number' && Number.isFinite(loc.line)) return { line: Math.max(1, Math.floor(loc.line)) };
  return { line: 1 };
}

function normalizePartialReason(raw: unknown): OfficePartialReason | null {
  if (raw === 'text' || raw === 'slides' || raw === 'sheets' || raw === 'timeout' || raw === 'worker') return raw;
  return null;
}

function clipUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const width = Buffer.byteLength(ch, 'utf8');
    if (used + width > maxBytes) break;
    out += ch;
    used += width;
  }
  return out;
}

function buildResult(
  kind: OfficeKind,
  failureCode: OfficeErrorCode | null,
  failureMessage: string | undefined,
  collected: OfficeExtractedSection[],
  partialReason: OfficePartialReason | null
): OfficeExtractResult {
  if (failureCode) {
    return { ok: false, code: failureCode, ...(failureMessage ? { message: failureMessage } : {}) };
  }
  const sections = collected.map((s) => ({ locator: { ...s.locator }, text: s.text }));
  if (partialReason !== null) {
    const last = sections[sections.length - 1];
    if (last) {
      last.text = `${last.text.trimEnd()}\n${OFFICE_PARTIAL_MARKER}`;
    } else {
      sections.push({ locator: { line: 1 }, text: OFFICE_PARTIAL_MARKER });
    }
  }
  return { ok: true, kind, sections, partial: partialReason !== null, partialReason };
}
