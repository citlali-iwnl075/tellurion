import { MAX_ATTACHMENT_BYTES } from './limits';

/**
 * Image bytes recognised by signature only (never by file name, mime metadata or
 * extracted text). Used by `attachment:image` before any bytes are handed to the
 * renderer: a text file renamed `.png` (or served under an image-ish mime) is
 * refused with NOT_IMAGE.
 */
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/bmp';

export interface AttachmentImageData {
  mime: ImageMime;
  bytes: Uint8Array;
}

export type AttachmentImageCheck =
  | { ok: true; data: AttachmentImageData }
  | { ok: false; code: 'TOO_LARGE' | 'NOT_IMAGE' };

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const BMP_SIGNATURE = [0x42, 0x4d];
// DIB header sizes defined by the BMP family (BITMAPCOREHEADER .. BITMAPV5HEADER).
const BMP_DIB_SIZES = [12, 40, 52, 56, 108, 124];
const BMP_MIN_BYTES = 26;

function startsWithBytes(input: Uint8Array, prefix: readonly number[]): boolean {
  if (input.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (input[i] !== prefix[i]) return false;
  }
  return true;
}

function readU32LE(input: Uint8Array, offset: number): number {
  return (input[offset] | (input[offset + 1] << 8) | (input[offset + 2] << 16) | (input[offset + 3] << 24)) >>> 0;
}

/**
 * "BM" alone is far too weak (any text starting with those two letters would match), so a BMP
 * must also be at least 26 bytes, carry a known DIB header size at offset 14 and — when the
 * file-size field at offset 2 is non-zero — declare exactly the actual length.
 */
function isBmp(input: Uint8Array): boolean {
  if (input.length < BMP_MIN_BYTES) return false;
  if (!startsWithBytes(input, BMP_SIGNATURE)) return false;
  if (!BMP_DIB_SIZES.includes(readU32LE(input, 14))) return false;
  const declaredSize = readU32LE(input, 2);
  if (declaredSize !== 0 && declaredSize !== input.length) return false;
  return true;
}

function asciiAt(input: Uint8Array, offset: number, text: string): boolean {
  if (input.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (input[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Recognise png / jpeg / gif / webp / bmp by magic bytes; anything else is not an image. */
export function detectImageMime(input: Uint8Array): ImageMime | null {
  if (startsWithBytes(input, PNG_SIGNATURE)) return 'image/png';
  if (startsWithBytes(input, JPEG_SIGNATURE)) return 'image/jpeg';
  if (asciiAt(input, 0, 'GIF87a') || asciiAt(input, 0, 'GIF89a')) return 'image/gif';
  if (asciiAt(input, 0, 'RIFF') && asciiAt(input, 8, 'WEBP')) return 'image/webp';
  if (isBmp(input)) return 'image/bmp';
  return null;
}

/** Size + signature check for `attachment:image`; the bytes are returned only when both pass. */
export function checkImageContent(input: Uint8Array): AttachmentImageCheck {
  if (input.byteLength > MAX_ATTACHMENT_BYTES) return { ok: false, code: 'TOO_LARGE' };
  const mime = detectImageMime(input);
  if (!mime) return { ok: false, code: 'NOT_IMAGE' };
  return { ok: true, data: { mime, bytes: input } };
}
