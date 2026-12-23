import { MAX_ATTACHMENT_BYTES } from './limits';

/**
 * S250: video bytes for the attachment preview (`attachment:video` IPC).
 *
 * The four containers are the ones the Rust service accepts
 * (`service/src/storage.rs`, 9a8d65d). Like `./image.ts`, this module only
 * looks at the first bytes of the content (container signature, never the
 * extension or a path) and enforces the same 20 MiB limit the service uses.
 *
 *  - WebM  : EBML header `1A 45 DF A3` with the ASCII DocType `webm` nearby
 *  - MP4 / MOV / M4V : ISO base media file format (`ftyp` box at offset 4), or
 *    an older QuickTime file that starts with a top-level `moov` / `mdat` /
 *    `wide` / `free` / `skip` atom.
 */

export type VideoMime = 'video/mp4' | 'video/webm' | 'video/quicktime' | 'video/x-m4v';

/**
 * S250: largest video this app will hand to the renderer over `attachment:video`.
 * Same 20 MiB the service (and `protocol/local.mjs` `attachmentContent`) allows.
 * The app has no custom electron protocol (`protocol.handle` etc. is not used), so the
 * attachment bytes cross IPC as one raw `Uint8Array` (structured clone — never base64).
 * Over the cap the main process answers `TOO_LARGE` and the chip stays name-only.
 */
export const MAX_VIDEO_PREVIEW_BYTES = MAX_ATTACHMENT_BYTES;

export interface AttachmentVideoData {
  mime: VideoMime;
  bytes: Uint8Array;
}

export type AttachmentVideoCheck =
  | { ok: true; data: AttachmentVideoData }
  | { ok: false; code: 'TOO_LARGE' | 'NOT_VIDEO' };

const EBML_SIGNATURE = [0x1a, 0x45, 0xdf, 0xa3];
const LEADING_ATOMS = ['moov', 'mdat', 'wide', 'free', 'skip'];
const QUICKTIME_BRANDS = ['qt  '];
const M4V_BRANDS = ['M4V ', 'M4VH', 'M4VP'];

function fourcc(input: Uint8Array, offset: number): string | null {
  if (offset < 0 || offset + 4 > input.length) return null;
  let out = '';
  for (let i = 0; i < 4; i += 1) {
    const b = input[offset + i];
    if (b < 0x20 || b > 0x7e) return null;
    out += String.fromCharCode(b);
  }
  return out;
}

function asciiWindow(input: Uint8Array, end: number): string {
  let out = '';
  const stop = Math.min(end, input.length);
  for (let i = 0; i < stop; i += 1) out += String.fromCharCode(input[i]);
  return out;
}

/** True when the bytes start with the EBML header and carry the `webm` DocType. */
function isWebm(input: Uint8Array): boolean {
  if (input.length < EBML_SIGNATURE.length) return false;
  for (let i = 0; i < EBML_SIGNATURE.length; i += 1) {
    if (input[i] !== EBML_SIGNATURE[i]) return false;
  }
  return asciiWindow(input, 64).includes('webm');
}

/** Mime of an ISO base media file (MP4 / MOV / M4V), or `null` when it is not one. */
function isoBmffMime(input: Uint8Array): VideoMime | null {
  if (input.length < 12) return null;
  const box = fourcc(input, 4);
  if (box === null) return null;
  if (box !== 'ftyp') {
    // Older QuickTime files may start directly with a top-level atom.
    return (LEADING_ATOMS as readonly string[]).includes(box) ? 'video/quicktime' : null;
  }
  const major = fourcc(input, 8);
  const brands: string[] = major ? [major] : [];
  // The ftyp box size is big-endian at offset 0; compatible brands follow the 8-byte header.
  const size =
    (input[0] << 24) | (input[1] << 16) | (input[2] << 8) | input[3];
  const boxEnd = size >= 16 ? Math.min(size >>> 0, input.length) : Math.min(input.length, 12);
  for (let off = 16; off + 4 <= boxEnd; off += 4) {
    const brand = fourcc(input, off);
    if (brand) brands.push(brand);
  }
  if (brands.some((b) => QUICKTIME_BRANDS.includes(b))) return 'video/quicktime';
  if (major !== null && M4V_BRANDS.includes(major)) return 'video/x-m4v';
  return 'video/mp4';
}

/** Container mime guessed from the bytes alone, or `null` when not one of the four containers. */
export function detectVideoMime(input: Uint8Array): VideoMime | null {
  if (isWebm(input)) return 'video/webm';
  return isoBmffMime(input);
}

/** Byte-level check used by `validateBytes` (same role as `imageSignature` for images). */
export function hasVideoSignature(ext: string, input: Uint8Array): boolean {
  if (ext === 'webm') return isWebm(input);
  if (ext === 'mp4' || ext === 'mov' || ext === 'm4v') return isoBmffMime(input) !== null;
  return false;
}

/**
 * Check bytes served by `loadContent` for the `attachment:video` IPC channel.
 * Same limit as the service (20 MiB); anything that is not one of the four
 * containers is NOT_VIDEO.
 */
export function checkVideoContent(input: Uint8Array): AttachmentVideoCheck {
  if (input.byteLength > MAX_VIDEO_PREVIEW_BYTES) return { ok: false, code: 'TOO_LARGE' };
  const mime = detectVideoMime(input);
  if (!mime) return { ok: false, code: 'NOT_VIDEO' };
  return { ok: true, data: { mime, bytes: input } };
}
