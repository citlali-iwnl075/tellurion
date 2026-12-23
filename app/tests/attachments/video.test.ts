// S250: video attachments — whitelist, content signature, extraction and the attachment:video check.
import { describe, expect, it } from 'vitest';
import { attachmentType, MAX_ATTACHMENT_BYTES } from '../../src/main/attachments/limits';
import { validateBytes } from '../../src/main/attachments/validate';
import { extractBuffer } from '../../src/main/attachments/extract';
import {
  checkVideoContent,
  detectVideoMime,
  hasVideoSignature,
} from '../../src/main/attachments/video';
import { makeIsoBmff, makeM4v, makeMov, makeMovOld, makeMp4, makeWebm } from './helpers';

describe('S250 video whitelist (main limits)', () => {
  it.each([
    ['clip.mp4', 'video/mp4'],
    ['clip.webm', 'video/webm'],
    ['clip.mov', 'video/quicktime'],
    ['clip.m4v', 'video/x-m4v'],
    ['CLIP.MP4', 'video/mp4'],
  ])('accepts %s as kind video with mime %s', (name, mime) => {
    expect(attachmentType(name)).toEqual({ kind: 'video', mime });
  });

  it('still rejects audio and other unknown extensions', () => {
    expect(attachmentType('song.mp3')).toBeNull();
    expect(attachmentType('clip.avi')).toBeNull();
    expect(attachmentType('clip.mkv')).toBeNull();
  });

  it('keeps the same 20 MiB per-file limit the service uses', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024);
  });
});

describe('S250 detectVideoMime / hasVideoSignature', () => {
  it.each([
    ['mp4', makeMp4(), 'video/mp4'],
    ['m4v', makeM4v(), 'video/x-m4v'],
    ['mov', makeMov(), 'video/quicktime'],
    ['mov (old, moov atom)', makeMovOld(), 'video/quicktime'],
    ['webm', makeWebm(), 'video/webm'],
  ])('recognises %s bytes', (_name, bytes, mime) => {
    expect(detectVideoMime(bytes)).toBe(mime);
  });

  it('detects a QuickTime brand listed only among the compatible brands', () => {
    expect(detectVideoMime(makeIsoBmff('isom', ['isom', 'qt  ']))).toBe('video/quicktime');
  });

  it('returns null for non-video bytes', () => {
    expect(detectVideoMime(Buffer.from('just some text', 'utf8'))).toBeNull();
    expect(detectVideoMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    // EBML header without the 'webm' DocType is not one of the four containers.
    const ebmlOnly = makeWebm().subarray(0, 16);
    expect(detectVideoMime(ebmlOnly)).toBeNull();
    expect(detectVideoMime(new Uint8Array(0))).toBeNull();
  });

  it('matches the extension check used by validateBytes', () => {
    expect(hasVideoSignature('mp4', makeMp4())).toBe(true);
    expect(hasVideoSignature('webm', makeWebm())).toBe(true);
    expect(hasVideoSignature('mp4', makeWebm())).toBe(false);
    expect(hasVideoSignature('webm', makeMp4())).toBe(false);
    expect(hasVideoSignature('png', makeMp4())).toBe(false);
    expect(hasVideoSignature('mp4', Buffer.from('nope', 'utf8'))).toBe(false);
  });
});

describe('S250 validateBytes / extractBuffer for video', () => {
  it.each([
    ['clip.mp4', makeMp4()],
    ['clip.webm', makeWebm()],
    ['clip.mov', makeMov()],
    ['clip.m4v', makeM4v()],
  ])('validateBytes accepts %s as kind video', (name, bytes) => {
    const res = validateBytes(name, bytes);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.kind).toBe('video');
    expect(res.data.ext).toBe(name.split('.')[1]);
    expect(res.data.size).toBe(bytes.length);
    expect(res.data.mime.startsWith('video/')).toBe(true);
  });

  it('validateBytes rejects a video extension with non-video bytes (CONTENT_MISMATCH)', () => {
    expect(validateBytes('clip.mp4', Buffer.from('plain text', 'utf8'))).toEqual({
      ok: false,
      code: 'CONTENT_MISMATCH',
    });
    expect(validateBytes('clip.mp4', makeWebm())).toEqual({ ok: false, code: 'CONTENT_MISMATCH' });
    expect(validateBytes('clip.webm', makeMp4())).toEqual({ ok: false, code: 'CONTENT_MISMATCH' });
  });

  it('validateBytes still rejects video bytes hiding under an image extension', () => {
    expect(validateBytes('photo.png', makeMp4())).toEqual({ ok: false, code: 'CONTENT_MISMATCH' });
  });

  it('validateBytes rejects a video over the per-file limit', () => {
    const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1);
    makeMp4().copy(big);
    expect(validateBytes('huge.mp4', big)).toEqual({ ok: false, code: 'TOO_LARGE' });
  });

  it('extractBuffer returns kind video with no text and no pixel size', async () => {
    const res = await extractBuffer('clip.mp4', makeMp4());
    expect(res).toEqual({ ok: true, data: { kind: 'video', text: null, truncated: false, chars: 0 } });
  });
});

describe('S250 checkVideoContent (attachment:video IPC)', () => {
  it('returns the detected mime and the same bytes', () => {
    const bytes = new Uint8Array(makeWebm());
    const res = checkVideoContent(bytes);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mime).toBe('video/webm');
    expect(res.data.bytes).toBe(bytes);
  });

  it('returns NOT_VIDEO for anything that is not one of the four containers', () => {
    expect(checkVideoContent(new Uint8Array(Buffer.from('<html>', 'utf8')))).toEqual({
      ok: false,
      code: 'NOT_VIDEO',
    });
    expect(checkVideoContent(new Uint8Array(4))).toEqual({ ok: false, code: 'NOT_VIDEO' });
  });

  it('returns TOO_LARGE over the service limit (20 MiB)', () => {
    const big = new Uint8Array(MAX_ATTACHMENT_BYTES + 1);
    big.set(makeMp4());
    expect(checkVideoContent(big)).toEqual({ ok: false, code: 'TOO_LARGE' });
  });
});
