import { normalizeModel, shortHash, tokenCount, type ParsedUsageRecord } from './parseClaude';

/** A ledger row also carries its own request count (the ledger stores `calls`). */
export interface DeepSeekLedgerRecord extends ParsedUsageRecord {
  requests: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * DeepSeek CLI (`dsh`) local usage ledger:
 * `<home>/.dsh/dsh-usage/usage-ledger.json` (read-only — the .dsh folder is
 * the user's own data area; Tellurion never writes anything there).
 *
 * Shape (version 1):
 *   { "version": 1,
 *     "days": { "YYYY-MM-DD": { "<provider>": { "<model>": {
 *       "inputTokens": n, "outputTokens": n, "cacheReadTokens": n,
 *       "cacheWriteTokens": n, "reasoningTokens": n, "calls": n, "cost": n } } } } }
 *
 * Only the numeric fields are read (never `cost` text or anything else).
 * One record per (day, provider, model): input = inputTokens + cacheReadTokens
 * + cacheWriteTokens (shared "input includes cache" convention), output =
 * outputTokens (reasoning tokens are already part of the completion side and
 * are not added again), requests = calls. Only DeepSeek providers/models are
 * taken from the ledger (the ledger can hold other dsh providers too).
 *
 * Returns null when the text is not a readable ledger (the caller then treats
 * the file as unreadable/skipped).
 */
export function parseDeepSeekLedger(text: string): DeepSeekLedgerRecord[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const days = parsed.days;
  if (!isObject(days)) return null;

  const out: DeepSeekLedgerRecord[] = [];
  for (const [day, providers] of Object.entries(days)) {
    if (!DAY_RE.test(day) || !isObject(providers)) continue;
    for (const [provider, models] of Object.entries(providers)) {
      if (!isObject(models)) continue;
      for (const [rawModel, entry] of Object.entries(models)) {
        if (!isObject(entry)) continue;
        const model = normalizeModel(rawModel);
        if (!/deepseek/i.test(provider) && !/deepseek/i.test(model)) continue;

        const inputTokens = tokenCount(entry.inputTokens);
        const output = tokenCount(entry.outputTokens);
        const cacheRead = tokenCount(entry.cacheReadTokens);
        const cacheWrite = tokenCount(entry.cacheWriteTokens);
        const callsRaw =
          typeof entry.calls === 'number' && Number.isFinite(entry.calls) && entry.calls > 0 ? Math.floor(entry.calls) : 0;
        const input = inputTokens + cacheRead + cacheWrite;
        if (input + output === 0 && callsRaw === 0) continue;
        const requests = Math.max(1, callsRaw);
        const hash = shortHash(`ds|${provider}|${day}|${model}|${input}|${output}|${cacheRead}|${cacheWrite}|${requests}`);
        out.push({ hash, day, model, input, output, cacheRead, cacheWrite, requests });
      }
    }
  }
  return out;
}
