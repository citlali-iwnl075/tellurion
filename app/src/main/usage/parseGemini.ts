import path from 'node:path';
import { normalizeModel, shortHash, tokenCount, type ParsedUsageRecord, type ParserOptions } from './parseClaude';

export interface GeminiParserOptions extends ParserOptions {
  /**
   * Conversation folder name (a uuid) of the transcript file. It is hashed
   * before it touches a record hash, so the raw id never reaches the cache.
   */
  conversationId?: string;
  /** S151b resume: hashes already counted from the cached prefix of this file. */
  seen?: Iterable<string>;
}

/** `.../brain/<conversation-uuid>/.system_generated/logs/transcript.jsonl` -> `<conversation-uuid>`. */
export function geminiConversationId(transcriptPath: string): string {
  const resolved = path.resolve(transcriptPath);
  const dir = path.dirname(path.dirname(path.dirname(resolved)));
  const base = path.basename(dir);
  if (!base || base === '.' || base === path.sep) return '';
  return base;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Antigravity / agy CLI transcripts (`~/.gemini/antigravity/brain/<uuid>/.system_generated/logs/transcript.jsonl`
 * and `~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript.jsonl`).
 *
 * Token-bearing lines look like:
 *   {"step_index":12,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE",
 *    "created_at":"2026-12-10T16:07:41Z","model":"gemini-3-pro",
 *    "input_tokens":1234,"output_tokens":56,"cache_read_tokens":7890,...}
 * A few context-compaction `CHECKPOINT` lines carry tokens too (no `model`).
 * Conversation text lives in the same file under other keys — only the
 * numeric fields above (plus created_at / model / type / step_index for
 * grouping and de-duplication) are read.
 *
 * Numbers only: input maps to input_tokens + cache_read_tokens (the shared
 * "input includes cache" convention); cacheWrite is 0 (Antigravity has none).
 * Dedupe: hash of conversation id hash + type + step_index + created_at +
 * the three token counts, so a line repeated in the transcript (or a resumed
 * pass re-reading the same prefix) is never counted twice.
 */
export function createGeminiParser(options: GeminiParserOptions): (line: string) => ParsedUsageRecord | null {
  const seen = new Set<string>(options.seen ?? []);
  const convPart = shortHash(options.conversationId || '');

  return (line: string): ParsedUsageRecord | null => {
    if (!line) return null;
    if (line.indexOf('input_tokens') < 0 && line.indexOf('output_tokens') < 0 && line.indexOf('cache_read_tokens') < 0) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isObject(parsed)) return null;
    if (
      parsed.input_tokens === undefined &&
      parsed.output_tokens === undefined &&
      parsed.cache_read_tokens === undefined
    ) {
      return null;
    }
    const ts = typeof parsed.created_at === 'string' ? Date.parse(parsed.created_at) : NaN;
    if (!Number.isFinite(ts)) return null;

    const inputTokens = tokenCount(parsed.input_tokens);
    const output = tokenCount(parsed.output_tokens);
    const cacheRead = tokenCount(parsed.cache_read_tokens);
    if (inputTokens + output + cacheRead === 0) return null;

    const type = typeof parsed.type === 'string' ? parsed.type : '';
    const step =
      typeof parsed.step_index === 'number' || typeof parsed.step_index === 'string' ? String(parsed.step_index) : '';
    const hash = shortHash(`${convPart}|gm|${type}|${step}|${ts}|${inputTokens}|${output}|${cacheRead}`);
    if (seen.has(hash)) return null;
    seen.add(hash);

    const model = normalizeModel(typeof parsed.model === 'string' ? parsed.model : '');
    return {
      hash,
      day: options.dayOf(ts),
      model,
      input: inputTokens + cacheRead,
      output,
      cacheRead,
      cacheWrite: 0,
    };
  };
}
