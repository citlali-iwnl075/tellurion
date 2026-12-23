// S257 (review-0220-pack 中 7): the main process only returns fixed error codes.
//
// Raw error text (`error.message`) can carry local paths, request URLs, OS messages or even
// credentials copied into an exception. It stays inside the main process: IPC results, service
// status payloads, smoke reports and console output only ever see the fixed values below.
// Diagnostic output is projected field by field (see `diagnosticStatus`) instead of dumping a
// live object.

/** Shape of every fixed code: uppercase ASCII, digits and `_`, 2..48 chars, starts with a letter. */
const FIXED_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;

/** Offline reasons that are allowed to leave the main process. */
const STATUS_REASONS = new Set(['missing', 'start_failed', 'forbidden', 'unknown']);

const NETWORK_CAUSES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
]);

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

function nameOf(value: unknown): string {
  if (value && typeof value === 'object') {
    const name = (value as { name?: unknown }).name;
    if (typeof name === 'string') return name;
  }
  return '';
}

function isNetworkFailure(value: unknown, message: string): boolean {
  if (message === 'fetch failed') return true;
  if (!value || typeof value !== 'object') return false;
  const cause = (value as { cause?: unknown }).cause;
  if (!cause || typeof cause !== 'object') return false;
  const code = (cause as { code?: unknown }).code;
  return typeof code === 'string' && (NETWORK_CAUSES.has(code) || code.startsWith('UND_ERR_'));
}

/**
 * Maps an arbitrary thrown value to a fixed error code.
 *
 * - A message that is already a fixed code (`NOT_FOUND`, `REVISION_CONFLICT`, `UPLOAD_FAILED`, …)
 *   is kept: those are the service's and the local client's own codes.
 * - Transport failures become `TIMEOUT` / `NETWORK` (same fixed codes as `partnerApi.ts`), and the
 *   local client's `HTTP <status>` fallback becomes `HTTP_<status>`.
 * - Everything else collapses to `ERROR`; the raw message is never returned.
 */
export function fixedErrorCode(value: unknown): string {
  const message = textOf(value).trim();
  if (FIXED_CODE.test(message)) return message;
  const http = /^HTTP (\d{3})$/.exec(message);
  if (http) return `HTTP_${http[1]}`;
  const name = nameOf(value);
  if (name === 'TimeoutError' || name === 'AbortError' || /timeout|timed out/i.test(message)) return 'TIMEOUT';
  if (isNetworkFailure(value, message)) return 'NETWORK';
  return 'ERROR';
}

/**
 * Keeps `status` only when it is a plain number in `0..599`. `0` is the local client's sentinel
 * for transport/upload failures (`protocol/local.mjs`); anything else (strings, NaN, out of range)
 * is dropped.
 */
export function fixedErrorStatus(value: unknown): number | undefined {
  const status = value && typeof value === 'object' ? (value as { status?: unknown }).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 599 ? status : undefined;
}

function fixedStatusReason(value: unknown): string {
  return typeof value === 'string' && STATUS_REASONS.has(value) ? value : 'unknown';
}

/**
 * Diagnostic projection of the service status: only the known `state`/`reason` fields leave the
 * main process, and `reason` must be one of the fixed values. No raw text can pass through.
 */
export function diagnosticStatus(status: unknown): { state: 'starting' | 'ready' } | { state: 'offline'; reason: string } {
  const raw = status && typeof status === 'object' ? (status as { state?: unknown; reason?: unknown }) : {};
  if (raw.state === 'ready') return { state: 'ready' };
  if (raw.state === 'offline') return { state: 'offline', reason: fixedStatusReason(raw.reason) };
  return { state: 'starting' };
}
