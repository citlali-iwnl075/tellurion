import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { dialog as electronDialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { checkImageContent } from './image';
import { checkVideoContent } from './video';
import { inspectAttachment, type AttachmentExcerpt, type InspectResult } from './inspect';
import { checkOfficePreview, normalizeOfficeExt } from './officePreview';
import { checkHtmlPreview, fileNameExt, isPreviewExt, normalizePreviewExt } from './preview';
import {
  ATTACHMENT_TYPES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_NAME_CHARS,
  attachmentType,
  checkBatch,
  type AttachmentErrorCode,
  type AttachmentKind,
} from './limits';
import { checkAttachmentName, type AttachmentMeta } from './validate';

/**
 * IPC surface for attachments (design: `research/attach-quote-design.md` §2 /
 * S60). Main process only; this file is NOT wired into `preload` or
 * `main/index.ts` yet — the lead will do that once 一号's protocol / preload
 * changes are in.
 *
 * Channels (renderer sees only `{ token, name, ext, size, kind }`):
 *  - `attachment:pick`      (0 args)  main opens the multi-select file dialog
 *                                     with the `limits.ts` whitelist; at most
 *                                     MAX_ATTACHMENTS_PER_MESSAGE files.
 *  - `attachment:addPath`   (1 arg)   drag & drop / paste; the path is handled
 *                                     only in the main process and must be an
 *                                     absolute path, otherwise INVALID.
 *  - `attachment:addBytes`  (1 arg)   S348: Ctrl+V pasted clipboard image with no
 *                                     path on disk; `{ name, bytes }`, images
 *                                     only, same 20 MiB limit. Bytes are spilled
 *                                     to a throwaway temp file so `inspectAttachment`
 *                                     checks them like any other attachment, and
 *                                     the temp file is deleted again.
 *  - `attachment:discard`   (1 arg)   drop one pending token.
 *  - `attachment:keep`      (1 arg)   S482: restart the 30 min of files waiting in the draft box.
 *  - `attachment:image`     (1 arg)   read the raw content of an attachment by
 *                                     id (GET /v1/attachments/{id}/content) and
 *                                     hand back `{ mime, bytes }` only when the
 *                                     bytes really are a png / jpeg / gif / webp
 *                                     / bmp signature and ≤ 20 MiB; never text.
 *  - `attachment:video`     (1 arg)   S250: same read path as `attachment:image`
 *                                     (GET /v1/attachments/{id}/content by id)
 *                                     and same 20 MiB limit; hands back
 *                                     `{ mime, bytes }` only when the bytes are
 *                                     a WebM / MP4 / MOV / M4V container
 *                                     signature; everything else is NOT_VIDEO.
 *  - `attachment:preview`   (1 arg)   `{ id, ext }`; hands back `{ html }` only
 *                                     for html / htm attachments whose bytes
 *                                     are valid UTF-8, contain no NUL and are
 *                                     ≤ 20 MiB (see `preview.ts`); everything
 *                                     else is NOT_PREVIEW.
 *  - `attachment:previewOffice` (1 arg) `{ id, ext }`; same request shape as
 *                                     preview; hands back `{ ext, sections }`
 *                                     (docx / xlsx / pptx plain text) through
 *                                     `knowledge/extract.ts` with its limits;
 *                                     anything else is NOT_PREVIEW.
 * `peek(tokens)` / `take(tokens)` on the returned controller are main-process
 * helpers (no IPC channel): svc:send peeks before uploading and takes after the
 * service accepted the message, so a failed send keeps the tokens for retry.
 *
 * Every picked / added file is read once through `inspectAttachment` (one
 * read, same bytes checked + hashed + extracted). Successful ones go into the
 * pending stash: `Map<token, { meta, bytes, excerpt, expiresAt }>`; the
 * renderer never receives bytes, the file path or the extracted text — only
 * an `AttachmentRef`.
 *
 * Limits:
 *  - each batch (a pick, or addPath's single file, or take()) is checked with
 *    `checkBatch` (≤ 5 files, each ≤ 20 MiB, total ≤ 50 MiB per message);
 *  - pending stash: at most MAX_PENDING_TOKENS (20) tokens and
 *    MAX_PENDING_BYTES (100 MiB) in total, otherwise PENDING_FULL (nothing is
 *    added for that call);
 *  - an entry is dropped after PENDING_TTL_MS (30 min) without use: every
 *    operation prunes expired entries against the injected clock, and a
 *    (unref'd) timer also prunes them on its own;
 *  - `dispose()` / the main window's `closed` event / `destroyAttachmentIpc()`
 *    clear everything.
 *
 * Codes: every code from `limits.ts` (`AttachmentErrorCode`: UNSUPPORTED_TYPE,
 * TOO_LARGE, CONTENT_MISMATCH, SYMLINK, NOT_FOUND, NOT_FILE, UNREADABLE,
 * NAME_TOO_LONG, TOO_MANY_ATTACHMENTS, TOTAL_LARGE, ...) plus
 *  - FORBIDDEN       not the main window
 *  - INVALID         wrong argument count / type / not an absolute path /
 *                    malformed token
 *  - CANCELLED       dialog cancelled or nothing selected
 *  - DIALOG_FAILED   the open dialog threw
 *  - PENDING_FULL    pending stash would exceed 20 tokens or 100 MiB
 *  - UNKNOWN_TOKEN   token is not in the pending stash (never added, discarded,
 *                    taken or expired)
 *  - DISPOSED        the controller was destroyed
 *  - NOT_IMAGE       attachment:image content is not a recognised image signature
 *  - NOT_VIDEO       attachment:video content is not a recognised WebM / MP4 /
 *                    MOV / M4V container signature
 *  - UNAVAILABLE     attachment:image / attachment:video content could not be read
 *                    (service offline, no loader, unexpected response)
 *  - NOT_PREVIEW     attachment:preview request is not html / htm, the content has
 *                    a NUL byte, is not UTF-8, exceeds 20 MiB or could not be read;
 *                    or attachment:previewOffice request is not docx / xlsx / pptx,
 *                    the container is corrupt / too large / a zip bomb, or the
 *                    content could not be read
 * Errors never carry a path, a file name or any file content.
 */

export const ATTACHMENT_CHANNELS = {
  pick: 'attachment:pick',
  addPath: 'attachment:addPath',
  addBytes: 'attachment:addBytes',
  discard: 'attachment:discard',
  keep: 'attachment:keep',
  image: 'attachment:image',
  video: 'attachment:video',
  preview: 'attachment:preview',
  previewOffice: 'attachment:previewOffice',
} as const;

export const MAX_PENDING_TOKENS = 20;
export const MAX_PENDING_BYTES = 100 * 1024 * 1024;
export const PENDING_TTL_MS = 30 * 60 * 1000;
export const MAX_TOKEN_LENGTH = 128;
export const MAX_PATH_LENGTH = 4096;

export type AttachmentIpcCode =
  | AttachmentErrorCode
  | 'FORBIDDEN'
  | 'INVALID'
  | 'CANCELLED'
  | 'DIALOG_FAILED'
  | 'PENDING_FULL'
  | 'UNKNOWN_TOKEN'
  | 'DISPOSED'
  | 'NOT_IMAGE'
  | 'NOT_VIDEO'
  | 'NOT_PREVIEW'
  | 'UNAVAILABLE';

export type AttachmentIpcResult<T> = { ok: true; data: T } | { ok: false; code: AttachmentIpcCode };

/** What the renderer learns about a pending attachment: no bytes, path or text. */
export interface AttachmentRef {
  token: string;
  name: string;
  ext: string;
  size: number;
  kind: AttachmentKind;
}

/** Internal main-process record handed out by `take()`. */
export interface PendingAttachment {
  token: string;
  meta: AttachmentMeta;
  bytes: Buffer;
  excerpt: AttachmentExcerpt;
}

export interface AttachmentDialogOptions {
  properties: ['openFile', 'multiSelections'];
  filters: Array<{ name: string; extensions: string[] }>;
}

export interface AttachmentDialog {
  showOpenDialog(
    win: BrowserWindow | null,
    options: AttachmentDialogOptions
  ): Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface AttachmentIpcRegistrar {
  handle(channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void;
}

export interface AttachmentIpcOptions {
  /** File picker seam for attachment:pick (default electron dialog). */
  dialog?: AttachmentDialog;
  /** Injectable clock (ms); defaults to Date.now. */
  clock?: { now(): number };
  /** Token generator; defaults to 18 random bytes base64url. */
  randomToken?: () => string;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  ipcMain?: AttachmentIpcRegistrar;
  /**
   * Raw content loader for `attachment:image`: normally
   * `serviceClient()?.attachmentContent(id)` (GET /v1/attachments/{id}/content).
   * Errors with message NOT_FOUND / TOO_LARGE keep that code; anything else → UNAVAILABLE.
   */
  loadContent?: (id: string) => Promise<Uint8Array>;
  /**
   * Attachment metadata loader for `attachment:preview` (S137 hardening): normally
   * `serviceClient()?.attachmentMeta(id)` (GET /v1/attachments/{id}). The service
   * name decides the real extension; a renderer ext that disagrees → NOT_PREVIEW.
   */
  loadMeta?: (id: string) => Promise<{ id?: unknown; name?: unknown; mime?: unknown; bytes?: unknown }>;
  /**
   * File inspection seam (default `inspectAttachment`). Tests inject fake
   * sizes so the checkBatch / pending-byte limits can be exercised without
   * creating big temp files or allocating big buffers.
   */
  inspect?: (filePath: string) => Promise<InspectResult>;
  /**
   * S348: temp-file seam for `attachment:addBytes` (pasted clipboard images have
   * no path on disk). Writes the bytes to a throwaway temp file named `name` and
   * returns its path plus a cleanup that removes that temp file/dir.
   */
  tempFile?: (name: string, bytes: Uint8Array) => Promise<{ path: string; cleanup: () => Promise<void> }>;
  /**
   * S348: where `attachment:addBytes` spills pasted clipboard bytes. Production
   * passes a folder under the app's own userData (never the system C: temp dir);
   * the default `join(tmpdir(), 'tellurion-paste-')` is only a fallback.
   */
  tempRoot?: string;
}

export interface AttachmentIpcController {
  /**
   * Main-process only (no IPC channel): read the pending attachments for the
   * given tokens, in the given order, WITHOUT removing them from the stash.
   * Same validation and all-or-nothing semantics as `take()` (including
   * `checkBatch`); a failed send keeps the tokens so the renderer can retry.
   */
  peek(tokens: readonly string[]): AttachmentIpcResult<PendingAttachment[]>;
  /**
   * Main-process only (no IPC channel): take the pending attachments for the
   * given tokens, in the given order, and remove them from the stash.
   * All-or-nothing: if any token is unknown / expired, or the batch breaks
   * `checkBatch`, nothing is removed.
   */
  take(tokens: readonly string[]): AttachmentIpcResult<PendingAttachment[]>;
  /** Pending count and bytes after pruning expired entries (tests / debugging). */
  stats(): { count: number; bytes: number };
  /** Clear the stash, cancel the expiry timer and reject further calls with DISPOSED. */
  dispose(): void;
}

interface PendingEntry {
  token: string;
  meta: AttachmentMeta;
  bytes: Buffer;
  excerpt: AttachmentExcerpt;
  expiresAt: number;
}

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const WHITELIST_EXTENSIONS: string[] = Object.keys(ATTACHMENT_TYPES);

function fail<T>(code: AttachmentIpcCode): AttachmentIpcResult<T> {
  return { ok: false, code };
}

function isValidToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TOKEN_LENGTH && TOKEN_PATTERN.test(value);
}

/** attachment:preview takes one object `{ id, ext }`; ext must match the service-side name (S144b). */
function isPreviewRequest(value: unknown): value is { id: string; ext: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as { id?: unknown; ext?: unknown };
  return isValidToken(request.id) && typeof request.ext === 'string';
}

/** An addPath argument must be a non-empty absolute path without NUL. */
function isValidPathArgument(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_PATH_LENGTH &&
    !value.includes('\0') &&
    isAbsolute(value)
  );
}

/** `attachment:addBytes` takes one object `{ name, bytes }`; name must be a safe basename. */
function isAddBytesRequest(value: unknown): value is { name: string; bytes: Uint8Array } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const request = value as { name?: unknown; bytes?: unknown };
  if (typeof request.name !== 'string') return false;
  const name = request.name;
  if (name.length === 0 || name === '.' || name === '..') return false;
  if (Array.from(name).length > MAX_NAME_CHARS) return false;
  // Never let a renderer-supplied name escape the throwaway temp directory.
  if (/[\\/\u0000-\u001f\u007f]/.test(name)) return false;
  return request.bytes instanceof Uint8Array;
}

async function writeTempAttachment(
  tempRoot: string,
  name: string,
  bytes: Uint8Array
): Promise<{ path: string; cleanup: () => Promise<void> }> {
  await mkdir(tempRoot, { recursive: true });
  const dir = await mkdtemp(join(tempRoot, 'paste-'));
  const cleanup = async (): Promise<void> => {
    await rm(dir, { recursive: true, force: true });
  };
  try {
    const filePath = join(dir, name);
    await writeFile(filePath, bytes);
    return { path: filePath, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

const defaultDialog: AttachmentDialog = {
  showOpenDialog: (win, options) =>
    win ? electronDialog.showOpenDialog(win, options) : electronDialog.showOpenDialog(options),
};

let activeController: AttachmentIpcController | null = null;

export function registerAttachmentIpc(
  getMainWindow: () => BrowserWindow | null,
  options: AttachmentIpcOptions = {}
): AttachmentIpcController {
  const senderIs = options.senderIs ?? guardSenderIs;
  const registrar: AttachmentIpcRegistrar = options.ipcMain ?? (ipcMain as unknown as AttachmentIpcRegistrar);
  const dialog = options.dialog ?? defaultDialog;
  const clock = options.clock ?? { now: () => Date.now() };
  const randomToken = options.randomToken ?? (() => randomBytes(18).toString('base64url'));
  const loadContent = options.loadContent;
  const loadMeta = options.loadMeta;
  const inspect = options.inspect ?? inspectAttachment;
  const tempRoot = options.tempRoot ?? join(tmpdir(), 'tellurion-paste-');
  const tempFile = options.tempFile ?? ((name: string, bytes: Uint8Array) => writeTempAttachment(tempRoot, name, bytes));

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const pending = new Map<string, PendingEntry>();
  let pendingBytes = 0;

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleTimer(): void {
    clearTimer();
    if (disposed || pending.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of pending.values()) {
      if (entry.expiresAt < earliest) earliest = entry.expiresAt;
    }
    const scheduledAt = clock.now();
    const delay = Math.max(0, earliest - scheduledAt);
    const handle = setTimeout(() => {
      timer = null;
      pruneExpired();
      // With the real clock time has moved on, so re-arm for the next
      // deadline. With a frozen injected clock there is nothing to wait for;
      // the next operation prunes lazily instead of spinning on a 0 ms timer.
      if (clock.now() > scheduledAt) scheduleTimer();
    }, delay);
    (handle as { unref?: () => void }).unref?.();
    timer = handle;
  }

  function removeEntry(token: string): boolean {
    const entry = pending.get(token);
    if (!entry) return false;
    pending.delete(token);
    pendingBytes -= entry.bytes.length;
    return true;
  }

  function pruneExpired(): void {
    if (pending.size === 0) return;
    const now = clock.now();
    for (const [token, entry] of [...pending]) {
      if (entry.expiresAt <= now) removeEntry(token);
    }
  }

  function newToken(): string {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const candidate = randomToken();
      if (typeof candidate === 'string' && TOKEN_PATTERN.test(candidate) && !pending.has(candidate)) {
        return candidate;
      }
    }
    let fallback = '';
    do {
      fallback = randomBytes(18).toString('base64url');
    } while (pending.has(fallback));
    return fallback;
  }

  function toRef(entry: PendingEntry): AttachmentRef {
    return { token: entry.token, name: entry.meta.name, ext: entry.meta.ext, size: entry.meta.size, kind: entry.meta.kind };
  }

  /**
   * Stash a validated batch atomically: pending capacity is checked first, so
   * a PENDING_FULL leaves the stash untouched.
   */
  function stashAll(
    items: ReadonlyArray<{ meta: AttachmentMeta; bytes: Buffer; excerpt: AttachmentExcerpt }>
  ): AttachmentIpcResult<AttachmentRef[]> {
    pruneExpired();
    if (pending.size + items.length > MAX_PENDING_TOKENS) return fail('PENDING_FULL');
    let added = 0;
    for (const item of items) added += item.bytes.length;
    if (pendingBytes + added > MAX_PENDING_BYTES) return fail('PENDING_FULL');
    const refs: AttachmentRef[] = [];
    const expiresAt = clock.now() + PENDING_TTL_MS;
    for (const item of items) {
      const token = newToken();
      const entry: PendingEntry = { token, meta: item.meta, bytes: item.bytes, excerpt: item.excerpt, expiresAt };
      pending.set(token, entry);
      pendingBytes += item.bytes.length;
      refs.push(toRef(entry));
    }
    scheduleTimer();
    return { ok: true, data: refs };
  }

  registrar.handle(ATTACHMENT_CHANNELS.pick, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    pruneExpired();

    let picked: { canceled: boolean; filePaths: string[] };
    try {
      picked = await dialog.showOpenDialog(getMainWindow(), {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Attachments', extensions: WHITELIST_EXTENSIONS }],
      });
    } catch {
      return fail('DIALOG_FAILED');
    }
    if (disposed) return fail('DISPOSED');
    if (!picked || picked.canceled) return fail('CANCELLED');
    const paths = Array.isArray(picked.filePaths)
      ? picked.filePaths.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : [];
    if (paths.length === 0) return fail('CANCELLED');
    if (paths.length > MAX_ATTACHMENTS_PER_MESSAGE) return fail('TOO_MANY_ATTACHMENTS');

    // Inspect every selected file first; any bad file fails the whole batch
    // and nothing from this pick enters the stash.
    const inspected: Array<{ meta: AttachmentMeta; bytes: Buffer; excerpt: AttachmentExcerpt }> = [];
    for (const filePath of paths) {
      const result = await inspect(filePath);
      if (!result.ok) return fail(result.code);
      inspected.push(result.data);
    }
    if (disposed) return fail('DISPOSED');

    const batch = checkBatch(inspected.map((item) => ({ bytes: item.meta.size })));
    if (!batch.ok) return fail(batch.code);

    const stashed = stashAll(inspected);
    if (!stashed.ok) return stashed;
    return { ok: true as const, data: stashed.data };
  });

  registrar.handle(ATTACHMENT_CHANNELS.addPath, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const filePath = args[0];
    if (!isValidPathArgument(filePath)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    pruneExpired();

    const result = await inspect(filePath);
    if (!result.ok) return fail(result.code);
    if (disposed) return fail('DISPOSED');

    const batch = checkBatch([{ bytes: result.data.meta.size }]);
    if (!batch.ok) return fail(batch.code);

    const stashed = stashAll([result.data]);
    if (!stashed.ok) return stashed;
    const ref = stashed.data[0];
    if (!ref) return fail('INVALID');
    return { ok: true as const, data: ref };
  });

  // S348: Ctrl+V pasted clipboard images have no path on disk. The preload sends the
  // bytes; spill them to a throwaway temp file so the same inspectAttachment checks
  // (signature, size, excerpt) apply, then always delete the temp file again.
  registrar.handle(ATTACHMENT_CHANNELS.addBytes, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const request = args[0];
    if (!isAddBytesRequest(request)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    pruneExpired();

    const nameError = checkAttachmentName(request.name);
    if (nameError) return fail(nameError);
    const type = attachmentType(request.name);
    if (!type || type.kind !== 'image') return fail('UNSUPPORTED_TYPE');
    const bytes = request.bytes;
    if (bytes.byteLength === 0) return fail('INVALID');
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) return fail('TOO_LARGE');

    let written: { path: string; cleanup: () => Promise<void> };
    try {
      written = await tempFile(request.name, bytes);
    } catch {
      return fail('UNREADABLE');
    }
    let result: InspectResult;
    try {
      result = await inspect(written.path);
    } catch {
      await written.cleanup().catch(() => undefined);
      return fail('UNREADABLE');
    }
    // The temp file only exists for the duration of the inspection above.
    await written.cleanup().catch(() => undefined);
    if (disposed) return fail('DISPOSED');
    if (!result.ok) return fail(result.code);
    if (result.data.meta.kind !== 'image') return fail('UNSUPPORTED_TYPE');

    const batch = checkBatch([{ bytes: result.data.meta.size }]);
    if (!batch.ok) return fail(batch.code);

    const stashed = stashAll([result.data]);
    if (!stashed.ok) return stashed;
    const ref = stashed.data[0];
    if (!ref) return fail('INVALID');
    return { ok: true as const, data: ref };
  });

  registrar.handle(ATTACHMENT_CHANNELS.keep, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    const tokens = args[0];
    if (args.length !== 1 || !Array.isArray(tokens) || tokens.length > MAX_PENDING_TOKENS || !tokens.every(isValidToken)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    pruneExpired();
    let kept = true;
    for (const token of tokens) {
      const entry = pending.get(token);
      if (entry) entry.expiresAt = clock.now() + PENDING_TTL_MS;
      else kept = false;
    }
    scheduleTimer();
    return { ok: true as const, data: { kept } };
  });

  registrar.handle(ATTACHMENT_CHANNELS.discard, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1 || !isValidToken(args[0])) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    pruneExpired();
    const discarded = removeEntry(args[0]);
    scheduleTimer();
    return { ok: true as const, data: { discarded } };
  });

  // Thumbnail source: metadata from messages is not trusted, so read the bytes fresh from the
  // service and only return them after the signature (and size) check passes in the main process.
  registrar.handle(ATTACHMENT_CHANNELS.image, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const id = args[0];
    if (!isValidToken(id)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    if (!loadContent) return fail('UNAVAILABLE');
    let raw: unknown;
    try {
      raw = await loadContent(id);
    } catch (error) {
      const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined;
      if (message === 'NOT_FOUND' || message === 'TOO_LARGE') return fail(message);
      return fail('UNAVAILABLE');
    }
    if (disposed) return fail('DISPOSED');
    if (!(raw instanceof Uint8Array)) return fail('UNAVAILABLE');
    const checked = checkImageContent(raw);
    if (!checked.ok) return fail(checked.code);
    return { ok: true as const, data: checked.data };
  });

  // S250: video preview reads through the exact same `loadContent(id)` path as images
  // (GET /v1/attachments/{id}/content by id — never a file path); bytes are only handed
  // back when they are one of the four containers and ≤ 20 MiB (same limit as the service).
  registrar.handle(ATTACHMENT_CHANNELS.video, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const id = args[0];
    if (!isValidToken(id)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    if (!loadContent) return fail('UNAVAILABLE');
    let raw: unknown;
    try {
      raw = await loadContent(id);
    } catch (error) {
      const message = error && typeof error === 'object' ? (error as { message?: unknown }).message : undefined;
      if (message === 'NOT_FOUND' || message === 'TOO_LARGE') return fail(message);
      return fail('UNAVAILABLE');
    }
    if (disposed) return fail('DISPOSED');
    if (!(raw instanceof Uint8Array)) return fail('UNAVAILABLE');
    const checked = checkVideoContent(raw);
    if (!checked.ok) return fail(checked.code);
    return { ok: true as const, data: checked.data };
  });

  // HTML preview (S137): only html/htm, valid UTF-8, no NUL byte, ≤ 20 MiB.
  // The renderer puts the returned text into a sandboxed iframe; any other
  // failure (not found, too large, no loader) collapses to NOT_PREVIEW.
  // The extension is server-authoritative (S137 hardening): the service-side
  // attachment name decides the real ext; a renderer ext that disagrees (or a
  // server name that is not html/htm) is rejected BEFORE any content is read.
  registrar.handle(ATTACHMENT_CHANNELS.preview, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const request = args[0];
    if (!isPreviewRequest(request)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    const asked = normalizePreviewExt(request.ext);
    if (asked === null) return fail('NOT_PREVIEW');
    if (!loadContent || !loadMeta) return fail('NOT_PREVIEW');
    let meta: unknown;
    try {
      meta = await loadMeta(request.id);
    } catch {
      return fail('NOT_PREVIEW');
    }
    if (disposed) return fail('DISPOSED');
    const serverName =
      meta !== null && typeof meta === 'object' && typeof (meta as { name?: unknown }).name === 'string'
        ? (meta as { name: string }).name
        : '';
    const serverExt = fileNameExt(serverName);
    if (!isPreviewExt(serverExt)) return fail('NOT_PREVIEW');
    if (asked !== serverExt) return fail('NOT_PREVIEW');
    let raw: unknown;
    try {
      raw = await loadContent(request.id);
    } catch {
      return fail('NOT_PREVIEW');
    }
    if (disposed) return fail('DISPOSED');
    const checked = checkHtmlPreview(serverExt, raw);
    if (!checked.ok) return fail('NOT_PREVIEW');
    return { ok: true as const, data: checked.data };
  });

  // Office preview (S155 / S155b, #110): docx / pptx plain text and xlsx sheet
  // rows through knowledge/extract.ts (same size / zip-entry limits). Like the
  // HTML preview the extension is server-authoritative and every failure
  // collapses to NOT_PREVIEW.
  registrar.handle(ATTACHMENT_CHANNELS.previewOffice, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    const request = args[0];
    if (!isPreviewRequest(request)) return fail('INVALID');
    if (disposed) return fail('DISPOSED');
    const asked = normalizeOfficeExt(request.ext);
    if (asked === null) return fail('NOT_PREVIEW');
    if (!loadContent || !loadMeta) return fail('NOT_PREVIEW');
    let meta: unknown;
    try {
      meta = await loadMeta(request.id);
    } catch {
      return fail('NOT_PREVIEW');
    }
    if (disposed) return fail('DISPOSED');
    const serverName =
      meta !== null && typeof meta === 'object' && typeof (meta as { name?: unknown }).name === 'string'
        ? (meta as { name: string }).name
        : '';
    const serverExt = fileNameExt(serverName);
    if (normalizeOfficeExt(serverExt) === null) return fail('NOT_PREVIEW');
    if (asked !== serverExt) return fail('NOT_PREVIEW');
    let raw: unknown;
    try {
      raw = await loadContent(request.id);
    } catch {
      return fail('NOT_PREVIEW');
    }
    if (disposed) return fail('DISPOSED');
    const checked = checkOfficePreview(serverExt, raw);
    if (!checked.ok) return fail('NOT_PREVIEW');
    return { ok: true as const, data: checked.data };
  });

  function collect(tokens: readonly string[], remove: boolean): AttachmentIpcResult<PendingAttachment[]> {
    if (disposed) return fail('DISPOSED');
    if (!Array.isArray(tokens)) return fail('INVALID');
    if (tokens.length === 0) return { ok: true, data: [] };
    if (tokens.length > MAX_ATTACHMENTS_PER_MESSAGE) return fail('TOO_MANY_ATTACHMENTS');
    const seen = new Set<string>();
    for (const token of tokens) {
      if (!isValidToken(token) || seen.has(token)) return fail('INVALID');
      seen.add(token);
    }
    pruneExpired();
    const pickedEntries: PendingEntry[] = [];
    for (const token of tokens) {
      const entry = pending.get(token);
      if (!entry) return fail('UNKNOWN_TOKEN');
      pickedEntries.push(entry);
    }
    const batch = checkBatch(pickedEntries.map((entry) => ({ bytes: entry.meta.size })));
    if (!batch.ok) return fail(batch.code);
    if (remove) {
      for (const entry of pickedEntries) removeEntry(entry.token);
      scheduleTimer();
    }
    return {
      ok: true,
      data: pickedEntries.map((entry) => ({
        token: entry.token,
        meta: entry.meta,
        bytes: entry.bytes,
        excerpt: entry.excerpt,
      })),
    };
  }

  function peek(tokens: readonly string[]): AttachmentIpcResult<PendingAttachment[]> {
    return collect(tokens, false);
  }

  function take(tokens: readonly string[]): AttachmentIpcResult<PendingAttachment[]> {
    return collect(tokens, true);
  }

  function stats(): { count: number; bytes: number } {
    pruneExpired();
    scheduleTimer();
    return { count: pending.size, bytes: pendingBytes };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearTimer();
    pending.clear();
    pendingBytes = 0;
  }

  const controller: AttachmentIpcController = { peek, take, stats, dispose };
  activeController = controller;

  // Clear the stash when the main window closes (destroyAttachmentIpc covers
  // the app-quit path once the lead wires it in index.ts).
  const win = getMainWindow();
  if (win && typeof (win as { once?: unknown }).once === 'function') {
    try {
      (win as unknown as { once(event: string, listener: () => void): void }).once('closed', () => dispose());
    } catch {
      /* a fake window without working `once` must not break registration */
    }
  }

  return controller;
}

/** Called when the main window closes / the app quits (mirrors `destroySttIpc`). */
export function destroyAttachmentIpc(): void {
  activeController?.dispose();
  activeController = null;
}

/** The currently registered controller, for main-process callers (the send upload path). */
export function getAttachmentController(): AttachmentIpcController | null {
  return activeController;
}
