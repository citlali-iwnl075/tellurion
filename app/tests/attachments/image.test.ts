// @vitest-environment node
// S71: image signature detection for the attachment:image IPC channel (png / jpeg / gif / webp / bmp only).
import { describe, expect, it } from 'vitest';
import { checkImageContent, detectImageMime } from '../../src/main/attachments/image';
import { MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { makeBmp, makeGif, makeJpeg, makePng, makeWebpVp8l } from './helpers';

describe('detectImageMime (magic bytes only)', () => {
  it('recognises png, jpeg, gif87a, gif89a, webp and bmp', () => {
    expect(detectImageMime(makePng(2, 3))).toBe('image/png');
    expect(detectImageMime(makeJpeg(2, 3))).toBe('image/jpeg');
    expect(detectImageMime(makeGif(2, 3, '87a'))).toBe('image/gif');
    expect(detectImageMime(makeGif(2, 3, '89a'))).toBe('image/gif');
    expect(detectImageMime(makeWebpVp8l(2, 3))).toBe('image/webp');
    expect(detectImageMime(makeBmp(2, 3))).toBe('image/bmp');
  });

  it('rejects text, office files, truncated signatures and near-misses', () => {
    expect(detectImageMime(Buffer.from('hello world', 'utf8'))).toBeNull();
    expect(detectImageMime(Buffer.from('PK\x03\x04docx', 'binary'))).toBeNull();
    expect(detectImageMime(Buffer.alloc(0))).toBeNull();
    // Truncated / damaged signatures.
    expect(detectImageMime(makePng(2, 3).subarray(0, 7))).toBeNull();
    expect(detectImageMime(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(detectImageMime(Buffer.from('GIF89', 'latin1'))).toBeNull();
    expect(detectImageMime(Buffer.from('RIFF\x10\x00\x00\x00WAVE', 'latin1'))).toBeNull();
    // "BM" alone is no longer enough: the BMP header checks below reject this text too.
    expect(detectImageMime(Buffer.from('BMfile that is not a bitmap', 'latin1'))).toBeNull();
    // Lower-case 'gif' / 'png' text does not count.
    expect(detectImageMime(Buffer.from('png\r\n\n\x1a\nxxxxxxxx', 'latin1'))).toBeNull();
    expect(detectImageMime(Buffer.from('gif89a', 'latin1'))).toBeNull();
  });

  it('a text file named like an image is never treated as an image (bytes decide)', () => {
    // The detector only sees bytes; file names are not an input at all.
    expect(detectImageMime(Buffer.from('fake png content', 'utf8'))).toBeNull();
  });
});

describe('BMP header checks (not just the "BM" magic)', () => {
  it('answers NOT_IMAGE for a text file that starts with "BM"', () => {
    const text = Buffer.from('BM this is just a plain text file, not a bitmap at all.\n', 'utf8');
    expect(detectImageMime(text)).toBeNull();
    expect(checkImageContent(text)).toEqual({ ok: false, code: 'NOT_IMAGE' });
    expect(detectImageMime(Buffer.from('BM' + 'x'.repeat(60), 'latin1'))).toBeNull();
    expect(checkImageContent(Buffer.from('BM' + 'x'.repeat(60), 'latin1'))).toEqual({ ok: false, code: 'NOT_IMAGE' });
  });

  it('accepts a valid minimal BMP (40-byte DIB header, file size matching or 0)', () => {
    const minimal = makeBmp(2, 3);
    expect(minimal.length).toBe(54);
    expect(detectImageMime(minimal)).toBe('image/bmp');
    const out = checkImageContent(minimal);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.data.mime).toBe('image/bmp');
      expect(out.data.bytes).toBe(minimal);
    }

    // A zero file-size field is allowed by the format (some writers leave it 0).
    const zeroSize = Buffer.from(minimal);
    zeroSize.writeUInt32LE(0, 2);
    expect(detectImageMime(zeroSize)).toBe('image/bmp');

    // Every documented DIB header size (12/40/52/56/108/124) is accepted.
    for (const dib of [12, 40, 52, 56, 108, 124]) {
      const bmp = Buffer.from(minimal);
      bmp.writeUInt32LE(dib, 14);
      expect(detectImageMime(bmp)).toBe('image/bmp');
    }
  });

  it('rejects BMPs shorter than 26 bytes, with an unknown DIB header size or a wrong file-size field', () => {
    const minimal = makeBmp(2, 3);

    // Too short, even with a zero file-size field so only the length is wrong.
    const short = Buffer.from(minimal.subarray(0, 25));
    short.writeUInt32LE(0, 2);
    expect(detectImageMime(short)).toBeNull();
    expect(checkImageContent(short)).toEqual({ ok: false, code: 'NOT_IMAGE' });

    // Unknown DIB header size at offset 14.
    for (const dib of [0, 4, 41, 64, 128]) {
      const bmp = Buffer.from(minimal);
      bmp.writeUInt32LE(dib, 14);
      expect(detectImageMime(bmp)).toBeNull();
      expect(checkImageContent(bmp)).toEqual({ ok: false, code: 'NOT_IMAGE' });
    }

    // Non-zero file-size field at offset 2 must equal the actual length.
    const wrongSize = Buffer.from(minimal);
    wrongSize.writeUInt32LE(minimal.length + 1, 2);
    expect(detectImageMime(wrongSize)).toBeNull();
    expect(checkImageContent(wrongSize)).toEqual({ ok: false, code: 'NOT_IMAGE' });
  });
});

describe('checkImageContent (size + signature)', () => {
  it('returns the mime and the same bytes for a valid image', () => {
    const bytes = makePng(4, 5);
    const out = checkImageContent(bytes);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.mime).toBe('image/png');
    expect(out.data.bytes).toBe(bytes);
    expect(out.data.bytes instanceof Uint8Array).toBe(true);
  });

  it('answers NOT_IMAGE for non-image bytes, even when they carry an image-looking mime name', () => {
    expect(checkImageContent(Buffer.from('<html>not an image</html>', 'utf8'))).toEqual({ ok: false, code: 'NOT_IMAGE' });
    expect(checkImageContent(Buffer.from('secret text', 'utf8'))).toEqual({ ok: false, code: 'NOT_IMAGE' });
  });

  it('answers TOO_LARGE over 20 MiB and accepts exactly 20 MiB', () => {
    const tooBig = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    makePng(2, 2).copy(tooBig, 0);
    expect(checkImageContent(tooBig)).toEqual({ ok: false, code: 'TOO_LARGE' });

    const exact = Buffer.alloc(MAX_ATTACHMENT_BYTES);
    makePng(2, 2).copy(exact, 0);
    const out = checkImageContent(exact);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.data.mime).toBe('image/png');
  });
});
