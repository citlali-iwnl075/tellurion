// Codex CLI model catalog (S145). The Codex CLI keeps a model cache under
// `%CODEX_HOME%` / `~/.codex` (`models_cache.json`, `models_cache.<client>.json`); we only
// read it, never write it, and never merge two files. The renderer's partner page shows the
// winning cache's `visibility=list` models (by priority) and the thinking levels the
// dispatcher accepts, so a CLI update does not leave the page offering stale models or
// levels. Missing / unreadable / malformed cache -> `read()` returns null and the renderer
// falls back to its hand-written table (`lib/effortLevels.ts`).

import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CODEX_EFFORTS, PROVIDER_MODEL } from './providerStore';

export interface CodexCatalogModel {
  /** Model slug as the CLI accepts it in `-m`, e.g. "gpt-6.3-astra". */
  id: string;
  /** Levels the cache lists for this model, filtered to the ones the dispatcher accepts. */
  efforts: string[];
  /** Positive support only. Never infer speed from the model name or effort. */
  fast?: true;
}

export interface CodexCatalog {
  /** client_version of the cache file the models came from, e.g. "0.177.1". */
  version: string;
  /** visibility=list models, sorted by priority (lowest number first). */
  models: CodexCatalogModel[];
}

/** Cache files bigger than this are ignored; the real ones are around 0.7 MB. */
export const MAX_CACHE_BYTES = 4 * 1024 * 1024;

/** `models_cache.json`, `models_cache.codex_work_desktop.json`, ... */
const CACHE_NAME = /^models_cache.*\.json$/;

const KNOWN_CODEX_EFFORTS = new Set<string>(CODEX_EFFORTS);

export interface CodexCatalogOptions {
  /** Folder to scan. Default: %CODEX_HOME% (when set) or ~/.codex. */
  dir?: string;
  env?: Record<string, string | undefined>;
  home?: () => string;
}

export interface CodexCatalogReader {
  /** The winning cache file's catalog, or null when there is no usable file. */
  read(): Promise<CodexCatalog | null>;
}

interface Semver {
  core: [number, number, number];
  pre: string[];
}

/** Parse a semver string ("0.177.1", "1.2.3-rc.1+build"); null when it is not one. */
export function parseSemver(text: string): Semver | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!m) return null;
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** Semver order: 0.177.1 > 0.167.0, and a pre-release sorts before its release. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    const d = pa.core[i] - pb.core[i];
    if (d !== 0) return d;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

interface ParsedCache {
  version: string;
  fetchedAt: number;
  models: CodexCatalogModel[];
}

/** Parse one cache file; null for bad JSON / wrong shape / no `visibility=list` model. */
export function parseCodexCache(text: string): ParsedCache | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const file = raw as { client_version?: unknown; fetched_at?: unknown; models?: unknown };
  if (typeof file.client_version !== 'string' || !parseSemver(file.client_version)) return null;
  if (!Array.isArray(file.models)) return null;
  const fetchedRaw = typeof file.fetched_at === 'string' ? Date.parse(file.fetched_at) : NaN;
  const fetchedAt = Number.isFinite(fetchedRaw) ? fetchedRaw : 0;
  const listed: Array<CodexCatalogModel & { priority: number }> = [];
  for (const entry of file.models) {
    if (!entry || typeof entry !== 'object') continue;
    const model = entry as {
      slug?: unknown;
      visibility?: unknown;
      priority?: unknown;
      supported_reasoning_levels?: unknown;
      additional_speed_tiers?: unknown;
      service_tiers?: unknown;
    };
    if (model.visibility !== 'list') continue;
    if (typeof model.slug !== 'string' || !PROVIDER_MODEL.test(model.slug)) continue;
    const efforts: string[] = [];
    if (Array.isArray(model.supported_reasoning_levels)) {
      for (const level of model.supported_reasoning_levels) {
        if (!level || typeof level !== 'object') continue;
        const effort = (level as { effort?: unknown }).effort;
        if (typeof effort === 'string' && KNOWN_CODEX_EFFORTS.has(effort) && !efforts.includes(effort)) {
          efforts.push(effort);
        }
      }
    }
    const priority =
      typeof model.priority === 'number' && Number.isFinite(model.priority)
        ? model.priority
        : Number.POSITIVE_INFINITY;
    const fast = (Array.isArray(model.additional_speed_tiers) && model.additional_speed_tiers.includes('fast')) ||
      (Array.isArray(model.service_tiers) && model.service_tiers.some(
        (tier: unknown) => tier !== null && typeof tier === 'object' && (tier as { id?: unknown }).id === 'priority',
      ));
    listed.push({ id: model.slug, efforts, priority, ...(fast ? { fast: true } : {}) });
  }
  if (listed.length === 0) return null;
  listed.sort((a, b) => a.priority - b.priority);
  return {
    version: file.client_version.trim(),
    fetchedAt,
    models: listed.map(({ priority: _, ...model }) => model),
  };
}

/**
 * A reader that scans the Codex cache folder on each `read()` but only re-parses a file
 * when its mtime (or size) changed. Pick order: highest client_version (semver), then the
 * newer `fetched_at`; a broken or oversized file is skipped and never merged with another.
 */
export function createCodexCatalogReader(options: CodexCatalogOptions = {}): CodexCatalogReader {
  const cache = new Map<string, { mtimeMs: number; size: number; parsed: ParsedCache | null }>();

  function folder(): string {
    if (options.dir) return options.dir;
    const env = options.env ?? process.env;
    const custom = env.CODEX_HOME?.trim();
    if (custom) return custom;
    return join((options.home ?? homedir)(), '.codex');
  }

  async function read(): Promise<CodexCatalog | null> {
    const dir = folder();
    let entries: Array<{ name: string; isFile(): boolean }>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    const names = entries
      .filter((entry) => entry.isFile() && CACHE_NAME.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const candidates: ParsedCache[] = [];
    for (const name of names) {
      const file = join(dir, name);
      let info: { mtimeMs: number; size: number };
      try {
        info = await fs.stat(file);
      } catch {
        continue;
      }
      if (info.size > MAX_CACHE_BYTES) continue;
      const cached = cache.get(file);
      let parsed: ParsedCache | null;
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        parsed = cached.parsed;
      } else {
        try {
          parsed = parseCodexCache(await fs.readFile(file, 'utf8'));
        } catch {
          parsed = null;
        }
        cache.set(file, { mtimeMs: info.mtimeMs, size: info.size, parsed });
      }
      if (parsed) candidates.push(parsed);
    }
    if (candidates.length === 0) return null;
    let best = candidates[0]!;
    for (const candidate of candidates.slice(1)) {
      const order = compareSemver(candidate.version, best.version);
      if (order > 0 || (order === 0 && candidate.fetchedAt > best.fetchedAt)) best = candidate;
    }
    return { version: best.version, models: best.models.map((m) => ({ ...m, efforts: [...m.efforts] })) };
  }

  return { read };
}
