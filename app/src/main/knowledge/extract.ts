import * as fsp from 'node:fs/promises';
import { extname, posix } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { KnowledgeExtractFs, KnowledgeLocator, KnowledgeSection } from '../../shared/knowledge/types';
import { PDF_MAX_BYTES, extractPdf, type PdfErrorCode, type PdfExtractOptions } from './pdf';
import {
  OFFICE_MAX_ENTRIES,
  OFFICE_MAX_UNCOMPRESSED_BYTES,
  extractOffice,
  type OfficeExtractOptions,
} from './office';

/**
 * Text extraction for the knowledge index (ported from the old app's
 * `process/knowledge/extract.ts`).
 *
 * Plain text/code formats are read as UTF-8; Office Open XML (docx / xlsx /
 * pptx) is handed to the worker-thread reader in ./office.ts (S433) — Node's
 * built-in `node:zlib` reads the zip container, no extra npm package.
 *
 * S422 (#103): PDF is read with pdfjs-dist's legacy build, text only, inside a
 * disposable worker thread (see ./pdf.ts). Each page becomes one section with
 * locator `{ page }`; encrypted / damaged / text-less PDFs surface as fixed
 * `PdfExtractError` codes so the index can report them separately.
 *
 * S433: Office files follow the same shape (`./office.ts`): DOCX uses
 * `{ line: 1 }`, XLSX `{ sheet }`, PPTX `{ slide }`; `OfficeExtractError`
 * carries `office-encrypted` / `office-corrupt`. The synchronous zip helpers
 * further down are kept only for the in-memory Office preview helpers
 * (`extractOfficeBuffer` / `extractOfficeStructured`).
 */

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Total declared uncompressed size allowed inside one Office zip. */
export const MAX_OFFICE_BYTES = OFFICE_MAX_UNCOMPRESSED_BYTES;
export const MAX_ZIP_ENTRIES = OFFICE_MAX_ENTRIES;

const TEXT_EXTENSIONS = new Set(
  'txt md mdx csv tsv log rst html css scss less js mjs cjs jsx ts tsx vue svelte py rs java go c h cpp hpp cs swift kt php rb sh ps1 sql yaml yml toml json xml'.split(
    ' '
  )
);
const OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx']);
const PDF_EXTENSIONS = new Set(['pdf']);

export const supported = (file: string): boolean => {
  const ext = extname(file).toLowerCase().slice(1);
  return TEXT_EXTENSIONS.has(ext) || OFFICE_EXTENSIONS.has(ext) || PDF_EXTENSIONS.has(ext);
};

export const tooLarge = (): RangeError => new RangeError('Document too large');

/** Fixed, user-safe failure messages for PDF extraction (one per code). */
export const PDF_ERROR_MESSAGES: Record<Exclude<PdfErrorCode, 'PDF_TOO_LARGE'>, string> = {
  PDF_ENCRYPTED: 'Encrypted PDF',
  PDF_CORRUPT: 'Invalid PDF',
  PDF_NO_TEXT: 'PDF has no text',
  PDF_UNAVAILABLE: 'PDF support unavailable',
};

export type PdfSkipReason = 'pdf-encrypted' | 'pdf-corrupt' | 'pdf-no-text' | 'unreadable' | 'too-large';

/**
 * Thrown by `extract()` for encrypted / damaged / text-less PDFs (and when the
 * bundled pdf.js is missing). `code` and `skipReason` are fixed strings; the
 * message is one of PDF_ERROR_MESSAGES and never contains document content.
 */
export class PdfExtractError extends Error {
  readonly code: Exclude<PdfErrorCode, 'PDF_TOO_LARGE'>;
  readonly skipReason: PdfSkipReason;
  constructor(code: Exclude<PdfErrorCode, 'PDF_TOO_LARGE'>) {
    super(PDF_ERROR_MESSAGES[code]);
    this.name = 'PdfExtractError';
    this.code = code;
    this.skipReason =
      code === 'PDF_ENCRYPTED'
        ? 'pdf-encrypted'
        : code === 'PDF_CORRUPT'
          ? 'pdf-corrupt'
          : code === 'PDF_NO_TEXT'
            ? 'pdf-no-text'
            : 'unreadable';
  }
}

/** Fixed, user-safe fallback messages for Office extraction (one per code). */
export const OFFICE_ERROR_MESSAGES: Record<'OFFICE_ENCRYPTED' | 'OFFICE_CORRUPT', string> = {
  OFFICE_ENCRYPTED: 'Encrypted Office document',
  OFFICE_CORRUPT: 'Invalid Office document',
};

export type OfficeSkipReason = 'office-encrypted' | 'office-corrupt';

/**
 * Thrown by `extract()` for encrypted / damaged Office files. `code` and
 * `skipReason` are fixed strings; the message is either one of the fixed
 * worker messages (OFFICE_ERROR_MESSAGES / zip reader) and never contains
 * document content.
 */
export class OfficeExtractError extends Error {
  readonly code: 'OFFICE_ENCRYPTED' | 'OFFICE_CORRUPT';
  readonly skipReason: OfficeSkipReason;
  constructor(code: 'OFFICE_ENCRYPTED' | 'OFFICE_CORRUPT', message?: string) {
    super(message ?? OFFICE_ERROR_MESSAGES[code]);
    this.name = 'OfficeExtractError';
    this.code = code;
    this.skipReason = code === 'OFFICE_ENCRYPTED' ? 'office-encrypted' : 'office-corrupt';
  }
}

export interface ExtractOptions {
  fs?: KnowledgeExtractFs;
  maxBytes?: number;
  /** PDF-specific overrides (limits, pdfjs directory, worker spawner for tests) */
  pdf?: PdfExtractOptions;
  /** Office-specific overrides (limits, worker spawner for tests) */
  office?: OfficeExtractOptions;
}

const defaultFs = fsp as unknown as KnowledgeExtractFs;

export async function extract(file: string, options: ExtractOptions = {}): Promise<KnowledgeSection[]> {
  const ext = extname(file).toLowerCase();
  const isPdf = PDF_EXTENSIONS.has(ext.slice(1));
  if (!supported(file)) throw new Error('Unsupported file');
  const fsImpl = options.fs ?? defaultFs;
  const requestedMax = options.maxBytes ?? MAX_FILE_BYTES;
  // PDFs have their own, lower size cap (30 MB) checked before reading.
  const maxBytes = isPdf ? Math.min(requestedMax, PDF_MAX_BYTES) : requestedMax;
  const stat = await fsImpl.lstat(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('Invalid file');
  if (stat.size > maxBytes) throw tooLarge();
  const buffer = await fsImpl.readFile(file);
  if (buffer.length > maxBytes) throw tooLarge();
  if (isPdf) {
    const result = await extractPdf(buffer, { ...options.pdf, maxBytes });
    if (!result.ok) {
      if (result.code === 'PDF_TOO_LARGE') throw tooLarge();
      throw new PdfExtractError(result.code);
    }
    return result.pages.map((page) => ({ locator: { page: page.page }, text: page.text }));
  }
  if (OFFICE_EXTENSIONS.has(ext.slice(1))) {
    // S433: same worker-thread path as PDF (limits, timeout, fixed failure codes).
    const result = await extractOffice(buffer, ext, { ...options.office, maxBytes });
    if (!result.ok) {
      if (result.code === 'OFFICE_TOO_LARGE') throw tooLarge();
      if (result.code === 'OFFICE_UNSUPPORTED') throw new Error('Unsupported file');
      throw new OfficeExtractError(result.code, result.message);
    }
    return result.sections.map((section) => ({ locator: section.locator, text: section.text }));
  }
  if (buffer.includes(0)) throw new Error('Binary file');
  return [{ locator: { line: 1 }, text: buffer.toString('utf8') }];
}

/* -------------------------------------------------------------------------- */
/* Minimal zip reader (central directory + stored/deflate entries)             */
/* -------------------------------------------------------------------------- */

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function parseZip(buffer: Buffer): Map<string, ZipEntry> {
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid Office zip');
  const disk = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) throw new Error('Invalid Office zip');
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw tooLarge();
  if (totalEntries > MAX_ZIP_ENTRIES) throw tooLarge();
  if (centralOffset + centralSize > buffer.length) throw new Error('Invalid Office zip');

  const entries = new Map<string, ZipEntry>();
  let offset = centralOffset;
  let total = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new Error('Invalid Office zip');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + commentLength > buffer.length) {
      throw new Error('Invalid Office zip');
    }
    if (flags & 0x1) throw new Error('Encrypted Office document');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw tooLarge();
    }
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name.includes('\0')) throw new Error('Invalid Office zip');
    total += uncompressedSize;
    if (total > MAX_OFFICE_BYTES) throw tooLarge();
    if (!name.endsWith('/')) {
      if (entries.has(name)) throw new Error('Invalid Office zip');
      entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntry(buffer: Buffer, zip: Map<string, ZipEntry>, name: string): Buffer {
  const entry = zip.get(name);
  if (!entry) throw new Error('Missing Office part');
  if (entry.localOffset + 30 > buffer.length || buffer.readUInt32LE(entry.localOffset) !== LOCAL_SIGNATURE) {
    throw new Error('Invalid Office zip');
  }
  const nameLength = buffer.readUInt16LE(entry.localOffset + 26);
  const extraLength = buffer.readUInt16LE(entry.localOffset + 28);
  const start = entry.localOffset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > buffer.length || end < start) throw new Error('Invalid Office zip');
  const compressed = buffer.subarray(start, end);
  if (entry.method === 0) {
    if (compressed.length !== entry.uncompressedSize) throw new Error('Invalid Office zip');
    return Buffer.from(compressed);
  }
  if (entry.method !== 8) throw new Error('Unsupported Office compression');
  let output: Buffer;
  try {
    // Cap at the declared size + 1 so a zip bomb that lies about its size
    // cannot inflate past the entry's declared (already database-limited) size.
    const cap = Math.min(MAX_OFFICE_BYTES + 1, entry.uncompressedSize + 1);
    output = inflateRawSync(compressed, { maxOutputLength: cap });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (error instanceof RangeError || code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge();
    throw new Error('Invalid Office zip');
  }
  if (output.length !== entry.uncompressedSize) throw new Error('Invalid Office zip');
  return output;
}

function readZipText(buffer: Buffer, zip: Map<string, ZipEntry>, name: string): string {
  const raw = readZipEntry(buffer, zip, name).toString('utf8');
  if (/<!DOCTYPE|<!ENTITY/i.test(raw)) throw new Error('Invalid Office XML');
  return raw;
}

/* -------------------------------------------------------------------------- */
/* Tiny XML helpers (no DOM parser package)                                    */
/* -------------------------------------------------------------------------- */

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,6});/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code =
        body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function attribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  if (!match) return undefined;
  return decodeEntities(match[1] ?? match[2] ?? '');
}

interface XmlElement {
  /** Attribute text between the tag name and the closing `>` (may be empty). */
  attrs: string;
  /** Inner XML between the opening and matching closing tag; empty for self-closing tags. */
  body: string;
  selfClosing: boolean;
}

function openingTagPattern(tag: string): RegExp {
  // `(?=[\s/>])` keeps <w:p> from matching <w:pPr> and <w:t> from matching <w:tab>.
  return new RegExp(`<${escapeRegExp(tag)}(?=[\\s/>])`, 'g');
}

/**
 * Linear scanner for `open ... close` elements. Each step looks for the next
 * opening tag (with a sticky-ish lastIndex, never rescanning from earlier
 * positions) and then uses indexOf to find its matching closing tag. If a
 * closing tag is missing, scanning stops there instead of trying every later
 * opening tag, so 200k unclosed tags stay O(n) instead of O(n^2).
 */
function* elements(xml: string, tag: string): Generator<XmlElement> {
  const openPattern = openingTagPattern(tag);
  const closeToken = `</${tag}>`;
  let from = 0;
  while (from < xml.length) {
    openPattern.lastIndex = from;
    const open = openPattern.exec(xml);
    if (!open) return;
    const attrsStart = open.index + open[0].length;
    const gt = xml.indexOf('>', attrsStart);
    if (gt < 0) return;
    const selfClosing = xml[gt - 1] === '/';
    const attrs = xml.slice(attrsStart, selfClosing ? gt - 1 : gt);
    if (selfClosing) {
      yield { attrs, body: '', selfClosing: true };
      from = gt + 1;
      continue;
    }
    const close = xml.indexOf(closeToken, gt + 1);
    if (close < 0) return;
    yield { attrs, body: xml.slice(gt + 1, close), selfClosing: false };
    from = close + closeToken.length;
  }
}

/** Body of the first non-self-closing element with this tag, if it is closed. */
function firstBody(xml: string, tag: string): string | undefined {
  for (const element of elements(xml, tag)) {
    if (!element.selfClosing) return element.body;
  }
  return undefined;
}

/** Remove all paired `<tag ...>...</tag>` spans linearly (unclosed ones stay as-is). */
function removeElements(xml: string, tag: string): string {
  const openPattern = openingTagPattern(tag);
  const closeToken = `</${tag}>`;
  let out = '';
  let from = 0;
  while (from < xml.length) {
    openPattern.lastIndex = from;
    const open = openPattern.exec(xml);
    if (!open) break;
    out += xml.slice(from, open.index);
    const attrsStart = open.index + open[0].length;
    const gt = xml.indexOf('>', attrsStart);
    if (gt < 0) {
      out += xml.slice(open.index);
      return out;
    }
    if (xml[gt - 1] === '/') {
      from = gt + 1;
      continue;
    }
    const close = xml.indexOf(closeToken, gt + 1);
    if (close < 0) {
      out += xml.slice(open.index);
      return out;
    }
    from = close + closeToken.length;
  }
  out += xml.slice(from);
  return out;
}

function paragraphs(xml: string, prefix: string): string {
  const result: string[] = [];
  for (const paragraph of elements(xml, `${prefix}:p`)) {
    if (paragraph.selfClosing) continue;
    let text = '';
    for (const run of elements(paragraph.body, `${prefix}:t`)) {
      if (!run.selfClosing) text += decodeEntities(run.body);
    }
    result.push(text);
  }
  return result.join('\n');
}

function relationships(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const relation of elements(xml, 'Relationship')) {
    const id = attribute(relation.attrs, 'Id');
    const target = attribute(relation.attrs, 'Target');
    if (id && target) map.set(id, target);
  }
  return map;
}

function packagePath(base: string, target: string): string {
  return posix.resolve('/' + base, target.replace(/\\/g, '/')).slice(1);
}

/* -------------------------------------------------------------------------- */
/* Office formats                                                              */
/* -------------------------------------------------------------------------- */

function office(buffer: Buffer, ext: string): KnowledgeSection[] {
  const zip = parseZip(buffer);
  if (ext === '.docx') {
    const xml = readZipText(buffer, zip, 'word/document.xml');
    // Line numbers follow the extracted paragraph lines so hits can cite them.
    return [{ locator: { line: 1 }, text: paragraphs(xml, 'w') }];
  }
  if (ext === '.xlsx') return xlsx(buffer, zip);
  return pptx(buffer, zip);
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  for (const si of elements(xml, 'si')) {
    if (si.selfClosing) {
      strings.push('');
      continue;
    }
    const body = removeElements(si.body, 'rPh');
    let text = '';
    for (const run of elements(body, 't')) {
      if (!run.selfClosing) text += decodeEntities(run.body);
    }
    strings.push(text);
  }
  return strings;
}

function columnIndex(cellRef: string | undefined, fallback: number): number {
  if (!cellRef) return fallback;
  const letters = /^([A-Za-z]+)/.exec(cellRef)?.[1];
  if (!letters) return fallback;
  let index = 0;
  for (const ch of letters.toUpperCase()) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

function csvCell(value: string): string {
  return /[",\n\r]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

function parseSheetRows(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  for (const row of elements(xml, 'row')) {
    if (row.selfClosing) continue;
    const cells: string[] = [];
    let nextColumn = 0;
    for (const cell of elements(row.body, 'c')) {
      const attrs = cell.attrs;
      const body = cell.body;
      const column = Math.max(columnIndex(attribute(attrs, 'r'), nextColumn), 0);
      nextColumn = column + 1;
      const type = attribute(attrs, 't');
      let value = '';
      if (type === 'inlineStr') {
        const inline = firstBody(body, 'is');
        if (inline !== undefined) {
          for (const run of elements(inline, 't')) {
            if (!run.selfClosing) value += decodeEntities(run.body);
          }
        }
      } else {
        const raw = firstBody(body, 'v');
        if (raw !== undefined) {
          const decoded = decodeEntities(raw);
          if (type === 's') {
            const index = Number(decoded);
            if (!Number.isInteger(index) || index < 0 || index >= shared.length) throw new Error('Invalid Office XML');
            value = shared[index] ?? '';
          } else if (type === 'b') {
            value = decoded === '1' ? 'TRUE' : 'FALSE';
          } else {
            value = decoded;
          }
        }
      }
      while (cells.length < column) cells.push('');
      cells[column] = value;
    }
    while (cells.length && cells[cells.length - 1] === '') cells.pop();
    if (!cells.length) continue;
    rows.push(cells);
  }
  return rows;
}

function csvSheet(rows: string[][]): string {
  return rows.map((cells) => cells.map(csvCell).join(',')).join('\n');
}

function xlsxSheetRows(
  buffer: Buffer,
  zip: Map<string, ZipEntry>
): Array<{ locator: { sheet: string }; rows: string[][] }> {
  const workbook = readZipText(buffer, zip, 'xl/workbook.xml');
  const rels = relationships(readZipText(buffer, zip, 'xl/_rels/workbook.xml.rels'));
  const shared = zip.has('xl/sharedStrings.xml')
    ? parseSharedStrings(readZipText(buffer, zip, 'xl/sharedStrings.xml'))
    : [];
  const sheets: Array<{ locator: { sheet: string }; rows: string[][] }> = [];
  for (const sheet of elements(workbook, 'sheet')) {
    const name = attribute(sheet.attrs, 'name');
    const id = attribute(sheet.attrs, 'r:id');
    if (!name || !id) throw new Error('Invalid Office XML');
    const target = rels.get(id);
    if (!target) throw new Error('Missing sheet');
    const file = packagePath('xl', target);
    const xml = readZipText(buffer, zip, file);
    sheets.push({ locator: { sheet: name }, rows: parseSheetRows(xml, shared) });
  }
  return sheets;
}

function xlsx(buffer: Buffer, zip: Map<string, ZipEntry>): KnowledgeSection[] {
  return xlsxSheetRows(buffer, zip).map((sheet) => ({
    locator: sheet.locator,
    text: csvSheet(sheet.rows),
  }));
}

function pptx(buffer: Buffer, zip: Map<string, ZipEntry>): KnowledgeSection[] {
  const presentation = readZipText(buffer, zip, 'ppt/presentation.xml');
  const rels = relationships(readZipText(buffer, zip, 'ppt/_rels/presentation.xml.rels'));
  const sections: KnowledgeSection[] = [];
  // Document order of p:sldId plus the relationship target decides slide order.
  for (const slide of elements(presentation, 'p:sldId')) {
    const id = attribute(slide.attrs, 'r:id');
    const target = id ? rels.get(id) : undefined;
    if (!target) throw new Error('Missing slide');
    const file = packagePath('ppt', target);
    const xml = readZipText(buffer, zip, file);
    sections.push({ locator: { slide: sections.length + 1 }, text: paragraphs(xml, 'a') });
  }
  return sections;
}

/**
 * One structured Office section (S155b attachment preview): docx / pptx carry
 * plain text, xlsx carries sheet rows (`rows`, first row is the header row).
 */
export type OfficeExtractSection =
  | { locator: KnowledgeLocator; text: string }
  | { locator: KnowledgeLocator; rows: string[][] };

function officeExtArg(ext: string): string {
  if (typeof ext !== 'string') throw new Error('Unsupported file');
  const normalized = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  if (!OFFICE_EXTENSIONS.has(normalized.slice(1))) throw new Error('Unsupported file');
  return normalized;
}

/**
 * Office text extraction straight from an in-memory buffer (S155 attachment
 * preview). `ext` is docx / xlsx / pptx, with or without the leading dot.
 * Limits are the same as `extract()`: buffer ≤ options.maxBytes (default
 * MAX_FILE_BYTES), zip total declared size ≤ MAX_OFFICE_BYTES, ≤ MAX_ZIP_ENTRIES
 * entries. Throws on an unsupported extension, a malformed container or a
 * missing part; callers decide how to map that to their own error code.
 */
export function extractOfficeBuffer(
  buffer: Buffer,
  ext: string,
  options: { maxBytes?: number } = {}
): KnowledgeSection[] {
  const normalized = officeExtArg(ext);
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  if (buffer.length > maxBytes) throw tooLarge();
  return office(buffer, normalized);
}

/**
 * Structured Office extraction for the attachment preview (S155b): docx /
 * pptx come back as plain-text sections (same shape as `extractOfficeBuffer`),
 * xlsx comes back as sheet rows so the renderer never splits CSV text.
 */
export function extractOfficeStructured(
  buffer: Buffer,
  ext: string,
  options: { maxBytes?: number } = {}
): OfficeExtractSection[] {
  const normalized = officeExtArg(ext);
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  if (buffer.length > maxBytes) throw tooLarge();
  const zip = parseZip(buffer);
  if (normalized === '.docx') {
    const xml = readZipText(buffer, zip, 'word/document.xml');
    return [{ locator: { line: 1 }, text: paragraphs(xml, 'w') }];
  }
  if (normalized === '.xlsx') return xlsxSheetRows(buffer, zip);
  return pptx(buffer, zip);
}
