import { createHash, randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DOWNLOAD_TIMEOUT_MS,
  INSTALLED_RECORD_NAME,
  INSTALLED_RECORD_VERSION,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_TOTAL_BYTES,
  SKILLS_DIR_NAME,
  SKILL_CATALOG_ENTRIES,
  STAGING_PREFIX,
  isAllowedDownloadUrl,
  isSafePathSegment,
  isSafeRelativePath,
  skillEntryHash,
  skillFileUrl,
  type SkillCatalogEntry,
} from './catalog';
import {
  localSkillId,
  parseLocalSkillId,
  type LocalSkillInput,
  type LocalSkillResult,
  type LocalSkillSummary,
} from '../../shared/skills/localSkill';
import { createLocalSkillStore } from './localSkillStore';

/**
 * Tellurion's own skill library (main process only).
 *
 * Everything the renderer sends is an `id` from the pinned catalogue; download
 * URLs are derived from that catalogue (GitHub raw URLs pinned to a 40-hex
 * commit) and every file must match its sha256 before the staging folder
 * `.tmp-<random>` is renamed to `<userData>/skills/<skillName>/`.
 */

export type SkillStoreErrorCode =
  | 'UNKNOWN_SKILL'
  | 'BUSY'
  | 'CONFLICT'
  | 'HASH_MISMATCH'
  | 'LIMIT'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'STORAGE'
  | 'INVALID_CATALOG'
  // S194 (#122): local user-authored skills
  | 'INVALID_NAME'
  | 'INVALID_DESCRIPTION'
  | 'INVALID_CONTENT'
  | 'TOO_LARGE';

export type SkillStoreResult<T> = { ok: true; data: T } | { ok: false; code: SkillStoreErrorCode };

export interface SkillListEntry {
  id: string;
  name: string;
  commit: string;
  fileCount: number;
  installed: boolean;
  /** S194 (#122): present only on local custom skills (`'local'`; no catalogue pin / sha256). */
  source?: 'local';
  /** S194 (#122): short description, present only on local custom skills. */
  description?: string;
}

export interface SkillInstallData {
  id: string;
  name: string;
}

export interface SkillRemoveData {
  id: string;
  removed: boolean;
}

export interface SkillStore {
  list(): Promise<SkillStoreResult<SkillListEntry[]>>;
  install(id: string): Promise<SkillStoreResult<SkillInstallData>>;
  remove(id: string): Promise<SkillStoreResult<SkillRemoveData>>;
  /** S194 (#122): save a message as a local custom skill (`<userData>/skills/<name>/SKILL.md`). */
  createLocal(input: LocalSkillInput): Promise<SkillStoreResult<LocalSkillSummary>>;
}

/** Minimal fetch response shape we rely on (the global `Response` satisfies it). */
export interface SkillFetchResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  body?: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel?(): Promise<unknown>;
      releaseLock?(): void;
    };
  } | null;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export type SkillFetch = (
  url: string,
  init: { method: 'GET'; redirect: 'error'; signal: AbortSignal; headers: Record<string, string> }
) => Promise<SkillFetchResponse>;

/** Narrow fs surface so tests can inject a failing filesystem without mocking node:fs. */
export interface SkillFsStat {
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface SkillFs {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  readdir(path: string): Promise<string[]>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
  lstat(path: string): Promise<SkillFsStat>;
}

const nodeFs: SkillFs = {
  mkdir: (path, options) => fsp.mkdir(path, options),
  readdir: (path) => fsp.readdir(path),
  readFile: (path, encoding) => fsp.readFile(path, encoding),
  writeFile: (path, data) => fsp.writeFile(path, data),
  rename: (oldPath, newPath) => fsp.rename(oldPath, newPath),
  rm: (path, options) => fsp.rm(path, options),
  lstat: async (path) => {
    const stat = await fsp.lstat(path);
    return { isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
  },
};

export interface SkillStoreOptions {
  /** Usually `app.getPath('userData')`; the library lives in `<userDataPath>/skills/`. */
  userDataPath: string;
  fetch?: SkillFetch;
  fs?: SkillFs;
  /** Defaults to the pinned catalogue; tests inject a tiny catalogue with known hashes. */
  catalog?: readonly SkillCatalogEntry[];
  randomName?: () => string;
  now?: () => Date;
  timeoutMs?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
}

class StoreError extends Error {
  constructor(readonly code: SkillStoreErrorCode) {
    super(code);
    this.name = 'SkillStoreError';
  }
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isAlreadyExists(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === 'EEXIST' || code === 'ENOTEMPTY';
}

function mapError(error: unknown): SkillStoreErrorCode {
  if (error instanceof StoreError) return error.code;
  if (isAlreadyExists(error)) return 'CONFLICT';
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === 'ETIMEDOUT') return 'TIMEOUT';
  }
  return 'STORAGE';
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  return !rel.split(sep).some((segment) => segment === '..');
}

/** True when `candidate` is strictly inside `root` (no `..` escape, not equal to `root`). */
export function isPathInside(root: string, candidate: string): boolean {
  return isInside(root, candidate);
}

/**
 * Resolves `<skillsRoot>/<name>` and refuses anything that is not a plain
 * single path component staying directly inside `skillsRoot`.
 */
export function resolveSkillDir(skillsRoot: string, name: string): string | null {
  if (typeof name !== 'string' || !isSafePathSegment(name)) return null;
  const root = resolve(skillsRoot);
  const target = resolve(root, name);
  if (dirname(target) !== root) return null;
  if (!isInside(root, target)) return null;
  return target;
}

function resolveInside(root: string, relativePath: string): string | null {
  if (!isSafeRelativePath(relativePath)) return null;
  const rootAbs = resolve(root);
  const dest = resolve(rootAbs, ...relativePath.split('/'));
  if (!isInside(rootAbs, dest)) return null;
  return dest;
}

export interface InstalledRecord {
  version: number;
  id: string;
  name: string;
  commit: string;
  hash: string;
  fileCount: number;
  installedAt: string;
}

function parseInstalledRecord(text: string): InstalledRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record['version'] !== INSTALLED_RECORD_VERSION) return null;
  if (
    typeof record['id'] !== 'string' ||
    typeof record['name'] !== 'string' ||
    typeof record['commit'] !== 'string' ||
    typeof record['hash'] !== 'string' ||
    typeof record['fileCount'] !== 'number' ||
    !Number.isInteger(record['fileCount'])
  ) {
    return null;
  }
  return {
    version: INSTALLED_RECORD_VERSION,
    id: record['id'],
    name: record['name'],
    commit: record['commit'],
    hash: record['hash'],
    fileCount: record['fileCount'],
    installedAt: typeof record['installedAt'] === 'string' ? record['installedAt'] : '',
  };
}

/** Minimal filesystem surface needed to check whether a skill is installed and verified. */
export interface InstalledSkillFs {
  lstat(path: string): Promise<SkillFsStat>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
}

export type InstalledSkillStatus = 'installed' | 'not_installed' | 'unverified';

export interface InstalledSkillInspection {
  status: InstalledSkillStatus;
  record: InstalledRecord | null;
}

async function lstatMaybeWith(fsImpl: InstalledSkillFs, path: string): Promise<SkillFsStat | null> {
  try {
    return await fsImpl.lstat(path);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/**
 * The single source of truth for "is this skill installed and intact?": used by
 * `createSkillStore().list()` and by the skill delivery copy helper, so both
 * always agree on the installed.json (commit/hash) check.
 */
export async function inspectInstalledSkill(
  fsImpl: InstalledSkillFs,
  skillsRoot: string,
  entry: SkillCatalogEntry
): Promise<InstalledSkillInspection> {
  const dir = resolveSkillDir(skillsRoot, entry.name);
  if (!dir) return { status: 'unverified', record: null };
  const stat = await lstatMaybeWith(fsImpl, dir);
  if (!stat) return { status: 'not_installed', record: null };
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { status: 'unverified', record: null };
  let record: InstalledRecord | null = null;
  try {
    record = parseInstalledRecord(await fsImpl.readFile(join(dir, INSTALLED_RECORD_NAME), 'utf8'));
  } catch {
    record = null;
  }
  if (
    record !== null &&
    record.id === entry.id &&
    record.name === entry.name &&
    record.commit === entry.commit &&
    record.hash === skillEntryHash(entry)
  ) {
    return { status: 'installed', record };
  }
  return { status: 'unverified', record: null };
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readBodyLimited(
  response: SkillFetchResponse,
  maxBytes: number,
  timedOut: () => boolean
): Promise<Uint8Array> {
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        let step: { done: boolean; value?: Uint8Array };
        try {
          step = await reader.read();
        } catch {
          throw new StoreError(timedOut() ? 'TIMEOUT' : 'NETWORK');
        }
        if (step.done) break;
        const value = step.value;
        if (value !== undefined) {
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          total += chunk.byteLength;
          if (total > maxBytes) {
            try {
              await reader.cancel?.();
            } catch {
              /* ignore */
            }
            throw new StoreError('LIMIT');
          }
          chunks.push(chunk);
        }
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        /* ignore */
      }
    }
    return concatChunks(chunks, total);
  }
  if (typeof response.arrayBuffer === 'function') {
    let buffer: ArrayBuffer;
    try {
      buffer = await response.arrayBuffer();
    } catch {
      throw new StoreError(timedOut() ? 'TIMEOUT' : 'NETWORK');
    }
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) throw new StoreError('LIMIT');
    return bytes;
  }
  throw new StoreError('NETWORK');
}

async function downloadBytes(
  fetchImpl: SkillFetch,
  url: string,
  maxBytes: number,
  timeoutMs: number
): Promise<Uint8Array> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new StoreError('TIMEOUT'));
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    const handle = timer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  });

  const work = (async (): Promise<Uint8Array> => {
    let response: SkillFetchResponse;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
        headers: { accept: 'application/octet-stream' },
      });
    } catch {
      throw new StoreError(timedOut ? 'TIMEOUT' : 'NETWORK');
    }
    if (!response || response.ok !== true) throw new StoreError('NETWORK');
    if (typeof response.status === 'number' && (response.status < 200 || response.status > 299)) {
      throw new StoreError('NETWORK');
    }
    const declaredHeader = response.headers?.get?.('content-length');
    if (typeof declaredHeader === 'string' && declaredHeader.trim() !== '') {
      const declared = Number(declaredHeader);
      if (!Number.isFinite(declared) || declared < 0) throw new StoreError('NETWORK');
      if (declared > maxBytes) throw new StoreError('LIMIT');
    }
    return readBodyLimited(response, maxBytes, () => timedOut);
  })();

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createSkillStore(options: SkillStoreOptions): SkillStore {
  if (typeof options.userDataPath !== 'string' || options.userDataPath.length === 0) {
    throw new TypeError('createSkillStore: userDataPath is required');
  }
  const fsImpl: SkillFs = options.fs ?? nodeFs;
  const fetchImpl = (options.fetch ?? (globalThis.fetch as unknown as SkillFetch)) as SkillFetch;
  const skillsRoot = resolve(options.userDataPath, SKILLS_DIR_NAME);
  const randomName = options.randomName ?? (() => randomBytes(8).toString('hex'));
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const maxFiles = options.maxFiles ?? MAX_FILES;

  const entries: readonly SkillCatalogEntry[] = options.catalog ?? SKILL_CATALOG_ENTRIES;
  const byId = new Map<string, SkillCatalogEntry>();
  for (const entry of entries) {
    if (byId.has(entry.id)) throw new Error(`Duplicate skill id in catalog: ${entry.id}`);
    byId.set(entry.id, entry);
  }

  const localStore = createLocalSkillStore({ skillsRoot, fs: fsImpl, catalog: entries, now, randomName });

  let busy = false;

  async function lstatMaybe(path: string): Promise<SkillFsStat | null> {
    try {
      return await fsImpl.lstat(path);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async function list(): Promise<SkillStoreResult<SkillListEntry[]>> {
    try {
      const rootStat = await lstatMaybe(skillsRoot);
      if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
        return { ok: false, code: 'STORAGE' };
      }
      const data: SkillListEntry[] = [];
      for (const entry of entries) {
        let installed = false;
        if (rootStat) {
          const inspection = await inspectInstalledSkill(fsImpl, skillsRoot, entry);
          installed = inspection.status === 'installed';
        }
        data.push({
          id: entry.id,
          name: entry.name,
          commit: entry.commit,
          fileCount: Object.keys(entry.files).length,
          installed,
        });
      }
      // S194 (#122): local custom skills follow the catalogue entries, marked `source: 'local'`.
      // A broken local index never hides the catalogue: the page just loses its local section.
      const local = await localStore.list();
      if (local.ok) {
        for (const item of local.data) {
          data.push({
            id: localSkillId(item.name),
            name: item.name,
            commit: '',
            fileCount: 1,
            installed: true,
            source: 'local',
            description: item.description,
          });
        }
      }
      return { ok: true, data };
    } catch (error) {
      return { ok: false, code: mapError(error) };
    }
  }

  async function installEntry(entry: SkillCatalogEntry): Promise<SkillStoreResult<SkillInstallData>> {
    const relativePaths = Object.keys(entry.files).sort();
    if (relativePaths.length === 0 || relativePaths.length > maxFiles) {
      return { ok: false, code: 'LIMIT' };
    }
    const jobs: Array<{ relative: string; url: string; sha256: string }> = [];
    for (const relativePath of relativePaths) {
      if (!isSafeRelativePath(relativePath)) return { ok: false, code: 'INVALID_CATALOG' };
      let url: string;
      try {
        url = skillFileUrl(entry, relativePath);
      } catch {
        return { ok: false, code: 'INVALID_CATALOG' };
      }
      if (!isAllowedDownloadUrl(url)) return { ok: false, code: 'INVALID_CATALOG' };
      jobs.push({ relative: relativePath, url, sha256: entry.files[relativePath] ?? '' });
    }
    const target = resolveSkillDir(skillsRoot, entry.name);
    if (!target) return { ok: false, code: 'INVALID_CATALOG' };

    let staging: string | null = null;
    let created = false;
    let renamed = false;
    try {
      if (typeof fetchImpl !== 'function') return { ok: false, code: 'NETWORK' };
      const rootStat = await lstatMaybe(skillsRoot);
      if (rootStat) {
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          return { ok: false, code: 'STORAGE' };
        }
      } else {
        await fsImpl.mkdir(skillsRoot, { recursive: true });
      }
      const existing = await lstatMaybe(target);
      if (existing) return { ok: false, code: 'CONFLICT' };

      for (let attempt = 0; attempt < 5 && staging === null; attempt += 1) {
        const candidate = resolveSkillDir(skillsRoot, `${STAGING_PREFIX}${randomName()}`);
        if (!candidate) return { ok: false, code: 'STORAGE' };
        const taken = await lstatMaybe(candidate);
        if (taken) continue;
        try {
          await fsImpl.mkdir(candidate);
          staging = candidate;
          created = true;
        } catch (error) {
          if (isAlreadyExists(error)) continue;
          throw error;
        }
      }
      if (staging === null) return { ok: false, code: 'STORAGE' };

      let totalBytes = 0;
      for (const job of jobs) {
        const remainingTotal = maxTotalBytes - totalBytes;
        if (remainingTotal <= 0) return { ok: false, code: 'LIMIT' };
        const maxForThis = Math.min(maxFileBytes, remainingTotal);
        const bytes = await downloadBytes(fetchImpl, job.url, maxForThis, timeoutMs);
        if (bytes.byteLength > maxFileBytes || totalBytes + bytes.byteLength > maxTotalBytes) {
          return { ok: false, code: 'LIMIT' };
        }
        totalBytes += bytes.byteLength;
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== job.sha256) return { ok: false, code: 'HASH_MISMATCH' };
        const dest = resolveInside(staging, job.relative);
        if (dest === null) return { ok: false, code: 'INVALID_CATALOG' };
        await fsImpl.mkdir(dirname(dest), { recursive: true });
        await fsImpl.writeFile(dest, bytes);
      }

      const record: InstalledRecord = {
        version: INSTALLED_RECORD_VERSION,
        id: entry.id,
        name: entry.name,
        commit: entry.commit,
        hash: skillEntryHash(entry),
        fileCount: jobs.length,
        installedAt: now().toISOString(),
      };
      await fsImpl.writeFile(join(staging, INSTALLED_RECORD_NAME), `${JSON.stringify(record, null, 2)}\n`);
      await fsImpl.rename(staging, target);
      renamed = true;
      staging = null;
      return { ok: true, data: { id: entry.id, name: entry.name } };
    } catch (error) {
      return { ok: false, code: mapError(error) };
    } finally {
      if (staging !== null && created && !renamed) {
        try {
          await fsImpl.rm(staging, { recursive: true, force: true });
        } catch {
          /* best effort cleanup */
        }
      }
    }
  }

  async function install(id: string): Promise<SkillStoreResult<SkillInstallData>> {
    const entry = byId.get(id);
    if (!entry) return { ok: false, code: 'UNKNOWN_SKILL' };
    if (busy) return { ok: false, code: 'BUSY' };
    busy = true;
    try {
      return await installEntry(entry);
    } catch (error) {
      return { ok: false, code: mapError(error) };
    } finally {
      busy = false;
    }
  }

  async function remove(id: string): Promise<SkillStoreResult<SkillRemoveData>> {
    // S194 (#122): `local:<name>` removes a local custom skill (folder + index entry).
    const localName = parseLocalSkillId(id);
    if (localName !== null) {
      const result: LocalSkillResult<{ removed: boolean }> = await localStore.remove(localName);
      if (!result.ok) return { ok: false, code: result.code };
      return { ok: true, data: { id, removed: result.data.removed } };
    }
    const entry = byId.get(id);
    if (!entry) return { ok: false, code: 'UNKNOWN_SKILL' };
    const target = resolveSkillDir(skillsRoot, entry.name);
    if (!target) return { ok: false, code: 'INVALID_CATALOG' };
    try {
      const rootStat = await lstatMaybe(skillsRoot);
      if (!rootStat) return { ok: true, data: { id: entry.id, removed: false } };
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { ok: false, code: 'STORAGE' };
      }
      const stat = await lstatMaybe(target);
      if (!stat) return { ok: true, data: { id: entry.id, removed: false } };
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, code: 'CONFLICT' };
      }
      if (!isInside(resolve(skillsRoot), target)) return { ok: false, code: 'INVALID_CATALOG' };
      await fsImpl.rm(target, { recursive: true, force: true });
      return { ok: true, data: { id: entry.id, removed: true } };
    } catch (error) {
      return { ok: false, code: mapError(error) };
    }
  }

  async function createLocal(input: LocalSkillInput): Promise<SkillStoreResult<LocalSkillSummary>> {
    return localStore.create(input);
  }

  return { list, install, remove, createLocal };
}
