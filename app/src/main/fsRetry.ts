/**
 * Retry helper for "write a temp file, then rename it into place" on Windows.
 *
 * Renaming over an existing destination (meta.json, a restored project file,
 * a knowledge cache file) can fail briefly with EPERM, EBUSY or EACCES while
 * antivirus, a search indexer or another handle is still holding the target
 * open. Those three codes are retried with a growing delay; every other error
 * (ENOENT, EXDEV, ...) is thrown immediately without a retry.
 */

export interface RenameFs {
  rename(from: string, to: string): Promise<void>;
}

/** Errno codes that are considered transient on Windows. */
export const RENAME_RETRY_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Total attempts including the first one. */
export const MAX_RENAME_ATTEMPTS = 10;

/** The n-th retry waits n * baseDelayMs; 10 attempts wait 10+20+...+90 = 450 ms. */
export const RENAME_RETRY_BASE_DELAY_MS = 10;

export interface RenameRetryOptions {
  /** Total attempts including the first one (default {@link MAX_RENAME_ATTEMPTS}). */
  maxAttempts?: number;
  /** Delay unit in ms (default {@link RENAME_RETRY_BASE_DELAY_MS}). */
  baseDelayMs?: number;
  /** Injectable for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

export function errnoCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function isRetryableRenameError(err: unknown): boolean {
  const code = errnoCode(err);
  return code !== undefined && RENAME_RETRY_CODES.has(code);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function renameWithRetry(
  fs: RenameFs,
  from: string,
  to: string,
  options: RenameRetryOptions = {}
): Promise<void> {
  const maxAttempts = options.maxAttempts ?? MAX_RENAME_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? RENAME_RETRY_BASE_DELAY_MS;
  const sleep = options.sleep ?? delay;
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryableRenameError(err)) throw err;
      await sleep(baseDelayMs * attempt);
    }
  }
}
