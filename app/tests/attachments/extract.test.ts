// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import {
  extractAttachment,
  truncateUtf8,
} from '../../src/main/attachments/extract';
import { MAX_EXCERPT_BYTES } from '../../src/main/attachments/limits';
import { OFFICE_NOTES_MARKER, OFFICE_PARTIAL_MARKER } from '../../src/main/knowledge/office';
import {
  DOCX_TEXT,
  XLSX_SHEET1_TEXT,
  XLSX_SHEET2_TEXT,
  makeDocx,
  makePptx,
  makeZip,
  sampleDocx,
  samplePptx,
  sampleXlsx,
} from '../knowledge/fixtures';
import {
  cleanupTemps,
  makeBmp,
  makeGif,
  makeJpeg,
  makePng,
  makeTemp,
  makeWebpVp8,
  makeWebpVp8l,
  makeWebpVp8x,
  writeTemp,
} from './helpers';

afterEach(cleanupTemps);

const codePoints = (text: string): number => Array.from(text).length;
const hasLoneSurrogate = (text: string): boolean => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

describe('truncateUtf8', () => {
  it('returns short text untouched', () => {
    expect(truncateUtf8('hello', 5)).toEqual({ text: 'hello', truncated: false });
    expect(truncateUtf8('', 0)).toEqual({ text: '', truncated: false });
  });

  it('cuts ASCII at the exact byte limit', () => {
    expect(truncateUtf8('abcdef', 3)).toEqual({ text: 'abc', truncated: true });
  });

  it('never splits a 3-byte character', () => {
    // 'a' + '中' + 'b' = 1 + 3 + 1 bytes
    expect(truncateUtf8('a中b', 5)).toEqual({ text: 'a中b', truncated: false });
    expect(truncateUtf8('a中b', 4)).toEqual({ text: 'a中', truncated: true });
    expect(truncateUtf8('a中b', 3)).toEqual({ text: 'a', truncated: true });
    expect(truncateUtf8('中中', 5)).toEqual({ text: '中', truncated: true });
    expect(truncateUtf8('中中', 2)).toEqual({ text: '', truncated: true });
  });

  it('never splits a 4-byte character (surrogate pair)', () => {
    // '😀' is one code point, 4 UTF-8 bytes, 2 UTF-16 units
    expect(truncateUtf8('😀', 4)).toEqual({ text: '😀', truncated: false });
    expect(truncateUtf8('😀', 3)).toEqual({ text: '', truncated: true });
    expect(truncateUtf8('a😀b', 5)).toEqual({ text: 'a😀', truncated: true });
    const many = '😀'.repeat(10);
    const cut = truncateUtf8(many, 13); // room for 3 emoji (12 bytes), not 4 (16)
    expect(cut.truncated).toBe(true);
    expect(cut.text).toBe('😀😀😀');
    expect(hasLoneSurrogate(cut.text)).toBe(false);
    expect(Buffer.byteLength(cut.text, 'utf8')).toBeLessThanOrEqual(13);
  });

  it('handles zero and negative limits', () => {
    expect(truncateUtf8('abc', 0)).toEqual({ text: '', truncated: true });
    expect(truncateUtf8('abc', -5)).toEqual({ text: '', truncated: true });
  });
});

describe('extractAttachment — text files', () => {
  it('returns the whole text with chars = code point count', async () => {
    const dir = await makeTemp();
    const text = 'line one\n第二行 😀\n';
    const file = await writeTemp(dir, 'notes.txt', text);
    const result = await extractAttachment(file);
    expect(result).toEqual({
      ok: true,
      data: { kind: 'text', text, truncated: false, chars: codePoints(text) },
    });
  });

  it.each(['readme.md', 'data.json', 'sample.ts', 'table.csv', 'config.yaml', 'page.html'])(
    'reads code / data file %s as plain text',
    async (name) => {
      const dir = await makeTemp();
      const text = 'alpha\nbeta 中\n';
      const result = await extractAttachment(await writeTemp(dir, name, text));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.data).toEqual({ kind: 'text', text, truncated: false, chars: codePoints(text) });
    }
  );

  it('rejects a text file with NUL or invalid UTF-8', async () => {
    const dir = await makeTemp();
    expect(await extractAttachment(await writeTemp(dir, 'nul.txt', Buffer.from('a\0b', 'latin1')))).toEqual({
      ok: false,
      code: 'CONTENT_MISMATCH',
    });
    expect(await extractAttachment(await writeTemp(dir, 'bad.txt', Buffer.from([0x61, 0xff, 0x62])))).toEqual({
      ok: false,
      code: 'CONTENT_MISMATCH',
    });
  });
});

describe('extractAttachment — truncation at 32 KiB', () => {
  it('exposes 32 KiB as the default excerpt limit', () => {
    expect(MAX_EXCERPT_BYTES).toBe(32768);
  });

  it('does not truncate a file of exactly 32768 bytes', async () => {
    const dir = await makeTemp();
    const text = 'a'.repeat(32765) + '中'; // 32765 + 3 = 32768 bytes
    const result = await extractAttachment(await writeTemp(dir, 'exact.txt', text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toBe(false);
    expect(result.data.text).toBe(text);
    expect(result.data.chars).toBe(32766);
  });

  it('cuts before a 3-byte character that would cross the limit', async () => {
    const dir = await makeTemp();
    // 32766 'a' + '中' = 32769 bytes; '中' spans bytes 32767..32769 so it must be dropped whole.
    const text = 'a'.repeat(32766) + '中';
    const result = await extractAttachment(await writeTemp(dir, 'mid.txt', text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toBe(true);
    expect(result.data.text).toBe('a'.repeat(32766));
    expect(result.data.chars).toBe(32767);
    expect(Buffer.byteLength(result.data.text ?? '', 'utf8')).toBe(32766);
    expect(result.data.text).not.toContain('\uFFFD');
  });

  it('cuts before a 4-byte character that would cross the limit', async () => {
    const dir = await makeTemp();
    // 32766 'a' + '😀' = 32770 bytes; the emoji would occupy bytes 32767..32770.
    const text = 'a'.repeat(32766) + '😀';
    const result = await extractAttachment(await writeTemp(dir, 'emoji.txt', text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toBe(true);
    expect(result.data.text).toBe('a'.repeat(32766));
    expect(result.data.chars).toBe(32767);
    expect(hasLoneSurrogate(result.data.text ?? '')).toBe(false);
  });

  it('keeps whole emoji when the limit lands on an emoji boundary', async () => {
    const dir = await makeTemp();
    const text = '😀'.repeat(9000); // 36000 bytes, 9000 chars
    const result = await extractAttachment(await writeTemp(dir, 'emojis.txt', text));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toBe(true);
    expect(result.data.text).toBe('😀'.repeat(8192)); // 8192 * 4 = 32768
    expect(result.data.chars).toBe(9000);
    expect(hasLoneSurrogate(result.data.text ?? '')).toBe(false);
  });

  it('honours a custom maxExcerptBytes landing in the middle of a multi-byte character', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'small.txt', '中文中文'); // 4 chars, 12 bytes
    const result = await extractAttachment(file, { maxExcerptBytes: 4 });
    expect(result).toEqual({
      ok: true,
      data: { kind: 'text', text: '中', truncated: true, chars: 4 },
    });
    const zero = await extractAttachment(file, { maxExcerptBytes: 0 });
    expect(zero).toEqual({ ok: true, data: { kind: 'text', text: '', truncated: true, chars: 4 } });
  });
});

describe('extractAttachment — office files reuse the knowledge extractor', () => {
  it('extracts a docx as kind office', async () => {
    const dir = await makeTemp();
    const result = await extractAttachment(await writeTemp(dir, 'report.docx', sampleDocx()));
    expect(result).toEqual({
      ok: true,
      data: { kind: 'office', text: DOCX_TEXT, truncated: false, chars: codePoints(DOCX_TEXT) },
    });
  });

  it('joins xlsx sheets with a blank line', async () => {
    const dir = await makeTemp();
    const expected = `${XLSX_SHEET1_TEXT}\n\n${XLSX_SHEET2_TEXT}`;
    const result = await extractAttachment(await writeTemp(dir, 'sheet.xlsx', sampleXlsx()));
    expect(result).toEqual({
      ok: true,
      data: { kind: 'office', text: expected, truncated: false, chars: codePoints(expected) },
    });
  });

  it('extracts pptx slides', async () => {
    const dir = await makeTemp();
    const result = await extractAttachment(await writeTemp(dir, 'deck.pptx', samplePptx()));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.kind).toBe('office');
    expect(result.data.truncated).toBe(false);
    expect(result.data.text).toContain('第一张 开场');
    expect(result.data.text).toContain('第二张 议程');
    expect(result.data.text).toContain('第二段 合并 run');
    expect(result.data.chars).toBe(codePoints(result.data.text ?? ''));
  });

  it('truncates a large docx at 32 KiB on a code point boundary, ending with the partial marker', async () => {
    const dir = await makeTemp();
    const paragraph = '中'.repeat(15000); // 45000 bytes
    const file = await writeTemp(dir, 'big.docx', makeDocx([paragraph]));
    const result = await extractAttachment(file);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.kind).toBe('office');
    expect(result.data.truncated).toBe(true);
    const bytes = Buffer.byteLength(result.data.text ?? '', 'utf8');
    expect(bytes).toBeLessThanOrEqual(32768);
    const marker = `\n${OFFICE_PARTIAL_MARKER}`;
    expect(result.data.text?.endsWith(marker)).toBe(true);
    const head = result.data.text!.slice(0, -marker.length);
    expect(head).toBe('中'.repeat(10911)); // 10911 * 3 bytes, leaves room for the marker
    expect(result.data.chars).toBe(10911);
    expect(result.data.text).not.toContain('\uFFFD');
  });

  it('rejects a fake office file (zip magic + garbage) as OFFICE_CORRUPT', async () => {
    const dir = await makeTemp();
    const fake = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('garbage')]);
    expect(await extractAttachment(await writeTemp(dir, 'bad.docx', fake))).toEqual({
      ok: false,
      code: 'OFFICE_CORRUPT',
    });
    // A well-formed zip that is not OOXML at all (no word/document.xml).
    const plainZip = makeZip([{ name: 'a.txt', data: 'hello' }]);
    expect(await extractAttachment(await writeTemp(dir, 'bad.xlsx', plainZip))).toEqual({
      ok: false,
      code: 'OFFICE_CORRUPT',
    });
  });

  it('reports an encrypted docx as OFFICE_ENCRYPTED and a text-less docx as OFFICE_NO_TEXT', async () => {
    const dir = await makeTemp();
    const encrypted = makeZip([{ name: 'word/document.xml', data: '<w:document/>', encrypted: true }]);
    expect(await extractAttachment(await writeTemp(dir, 'locked.docx', encrypted))).toEqual({
      ok: false,
      code: 'OFFICE_ENCRYPTED',
    });
    expect(await extractAttachment(await writeTemp(dir, 'blank.docx', makeDocx([])))).toEqual({
      ok: false,
      code: 'OFFICE_NO_TEXT',
    });
  });

  it('includes pptx speaker notes in the excerpt', async () => {
    const dir = await makeTemp();
    const pptx = makePptx([{ paragraphs: ['季度回顾'], notes: ['讲师备注：重点讲成本'] }]);
    const result = await extractAttachment(await writeTemp(dir, 'talk.pptx', pptx));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.kind).toBe('office');
    expect(result.data.truncated).toBe(false);
    expect(result.data.text).toBe(`季度回顾\n${OFFICE_NOTES_MARKER}\n讲师备注：重点讲成本`);
  });
});

describe('extractAttachment — images return metadata only', () => {
  it.each([
    ['a.png', makePng(800, 600), 800, 600],
    ['a.jpg', makeJpeg(640, 480), 640, 480],
    ['a.jpeg', makeJpeg(1024, 768), 1024, 768],
    ['a.gif', makeGif(320, 240), 320, 240],
    ['a.webp', makeWebpVp8x(300, 200), 300, 200],
    ['a.webp', makeWebpVp8l(16, 8), 16, 8],
    ['a.webp', makeWebpVp8(1920, 1080), 1920, 1080],
    ['a.bmp', makeBmp(100, 50), 100, 50],
    ['flipped.bmp', makeBmp(100, 50, true), 100, 50],
  ])('reads the pixel size of %s', async (name, bytes, width, height) => {
    const dir = await makeTemp();
    const result = await extractAttachment(await writeTemp(dir, name, bytes));
    expect(result).toEqual({
      ok: true,
      data: { kind: 'image', text: null, truncated: false, chars: 0, width, height },
    });
  });

  it('omits the size quietly when the header is too short to parse', async () => {
    const dir = await makeTemp();
    const shortPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const png = await extractAttachment(await writeTemp(dir, 'short.png', shortPng));
    expect(png.ok).toBe(true);
    if (png.ok) {
      expect(png.data).toEqual({ kind: 'image', text: null, truncated: false, chars: 0 });
      expect('width' in png.data).toBe(false);
    }
    const garbageJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(20, 0x11)]);
    const jpg = await extractAttachment(await writeTemp(dir, 'garbage.jpg', garbageJpeg));
    expect(jpg.ok).toBe(true);
    if (jpg.ok) expect(jpg.data).toEqual({ kind: 'image', text: null, truncated: false, chars: 0 });
  });
});

describe('extractAttachment — errors', () => {
  it('reports unsupported types, missing files, directories and bad paths', async () => {
    const dir = await makeTemp();
    // S426: PDF is supported now; a truncated PDF is reported as damaged.
    expect(await extractAttachment(await writeTemp(dir, 'a.pdf', '%PDF-1.4'))).toEqual({
      ok: false,
      code: 'PDF_CORRUPT',
    });
    expect(await extractAttachment(await writeTemp(dir, 'a.exe', 'MZ'))).toEqual({
      ok: false,
      code: 'UNSUPPORTED_TYPE',
    });
    expect(await extractAttachment(join(dir, 'missing.txt'))).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await extractAttachment(dir)).toEqual({ ok: false, code: 'NOT_FILE' });
    expect(await extractAttachment('relative.txt')).toEqual({ ok: false, code: 'INVALID_PATH' });
  });

  it('respects a smaller maxFileBytes option', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'a.txt', '0123456789');
    expect(await extractAttachment(file, { maxFileBytes: 5 })).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(await extractAttachment(file, { maxFileBytes: 10 })).toMatchObject({ ok: true });
  });

  it('rejects a symbolic link (skipped when Windows cannot create one)', async (context) => {
    const dir = await makeTemp();
    const target = await writeTemp(dir, 'real.txt', 'hello');
    const link = join(dir, 'link.txt');
    try {
      await fsp.symlink(target, link, 'file');
    } catch (error) {
      // Windows without Developer Mode / admin rights answers EPERM or
      // EACCES (or UNKNOWN on some older builds) for file symlinks.
      const code = (error as { code?: string }).code ?? '';
      if (code === 'EPERM' || code === 'EACCES' || code === 'UNKNOWN' || code === 'ENOTSUP') {
        context.skip(`cannot create a file symlink here (${code || 'no code'})`);
        return;
      }
      throw error;
    }
    expect(await extractAttachment(link)).toEqual({ ok: false, code: 'SYMLINK' });
  });

  it('never puts a path or file name into an error result', async () => {
    const dir = await makeTemp();
    const results = [
      await extractAttachment(join(dir, 'secret-name.txt')),
      await extractAttachment(await writeTemp(dir, 'secret-name.pdf', 'x')),
      await extractAttachment(await writeTemp(dir, 'secret-name.txt', Buffer.from('a\0b', 'latin1'))),
    ];
    for (const result of results) {
      const text = JSON.stringify(result);
      expect(text).not.toContain(dir);
      expect(text).not.toContain('secret-name');
    }
  });
});
