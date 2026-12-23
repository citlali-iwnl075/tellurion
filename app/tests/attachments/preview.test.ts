import { describe, expect, it } from 'vitest';
import {
  MAX_PREVIEW_BYTES,
  PREVIEW_EXTS,
  checkHtmlPreview,
  fileNameExt,
  isPreviewExt,
  normalizePreviewExt,
} from '../../src/main/attachments/preview';
import { MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('preview.ts — HTML preview check (S137)', () => {
  it('only allows html and htm, case-insensitive and with an optional leading dot', () => {
    expect(PREVIEW_EXTS).toEqual(['html', 'htm']);
    expect(MAX_PREVIEW_BYTES).toBe(MAX_ATTACHMENT_BYTES);
    expect(MAX_PREVIEW_BYTES).toBe(20 * 1024 * 1024);
    for (const ok of ['html', 'HTML', ' htm ', '.html', '.HTM']) {
      expect(isPreviewExt(ok)).toBe(true);
    }
    for (const bad of ['txt', 'xhtml', 'svg', 'pdf', 'js', '', '   ', '.', null, 1, undefined, 'x'.repeat(40)]) {
      expect(isPreviewExt(bad)).toBe(false);
    }
    expect(normalizePreviewExt('.HTML')).toBe('html');
    expect(normalizePreviewExt('')).toBeNull();
    expect(normalizePreviewExt(12)).toBeNull();
  });

  it('returns the decoded text for valid html', () => {
    const res = checkHtmlPreview('html', bytes('<!doctype html><h1>上线公告</h1>'));
    expect(res).toEqual({ ok: true, data: { html: '<!doctype html><h1>上线公告</h1>' } });
  });

  it('strips a UTF-8 BOM like TextDecoder does', () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('<p>ok</p>')]);
    expect(checkHtmlPreview('htm', withBom)).toEqual({ ok: true, data: { html: '<p>ok</p>' } });
  });

  it('rejects non-html extensions, non-bytes, NUL bytes, invalid UTF-8, and > 20 MiB', () => {
    const good = bytes('<p>ok</p>');
    expect(checkHtmlPreview('txt', good)).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    expect(checkHtmlPreview('html', 'not bytes')).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    expect(checkHtmlPreview('html', new ArrayBuffer(4))).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    expect(checkHtmlPreview('html', new Uint8Array([0x3c, 0x70, 0x3e, 0x00, 0x3c, 0x2f, 0x70, 0x3e]))).toEqual({
      ok: false,
      code: 'NOT_PREVIEW',
    });
    expect(checkHtmlPreview('html', new Uint8Array([0xff, 0xfe, 0x3c, 0x70, 0x3e]))).toEqual({
      ok: false,
      code: 'NOT_PREVIEW',
    });
    const tooBig = new Uint8Array(MAX_PREVIEW_BYTES + 1);
    tooBig.fill(0x61);
    expect(checkHtmlPreview('html', tooBig)).toEqual({ ok: false, code: 'NOT_PREVIEW' });
    const exact = new Uint8Array(MAX_PREVIEW_BYTES);
    exact.fill(0x61);
    const ok = checkHtmlPreview('html', exact);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.data.html.length).toBe(MAX_PREVIEW_BYTES);
  });

  it('accepts empty html files', () => {
    expect(checkHtmlPreview('html', new Uint8Array(0))).toEqual({ ok: true, data: { html: '' } });
  });
});

describe('preview.ts — fileNameExt (S144b)', () => {
  it('takes the lower-case extension after the last dot, like the renderer', () => {
    expect(fileNameExt('page.HTML')).toBe('html');
    expect(fileNameExt('archive.tar.htm')).toBe('htm');
    expect(fileNameExt('notes.txt')).toBe('txt');
    expect(fileNameExt('quarterly.2026.final.HTML')).toBe('html');
    expect(fileNameExt('报告.html')).toBe('html');
  });

  it('returns an empty string when there is no usable extension', () => {
    for (const bad of ['README', '', '.', '.html', 'dir/page', 'trailing.']) {
      expect(fileNameExt(bad)).toBe('');
    }
  });
});
