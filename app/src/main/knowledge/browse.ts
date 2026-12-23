import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type {
  KnowledgeFileEntry,
  KnowledgeFileList,
  KnowledgeFs,
  KnowledgeNameHit,
  KnowledgeNameSearch,
  KnowledgeSkipReason,
} from '../../shared/knowledge/types';
import { supported } from './extract';
import { CACHE_VERSION, KNOWLEDGE_DIR_NAME, allowedKnowledgeName, knowledgeCacheFile } from './index';
import { existingChild, inside, nodeKnowledgeFs, rootPath } from './paths';
import type { KnowledgeRootEntry } from './rootsStore';

/**
 * File-name search and file-list browsing for the knowledge library.
 *
 * Both only read what the index already knows (the per-root JSON cache) plus
 * directory walks that never leave the selected root. Content search keeps
 * using the existing BM25 worker; nothing here re-extracts file contents.
 */

export const MIN_LIST_LIMIT = 1;
export const MAX_LIST_LIMIT = 100;
export const MAX_RELATIVE_PATH_LENGTH = 1024;
const MIN_NAME_SEARCH_LIMIT = 1;
const MAX_NAME_SEARCH_LIMIT = 20;

export type KnowledgeBrowseErrorCode = 'INVALID' | 'OUTSIDE_ROOT' | 'NOT_FOUND' | 'STORAGE';
export type KnowledgeBrowseResult<T> = { ok: true; data: T } | { ok: false; code: KnowledgeBrowseErrorCode };

export interface KnowledgeBrowseOptions {
  /** Electron userData path; the index cache lives under `<userDataPath>/knowledge`. */
  userDataPath: string;
  fs?: KnowledgeFs;
}

type StoredEntry = { mtimeMs?: unknown; size?: unknown; reason?: unknown; sections?: unknown };

function parseRelativePath(value: string): { ok: true; parts: string[] } | { ok: false; code: 'INVALID' | 'OUTSIDE_ROOT' } {
  if (typeof value !== 'string' || value.length > MAX_RELATIVE_PATH_LENGTH || value.includes('\0')) {
    return { ok: false, code: 'INVALID' };
  }
  if (isAbsolute(value) || value.includes(':') || /^[/\\]/.test(value)) {
    return { ok: false, code: 'OUTSIDE_ROOT' };
  }
  const raw = value.split(/[\\/]/);
  if (raw.some((part) => part === '..')) return { ok: false, code: 'OUTSIDE_ROOT' };
  return { ok: true, parts: raw.filter((part) => part.length > 0 && part !== '.') };
}

async function readIndexCache(cacheDir: string, root: string, fs: KnowledgeFs): Promise<Map<string, StoredEntry>> {
  const out = new Map<string, StoredEntry>();
  let text: string;
  try {
    text = await fs.readFile(knowledgeCacheFile(cacheDir, root), 'utf8');
  } catch {
    return out;
  }
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    return out;
  }
  if (!saved || typeof saved !== 'object') return out;
  const doc = saved as { version?: unknown; entries?: unknown };
  if (doc.version !== CACHE_VERSION || !Array.isArray(doc.entries)) return out;
  for (const pair of doc.entries) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const [rel, entry] = pair;
    if (typeof rel !== 'string' || !entry || typeof entry !== 'object') continue;
    out.set(rel, entry as StoredEntry);
  }
  return out;
}

/** A file counts as indexed only when its cache entry has searchable sections (no skip reason). */
function isIndexedEntry(entry: StoredEntry | undefined): entry is StoredEntry {
  return !!entry && entry.reason === undefined;
}

const SKIP_REASONS: ReadonlySet<string> = new Set<KnowledgeSkipReason>([
  'no-text',
  'too-large',
  'unreadable',
  'pdf-encrypted',
  'pdf-corrupt',
  'pdf-no-text',
  'office-encrypted',
  'office-corrupt',
]);

/** S426: the recorded reason a file was skipped, when the cache has a known one. */
function skipReasonOf(entry: StoredEntry | undefined): KnowledgeSkipReason | undefined {
  if (!entry || typeof entry.reason !== 'string' || !SKIP_REASONS.has(entry.reason)) return undefined;
  return entry.reason as KnowledgeSkipReason;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function checkOptions(options: KnowledgeBrowseOptions | undefined): options is KnowledgeBrowseOptions {
  return !!options && typeof options.userDataPath === 'string' && options.userDataPath.trim().length > 0;
}

/**
 * List supported files under a root (or a relative sub-folder inside it),
 * newest state read from disk, with `indexed` resolved from the root's cache.
 * Results are sorted by relative path and paginated with `offset`/`limit`.
 * `relativePath` must stay inside the root; traversal/absolute paths return
 * `OUTSIDE_ROOT`, missing folders return `NOT_FOUND`.
 */
export async function listKnowledgeFiles(
  root: KnowledgeRootEntry,
  relativePath: string,
  offset: number,
  limit: number,
  options: KnowledgeBrowseOptions
): Promise<KnowledgeBrowseResult<KnowledgeFileList>> {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    return { ok: false, code: 'INVALID' };
  }
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < MIN_LIST_LIMIT ||
    limit > MAX_LIST_LIMIT
  ) {
    return { ok: false, code: 'INVALID' };
  }
  const parsed = parseRelativePath(relativePath);
  if (!parsed.ok) return parsed;
  if (!checkOptions(options)) return { ok: false, code: 'INVALID' };
  if (!root || typeof root.id !== 'string' || typeof root.dir !== 'string') return { ok: false, code: 'INVALID' };

  const fs = options.fs ?? nodeKnowledgeFs;
  const cacheDir = resolve(options.userDataPath, KNOWLEDGE_DIR_NAME);
  let rootDir: string;
  try {
    rootDir = await rootPath(root.dir, fs);
  } catch {
    return { ok: false, code: 'NOT_FOUND' };
  }

  let startDir = rootDir;
  if (parsed.parts.length > 0) {
    try {
      const candidate = await existingChild(rootDir, parsed.parts.join('/'), fs);
      if (!inside(rootDir, candidate)) return { ok: false, code: 'OUTSIDE_ROOT' };
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink()) return { ok: false, code: 'OUTSIDE_ROOT' };
      if (!stat.isDirectory()) return { ok: false, code: 'NOT_FOUND' };
      startDir = candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, code: 'NOT_FOUND' };
      const message = err instanceof Error ? err.message : '';
      if (/outside|Symbolic link/i.test(message)) return { ok: false, code: 'OUTSIDE_ROOT' };
      if (/Invalid project path/i.test(message)) return { ok: false, code: 'INVALID' };
      return { ok: false, code: 'STORAGE' };
    }
  }

  const cache = await readIndexCache(cacheDir, rootDir, fs);
  const files: KnowledgeFileEntry[] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (dir === startDir) throw err;
      return;
    }
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const item of entries) {
      if (item.isSymbolicLink() || !allowedKnowledgeName(item.name)) continue;
      const full = join(dir, item.name);
      if (full === cacheDir) continue;
      if (item.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!item.isFile() || !supported(full)) continue;
      if (!inside(rootDir, full)) continue;
      let stat;
      try {
        stat = await fs.lstat(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const rel = relative(rootDir, full).split(sep).join('/');
      const cached = cache.get(rel);
      const unindexedReason = isIndexedEntry(cached) ? undefined : skipReasonOf(cached);
      files.push({
        pe_id: root.id,
        relative_path: rel,
        name: basename(rel),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        indexed: isIndexedEntry(cached),
        ...(unindexedReason ? { reason: unindexedReason } : {}),
      });
    }
  };

  try {
    await walk(startDir);
  } catch {
    return { ok: false, code: 'STORAGE' };
  }

  files.sort((a, b) => compareText(a.relative_path, b.relative_path) || compareText(a.pe_id, b.pe_id));
  return {
    ok: true,
    data: {
      items: files.slice(offset, offset + limit),
      total: files.length,
      offset,
      limit,
    },
  };
}

/**
 * Search already-indexed file names across the given roots: partial match,
 * case-insensitive, matched against the basename only. Does not re-extract or
 * walk the filesystem; reads the per-root index cache written by content search.
 */
export async function searchKnowledgeFileNames(
  roots: readonly KnowledgeRootEntry[],
  query: string,
  limit: number,
  options: KnowledgeBrowseOptions
): Promise<KnowledgeBrowseResult<KnowledgeNameSearch>> {
  if (typeof query !== 'string' || query.length > 512) return { ok: false, code: 'INVALID' };
  const needle = query.trim().toLowerCase();
  if (!needle) return { ok: false, code: 'INVALID' };
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < MIN_NAME_SEARCH_LIMIT ||
    limit > MAX_NAME_SEARCH_LIMIT
  ) {
    return { ok: false, code: 'INVALID' };
  }
  if (!checkOptions(options)) return { ok: false, code: 'INVALID' };
  if (!Array.isArray(roots)) return { ok: false, code: 'INVALID' };

  const fs = options.fs ?? nodeKnowledgeFs;
  const cacheDir = resolve(options.userDataPath, KNOWLEDGE_DIR_NAME);
  const hits: KnowledgeNameHit[] = [];

  for (const root of roots) {
    if (!root || typeof root.id !== 'string' || typeof root.dir !== 'string') continue;
    let rootDir: string;
    try {
      rootDir = await rootPath(root.dir, fs);
    } catch {
      continue;
    }
    const cache = await readIndexCache(cacheDir, rootDir, fs);
    for (const [rel, entry] of cache) {
      if (!isIndexedEntry(entry)) continue;
      const name = basename(rel);
      if (!name.toLowerCase().includes(needle)) continue;
      hits.push({
        pe_id: root.id,
        relative_path: rel,
        name,
        size: typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : 0,
        mtimeMs: typeof entry.mtimeMs === 'number' && Number.isFinite(entry.mtimeMs) ? entry.mtimeMs : 0,
      });
    }
  }

  hits.sort(
    (a, b) =>
      compareText(a.name.toLowerCase(), b.name.toLowerCase()) ||
      compareText(a.pe_id, b.pe_id) ||
      compareText(a.relative_path, b.relative_path)
  );
  return { ok: true, data: { items: hits.slice(0, limit), total: hits.length } };
}
