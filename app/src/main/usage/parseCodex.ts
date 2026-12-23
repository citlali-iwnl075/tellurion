import { normalizeModel, shortHash, tokenCount, type ParsedUsageRecord, type ParserOptions } from './parseClaude';

export interface UsageNumbers {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * S151b: persistent Codex parse state kept per file in the cache so a huge
 * rollout file can be read in several passes (byte offset resume).
 * Never holds raw session ids, turn ids or paths: ids are stored as 16-hex
 * hashes, everything else is numbers / model names.
 */
export interface CodexUsageState {
  /** shortHash(session id), used as the hash prefix instead of the raw id. */
  sessionPart: string;
  /** shortHash(turn id) -> model name taken from that turn's turn_context. */
  turnModels: Record<string, string>;
  latestModel: string;
  /** Epoch ms of the last timestamp seen (fallback for lines without one), or null. */
  lastTs: number | null;
  /** Counter for records without turn / response / ordinal id. */
  seq: number;
  /** Previous cumulative total_token_usage snapshot (legacy logs), or null. */
  prevTotal: UsageNumbers | null;
  /** True once the file produced a token_usage_record (mirrored token_count lines are then ignored). */
  hasPrimary: boolean;
}

export interface CodexParserOptions extends ParserOptions {
  /**
   * S151b resume: parser state + records already counted from the cached
   * prefix of this same file. The next `finish()` returns prefix + new lines.
   */
  resume?: { state?: CodexUsageState; records?: ParsedUsageRecord[] };
}

export interface CodexParser {
  /** Feed one raw JSONL line; never throws on bad lines. */
  feedLine(line: string): void;
  /** Call once at end of the chunk / file; returns the de-duplicated records (cached prefix + new). */
  finish(): ParsedUsageRecord[];
  /** Snapshot of the parser state to persist in the incremental cache. */
  state(): CodexUsageState;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAnyNumber(value: Record<string, unknown>): boolean {
  for (const key of ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_input_tokens']) {
    if (typeof value[key] === 'number' && Number.isFinite(value[key])) return true;
  }
  return false;
}

/** Reads a Codex token-usage object (usage / last_token_usage / total_token_usage). */
function readUsage(value: unknown): UsageNumbers | null {
  if (!isObject(value) || !hasAnyNumber(value)) return null;
  const input = tokenCount(value.input_tokens);
  const output = tokenCount(value.output_tokens);
  const cacheRead = tokenCount(value.cached_input_tokens);
  const cacheWrite = tokenCount(value.cache_write_input_tokens);
  if (input + output + cacheRead + cacheWrite === 0) return null;
  return { input, output, cacheRead, cacheWrite };
}

const HEX16 = /^[0-9a-f]{16}$/;

function nonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function parseUsageNumbers(value: unknown): UsageNumbers | null {
  if (!isObject(value)) return null;
  const input = nonNegInt(value.input);
  const output = nonNegInt(value.output);
  const cacheRead = nonNegInt(value.cacheRead);
  const cacheWrite = nonNegInt(value.cacheWrite);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  return { input, output, cacheRead, cacheWrite };
}

/** Validates a cached CodexUsageState; returns null when the shape is not trustworthy (caller restarts the file). */
export function parseCodexState(value: unknown): CodexUsageState | null {
  if (!isObject(value)) return null;
  if (typeof value.sessionPart !== 'string' || !HEX16.test(value.sessionPart)) return null;
  if (!isObject(value.turnModels)) return null;
  const turnModels: Record<string, string> = {};
  for (const [key, model] of Object.entries(value.turnModels)) {
    if (!HEX16.test(key) || typeof model !== 'string' || model.length > 80) return null;
    turnModels[key] = model;
  }
  const latestModel = typeof value.latestModel === 'string' && value.latestModel.length <= 80 ? value.latestModel : '';
  let lastTs: number | null = null;
  if (value.lastTs !== null && value.lastTs !== undefined) {
    const n = nonNegInt(value.lastTs);
    if (n === null) return null;
    lastTs = n;
  }
  const seq = nonNegInt(value.seq);
  if (seq === null) return null;
  let prevTotal: UsageNumbers | null = null;
  if (value.prevTotal !== null && value.prevTotal !== undefined) {
    prevTotal = parseUsageNumbers(value.prevTotal);
    if (!prevTotal) return null;
  }
  if (typeof value.hasPrimary !== 'boolean') return null;
  return { sessionPart: value.sessionPart, turnModels, latestModel, lastTs, seq, prevTotal, hasPrimary: value.hasPrimary };
}

/**
 * Codex rollout files (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 *
 * Two generations of token records exist:
 *  - Newer logs: `type: "token_usage_record"` with `payload.usage` (per-response
 *    delta), `payload.turn_token_usage` (cumulative for the turn) and
 *    `payload.thread_token_usage` (cumulative for the session), plus
 *    `turn_id` / `response_id` / `model`. The same record is also mirrored as
 *    an `event_msg` `token_count` carrying `info.total_token_usage` (cumulative)
 *    and `info.last_token_usage` (same delta as `payload.usage`).
 *  - Older logs: only `event_msg` + `token_count`.
 *
 * We take DELTAS only: `token_usage_record.payload.usage` when the file has
 * any `token_usage_record` lines (and ignore the mirrored `token_count`
 * events for that file so nothing is counted twice), otherwise
 * `info.last_token_usage` from `token_count`. Cumulative values
 * (`total_token_usage` / `turn_token_usage` / `thread_token_usage`) are never
 * summed; if a legacy log only has `total_token_usage`, we add only the
 * positive difference against the previous snapshot.
 *
 * Dedupe key: session hash + turn id + response id (falling back to ordinal or
 * sequence when an id is missing) hashed to 16 hex chars; the scanner also
 * de-dupes hashes globally across files, so a repeated/forked session log
 * cannot double count.
 *
 * S151b: the parser can be resumed from a cached prefix (state + records) so
 * a big file read across several scan passes gives exactly the same records
 * as one uninterrupted read. The raw session / turn ids are never stored in
 * the state, only their hashes.
 */
export function createCodexParser(options: CodexParserOptions): CodexParser {
  const resumed = options.resume?.state ? parseCodexState(options.resume.state) : null;
  let sessionPart = resumed ? resumed.sessionPart : shortHash(options.fallbackSessionId || '');
  const turnModels = new Map<string, string>(resumed ? Object.entries(resumed.turnModels) : []);
  let latestModel = resumed ? resumed.latestModel : '';
  let lastTs = resumed && resumed.lastTs !== null ? resumed.lastTs : NaN;
  let seq = resumed ? resumed.seq : 0;
  let prevTotal: UsageNumbers | null = resumed && resumed.prevTotal ? { ...resumed.prevTotal } : null;
  let hasPrimary = resumed ? resumed.hasPrimary : false;

  const records: ParsedUsageRecord[] = [];
  const seen = new Set<string>();
  if (resumed) {
    for (const r of options.resume?.records ?? []) {
      if (seen.has(r.hash)) continue;
      seen.add(r.hash);
      records.push({
        hash: r.hash,
        day: r.day,
        model: r.model,
        input: r.input,
        output: r.output,
        cacheRead: r.cacheRead,
        cacheWrite: r.cacheWrite,
      });
    }
  }

  const push = (hash: string, day: string, model: string, u: UsageNumbers): void => {
    if (seen.has(hash)) return;
    seen.add(hash);
    records.push({ hash, day, model, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite });
  };

  const pushPrimary = (hash: string, day: string, model: string, u: UsageNumbers): void => {
    if (!hasPrimary) {
      // First token_usage_record in this file: it supersedes any legacy
      // token_count deltas parsed from earlier lines (or a resumed prefix).
      hasPrimary = true;
      records.length = 0;
      seen.clear();
    }
    push(hash, day, model, u);
  };

  const timestampOf = (obj: Record<string, unknown>): number => {
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    if (Number.isFinite(ts)) lastTs = ts;
    return Number.isFinite(ts) ? ts : lastTs;
  };

  const turnKey = (turnId: string): string => (turnId ? shortHash(turnId) : '');

  const modelForTurn = (turnId: string): string => {
    const mapped = turnId ? turnModels.get(turnKey(turnId)) : undefined;
    return normalizeModel(mapped || latestModel || '');
  };

  const feedTokenCount = (obj: Record<string, unknown>, tsMs: number): void => {
    // If the file already produced token_usage_record lines, its mirrored
    // token_count events are ignored (they are the same usage).
    if (hasPrimary) return;
    const payload = obj.payload;
    if (!isObject(payload)) return;
    const info = payload.info;
    if (!isObject(info)) return;

    const total = readUsage(info.total_token_usage);
    const last = readUsage(info.last_token_usage);
    let delta: UsageNumbers | null = null;
    if (last) {
      delta = last;
    } else if (total) {
      const prev = prevTotal;
      delta = {
        input: Math.max(0, total.input - (prev?.input ?? 0)),
        output: Math.max(0, total.output - (prev?.output ?? 0)),
        cacheRead: Math.max(0, total.cacheRead - (prev?.cacheRead ?? 0)),
        cacheWrite: Math.max(0, total.cacheWrite - (prev?.cacheWrite ?? 0)),
      };
      if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite === 0) delta = null;
    }
    if (total) {
      prevTotal = prevTotal
        ? {
            input: Math.max(prevTotal.input, total.input),
            output: Math.max(prevTotal.output, total.output),
            cacheRead: Math.max(prevTotal.cacheRead, total.cacheRead),
            cacheWrite: Math.max(prevTotal.cacheWrite, total.cacheWrite),
          }
        : total;
    }
    if (!delta) return;

    const ordinal = typeof obj.ordinal === 'number' || typeof obj.ordinal === 'string' ? String(obj.ordinal) : '';
    const turnId = '';
    const idPart = ordinal ? `t:${turnId}|o:${ordinal}` : `t:${turnId}|ts:${tsMs}|tot:${total ? total.input : delta.input}`;
    const hash = shortHash(`${sessionPart}|tc|${idPart}`);
    push(hash, options.dayOf(tsMs), modelForTurn(''), delta);
  };

  return {
    feedLine(line: string): void {
      if (!line) return;
      const hasMeta = line.indexOf('"session_meta"') >= 0;
      const hasTurn = line.indexOf('"turn_context"') >= 0;
      const hasRecord = line.indexOf('"token_usage_record"') >= 0;
      const hasCount = line.indexOf('"token_count"') >= 0;
      if (!hasMeta && !hasTurn && !hasRecord && !hasCount) return;

      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (!isObject(obj)) return;
      const type = obj.type;

      if (type === 'session_meta') {
        const payload = obj.payload;
        if (isObject(payload)) {
          const id = typeof payload.id === 'string' && payload.id ? payload.id : typeof payload.session_id === 'string' ? payload.session_id : '';
          if (id) sessionPart = shortHash(id);
        }
        timestampOf(obj);
        return;
      }
      if (type === 'turn_context') {
        const payload = obj.payload;
        if (isObject(payload)) {
          const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : '';
          const model = typeof payload.model === 'string' ? payload.model.trim() : '';
          if (model) {
            latestModel = model;
            if (turnId) turnModels.set(turnKey(turnId), model);
          }
        }
        timestampOf(obj);
        return;
      }
      if (type === 'token_usage_record') {
        const payload = obj.payload;
        if (!isObject(payload)) return;
        const tsMs = timestampOf(obj);
        if (!Number.isFinite(tsMs)) return;
        const usage = readUsage(payload.usage);
        if (!usage) return;
        const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : '';
        const responseId = typeof payload.response_id === 'string' ? payload.response_id : '';
        const ordinal = typeof obj.ordinal === 'number' || typeof obj.ordinal === 'string' ? String(obj.ordinal) : '';
        let idPart: string;
        if (turnId && responseId) idPart = `t:${turnId}|r:${responseId}`;
        else if (responseId) idPart = `r:${responseId}`;
        else if (ordinal) idPart = `t:${turnId}|o:${ordinal}`;
        else idPart = `t:${turnId}|n:${++seq}`;
        const hash = shortHash(`${sessionPart}|rec|${idPart}`);
        const model = normalizeModel(
          typeof payload.model === 'string' && payload.model.trim() ? payload.model : modelForTurn(turnId),
        );
        pushPrimary(hash, options.dayOf(tsMs), model, usage);
        return;
      }
      if (type === 'event_msg' && obj.payload && isObject(obj.payload) && obj.payload.type === 'token_count') {
        const tsMs = timestampOf(obj);
        if (!Number.isFinite(tsMs)) return;
        feedTokenCount(obj, tsMs);
      }
    },

    finish(): ParsedUsageRecord[] {
      return records;
    },

    state(): CodexUsageState {
      const turnModelObj: Record<string, string> = {};
      for (const [key, model] of turnModels) turnModelObj[key] = model;
      return {
        sessionPart,
        turnModels: turnModelObj,
        latestModel,
        lastTs: Number.isFinite(lastTs) ? Math.floor(lastTs) : null,
        seq,
        prevTotal: prevTotal ? { ...prevTotal } : null,
        hasPrimary,
      };
    },
  };
}
