import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import type { KnowledgeClock, KnowledgeFs } from '../../shared/knowledge/types';
import { renameWithRetry } from '../fsRetry';
import { nodeKnowledgeFs, rootPath } from './paths';

/**
 * User-added knowledge folders ("資料庫" roots).
 *
 * Stored in `<userDataPath>/knowledge/roots.json`:
 *   { version: 1, roots: [{ id, dir, name, addedAt }] }
 *
 * - `add(dir)` validates through `paths.rootPath` (local absolute, not a
 *   drive root, an existing directory), then stores the real path.
 * - The same real path is never added twice; the original entry is returned.
 * - At most `MAX_ROOTS` (20) folders.
 * - A corrupt file is treated as an empty list but is never overwritten:
 *   every operation returns `{ ok: false, code: 'CORRUPT' }` so the caller
 *   can decide what to do with the original file.
 * - Writes go to a temp file in the same folder and are renamed over the
 *   real file. All operations are serialised in one FIFO queue.
 */

export const KNOWLEDGE_ROOTS_DIR_NAME = 'knowledge';
export const KNOWLEDGE_ROOTS_FILE = 'roots.json';
export const MAX_ROOTS = 20;
const ROOTS_VERSION = 1;

export interface KnowledgeRootEntry {
  id: string;
  /** Real path of the folder (as returned by `realpath`). */
  dir: string;
  /** Display name: the folder's base name. */
  name: string;
  /** Clock time (ms) when the folder was added. */
  addedAt: number;
}

export type KnowledgeRootsErrorCode =
  | 'INVALID_PATH'
  | 'INVALID_INPUT'
  | 'LIMIT'
  | 'NOT_FOUND'
  | 'CORRUPT'
  | 'STORAGE';

export type KnowledgeRootsResult<T> = { ok: true; data: T } | { ok: false; code: KnowledgeRootsErrorCode };

export interface KnowledgeRootsOptions {
  /** roots.json lives in `<userDataPath>/knowledge/`. */
  userDataPath: string;
  fs?: KnowledgeFs;
  clock?: KnowledgeClock;
}

export interface KnowledgeRootsStore {
  /** Validate and add a folder; duplicate real paths return the existing entry. */
  add(dir: string): Promise<KnowledgeRootsResult<KnowledgeRootEntry>>;
  /** Remove one entry by id. */
  remove(id: string): Promise<KnowledgeRootsResult<{ id: string; removed: true }>>;
  /** Current entries, oldest first (fresh copies). */
  list(): Promise<KnowledgeRootsResult<KnowledgeRootEntry[]>>;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function validEntry(value: unknown): value is KnowledgeRootEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    entry.id.length > 0 &&
    typeof entry.dir === 'string' &&
    entry.dir.length > 0 &&
    typeof entry.name === 'string' &&
    typeof entry.addedAt === 'number' &&
    Number.isFinite(entry.addedAt)
  );
}

export function createKnowledgeRoots(options: KnowledgeRootsOptions): KnowledgeRootsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: KnowledgeFs = options.fs ?? nodeKnowledgeFs;
  const clock: KnowledgeClock = options.clock ?? { now: () => Date.now() };
  const cacheDir = resolve(options.userDataPath, KNOWLEDGE_ROOTS_DIR_NAME);
  const filePath = join(cacheDir, KNOWLEDGE_ROOTS_FILE);

  /** Cached entries; `null` until the file has been read once. */
  let entries: KnowledgeRootEntry[] | null = null;
  /** True once the file on disk was found to be corrupt (sticky, never overwritten). */
  let corrupt = false;
  let queue: Promise<unknown> = Promise.resolve();

  /** Never rejects: returns a failure result instead. */
  async function load(): Promise<KnowledgeRootsResult<KnowledgeRootEntry[]>> {
    if (corrupt) return { ok: false, code: 'CORRUPT' };
    if (entries) return { ok: true, data: entries };
    let raw: string;
    try {
      raw = await fsImpl.readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        entries = [];
        return { ok: true, data: entries };
      }
      return { ok: false, code: 'STORAGE' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      corrupt = true;
      return { ok: false, code: 'CORRUPT' };
    }
    const saved = parsed as { version?: unknown; roots?: unknown } | null;
    if (
      !saved ||
      typeof saved !== 'object' ||
      saved.version !== ROOTS_VERSION ||
      !Array.isArray(saved.roots) ||
      !saved.roots.every(validEntry)
    ) {
      corrupt = true;
      return { ok: false, code: 'CORRUPT' };
    }
    entries = saved.roots.map((entry) => ({
      id: entry.id,
      dir: entry.dir,
      name: entry.name,
      addedAt: entry.addedAt,
    }));
    return { ok: true, data: entries };
  }

  /** Atomic write; returns false on failure (temp file cleaned up). */
  async function save(next: KnowledgeRootEntry[]): Promise<boolean> {
    const tmp = join(dirname(filePath), `.${KNOWLEDGE_ROOTS_FILE}.${randomUUID()}.tmp`);
    const body = JSON.stringify({ version: ROOTS_VERSION, roots: next });
    try {
      await fsImpl.mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      await fsImpl.writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
      // Windows may hold roots.json briefly (antivirus, indexer): retry EPERM/EBUSY/EACCES.
      await renameWithRetry(fsImpl, tmp, filePath);
      return true;
    } catch {
      await fsImpl.rm(tmp, { force: true }).catch((): undefined => undefined);
      return false;
    }
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function list(): Promise<KnowledgeRootsResult<KnowledgeRootEntry[]>> {
    return enqueue(async () => {
      const loaded = await load();
      if (!loaded.ok) return loaded;
      return { ok: true, data: loaded.data.map((entry) => ({ ...entry })) };
    });
  }

  function add(dir: string): Promise<KnowledgeRootsResult<KnowledgeRootEntry>> {
    if (typeof dir !== 'string' || !dir.trim()) return Promise.resolve({ ok: false, code: 'INVALID_PATH' });
    return enqueue(async () => {
      const loaded = await load();
      if (!loaded.ok) return loaded;
      let real: string;
      try {
        real = await rootPath(dir, fsImpl);
      } catch {
        return { ok: false, code: 'INVALID_PATH' };
      }
      const existing = loaded.data.find((entry) => samePath(entry.dir, real));
      if (existing) return { ok: true, data: { ...existing } };
      if (loaded.data.length >= MAX_ROOTS) return { ok: false, code: 'LIMIT' };
      const entry: KnowledgeRootEntry = {
        id: randomUUID(),
        dir: real,
        name: basename(real),
        addedAt: clock.now(),
      };
      const next = [...loaded.data, entry];
      if (!(await save(next))) return { ok: false, code: 'STORAGE' };
      entries = next;
      return { ok: true, data: { ...entry } };
    });
  }

  function remove(id: string): Promise<KnowledgeRootsResult<{ id: string; removed: true }>> {
    if (typeof id !== 'string' || !id) return Promise.resolve({ ok: false, code: 'INVALID_INPUT' });
    return enqueue(async () => {
      const loaded = await load();
      if (!loaded.ok) return loaded;
      if (!loaded.data.some((entry) => entry.id === id)) return { ok: false, code: 'NOT_FOUND' };
      const next = loaded.data.filter((entry) => entry.id !== id);
      if (!(await save(next))) return { ok: false, code: 'STORAGE' };
      entries = next;
      return { ok: true, data: { id, removed: true } };
    });
  }

  return { add, remove, list };
}
