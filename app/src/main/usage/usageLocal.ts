import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { renameWithRetry } from '../fsRetry';
import type {
  LocalUsageData,
  LocalUsagePartner,
  LocalUsageResult,
  LocalUsageRow,
  LocalUsageSkipped,
  LocalUsageTotals,
} from '../../shared/usageLocal/types';
import { createClaudeParser, type ParsedUsageRecord } from './parseClaude';
import { createCodexParser, parseCodexState, type CodexUsageState } from './parseCodex';
import { createGeminiParser, geminiConversationId } from './parseGemini';
import { parseDeepSeekLedger } from './parseDeepSeek';

/**
 * S151 — local CLI token usage reader (Claude Code + Codex).
 *
 * Reads ONLY the local CLI transcripts:
 *   - `$CLAUDE_CONFIG_DIR/projects/**\/*.jsonl` (default `~/.claude/projects`)
 *   - `$CODEX_HOME/sessions/**\/*.jsonl` (default `~/.codex/sessions`)
 *
 * Only numbers are extracted: local day, model name and input/output/cache
 * token counts. Chat text, project folder names, session ids and file paths
 * are never stored in the cache or returned over IPC (cache keys are hashes,
 * dedupe ids are hashed to 16 hex chars).
 *
 * Tellurion's own provider runs pass `--no-session-persistence` (Claude) and
 * `--ephemeral` (Codex) in `protocol/providers.mjs` `providerArgs`, so they do
 * not create transcript files here; verified empirically on a real profile
 * (no transcript had a cwd under `tellurion-app` / the team workspace).
 *
 * Cache: `<userData>/usage/local.json`, one entry per file keyed by
 * sha256(path). S151b: entries are incremental — `offset` is the number of
 * bytes consumed up to a line boundary, `done` is false while the file still
 * has unread bytes, and Codex files additionally keep their parser state
 * (`state`: session/turn cumulative baseline, model map, primary flag; only
 * numbers, model names and 16-hex hashes, never raw ids). A file is read
 * from `offset` on the next pass; it restarts from 0 when truncated
 * (size shrank) or its mtime went backwards.
 *
 * `maxFileBytes` only bounds how many bytes one file may advance per pass
 * (long files continue on the next pass); it no longer refuses any file.
 *
 * S165 — a log that disappears from disk is retired in place: its entry keeps
 * its per-day records with `gone: true` (parser state is dropped) so deleting
 * a log no longer shrinks the totals. If a file appears again at that path it
 * is read as a fresh log and the old tally steps aside under `<key>#kept:<hash>`
 * until a live file's records cover it (same log restored or moved: counted
 * once). If a folder cannot be listed, nothing under that partner is retired in
 * that pass. A cache file that cannot be parsed is copied to
 * `local.json.broken-<time>` (newest 3 kept) before it is overwritten; if that
 * backup cannot be written the cache is left untouched and retried next pass.
 */

/**
 * Tuple stored in the cache: [hash16, day, model, input, output, cacheRead,
 * cacheWrite, requests?]. The optional 8th element is the request count for
 * sources that report it directly (DeepSeek ledger `calls`); when absent the
 * record counts as one request.
 */
export type CachedRecord = [
  hash: string,
  day: string,
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  requests?: number,
];

export interface CacheFileEntry {
  partner: LocalUsagePartner;
  /** File mtime / size observed when this pass started reading the file. */
  mtimeMs: number;
  size: number;
  /** Bytes consumed so far, always at a line boundary (after a '\n'). */
  offset: number;
  /** True once the stream reached EOF (a trailing line without '\n' is left for the next change). */
  done: boolean;
  records: CachedRecord[];
  /** Codex parser state for resuming from `offset` (Codex entries only). */
  state?: CodexUsageState;
  /** The log file is gone; only its per-day numbers are kept (parser state is dropped). */
  gone?: true;
}

export interface CacheFile {
  version: 2;
  updatedAt: number | null;
  skipped: { tooLarge: number; unreadable: number };
  files: Record<string, CacheFileEntry>;
}

export interface LocalUsageLimits {
  /**
   * Maximum bytes one file may advance per scan pass (at least one full line
   * is always consumed when available). Long files continue from their byte
   * offset on the next pass; no file is skipped because of its size.
   */
  maxFileBytes: number;
  /** Wall-clock budget for one scan pass (a pass yields at a line boundary; pending files resume next pass). */
  maxTotalMs: number;
  /**
   * Minimum time between two background passes. snapshot() starts the next
   * background pass — whether the previous one completed or stopped early with
   * pending work — only once at least `refreshMs` elapsed since the previous
   * one ended. A multi-GB first scan therefore reads at most `maxTotalMs` per
   * `maxTotalMs + refreshMs` instead of running back-to-back while still
   * reusing fresh results between passes. Explicit scan() calls are not
   * throttled.
   */
  refreshMs: number;
}

export const USAGE_LOCAL_LIMITS: LocalUsageLimits = {
  maxFileBytes: 512 * 1024 * 1024,
  maxTotalMs: 8_000,
  refreshMs: 5_000,
};

/** The clock is checked every N lines while streaming a file (fast, bounded hiccups). */
export const BUDGET_CHECK_LINES = 64;

export const CACHE_VERSION = 2;

/** DeepSeek ledger JSON is read whole; anything past this sanity cap is treated as unreadable. */
export const MAX_LEDGER_BYTES = 64 * 1024 * 1024;
export const CACHE_DIR_NAME = 'usage';
export const CACHE_FILE_NAME = 'local.json';
/** Optional, placed by hand and only read: `{ version: 1, files: { "<cache key>": "<project name>" } }`. */
export const PROJECT_NAMES_FILE = 'imported-projects.json';
const MAX_PROJECT_NAMES_BYTES = 4 * 1024 * 1024;
const IMPORTED_DEEPSEEK = /^imported-deepseek(-[\w-]+)?\.json$/i;
/** Suffix of a kept tally: a deleted log's numbers set aside when a new file takes over its path. */
export const KEPT_MARK = '#kept:';
/** Suffix of a broken cache backup, followed by the clock value (`local.json.broken-<time>`). */
export const BROKEN_MARK = '.broken-';
/** How many broken cache backups are kept; older ones are deleted. */
export const MAX_BROKEN_BACKUPS = 3;

export interface LocalUsageOptions {
  userDataPath: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  clock?: () => number;
  /** Injectable for tests; defaults to the machine's local calendar day. */
  dayOf?: (tsMs: number) => string;
  limits?: Partial<LocalUsageLimits>;
  logger?: (err: unknown) => void;
}

export interface LocalUsageService {
  /** Never waits for a long scan: returns the current numbers and kicks a background pass. */
  snapshot(): Promise<LocalUsageResult>;
  /** Runs one scan pass and waits for it (tests / explicit refresh); budgetMs overrides the limit. */
  scan(options?: { budgetMs?: number }): Promise<LocalUsageResult>;
  dispose(): void;
}

interface DiscoveredFile {
  key: string;
  path: string;
  partner: LocalUsagePartner;
  mtimeMs: number;
  size: number;
}

type ParseOutcome =
  | { status: 'complete'; records: CachedRecord[]; offset: number; state?: CodexUsageState }
  | { status: 'suspended'; records: CachedRecord[]; offset: number; state?: CodexUsageState; stopPass: boolean }
  | { status: 'unreadable' };

export function localDay(tsMs: number): string {
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function cacheFilePath(userDataPath: string): string {
  return path.join(userDataPath, CACHE_DIR_NAME, CACHE_FILE_NAME);
}

export function pathKey(filePath: string): string {
  return createHash('sha256').update(path.resolve(filePath)).digest('hex').slice(0, 24);
}

/** `<uuid>` suffix of a Codex rollout filename, used only when session_meta is absent. */
export function sessionIdFromFileName(filePath: string): string {
  const base = path.basename(filePath).replace(/\.jsonl$/i, '');
  const m = /[-_]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
  return m ? m[1] : base;
}

function emptyCache(): CacheFile {
  return { version: CACHE_VERSION, updatedAt: null, skipped: { tooLarge: 0, unreadable: 0 }, files: {} };
}

function isCachedRecord(value: unknown): value is CachedRecord {
  if (!Array.isArray(value) || (value.length !== 7 && value.length !== 8)) return false;
  if (typeof value[0] !== 'string' || typeof value[1] !== 'string' || typeof value[2] !== 'string') return false;
  for (let i = 3; i <= 6; i++) {
    if (typeof value[i] !== 'number' || !Number.isFinite(value[i]) || value[i] < 0) return false;
  }
  if (value.length === 8) {
    if (typeof value[7] !== 'number' || !Number.isInteger(value[7]) || value[7] < 0) return false;
  }
  return true;
}

function isUsagePartner(value: unknown): value is LocalUsagePartner {
  return value === 'claude' || value === 'codex' || value === 'gemini' || value === 'deepseek';
}

interface ParsedCache {
  cache: CacheFile;
  /** False when the text was not a complete, well-formed cache (caller backs it up before overwriting). */
  complete: boolean;
}

function parseCacheText(text: string): ParsedCache {
  const broken = (): ParsedCache => ({ cache: emptyCache(), complete: false });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return broken();
  }
  if (typeof parsed !== 'object' || parsed === null) return broken();
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== CACHE_VERSION || typeof obj.files !== 'object' || obj.files === null) return broken();
  const cache = emptyCache();
  let complete = true;
  if (obj.updatedAt === null || (typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt))) {
    cache.updatedAt = typeof obj.updatedAt === 'number' ? obj.updatedAt : null;
  } else {
    complete = false;
  }
  const skipped = obj.skipped as Record<string, unknown> | undefined;
  if (skipped && typeof skipped === 'object') {
    cache.skipped = {
      tooLarge: typeof skipped.tooLarge === 'number' && skipped.tooLarge >= 0 ? Math.floor(skipped.tooLarge) : 0,
      unreadable: typeof skipped.unreadable === 'number' && skipped.unreadable >= 0 ? Math.floor(skipped.unreadable) : 0,
    };
  } else {
    complete = false;
  }
  const files = obj.files as Record<string, unknown>;
  for (const [key, rawEntry] of Object.entries(files)) {
    if (typeof rawEntry !== 'object' || rawEntry === null) {
      complete = false;
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;
    if (!isUsagePartner(entry.partner)) {
      complete = false;
      continue;
    }
    if (typeof entry.mtimeMs !== 'number' || !Number.isFinite(entry.mtimeMs)) {
      complete = false;
      continue;
    }
    if (typeof entry.size !== 'number' || !Number.isFinite(entry.size) || entry.size < 0) {
      complete = false;
      continue;
    }
    if (typeof entry.offset !== 'number' || !Number.isFinite(entry.offset) || entry.offset < 0) {
      complete = false;
      continue;
    }
    if (typeof entry.done !== 'boolean') {
      complete = false;
      continue;
    }
    if (!Array.isArray(entry.records)) {
      complete = false;
      continue;
    }
    const records = entry.records.filter(isCachedRecord);
    if (records.length !== entry.records.length) complete = false;
    const offset = Math.floor(entry.offset);
    if (entry.gone !== undefined && entry.gone !== true) {
      complete = false;
      continue;
    }
    if (entry.gone === true) {
      // A gone tally keeps only its per-day numbers; any parser state is dropped.
      cache.files[key] = {
        partner: entry.partner,
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        offset,
        done: entry.done,
        records,
        gone: true,
      };
      continue;
    }
    if (entry.partner === 'codex') {
      // A Codex entry without trustworthy parser state cannot be resumed; drop
      // it so the file is re-read from byte 0.
      const state = parseCodexState(entry.state);
      if (!state) {
        complete = false;
        continue;
      }
      cache.files[key] = { partner: 'codex', mtimeMs: entry.mtimeMs, size: entry.size, offset, done: entry.done, records, state };
    } else {
      // claude / gemini / deepseek: the cached record hashes are the parser's dedupe set.
      cache.files[key] = { partner: entry.partner, mtimeMs: entry.mtimeMs, size: entry.size, offset, done: entry.done, records };
    }
  }
  return { cache, complete };
}

function toCachedRecord(r: {
  hash: string;
  day: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}): CachedRecord {
  return [r.hash, r.day, r.model, r.input, r.output, r.cacheRead, r.cacheWrite];
}

function addTotals(into: LocalUsageTotals, from: LocalUsageTotals): void {
  into.input += from.input;
  into.output += from.output;
  into.cacheRead += from.cacheRead;
  into.cacheWrite += from.cacheWrite;
  into.requests += from.requests;
}

export function createLocalUsage(options: LocalUsageOptions): LocalUsageService {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const clock = options.clock ?? Date.now;
  const dayOf = options.dayOf ?? localDay;
  const logger = options.logger ?? (() => {});
  const limits: LocalUsageLimits = { ...USAGE_LOCAL_LIMITS, ...(options.limits ?? {}) };
  const cachePath = cacheFilePath(options.userDataPath);

  let disposed = false;
  let loaded = false;
  let loadPromise: Promise<void> | null = null;
  let writable = true;
  let cache: CacheFile = emptyCache();
  let pendingCount = 0;
  let runningPass: Promise<void> | null = null;
  let lastPassEndedAt: number | null = null;
  let memo: LocalUsageData | null = null;
  let projectNames = new Map<string, string>();
  let activeCancel: (() => void) | null = null;

  const roots = (): Array<{ root: string; partner: LocalUsagePartner; file?: boolean; pattern?: RegExp }> => {
    const claudeBase = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR.trim() : path.join(homeDir, '.claude');
    const codexBase = env.CODEX_HOME && env.CODEX_HOME.trim() ? env.CODEX_HOME.trim() : path.join(homeDir, '.codex');
    const geminiBase = path.join(homeDir, '.gemini');
    // DSH_HOME is only read to locate the ledger; Tellurion never writes under it.
    const dshBase = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : path.join(homeDir, '.dsh');
    return [
      { root: path.resolve(path.join(claudeBase, 'projects')), partner: 'claude' },
      { root: path.resolve(path.join(codexBase, 'sessions')), partner: 'codex' },
      // Gemini / Antigravity: only the canonical transcript.jsonl files carry
      // the usage lines (transcript_full.jsonl and chunks/*.jsonl duplicate them).
      { root: path.resolve(path.join(geminiBase, 'antigravity', 'brain')), partner: 'gemini', pattern: /^transcript\.jsonl$/i },
      { root: path.resolve(path.join(geminiBase, 'antigravity-cli', 'brain')), partner: 'gemini', pattern: /^transcript\.jsonl$/i },
      // DeepSeek dsh usage ledger: a single read-only JSON document.
      { root: path.resolve(path.join(dshBase, 'dsh-usage', 'usage-ledger.json')), partner: 'deepseek', file: true },
    ];
  };

  /**
   * DeepSeek usage carried over from an earlier app (`imported-deepseek.json`, `imported-deepseek-<x>.json`),
   * in the same ledger format. Placed by hand; never written here.
   */
  const importedLedgers = async (failedPartners: Set<LocalUsagePartner>): Promise<string[]> => {
    const dir = path.dirname(cachePath);
    try {
      return (await fsp.readdir(dir)).filter((name) => IMPORTED_DEEPSEEK.test(name)).map((name) => path.join(dir, name));
    } catch (err) {
      if (!isMissingPath(err)) failedPartners.add('deepseek');
      return [];
    }
  };

  /** Read the project names again on every pass. A missing file means no names; a broken one keeps the last good names. */
  const loadProjectNames = async (): Promise<void> => {
    const file = path.join(path.dirname(cachePath), PROJECT_NAMES_FILE);
    try {
      const st = await fsp.lstat(file);
      if (!st.isFile() || st.size > MAX_PROJECT_NAMES_BYTES) throw new Error('invalid project names file or size');
      const parsed = JSON.parse(await fsp.readFile(file, 'utf8')) as { version?: unknown; files?: unknown } | null;
      if (parsed?.version !== 1 || typeof parsed.files !== 'object' || parsed.files === null || Array.isArray(parsed.files)) throw new Error('imported-projects.json is not valid');
      const names = new Map<string, string>();
      for (const [key, name] of Object.entries(parsed.files)) {
        if (typeof name === 'string' && name.trim()) names.set(key, name.trim().slice(0, 120));
      }
      projectNames = names;
    } catch (err) {
      if (isMissingPath(err)) projectNames = new Map();
      else logger(err);
    }
  };

  const brokenPrefix = (): string => `${path.basename(cachePath)}${BROKEN_MARK}`;

  const listBrokenBackups = async (): Promise<string[]> => {
    const prefix = brokenPrefix();
    try {
      const names = await fsp.readdir(path.dirname(cachePath));
      return names.filter((n) => n.startsWith(prefix));
    } catch {
      return [];
    }
  };

  const backupOrder = (name: string): [number, number] => {
    const prefix = brokenPrefix();
    const rest = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    const m = /^(\d+)(?:-(\d+))?$/.exec(rest);
    if (!m) return [-1, -1];
    return [Number(m[1]), m[2] ? Number(m[2]) : 1];
  };

  /** Copies a broken/unreadable cache aside (newest MAX_BROKEN_BACKUPS kept). False if it could not be saved. */
  const preserveBrokenCache = async (text: string): Promise<boolean> => {
    const dir = path.dirname(cachePath);
    const prefix = brokenPrefix();
    try {
      const existing = await listBrokenBackups();
      const stamp = String(Math.floor(clock()));
      let name = `${prefix}${stamp}`;
      let suffix = 2;
      while (existing.includes(name)) name = `${prefix}${stamp}-${suffix++}`;
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, name), text, 'utf8');
      const kept = [...existing, name].sort((a, b) => {
        const [sa, ca] = backupOrder(a);
        const [sb, cb] = backupOrder(b);
        return sa - sb || ca - cb;
      });
      for (const old of kept.slice(0, Math.max(0, kept.length - MAX_BROKEN_BACKUPS))) {
        try {
          await fsp.rm(path.join(dir, old), { force: true });
        } catch {
          /* ignore cleanup failure */
        }
      }
      return true;
    } catch (err) {
      logger(err);
      return false;
    }
  };

  const ensureLoaded = (): Promise<void> => {
    if (loaded && writable) return Promise.resolve();
    if (loaded) {
      // The previous load could not back up a broken cache: retry it next time.
      loaded = false;
      loadPromise = null;
    }
    loadPromise ??= (async () => {
      let text: string;
      try {
        text = await fsp.readFile(cachePath, 'utf8');
      } catch (err) {
        cache = emptyCache();
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          writable = true;
          loaded = true;
          return;
        }
        // The cache exists but cannot be read: never overwrite it blindly.
        writable = false;
        logger(err);
        loaded = true;
        return;
      }
      const parsed = parseCacheText(text);
      cache = parsed.cache;
      writable = true;
      if (!parsed.complete) {
        const saved = await preserveBrokenCache(text);
        if (!saved) writable = false;
      }
      loaded = true;
    })();
    return loadPromise;
  };

  const saveCache = async (): Promise<void> => {
    if (!writable) return;
    const tmp = `${cachePath}.tmp`;
    try {
      await fsp.mkdir(path.dirname(cachePath), { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(cache), 'utf8');
      await renameWithRetry(fsp, tmp, cachePath);
    } catch (err) {
      logger(err);
      try {
        await fsp.rm(tmp, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
    }
  };

  const isMissingPath = (err: unknown): boolean => {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  };

  const discover = async (
    spec: { root: string; partner: LocalUsagePartner; file?: boolean; pattern?: RegExp },
    out: DiscoveredFile[],
    statErrors: { n: number },
    failedPartners: Set<LocalUsagePartner>,
  ): Promise<void> => {
    if (spec.file) {
      // A single known file (DeepSeek ledger). Missing file = nothing to count yet.
      try {
        const st = await fsp.lstat(spec.root);
        if (st.isFile()) {
          out.push({ key: pathKey(spec.root), path: spec.root, partner: spec.partner, mtimeMs: st.mtimeMs, size: st.size });
        }
      } catch (err) {
        // A missing ledger is normal; any other error means "unknown", not "gone".
        if (!isMissingPath(err)) failedPartners.add(spec.partner);
      }
      return;
    }
    const dirs = [spec.root];
    const files: string[] = [];
    while (dirs.length) {
      const dir = dirs.pop() as string;
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (err) {
        // A folder that exists but cannot be listed hides files: nothing under
        // this partner may be retired on this pass.
        if (!isMissingPath(err)) failedPartners.add(spec.partner);
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) dirs.push(full);
        else if (
          entry.isFile() &&
          entry.name.toLowerCase().endsWith('.jsonl') &&
          (!spec.pattern || spec.pattern.test(entry.name))
        ) {
          files.push(full);
        }
      }
    }
    for (const full of files) {
      try {
        const st = await fsp.lstat(full);
        if (!st.isFile()) continue;
        out.push({ key: pathKey(full), path: full, partner: spec.partner, mtimeMs: st.mtimeMs, size: st.size });
      } catch (err) {
        statErrors.n++;
        if (!isMissingPath(err)) failedPartners.add(spec.partner);
      }
    }
  };

  const parseFile = async (
    file: DiscoveredFile,
    startOffset: number,
    prior: { records: CachedRecord[]; state?: CodexUsageState },
    passStart: number,
    budgetMs: number,
  ): Promise<ParseOutcome> => {
    if (file.partner === 'deepseek') {
      // Whole-document JSON ledger: never resumed by byte offset (any change
      // restarts from 0 in scanPass). The dsh folder is only ever read.
      if (file.size > MAX_LEDGER_BYTES) return { status: 'unreadable' };
      let text: string;
      try {
        text = await fsp.readFile(file.path, 'utf8');
      } catch {
        return { status: 'unreadable' };
      }
      const ledger = parseDeepSeekLedger(text);
      if (!ledger) return { status: 'unreadable' };
      const records: CachedRecord[] = ledger.map((r) => [
        r.hash,
        r.day,
        r.model,
        r.input,
        r.output,
        r.cacheRead,
        r.cacheWrite,
        r.requests,
      ]);
      return { status: 'complete', records, offset: file.size };
    }

    const maxAdvance = Math.max(1, Math.floor(limits.maxFileBytes));
    let stream: fs.ReadStream;
    try {
      stream = fs.createReadStream(file.path, { start: startOffset });
    } catch {
      return { status: 'unreadable' };
    }
    let streamError: unknown = null;
    stream.on('error', (err) => {
      streamError = err;
    });
    let cancelled = false;
    const cancel = (): void => {
      cancelled = true;
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
    };
    activeCancel = cancel;

    const priorRecords: ParsedUsageRecord[] = prior.records.map((r) => ({
      hash: r[0],
      day: r[1],
      model: r[2],
      input: r[3],
      output: r[4],
      cacheRead: r[5],
      cacheWrite: r[6],
    }));

    let feedLine: (line: string) => void;
    let collect: () => CachedRecord[];
    let readState: (() => CodexUsageState) | undefined;

    if (file.partner === 'claude' || file.partner === 'gemini') {
      // Claude / Gemini: the cached record hashes ARE the parser's dedupe set.
      const seenHashes = priorRecords.map((r) => r.hash);
      const feed =
        file.partner === 'claude'
          ? createClaudeParser({ dayOf, seen: seenHashes })
          : createGeminiParser({ dayOf, conversationId: geminiConversationId(file.path), seen: seenHashes });
      const added: ParsedUsageRecord[] = [];
      feedLine = (line) => {
        const r = feed(line);
        if (r) added.push(r);
      };
      collect = () => {
        const out: CachedRecord[] = prior.records.slice();
        for (const r of added) out.push(toCachedRecord(r));
        return out;
      };
    } else {
      const parser = createCodexParser({
        dayOf,
        fallbackSessionId: sessionIdFromFileName(file.path),
        resume: { state: prior.state, records: priorRecords },
      });
      feedLine = (line) => parser.feedLine(line);
      collect = () => parser.finish().map(toCachedRecord);
      readState = () => parser.state();
    }

    let offset = startOffset;
    let lines = 0;
    let reason: 'disposed' | 'budget' | 'limit' | null = null;
    let stopFile = false;

    try {
      let leftover: Buffer = Buffer.alloc(0);
      for await (const chunk of stream) {
        const buf: Buffer = leftover.length ? Buffer.concat([leftover, chunk as Buffer]) : (chunk as Buffer);
        leftover = Buffer.alloc(0);
        let pos = 0;
        while (true) {
          if (disposed || cancelled) {
            reason = 'disposed';
            stopFile = true;
            break;
          }
          const nl = buf.indexOf(0x0a, pos);
          if (nl < 0) break;
          let end = nl;
          if (end > pos && buf[end - 1] === 0x0d) end--;
          const lineText = buf.subarray(pos, end).toString('utf8');
          const lineBytes = nl - pos + 1;
          pos = nl + 1;
          offset += lineBytes;
          lines++;
          if (lineText) feedLine(lineText);
          if (offset - startOffset >= maxAdvance) {
            // Per-pass byte cap: stop at this line boundary (one line is always
            // consumed, so every pass makes progress). The next pass resumes.
            stopFile = true;
            if (offset < file.size) reason = 'limit';
            break;
          }
          if (lines % BUDGET_CHECK_LINES === 0 && clock() - passStart >= budgetMs) {
            reason = 'budget';
            stopFile = true;
            break;
          }
        }
        if (stopFile) break;
        leftover = buf.subarray(pos);
      }
    } catch (err) {
      // A destroy() caused by dispose() is not an I/O failure: the prefix read
      // so far stays valid and is persisted as suspended.
      if (!streamError && !cancelled && !disposed) streamError = err;
    } finally {
      if (activeCancel === cancel) activeCancel = null;
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
    }

    if (streamError) return { status: 'unreadable' };
    const records = collect();
    const state = readState ? readState() : undefined;
    if (reason === 'disposed') return { status: 'suspended', records, offset, ...(state ? { state } : {}), stopPass: true };
    if (reason === 'budget') return { status: 'suspended', records, offset, ...(state ? { state } : {}), stopPass: true };
    if (reason === 'limit') return { status: 'suspended', records, offset, ...(state ? { state } : {}), stopPass: false };
    // Reached EOF: a trailing line without '\n' stays unread (offset remains at
    // the line boundary) and will be picked up if the file grows later.
    return { status: 'complete', records, offset, ...(state ? { state } : {}) };
  };

  const retireEntry = (entry: CacheFileEntry): CacheFileEntry => {
    const kept: CacheFileEntry = { ...entry, gone: true };
    delete kept.state;
    return kept;
  };

  const scanPass = async (budgetMs: number): Promise<void> => {
    const start = clock();
    const discovered: DiscoveredFile[] = [];
    const statErrors = { n: 0 };
    const failedPartners = new Set<LocalUsagePartner>();
    await loadProjectNames();
    for (const spec of roots()) await discover(spec, discovered, statErrors, failedPartners);
    for (const file of await importedLedgers(failedPartners)) {
      await discover({ root: file, partner: 'deepseek', file: true }, discovered, statErrors, failedPartners);
    }
    // Small files first: a budget-limited pass still harvests the most files.
    discovered.sort((a, b) => a.size - b.size || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const nextFiles: Record<string, CacheFileEntry> = {};
    const discoveredKeys = new Set<string>();
    let unreadable = statErrors.n + failedPartners.size;
    let pending = 0;
    let stopped = false;

    for (const file of discovered) {
      discoveredKeys.add(file.key);
      let cached: CacheFileEntry | undefined = cache.files[file.key];
      // Imported ledgers are replaceable snapshots, not append-only logs. Re-read
      // a restored snapshot even if its metadata matches. Keep the old tally only
      // until a valid replacement loads, never alongside the corrected numbers.
      if (cached?.gone && file.partner === 'deepseek' && IMPORTED_DEEPSEEK.test(path.basename(file.path))) {
        cached = { ...cached, done: false };
        delete cached.gone;
      }
      if (cached && cached.gone) {
        // A file appeared at the path of a deleted log: move the old tally
        // aside (an unrelated new file must never overwrite it) and read this
        // one as a fresh log.
        if (cached.records.length > 0) {
          const firstHash = cached.records[0][0];
          const base = `${file.key}${KEPT_MARK}${firstHash}`;
          let keptKey = base;
          let suffix = 2;
          while (nextFiles[keptKey] || cache.files[keptKey]) keptKey = `${base}-${suffix++}`;
          nextFiles[keptKey] = retireEntry(cached);
        }
        cached = undefined;
      }
      const same = cached && cached.partner === file.partner ? cached : undefined;
      if (same && same.done && same.mtimeMs === file.mtimeMs && same.size === file.size) {
        // Unchanged and fully read.
        nextFiles[file.key] = same;
        continue;
      }
      if (disposed || stopped || clock() - start >= budgetMs) {
        stopped = true;
        if (same) nextFiles[file.key] = same;
        pending++;
        continue;
      }
      // Truncated (size shrank) or mtime went backwards -> restart from byte 0.
      // Otherwise continue from the byte offset already counted.
      const restart =
        file.partner === 'deepseek' ||
        !same ||
        file.size < same.size ||
        file.size < same.offset ||
        file.mtimeMs < same.mtimeMs ||
        (file.partner === 'codex' && !same.state);
      const startOffset = same && !restart ? same.offset : 0;
      const prior = same && !restart ? { records: same.records, state: same.state } : { records: [] as CachedRecord[] };

      const outcome = await parseFile(file, startOffset, prior, start, budgetMs);
      if (outcome.status === 'complete') {
        nextFiles[file.key] = {
          partner: file.partner,
          mtimeMs: file.mtimeMs,
          size: file.size,
          offset: outcome.offset,
          done: true,
          records: outcome.records,
          ...(outcome.state ? { state: outcome.state } : {}),
        };
      } else if (outcome.status === 'suspended') {
        nextFiles[file.key] = {
          partner: file.partner,
          mtimeMs: file.mtimeMs,
          size: file.size,
          offset: outcome.offset,
          done: false,
          records: outcome.records,
          ...(outcome.state ? { state: outcome.state } : {}),
        };
        pending++;
        // Budget / dispose stops the whole pass; the per-file byte cap only
        // suspends this file so other files still get their turn.
        if (outcome.stopPass) stopped = true;
      } else {
        unreadable++;
        // Keep the previous tally (the file is still there, just unreadable
        // right now) and leave it unfinished so the next pass retries it.
        if (same) nextFiles[file.key] = { ...same, done: false };
      }
    }

    // Old entries this pass did not see as a file:
    //  - kept tallies (`#kept:`) have no file on disk and are carried over;
    //  - entries under a partner whose folder could not be listed are unknown, not gone;
    //  - everything else is a deleted log: retire it in place (numbers kept, state dropped).
    for (const [key, entry] of Object.entries(cache.files)) {
      if (discoveredKeys.has(key) || nextFiles[key]) continue;
      if (key.includes(KEPT_MARK)) {
        nextFiles[key] = entry;
        continue;
      }
      if (failedPartners.has(entry.partner)) {
        nextFiles[key] = entry;
        continue;
      }
      if (entry.records.length === 0) continue;
      nextFiles[key] = entry.gone ? entry : retireEntry(entry);
    }

    // A gone tally whose every record already sits in a live file (the log was
    // restored or moved) would only repeat hashes buildData dedupes: drop it.
    const liveHashes = new Map<LocalUsagePartner, Set<string>>();
    for (const entry of Object.values(nextFiles)) {
      if (entry.gone) continue;
      let set = liveHashes.get(entry.partner);
      if (!set) {
        set = new Set<string>();
        liveHashes.set(entry.partner, set);
      }
      for (const rec of entry.records) set.add(rec[0]);
    }
    for (const [key, entry] of Object.entries(nextFiles)) {
      if (!entry.gone) continue;
      if (entry.records.length === 0) {
        delete nextFiles[key];
        continue;
      }
      const live = liveHashes.get(entry.partner);
      if (live && entry.records.every((rec) => live.has(rec[0]))) delete nextFiles[key];
    }

    cache.files = nextFiles;
    cache.skipped = { tooLarge: 0, unreadable };
    cache.updatedAt = clock();
    pendingCount = pending;
    lastPassEndedAt = clock();
    memo = null;
    await saveCache();
  };

  const buildData = (): LocalUsageData => {
    const seen = new Set<string>();
    const map = new Map<string, LocalUsageRow>();
    for (const [fileKey, entry] of Object.entries(cache.files)) {
      // A kept tally belongs to the same log as the path it was set aside from.
      const project = projectNames.get(fileKey.split(KEPT_MARK)[0]!);
      for (const rec of entry.records) {
        const dedupeKey = `${entry.partner}|${rec[0]}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const day = rec[1];
        const model = rec[2] || 'unknown';
        const key = `${entry.partner}\u0000${day}\u0000${model}\u0000${project ?? ''}`;
        let row = map.get(key);
        if (!row) {
          row = { partner: entry.partner, day, model, ...(project ? { project } : {}), input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
          map.set(key, row);
        }
        row.input += rec[3];
        row.output += rec[4];
        row.cacheRead += rec[5];
        row.cacheWrite += rec[6];
        row.requests += typeof rec[7] === 'number' ? rec[7] : 1;
      }
    }
    const rows = [...map.values()].sort((a, b) => {
      if (a.day !== b.day) return a.day < b.day ? 1 : -1;
      if (a.partner !== b.partner) return a.partner < b.partner ? -1 : 1;
      if (a.model !== b.model) return a.model < b.model ? -1 : 1;
      const [pa, pb] = [a.project ?? '', b.project ?? ''];
      return pa < pb ? -1 : pa > pb ? 1 : 0;
    });
    const totals: LocalUsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, requests: 0 };
    for (const row of rows) addTotals(totals, row);
    const scanning = runningPass !== null || pendingCount > 0;
    const skipped: LocalUsageSkipped = { ...cache.skipped, pending: pendingCount };
    return {
      scanning,
      partial: scanning || skipped.tooLarge > 0 || skipped.unreadable > 0,
      updatedAt: cache.updatedAt,
      rows,
      totals,
      skipped,
    };
  };

  const currentData = (): LocalUsageData => {
    if (!memo) memo = buildData();
    return memo;
  };

  const kickBackground = (): void => {
    if (runningPass || disposed) return;
    memo = null;
    const pass = scanPass(limits.maxTotalMs)
      .catch((err) => {
        logger(err);
      })
      .finally(() => {
        if (runningPass === pass) runningPass = null;
        memo = null;
      });
    runningPass = pass;
  };

  return {
    async snapshot(): Promise<LocalUsageResult> {
      if (disposed) return { ok: false, code: 'DISPOSED' };
      await ensureLoaded();
      if (disposed) return { ok: false, code: 'DISPOSED' };
      const now = clock();
      // Pending work does not bypass refreshMs: after a pass ends (completed or
      // stopped early at its budget) the next background pass waits for the rest
      // interval. While resting, scanning stays true because pendingCount > 0.
      const stale = lastPassEndedAt === null || now - lastPassEndedAt >= limits.refreshMs;
      if (!runningPass && stale) kickBackground();
      return { ok: true, data: currentData() };
    },

    async scan(scanOptions?: { budgetMs?: number }): Promise<LocalUsageResult> {
      if (disposed) return { ok: false, code: 'DISPOSED' };
      await ensureLoaded();
      if (disposed) return { ok: false, code: 'DISPOSED' };
      if (runningPass) {
        try {
          await runningPass;
        } catch {
          /* logged by kickBackground */
        }
      }
      if (disposed) return { ok: false, code: 'DISPOSED' };
      // Explicit rescans are not subject to the background rest interval.
      memo = null;
      const pass = scanPass(scanOptions?.budgetMs ?? limits.maxTotalMs);
      runningPass = pass;
      try {
        await pass;
      } catch (err) {
        logger(err);
        return { ok: false, code: 'SCAN_FAILED' };
      } finally {
        if (runningPass === pass) runningPass = null;
        memo = null;
      }
      return { ok: true, data: currentData() };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (activeCancel) activeCancel();
      memo = null;
    },
  };
}
