/**
 * S151 — local CLI usage (Claude Code / Codex logs).
 *
 * Numbers only: no chat text, no file paths, no session ids ever leave the
 * main-process scanner. `rows` is aggregated by day / partner / model.
 */

export type LocalUsagePartner = 'claude' | 'codex' | 'gemini' | 'deepseek';

export interface LocalUsageRow {
  partner: LocalUsagePartner;
  /** Local calendar day, YYYY-MM-DD (same convention as the service UsageRow `day`). */
  day: string;
  /** Model name as written in the CLI log; 'unknown' when the log has none. */
  model: string;
  /** Project name from the optional `imported-projects.json`; absent when the log is not listed there. */
  project?: string;
  /**
   * Total input tokens, INCLUDING cacheRead and cacheWrite (same convention as
   * the service UsageRow `input`). Uncached input = max(0, input - cacheRead - cacheWrite).
   */
  input: number;
  output: number;
  /** Claude cache_read_input_tokens / Codex cached_input_tokens / Gemini cache_read_tokens / DeepSeek cacheReadTokens. */
  cacheRead: number;
  /** Claude cache_creation_input_tokens / Codex cache_write_input_tokens (0 when absent). */
  cacheWrite: number;
  /**
   * De-duplicated billable requests: unique Claude assistant messages
   * (message id / requestId), unique Codex responses (session+turn+response),
   * unique Gemini transcript steps, or the DeepSeek ledger `calls` count.
   */
  requests: number;
}

export interface LocalUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
}

export interface LocalUsageSkipped {
  /** Legacy field, always 0 since S151b: long files are resumed across passes instead of skipped. */
  tooLarge: number;
  /** Files that could not be read or parsed at the stream level. */
  unreadable: number;
  /** Files left for a later pass: the per-pass time budget ran out, or a file hit the per-pass byte cap. */
  pending: number;
}

export interface LocalUsageData {
  /** True while a background pass is running or files are still pending. */
  scanning: boolean;
  /** True when the numbers are not complete (scanning, or any file skipped). */
  partial: boolean;
  /** Epoch ms of the last finished scan pass; null before the first pass. */
  updatedAt: number | null;
  /** Sorted by day DESC, then partner ASC, then model ASC. */
  rows: LocalUsageRow[];
  totals: LocalUsageTotals;
  skipped: LocalUsageSkipped;
}

export type LocalUsageErrorCode = 'FORBIDDEN' | 'INVALID' | 'DISPOSED' | 'SCAN_FAILED';

export type LocalUsageResult =
  | { ok: true; data: LocalUsageData }
  | { ok: false; code: LocalUsageErrorCode };
