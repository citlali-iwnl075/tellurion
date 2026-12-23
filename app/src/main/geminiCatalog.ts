// Antigravity / Gemini CLI model catalog (S308). Unlike Codex there is no model cache file to
// read: `agy models` is the CLI's own listing command (one `<id>\t<Display name>` line per
// model, e.g. `gemini-helium-high`). We only run that read-only listing, with a timeout and
// without a shell; nothing is written to the CLI's folders and no model call is made. The
// `<family>-<level>` ids are grouped into families (id = family, efforts = listed levels, lowest
// first). Missing CLI / failed listing / malformed output -> `read()` returns null and the
// renderer keeps its hand-written table (`mock/data.ts`, `lib/effortLevels.ts`).

import { spawn, type ChildProcess } from 'node:child_process';

export interface GeminiCatalogModel {
  /** Model family as the partner page stores it, e.g. "gemini-helium". */
  id: string;
  /** Levels the CLI lists for this family, lowest first. */
  efforts: string[];
}

export interface GeminiCatalog {
  models: GeminiCatalogModel[];
}

export interface GeminiCatalogOptions {
  /** The agy program to run, or null when it is not installed / configured. */
  exe: () => string | null;
  /** Runs `<exe> models` and resolves with stdout; tests inject a fake (never the real CLI). */
  run?: (exe: string) => Promise<string | null>;
  /** The listing process is killed after this long. */
  timeoutMs?: number;
  /** A listing (even a failed one) is reused for this long before `agy models` runs again. */
  ttlMs?: number;
  now?: () => number;
}

export interface GeminiCatalogReader {
  invalidate?(): void;
  peek(): GeminiCatalog | null;
  read(expectedPath?: string): Promise<GeminiCatalog | null>;
}

/** Levels `agy models` encodes in the id suffix; anything else is ignored. */
export const GEMINI_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_TTL_MS = 5 * 60_000;
export const MAX_OUTPUT_BYTES = 256 * 1024;

const SUFFIX = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,153})-(low|medium|high|xhigh)$/;

/**
 * Parses `agy models` output. Lines without a tab (e.g. the "Fetching available models..."
 * notice), ids the dispatcher would reject, and ids without a level suffix (orchestrator
 * models) are skipped. Families keep the order the CLI first listed them in.
 */
export function parseAgyModels(text: string): GeminiCatalog | null {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_OUTPUT_BYTES) return null;
  const order: string[] = [];
  const levels = new Map<string, Set<string>>();
  for (const line of text.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab <= 0) continue;
    const id = line.slice(0, tab).trim();
    const match = SUFFIX.exec(id);
    if (!match) continue;
    const family = match[1]!;
    let set = levels.get(family);
    if (!set) {
      set = new Set();
      levels.set(family, set);
      order.push(family);
    }
    set.add(match[2]!);
  }
  const models: GeminiCatalogModel[] = [];
  for (const id of order) {
    const set = levels.get(id)!;
    const efforts = GEMINI_EFFORTS.filter((e) => set.has(e));
    if (efforts.length > 0) models.push({ id, efforts });
  }
  return models.length > 0 ? { models } : null;
}

/** Runs `<exe> models` read-only. Never rejects: any failure resolves with null. */
function runAgyModels(exe: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/^TELLURION_|^DEEPSEEK_API_KEY$|^OPENAI_API_KEY$|^ANTHROPIC_API_KEY$|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$|^AGY_CLI_DISABLE_AUTO_UPDATE$/i.test(key)) delete env[key];
      }
      env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
      child = spawn(exe, ['models'], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], shell: false });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    let size = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    const stop = () => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    };
    timer = setTimeout(() => {
      stop();
      finish(null);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > MAX_OUTPUT_BYTES) {
        stop();
        finish(null);
        return;
      }
      out += chunk;
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? out : null));
  });
}

export function createGeminiCatalogReader(options: GeminiCatalogOptions): GeminiCatalogReader {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const run = options.run ?? ((exe: string) => runAgyModels(exe, timeoutMs));
  type Entry = {
    exe: string;
    last: GeminiCatalog | null;
    fetchedAt?: number;
    pending?: Promise<GeminiCatalog | null>;
  };
  let active: Entry | undefined;

  function current() {
    let exe: string | null = null;
    try { exe = options.exe(); } catch { /* unresolved CLI */ }
    if (!exe) return active = undefined;
    if (exe !== active?.exe) active = { exe, last: null };
    return active;
  }

  return {
    invalidate() { active = undefined; },
    peek: () => current()?.last ?? null,
    read(expectedPath?: string): Promise<GeminiCatalog | null> {
      const entry = current();
      if (!entry || (expectedPath !== undefined && expectedPath !== entry.exe)) return Promise.resolve(null);
      if (entry.pending) return entry.pending;
      const age = entry.fetchedAt === undefined ? Infinity : now() - entry.fetchedAt;
      if (age >= 0 && age < ttlMs) return Promise.resolve(entry.last);
      entry.pending = (async () => {
        let output: string | null;
        try { output = await run(entry.exe); } catch { output = null; }
        if (entry !== current()) return null;
        // A failed refresh may keep the previous good result only for the very same CLI.
        const parsed = typeof output === 'string' ? parseAgyModels(output) : null;
        entry.last = parsed ?? entry.last;
        entry.fetchedAt = now();
        return entry.last;
      })().finally(() => { entry.pending = undefined; });
      return entry.pending;
    },
  };
}
