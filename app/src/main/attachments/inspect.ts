import { lstat, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  MAX_ATTACHMENT_BYTES,
  fail,
  type AttachmentResult,
} from './limits';
import { extractBuffer, type ExtractAttachmentOptions } from './extract';
import {
  checkAttachmentName,
  fsErrorCode,
  normalizeInputPath,
  readRegularFile,
  validateBytes,
  type AttachmentMeta,
} from './validate';

/**
 * One-read attachment inspection (S59; design `research/attach-quote-design.md`
 * A2 / §2.7). This is the entry point the main-process wiring should use.
 *
 * `inspectAttachment(path, options)`:
 *  1. absolute-path check → lstat (reject symlink / non-regular file) →
 *     realpath + lstat again → name check (extension whitelist, name length),
 *     so an unsupported or too-long name never causes a big file to be read;
 *  2. read the file ONCE through `readRegularFile` (lstat + fstat on the
 *     opened handle, at most MAX_ATTACHMENT_BYTES + 1 bytes are ever read);
 *  3. run the byte-level checks + sha256 on those bytes (`validateBytes`);
 *  4. extract the text excerpt / image size from the very same bytes
 *     (`extractBuffer`, which hands them to `knowledge/extract.ts` in memory).
 *
 * Because every step works on the returned `bytes` buffer, a file swapped or
 * deleted after the read cannot change what was checked, hashed or extracted
 * (and the uploaded bytes will be this exact buffer, not a third read).
 *
 * Result shape:
 *   { ok: true, data: {
 *       meta: { name, ext, size, kind, sha256, mime },
 *       bytes: Buffer,                      // the exact bytes that were hashed
 *       excerpt: { text, truncated, chars, width?, height? },
 *     } }
 *   | { ok: false, code }                   // codes as listed in ./limits.ts
 * Errors never carry the path, the file name or any file content.
 */

export interface AttachmentExcerpt {
  /** Extracted text, cut to the excerpt limit; `null` for images. */
  text: string | null;
  /** True when the full extracted text was longer than the excerpt limit. */
  truncated: boolean;
  /** Characters (code points) in the full extracted text before truncation; 0 for images. */
  chars: number;
  /** Image pixel width, only when the header could be parsed. */
  width?: number;
  /** Image pixel height, only when the header could be parsed. */
  height?: number;
}

export interface InspectedAttachment {
  meta: AttachmentMeta;
  bytes: Buffer;
  excerpt: AttachmentExcerpt;
}

export type InspectResult = AttachmentResult<InspectedAttachment>;

export async function inspectAttachment(
  filePath: string,
  options: ExtractAttachmentOptions = {}
): Promise<InspectResult> {
  const input = normalizeInputPath(filePath);
  if (!input) return fail('INVALID_PATH');
  const maxFileBytes = options.maxFileBytes ?? MAX_ATTACHMENT_BYTES;

  // Same lstat / realpath gate as validateAttachment.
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

  // The one and only read.
  const read = await readRegularFile(real, maxFileBytes);
  if (!read.ok) return read;
  const bytes = read.data;

  const meta = validateBytes(name, bytes);
  if (!meta.ok) return meta;

  const excerpt = await extractBuffer(name, bytes, { ...options, maxFileBytes });
  if (!excerpt.ok) return excerpt;

  const { kind, text, truncated, chars, width, height } = excerpt.data;
  // `kind` already lives in meta; the excerpt keeps text / truncation / size.
  if (kind !== meta.data.kind) return fail('CONTENT_MISMATCH');
  return {
    ok: true,
    data: {
      meta: meta.data,
      bytes,
      excerpt: {
        text,
        truncated,
        chars,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      },
    },
  };
}
