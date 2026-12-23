import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import { isUtf8 } from 'node:buffer';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_NAME_CHARS,
  attachmentType,
  extensionOf,
  fail,
  ok,
  type AttachmentErrorCode,
  type AttachmentKind,
  type AttachmentResult,
} from './limits';
import { hasVideoSignature } from './video';

/**
 * Validate a user-picked file before it is uploaded as an attachment
 * (design: `research/attach-quote-design.md` §2.3 / §2.7).
 *
 * Flow: absolute path → lstat (reject symlink, must be a regular file) →
 * realpath + lstat again → name check (extension whitelist, name length) →
 * read at most MAX_ATTACHMENT_BYTES + 1 through an opened handle (fstat on the
 * handle, so a file swapped after lstat is still measured on what we actually
 * read) → `validateBytes` (magic / UTF-8 checks → sha256).
 *
 * `validateBytes(name, bytes)` is the single source of the byte-level checks;
 * `validateAttachment(path)` (kept for callers that only need the metadata)
 * and `inspectAttachment(path)` in `./inspect.ts` both go through it, so the
 * file is read once and the bytes that were checked are the bytes that are
 * hashed and extracted.
 *
 * Error codes (same union as the top of `./limits.ts`); errors never carry
 * the path, the file name or any file content:
 *  - INVALID_PATH        not a non-empty absolute path, or contains NUL
 *  - NOT_FOUND           path does not exist
 *  - NOT_FILE            directory / device / other non-regular file
 *  - SYMLINK             the picked path, or its realpath, is a symbolic link
 *  - NAME_TOO_LONG       base name longer than MAX_NAME_CHARS (200) characters
 *  - UNSUPPORTED_TYPE    no extension, or extension not in the whitelist
 *                        (executables, zip/rar/7z, svg, audio, no-ext all land
 *                        here — S426: PDF is whitelisted and checked for `%PDF-`)
 *  - TOO_LARGE           larger than MAX_ATTACHMENT_BYTES (20 MiB), detected by
 *                        reading at most MAX_ATTACHMENT_BYTES + 1 bytes
 *  - CONTENT_MISMATCH    magic bytes wrong for the extension: image header
 *                        mismatch, Office file not starting with PK\x03\x04,
 *                        or a text file that is not valid UTF-8 / contains NUL
 *                        / starts with MZ, ELF, %PDF- or a zip signature
 *  - UNREADABLE          any other fs error
 *
 * `readRegularFile` is exported so `./extract.ts` and `./inspect.ts` share
 * the same safe open-and-read path.
 */

export type { AttachmentKind, AttachmentErrorCode, AttachmentResult };

export interface ValidatedAttachment {
  /** Base name of the picked path (never a full path). */
  name: string;
  /** Lower-case extension without the dot. */
  ext: string;
  /** Exact byte length that was hashed. */
  size: number;
  kind: AttachmentKind;
  /** Lower-case hex sha256 of the file bytes. */
  sha256: string;
}

/** `ValidatedAttachment` plus the display mime of the extension. */
export interface AttachmentMeta extends ValidatedAttachment {
  mime: string;
}

export type ValidateResult = AttachmentResult<ValidatedAttachment>;

/** Normalise a caller-supplied path, or `null` when it is not a usable absolute path. */
export function normalizeInputPath(input: unknown): string | null {
  if (typeof input !== 'string' || input.length === 0) return null;
  if (input.includes('\0')) return null;
  if (!isAbsolute(input)) return null;
  return resolve(input);
}

/** Map an fs error to one of our codes without leaking any path. */
export function fsErrorCode(error: unknown): AttachmentErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'NOT_FOUND';
  if (code === 'ELOOP') return 'SYMLINK';
  if (code === 'EISDIR') return 'NOT_FILE';
  return 'UNREADABLE';
}

const ZIP_LOCAL_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
/** `%PDF-` (S426: PDF attachments must actually look like a PDF). */
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function startsWith(bytes: Buffer, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[i] !== signature[i]) return false;
  }
  return true;
}

/** True when `bytes` starts with the zip local-file header `PK\x03\x04`. */
export function hasZipSignature(bytes: Buffer): boolean {
  return startsWith(bytes, ZIP_LOCAL_SIGNATURE);
}

function imageSignature(ext: string, bytes: Buffer): boolean {
  switch (ext) {
    case 'png':
      return startsWith(bytes, PNG_SIGNATURE);
    case 'jpg':
    case 'jpeg':
      return startsWith(bytes, JPEG_SIGNATURE);
    case 'gif': {
      const head = bytes.toString('latin1', 0, 6);
      return head === 'GIF87a' || head === 'GIF89a';
    }
    case 'webp':
      return (
        bytes.length >= 12 &&
        bytes.toString('latin1', 0, 4) === 'RIFF' &&
        bytes.toString('latin1', 8, 12) === 'WEBP'
      );
    case 'bmp':
      return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d;
    default:
      return false;
  }
}

/**
 * A text attachment must be valid UTF-8 without any NUL byte, and must not
 * actually be an executable / PDF / archive that was renamed to `.txt`
 * (design §2.3: block PE `MZ`, ELF, `%PDF-` and zip magic on renamed files).
 */
export function textLooksRight(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  if (startsWith(bytes, [0x4d, 0x5a])) return false; // "MZ" (PE)
  if (startsWith(bytes, [0x7f, 0x45, 0x4c, 0x46])) return false; // ELF
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return false; // "%PDF-"
  if (startsWith(bytes, ZIP_LOCAL_SIGNATURE)) return false;
  return isUtf8(bytes);
}

function contentMatches(ext: string, kind: AttachmentKind, bytes: Buffer): boolean {
  if (kind === 'text') return textLooksRight(bytes);
  if (kind === 'office') return hasZipSignature(bytes);
  if (kind === 'video') return hasVideoSignature(ext, bytes);
  if (kind === 'pdf') return startsWith(bytes, PDF_SIGNATURE);
  return imageSignature(ext, bytes);
}

/**
 * Name-level checks shared by every entry point: extension whitelist first,
 * then the 200-character display-name limit. Returns the error code or `null`.
 */
export function checkAttachmentName(name: string): AttachmentErrorCode | null {
  if (!attachmentType(name)) return 'UNSUPPORTED_TYPE';
  if (Array.from(name).length > MAX_NAME_CHARS) return 'NAME_TOO_LONG';
  return null;
}

/**
 * Byte-level checks (the single source of truth): extension whitelist, name
 * length, size limit, magic / UTF-8 content check and sha256. Used by
 * `validateAttachment`, `inspectAttachment` and any caller that already holds
 * the bytes; never touches the file system.
 */
export function validateBytes(name: string, bytes: Buffer): AttachmentResult<AttachmentMeta> {
  const nameError = checkAttachmentName(name);
  if (nameError) return fail(nameError);
  const type = attachmentType(name);
  if (!type) return fail('UNSUPPORTED_TYPE');
  if (bytes.length > MAX_ATTACHMENT_BYTES) return fail('TOO_LARGE');
  const ext = extensionOf(name);
  if (!contentMatches(ext, type.kind, bytes)) return fail('CONTENT_MISMATCH');
  return ok({
    name,
    ext,
    size: bytes.length,
    kind: type.kind,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    mime: type.mime,
  });
}

/**
 * Read a regular file through an opened handle, reading at most `maxBytes + 1`
 * bytes so an oversized file is detected without loading it all.
 * Rejects symlinks, directories and files larger than `maxBytes`.
 */
export async function readRegularFile(file: string, maxBytes: number): Promise<AttachmentResult<Buffer>> {
  let handle: FileHandle | null = null;
  try {
    const before = await lstat(file);
    if (before.isSymbolicLink()) return fail('SYMLINK');
    if (!before.isFile()) return fail('NOT_FILE');
    if (before.size > maxBytes) return fail('TOO_LARGE');

    handle = await open(file, 'r');
    const after = await handle.stat();
    if (!after.isFile()) return fail('NOT_FILE');
    if (after.size > maxBytes) return fail('TOO_LARGE');

    const chunkSize = Math.max(1, Math.min(64 * 1024, maxBytes + 1));
    const chunk = Buffer.allocUnsafe(chunkSize);
    const parts: Buffer[] = [];
    let total = 0;
    for (;;) {
      // Never read past maxBytes + 1 bytes: that single extra byte is enough
      // to prove the file outgrew the limit after the fstat above.
      const want = Math.min(chunk.length, maxBytes + 1 - total);
      if (want <= 0) return fail('TOO_LARGE');
      const { bytesRead } = await handle.read(chunk, 0, want, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return fail('TOO_LARGE');
      parts.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return ok(Buffer.concat(parts, total));
  } catch (error) {
    return fail(fsErrorCode(error));
  } finally {
    if (handle) await handle.close().catch((): undefined => undefined);
  }
}

export async function validateAttachment(filePath: string): Promise<ValidateResult> {
  const input = normalizeInputPath(filePath);
  if (!input) return fail('INVALID_PATH');

  // Reject a symlink at the picked path itself first (lstat does not follow it).
  let real: string;
  try {
    const picked = await lstat(input);
    if (picked.isSymbolicLink()) return fail('SYMLINK');
    if (!picked.isFile()) return fail('NOT_FILE');
    real = await realpath(input);
    const target = await lstat(real);
    if (target.isSymbolicLink()) return fail('SYMLINK');
    if (!target.isFile()) return fail('NOT_FILE');
  } catch (error) {
    return fail(fsErrorCode(error));
  }

  const name = basename(input);
  const nameError = checkAttachmentName(name);
  if (nameError) return fail(nameError);

  const read = await readRegularFile(real, MAX_ATTACHMENT_BYTES);
  if (!read.ok) return read;

  const meta = validateBytes(name, read.data);
  if (!meta.ok) return meta;
  // Keep the original S58 shape (no mime) for this metadata-only entry point.
  const { name: checkedName, ext, size, kind, sha256 } = meta.data;
  return ok({ name: checkedName, ext, size, kind, sha256 } satisfies ValidatedAttachment);
}
