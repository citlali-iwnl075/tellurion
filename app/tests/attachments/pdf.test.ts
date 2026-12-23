// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractAttachment, extractBuffer } from '../../src/main/attachments/extract';
import { inspectAttachment } from '../../src/main/attachments/inspect';
import { MAX_EXCERPT_BYTES, MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { PDF_PARTIAL_MARKER } from '../../src/main/knowledge/pdf';
import { blankTextPdf, buildPdf, truncatedPdf } from '../knowledge/pdfFixtures';

let scratch = '';

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'tellurion-att-pdf-'));
});

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

describe('chat PDF attachment extraction (S426)', () => {
  it('keeps the excerpt limit and the marker constants aligned with the knowledge PDF limits', () => {
    expect(MAX_EXCERPT_BYTES).toBe(32 * 1024);
    expect(MAX_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
    expect(PDF_PARTIAL_MARKER).toBe('[PDF 只读了前面一部分]');
  });

  it('reads text out of a PDF as a normal text excerpt (Chinese included) with page breaks', async () => {
    const bytes = buildPdf([{ lines: ['First page text'] }, { chinese: ['第二页中文'], lines: ['Second page'] }]);
    const result = await extractBuffer('report.pdf', bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.kind).toBe('pdf');
    expect(result.data.truncated).toBe(false);
    expect(result.data.text).toContain('First page text');
    expect(result.data.text).toContain('Second page');
    expect(result.data.text).toContain('第二页中文');
    // Pages are separated by a blank line (same join as office sections).
    expect(result.data.text).toContain('First page text\n\nSecond page');
    expect(result.data.text).toContain('第二页中文');
    expect(result.data.text).not.toContain(PDF_PARTIAL_MARKER);
    expect(result.data.chars).toBe([...(result.data.text ?? '')].length);
  }, 30000);

  it('uses the normal excerpt budget and marks a PDF that could only be read partly', async () => {
    const bytes = buildPdf([
      { lines: ['aaaa bbbb cccc dddd eeee ffff gggg'] },
      { lines: ['hhhh iiii jjjj kkkk llll mmmm nnnn'] },
      { lines: ['oooo pppp qqqq rrrr ssss tttt uuuu'] },
    ]);
    const limit = 120;
    const result = await extractBuffer('long.pdf', bytes, { maxExcerptBytes: limit });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.kind).toBe('pdf');
    expect(result.data.truncated).toBe(true);
    const text = result.data.text ?? '';
    expect(text.endsWith(PDF_PARTIAL_MARKER)).toBe(true);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(limit);
    expect(text).toContain('aaaa bbbb');
    expect(text).not.toContain('uuuu');
  }, 30000);

  it('never exceeds the real 32 KiB excerpt cap for a PDF with a lot of text', async () => {
    const line = 'Lorem ipsum dolor sit amet consectetur adipiscing elit ';
    const pages = Array.from({ length: 30 }, () => ({ lines: Array.from({ length: 40 }, () => line.trim()) }));
    const bytes = buildPdf(pages);
    const result = await extractBuffer('big-text.pdf', bytes);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.truncated).toBe(true);
    const text = result.data.text ?? '';
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_EXCERPT_BYTES);
    expect(text.endsWith(PDF_PARTIAL_MARKER)).toBe(true);
  }, 60000);

  it('reports encrypted, damaged and text-less PDFs with fixed codes before anything is sent', async () => {
    const encrypted = buildPdf([{ lines: ['secret'] }], { encrypt: { user: 'pw', owner: 'owner' } });
    expect(await extractBuffer('locked.pdf', encrypted)).toEqual({ ok: false, code: 'PDF_ENCRYPTED' });

    expect(await extractBuffer('broken.pdf', truncatedPdf())).toEqual({ ok: false, code: 'PDF_CORRUPT' });

    expect(await extractBuffer('scan.pdf', blankTextPdf())).toEqual({ ok: false, code: 'PDF_NO_TEXT' });

    expect(await extractBuffer('renamed.pdf', Buffer.from('not a pdf at all', 'utf8'))).toEqual({
      ok: false,
      code: 'PDF_CORRUPT',
    });
  }, 30000);

  it('keeps the existing size cap for PDFs (file too large)', async () => {
    const bytes = buildPdf([{ lines: ['some words here'] }]);
    expect(await extractBuffer('big.pdf', bytes, { maxFileBytes: 10 })).toEqual({
      ok: false,
      code: 'TOO_LARGE',
    });
  }, 30000);

  it('extractAttachment and inspectAttachment work end to end from a file path', async () => {
    const file = join(scratch, 'end-to-end.pdf');
    await writeFile(file, buildPdf([{ lines: ['Hello Tellurion PDF'] }]));

    const extracted = await extractAttachment(file);
    expect(extracted.ok).toBe(true);
    if (extracted.ok) {
      expect(extracted.data.kind).toBe('pdf');
      expect(extracted.data.text).toContain('Hello Tellurion PDF');
      expect(extracted.data.truncated).toBe(false);
    }

    const inspected = await inspectAttachment(file);
    expect(inspected.ok).toBe(true);
    if (!inspected.ok) return;
    expect(inspected.data.meta).toMatchObject({ name: 'end-to-end.pdf', kind: 'pdf', mime: 'application/pdf' });
    expect(inspected.data.excerpt.text).toContain('Hello Tellurion PDF');
    expect(inspected.data.excerpt.truncated).toBe(false);
  }, 30000);

  it('inspectAttachment fails with the fixed code for an encrypted PDF (no silent drop, nothing pending)', async () => {
    const file = join(scratch, 'locked-path.pdf');
    await writeFile(file, buildPdf([{ lines: ['secret'] }], { encrypt: { user: 'pw', owner: 'owner' } }));
    const inspected = await inspectAttachment(file);
    expect(inspected).toEqual({ ok: false, code: 'PDF_ENCRYPTED' });

    const scan = join(scratch, 'scan-path.pdf');
    await writeFile(scan, blankTextPdf());
    expect(await inspectAttachment(scan)).toEqual({ ok: false, code: 'PDF_NO_TEXT' });
  }, 30000);
});
