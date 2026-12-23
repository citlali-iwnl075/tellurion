import { createHash } from 'node:crypto';

/** One de-duplicated billable usage record parsed from a local CLI log. */
export interface ParsedUsageRecord {
  /** 16 hex chars of sha256(dedupe key); the raw id is never kept. */
  hash: string;
  /** Local calendar day YYYY-MM-DD. */
  day: string;
  model: string;
  /** Prompt-side total (includes cacheRead and cacheWrite; mirrors UsageRow.input). */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ParserOptions {
  /** Maps an epoch-ms timestamp to a local YYYY-MM-DD day. */
  dayOf: (tsMs: number) => string;
  /** Used only when a log record carries no id of its own (Codex). */
  fallbackSessionId?: string;
}

export interface ClaudeParserOptions extends ParserOptions {
  /**
   * S151b resume: hashes already counted from the cached prefix of this file.
   * The scanner passes them when it continues reading a file from a byte offset.
   */
  seen?: Iterable<string>;
}

export function shortHash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function normalizeModel(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  const trimmed = value.trim();
  if (!trimmed) return 'unknown';
  return trimmed.length > 80 ? trimmed.slice(0, 80) : trimmed;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Claude Code transcripts (`~/.claude/projects/<project>/<session>.jsonl` and
 * `<project>/<session>/subagents/agent-*.jsonl`).
 *
 * Only `type: "assistant"` lines with a `message.usage` object carry token
 * numbers. The same assistant message (same `message.id`, and the same
 * `requestId`) is written to more than one line (and can be copied into
 * subagent transcripts), always with identical usage, so records are
 * de-duplicated by `message.id` (falling back to `requestId` / `uuid`).
 *
 * `message.usage.input_tokens` excludes the cache fields, so the normalized
 * `input` is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.
 */
export function createClaudeParser(options: ClaudeParserOptions): (line: string) => ParsedUsageRecord | null {
  const seen = new Set<string>(options.seen ?? []);
  return (line: string): ParsedUsageRecord | null => {
    // Cheap prefilter: non-assistant lines (the vast majority in big files) never get JSON.parse'd.
    if (!line || line.indexOf('"assistant"') < 0) return null;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isObject(obj) || obj.type !== 'assistant') return null;
    const message = obj.message;
    if (!isObject(message)) return null;
    const usage = message.usage;
    if (!isObject(usage)) return null;

    const tsMs = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    if (!Number.isFinite(tsMs)) return null;

    const messageId = typeof message.id === 'string' && message.id ? message.id : '';
    const requestId = typeof obj.requestId === 'string' && obj.requestId ? obj.requestId : '';
    const uuid = typeof obj.uuid === 'string' && obj.uuid ? obj.uuid : '';
    const dedupeId = messageId || requestId || uuid;
    if (!dedupeId) return null;

    const hash = shortHash(dedupeId);
    if (seen.has(hash)) return null;
    seen.add(hash);

    const rawInput = tokenCount(usage.input_tokens);
    const output = tokenCount(usage.output_tokens);
    const cacheRead = tokenCount(usage.cache_read_input_tokens);
    const cacheWrite = tokenCount(usage.cache_creation_input_tokens);
    if (rawInput + output + cacheRead + cacheWrite === 0) return null;

    return {
      hash,
      day: options.dayOf(tsMs),
      model: normalizeModel(message.model),
      input: rawInput + cacheRead + cacheWrite,
      output,
      cacheRead,
      cacheWrite,
    };
  };
}
