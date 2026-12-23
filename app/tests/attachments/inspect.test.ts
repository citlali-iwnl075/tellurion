// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { inspectAttachment } from '../../src/main/attachments/inspect';
import { validateAttachment } from '../../src/main/attachments/validate';
import { extractAttachment } from '../../src/main/attachments/extract';
import { attachmentType, MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { DOCX_TEXT, XLSX_SHEET1_TEXT, XLSX_SHEET2_TEXT, makeDocx, sampleDocx, samplePptx, sampleXlsx } from '../knowledge/fixtures';
import {
  cleanupTemps,
  makeBmp,
  makeGif,
  makeJpeg,
  makePng,
  makeTemp,
  makeWebpVp8x,
  writeTemp,
} from './helpers';

afterEach(cleanupTemps);

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

describe('inspectAttachment — same result as validate + extract called separately', () => {
  it.each([
    ['notes.txt', 'hello 世界\nsecond line\n'],
    ['data.json', '{"a":1,"b":[true,null]}'],
    ['sample.ts', 'export const x: number = 1;\n'],
  ])('text file %s', async (name, body) => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, name, body);
    const bytes = Buffer.from(body, 'utf8');

    const inspected = await inspectAttachment(file);
    const validated = await validateAttachment(file);
    const extracted = await extractAttachment(file);

    expect(inspected.ok).toBe(true);
    expect(validated.ok).toBe(true);
    expect(extracted.ok).toBe(true);
    if (!inspected.ok || !validated.ok || !extracted.ok) return;

    const type = attachmentType(name);
    expect(type).not.toBeNull();
    expect(inspected.data.meta).toEqual({ ...validated.data, mime: type?.mime });
    expect(inspected.data.meta).toEqual({
      name,
      ext: name.split('.').pop(),
      size: bytes.length,
      kind: 'text',
      sha256: sha256(bytes),
      mime: type?.mime,
    });
    const { kind: _kind, ...excerptOfExtract } = extracted.data;
    expect(inspected.data.excerpt).toEqual(excerptOfExtract);
    expect(inspected.data.excerpt).toEqual({ text: body, truncated: false, chars: Array.from(body).length });
    expect(inspected.data.bytes.equals(bytes)).toBe(true);
  });

  it.each([
    ['report.docx', sampleDocx, DOCX_TEXT],
    ['sheet.xlsx', sampleXlsx, `${XLSX_SHEET1_TEXT}\n\n${XLSX_SHEET2_TEXT}`],
    ['deck.pptx', samplePptx, null],
  ])('office file %s', async (name, build, expectedText) => {
    const dir = await makeTemp();
    const bytes = build();
    const file = await writeTemp(dir, name, bytes);

    const inspected = await inspectAttachment(file);
    const validated = await validateAttachment(file);
    const extracted = await extractAttachment(file);
    expect(inspected.ok && validated.ok && extracted.ok).toBe(true);
    if (!inspected.ok || !validated.ok || !extracted.ok) return;

    expect(inspected.data.meta).toEqual({ ...validated.data, mime: attachmentType(name)?.mime });
    expect(inspected.data.meta).toMatchObject({ name, kind: 'office', size: bytes.length, sha256: sha256(bytes) });
    expect(inspected.data.meta.ext).toBe(name.split('.').pop());
    const { kind, ...excerptOfExtract } = extracted.data;
    expect(kind).toBe('office');
    expect(inspected.data.excerpt).toEqual(excerptOfExtract);
    if (expectedText !== null) expect(inspected.data.excerpt.text).toBe(expectedText);
    expect(inspected.data.bytes.equals(bytes)).toBe(true);
  });

  it.each([
    ['pic.png', makePng(800, 600), 'image/png', 800, 600],
    ['pic.jpg', makeJpeg(640, 480), 'image/jpeg', 640, 480],
    ['pic.gif', makeGif(320, 240), 'image/gif', 320, 240],
    ['pic.webp', makeWebpVp8x(300, 200), 'image/webp', 300, 200],
    ['pic.bmp', makeBmp(100, 50), 'image/bmp', 100, 50],
  ])('image file %s', async (name, bytes, mime, width, height) => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, name, bytes);

    const inspected = await inspectAttachment(file);
    const validated = await validateAttachment(file);
    const extracted = await extractAttachment(file);
    expect(inspected.ok && validated.ok && extracted.ok).toBe(true);
    if (!inspected.ok || !validated.ok || !extracted.ok) return;

    expect(inspected.data.meta).toEqual({ ...validated.data, mime });
    expect(inspected.data.meta).toMatchObject({ name, kind: 'image', size: bytes.length, sha256: sha256(bytes), mime });
    const { kind, ...excerptOfExtract } = extracted.data;
    expect(kind).toBe('image');
    expect(inspected.data.excerpt).toEqual(excerptOfExtract);
    expect(inspected.data.excerpt).toEqual({ text: null, truncated: false, chars: 0, width, height });
    expect(inspected.data.bytes.equals(bytes)).toBe(true);
  });

  it('truncates a large file exactly like extractAttachment does', async () => {
    const dir = await makeTemp();
    const text = 'a'.repeat(32766) + '中中文'; // 32766 + 9 bytes
    const file = await writeTemp(dir, 'big.txt', text);

    const inspected = await inspectAttachment(file);
    const extracted = await extractAttachment(file);
    expect(inspected.ok && extracted.ok).toBe(true);
    if (!inspected.ok || !extracted.ok) return;
    const { kind: _kind, ...excerptOfExtract } = extracted.data;
    expect(inspected.data.excerpt).toEqual(excerptOfExtract);
    expect(inspected.data.excerpt.truncated).toBe(true);
    expect(inspected.data.excerpt.text).toBe('a'.repeat(32766));
    expect(inspected.data.bytes.length).toBe(Buffer.byteLength(text, 'utf8'));
  });

  it('returns the same failure codes as validateAttachment / extractAttachment', async () => {
    const dir = await makeTemp();
    const cases: Array<[string, string]> = [
      ['fake.png', 'text pretending to be a png'],
      ['nul.txt', 'a\0b'],
      ['fake.docx', 'not a zip'],
      ['fake.pdf', 'text pretending to be a pdf'],
      ['setup.exe', 'MZ'],
      ['README', 'no extension'],
    ];
    for (const [name, body] of cases) {
      const file = await writeTemp(dir, name, Buffer.from(body, 'latin1'));
      const inspected = await inspectAttachment(file);
      const validated = await validateAttachment(file);
      expect(inspected.ok, name).toBe(false);
      expect(validated.ok, name).toBe(false);
      if (!inspected.ok && !validated.ok) expect(inspected.code, name).toBe(validated.code);
    }

    const missing = await inspectAttachment(join(dir, 'missing.txt'));
    expect(missing).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await inspectAttachment(dir)).toEqual({ ok: false, code: 'NOT_FILE' });
    expect(await inspectAttachment('relative.txt')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await inspectAttachment('')).toEqual({ ok: false, code: 'INVALID_PATH' });
  });

  it('never puts a path or file name into an error result', async () => {
    const dir = await makeTemp();
    const results = [
      await inspectAttachment(join(dir, 'secret-name.txt')),
      await inspectAttachment(await writeTemp(dir, 'secret-name.pdf', 'x')),
      await inspectAttachment(await writeTemp(dir, 'secret-name.png', 'text')),
      await inspectAttachment(dir),
    ];
    for (const result of results) {
      const text = JSON.stringify(result);
      expect(text).not.toContain(dir);
      expect(text).not.toContain('secret-name');
    }
  });

  it('honours maxFileBytes like extractAttachment', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'a.txt', '0123456789');
    expect(await inspectAttachment(file, { maxFileBytes: 5 })).toEqual({ ok: false, code: 'TOO_LARGE' });
    const ok = await inspectAttachment(file, { maxFileBytes: 10 });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.data.excerpt.text).toBe('0123456789');
  });
});

describe('inspectAttachment — single read', () => {
  it('sha256 always equals the hash of the returned bytes', async () => {
    const dir = await makeTemp();
    const files: Array<[string, string | Buffer]> = [
      ['a.txt', 'some text 中文 😀'],
      ['a.docx', sampleDocx()],
      ['a.xlsx', sampleXlsx()],
      ['a.png', makePng(12, 34)],
    ];
    for (const [name, data] of files) {
      const file = await writeTemp(dir, name, data);
      const result = await inspectAttachment(file);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(Buffer.isBuffer(result.data.bytes)).toBe(true);
      expect(result.data.meta.sha256).toBe(sha256(result.data.bytes));
      expect(result.data.meta.size).toBe(result.data.bytes.length);
    }
  });

  it('replacing the file after the call does not change the result that was already returned', async () => {
    const dir = await makeTemp();
    const first = 'first version 第一版\n';
    const file = await writeTemp(dir, 'notes.txt', first);

    const before = await inspectAttachment(file);
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    const metaBefore = structuredClone(before.data.meta);
    const excerptBefore = structuredClone(before.data.excerpt);
    const bytesBefore = Buffer.from(before.data.bytes);

    // Swap the file on disk right after the call: different content, and a
    // different size so a lazy second read would be obvious.
    await fsp.writeFile(file, 'SECOND version — completely different and longer 第二版\x00? no nul here\n'.repeat(3));
    // Also make sure the original file path is gone altogether.
    await fsp.rename(file, `${file}.moved`);

    expect(before.data.meta).toEqual(metaBefore);
    expect(before.data.excerpt).toEqual(excerptBefore);
    expect(before.data.bytes.equals(bytesBefore)).toBe(true);
    expect(before.data.bytes.toString('utf8')).toBe(first);
    expect(before.data.excerpt.text).toBe(first);
    expect(before.data.meta.sha256).toBe(sha256(Buffer.from(first, 'utf8')));
    expect(before.data.meta.size).toBe(Buffer.byteLength(first, 'utf8'));

    // The path is gone now, so a fresh inspection reports NOT_FOUND.
    expect(await inspectAttachment(file)).toEqual({ ok: false, code: 'NOT_FOUND' });
  });

  it('a new inspection after the swap sees the new bytes with a new sha256', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'notes.docx', sampleDocx());
    const old = await inspectAttachment(file);
    expect(old.ok).toBe(true);
    if (!old.ok) return;

    const newBytes = makeDocx(['另一份内容 swapped']);
    await fsp.writeFile(file, newBytes);
    const fresh = await inspectAttachment(file);
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) return;

    expect(fresh.data.meta.sha256).toBe(sha256(newBytes));
    expect(fresh.data.meta.sha256).not.toBe(old.data.meta.sha256);
    expect(fresh.data.excerpt.text).toBe('另一份内容 swapped');
    expect(old.data.meta.sha256).toBe(sha256(old.data.bytes));
    expect(old.data.bytes.equals(Buffer.from(sampleDocx()))).toBe(true);
    expect(old.data.excerpt.text).toBe(DOCX_TEXT);
  });

  it('rejects a symbolic link before reading (skipped when Windows cannot create one)', async (context) => {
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
    expect(await inspectAttachment(link)).toEqual({ ok: false, code: 'SYMLINK' });
  });

  it('still applies the 20 MiB limit', async () => {
    const dir = await makeTemp();
    const file = await writeTemp(dir, 'big.txt', Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x61));
    expect(await inspectAttachment(file)).toEqual({ ok: false, code: 'TOO_LARGE' });
  });
});
