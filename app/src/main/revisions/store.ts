import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, relative } from 'node:path';
import type {
  KnowledgeExtractFs,
  KnowledgeFs,
  KnowledgeLocator,
  KnowledgeSection,
} from '../../shared/knowledge/types';
import type {
  RevisionClock,
  RevisionDiffLine,
  RevisionErrorCode,
  RevisionFile,
  RevisionFs,
  RevisionMeta,
  RevisionQueue,
  RevisionRestoreData,
  RevisionResult,
  RevisionSnapshotData,
  RevisionSource,
  RevisionStore,
  RevisionStoreOptions,
} from '../../shared/revisions/types';
import { errnoCode, renameWithRetry } from '../fsRetry';
import { extract, MAX_FILE_BYTES, supported } from '../knowledge/extract';
import { existingChild, nodeKnowledgeFs, rootPath } from '../knowledge/paths';
import { DiffTooLargeError, diffLineArrays, MAX_DIFF_TOTAL_LINES, splitLines } from './diff';
import { createRevisionQueue } from './queue';

/**
 * Per-file revision snapshots ("改 Office 文件看对比：快照／对比／恢复").
 *
 * Layout (one folder per real project root + normalized relative path):
 *   <userDataPath>/revisions/<sha256(realpath(root))>/<sha256(relativePath)>/
 *     <sha256(content)>   content blob, stored once per distinct content
 *     meta.json           { version: 1, entries: RevisionMeta[] } oldest first
 *
 * The main-process Office bridge additionally scopes the root by channel ID
 * and stores the normalized name in meta.json so it can list files without
 * walking a user's workspace. Shared project files keep a single write queue.
 *
 * Every write goes to a hidden temp file in the same folder and is then
 * renamed into place, so a crash never leaves a half-written blob or meta.
 * All operations on the same file (same store folder) — snapshot, list, read,
 * restore, diff — are serialised through one in-process queue keyed by that
 * folder, so concurrent callers can never interleave "read meta -> write meta
 * -> clean orphans" (restore's whole before-snapshot / overwrite / after-
 * snapshot sequence is a single queued unit). Different files still run in
 * parallel. This is an in-process queue only, not a cross-process lock.
 * All public methods return `{ok:true,data}` | `{ok:false,code}` and never
 * throw (only bad constructor options throw synchronously).
 */

export const REVISIONS_DIR_NAME = 'revisions';
export const META_FILE_NAME = 'meta.json';
const META_VERSION = 1;
const DEFAULT_MAX_PER_FILE = 50;
const DEFAULT_MAX_BYTES_PER_FILE = 200 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = MAX_FILE_BYTES;
const OFFICE_EXTENSIONS = new Set(['.docx', '.xlsx', '.pptx']);
const SOURCES: readonly RevisionSource[] = ['agent', 'user', 'restore'];
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

interface StoredMeta {
  version: 1;
  entries: RevisionMeta[];
  relativePath?: string;
}

class RevisionFailure extends Error {
  constructor(readonly code: RevisionErrorCode) {
    super(code);
    this.name = 'RevisionFailure';
  }
}

function fail(code: RevisionErrorCode): never {
  throw new RevisionFailure(code);
}

function isMissing(err: unknown): boolean {
  const code = errnoCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRevisionSource(value: unknown): value is RevisionSource {
  return typeof value === 'string' && (SOURCES as readonly string[]).includes(value);
}

export const validRevisionId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

function isRevisionMeta(value: unknown): value is RevisionMeta {
  if (!isRecord(value)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (typeof value.time !== 'number' || !Number.isFinite(value.time)) return false;
  if (typeof value.size !== 'number' || !Number.isInteger(value.size) || value.size < 0) return false;
  if (typeof value.sha256 !== 'string' || !SHA256_PATTERN.test(value.sha256)) return false;
  if (!isRevisionSource(value.source)) return false;
  if (value.note !== undefined && typeof value.note !== 'string') return false;
  return true;
}

function isStoredMeta(value: unknown): value is StoredMeta {
  if (!isRecord(value)) return false;
  if (value.version !== META_VERSION) return false;
  if (!Array.isArray(value.entries)) return false;
  return value.entries.every(isRevisionMeta);
}

function requireIntegerOption(value: number, name: string, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

function requirePositiveOption(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive number`);
  }
  return value;
}

function normalizeRelative(relativePath: string): string {
  if (typeof relativePath !== 'string' || relativePath.length === 0) fail('INVALID_PATH');
  if (relativePath.includes('\0') || relativePath.includes(':')) fail('INVALID_PATH');
  if (relativePath.startsWith('/') || relativePath.startsWith('\\') || /^[A-Za-z]:/.test(relativePath)) {
    fail('INVALID_PATH');
  }
  const parts: string[] = [];
  for (const part of relativePath.split(/[\\/]/)) {
    if (part === '' || part === '.') continue;
    if (part === '..') fail('INVALID_PATH');
    parts.push(part);
  }
  if (parts.length === 0) fail('INVALID_PATH');
  return parts.join('/');
}

function freshId(entries: readonly RevisionMeta[]): string {
  const used = new Set(entries.map((entry) => entry.id));
  for (;;) {
    const id = randomUUID();
    if (!used.has(id)) return id;
  }
}

function findEntry(entries: readonly RevisionMeta[], id: string): RevisionMeta | undefined {
  if (typeof id !== 'string' || id.length === 0) return undefined;
  return entries.find((entry) => entry.id === id);
}

/**
 * Retention: drop from the oldest removable entry (index 1) while the log is
 * over the entry count or total byte budget. Index 0 (the original version)
 * and the newest entry are never removed.
 */
function pruneEntries(
  entries: readonly RevisionMeta[],
  maxPerFile: number,
  maxBytesPerFile: number
): RevisionMeta[] {
  const kept = entries.slice();
  while (kept.length > maxPerFile && kept.length > 2) kept.splice(1, 1);
  let total = 0;
  for (const entry of kept) total += entry.size;
  while (total > maxBytesPerFile && kept.length > 2) {
    const [removed] = kept.splice(1, 1);
    total -= removed.size;
  }
  return kept;
}

function bufferExtractFs(buffer: Buffer): KnowledgeExtractFs {
  return {
    lstat: async () => ({
      isFile: () => true,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      size: buffer.length,
      mtimeMs: 0,
    }),
    readFile: async () => buffer,
  };
}

async function sectionsFor(file: string, buffer: Buffer): Promise<KnowledgeSection[]> {
  if (OFFICE_EXTENSIONS.has(extname(file).toLowerCase())) {
    try {
      return await extract(file, { fs: bufferExtractFs(buffer), maxBytes: buffer.length });
    } catch (err) {
      if (err instanceof RangeError && err.message === 'Document too large') fail('TOO_LARGE');
      return fail('CORRUPT');
    }
  }
  return [{ locator: { line: 1 }, text: buffer.toString('utf8') }];
}

function locatorKey(locator: KnowledgeLocator): string {
  if (locator.sheet !== undefined) return `sheet:${locator.sheet}`;
  if (locator.slide !== undefined) return `slide:${locator.slide}`;
  if (locator.page !== undefined) return `page:${locator.page}`;
  if (locator.line !== undefined) return `line:${locator.line}`;
  return '';
}

interface SectionGroup {
  locator: KnowledgeLocator;
  texts: string[];
}

function groupSections(sections: readonly KnowledgeSection[]): Map<string, SectionGroup> {
  const grouped = new Map<string, SectionGroup>();
  for (const section of sections) {
    const key = locatorKey(section.locator);
    const group = grouped.get(key);
    if (group) group.texts.push(section.text);
    else grouped.set(key, { locator: section.locator, texts: [section.text] });
  }
  return grouped;
}

/**
 * Compare two extracted documents section by section (each worksheet / slide
 * is its own group, so an inserted row in one sheet never shifts another).
 * Sections only in A are deletions, sections only in B are additions.
 * With `withSection` set (Office documents) every returned line carries the
 * locator of the section it came from; plain text files leave it unset.
 */
function diffSections(
  sectionsA: readonly KnowledgeSection[],
  sectionsB: readonly KnowledgeSection[],
  withSection: boolean
): RevisionDiffLine[] {
  const groupsA = groupSections(sectionsA);
  const groupsB = groupSections(sectionsB);
  const keys = [...groupsA.keys()];
  for (const key of groupsB.keys()) {
    if (!groupsA.has(key)) keys.push(key);
  }
  const pairs: Array<{ section?: KnowledgeLocator; a: string[]; b: string[] }> = [];
  let totalLines = 0;
  for (const key of keys) {
    const groupA = groupsA.get(key);
    const groupB = groupsB.get(key);
    const aLines = splitLines(groupA ? groupA.texts.join('\n') : '');
    const bLines = splitLines(groupB ? groupB.texts.join('\n') : '');
    totalLines += aLines.length + bLines.length;
    if (totalLines > MAX_DIFF_TOTAL_LINES) fail('TOO_LARGE');
    const locator = groupA?.locator ?? groupB?.locator;
    pairs.push({ section: withSection && locator ? locator : undefined, a: aLines, b: bLines });
  }
  const lines: RevisionDiffLine[] = [];
  try {
    for (const pair of pairs) {
      const part = diffLineArrays(pair.a, pair.b);
      if (!pair.section) {
        lines.push(...part);
        continue;
      }
      for (const line of part) {
        lines.push({ type: line.type, text: line.text, section: { ...pair.section } });
      }
    }
  } catch (err) {
    if (err instanceof DiffTooLargeError) return fail('TOO_LARGE');
    throw err;
  }
  return lines;
}

async function guard<T>(run: () => Promise<T>): Promise<RevisionResult<T>> {
  try {
    return { ok: true, data: await run() };
  } catch (err) {
    if (err instanceof RevisionFailure) return { ok: false, code: err.code };
    return { ok: false, code: 'STORAGE' };
  }
}

export function createRevisionStore(options: RevisionStoreOptions): RevisionStore {
  if (!options || typeof options.userDataPath !== 'string' || options.userDataPath.length === 0) {
    throw new TypeError('userDataPath must be a non-empty string');
  }
  const fsImpl: RevisionFs = options.fs ?? (nodeKnowledgeFs as unknown as RevisionFs);
  const clock: RevisionClock = options.clock ?? { now: () => Date.now() };
  const maxPerFile = requireIntegerOption(options.maxPerFile ?? DEFAULT_MAX_PER_FILE, 'maxPerFile', 2);
  const maxBytesPerFile = requirePositiveOption(
    options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE,
    'maxBytesPerFile'
  );
  const maxFileBytes = requirePositiveOption(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES, 'maxFileBytes');
  const queue: RevisionQueue = options.queue ?? createRevisionQueue();
  const revisionsDir = join(options.userDataPath, REVISIONS_DIR_NAME);
  // The paths helpers only use lstat/realpath; the cast bridges the wider writeFile.
  const knowledgeFs = fsImpl as unknown as KnowledgeFs;

  const channel = options.channelId;
  if (channel !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(channel)) throw new TypeError('Invalid channel');
  const projectDir = (rootDir: string) =>
    join(revisionsDir, sha256Hex(channel ? JSON.stringify([channel, rootDir]) : rootDir));
  const storeDir = (rootDir: string, normalized: string) => join(projectDir(rootDir), sha256Hex(normalized));

  // Two channels can point at the same physical file. Keep their histories
  // private, but never run concurrent restores or snapshots on the live file.
  function runWrite<T>(root: string, normalized: string, dir: string, task: () => Promise<T>) {
    if (!channel) return queue.run(dir, task);
    const name = join(root, normalized);
    const key = process.platform === 'win32' ? name.toLowerCase() : name;
    return queue.run('office:' + key, () => queue.run(dir, task));
  }

  // Do not follow a substituted directory in the private history either. Missing
  // directories are normal before the first snapshot of a document.
  async function checkHistoryDir(dir: string): Promise<void> {
    if (!channel) return;
    const dirs = dirname(dir) === revisionsDir ? [revisionsDir, dir] : [revisionsDir, dirname(dir), dir];
    for (const path of dirs) {
      try {
        const stat = await fsImpl.lstat(path);
        if (stat.isSymbolicLink() || !stat.isDirectory()) fail('INVALID_PATH');
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') return;
        throw err;
      }
    }
  }

  async function writeTempThenRename(dir: string, name: string, data: string | Buffer): Promise<void> {
    const temp = join(dir, `.${name}.tmp-${randomUUID()}`);
    try {
      await fsImpl.writeFile(temp, data, { mode: 0o600, flag: 'wx' });
      await renameWithRetry(fsImpl, temp, join(dir, name));
    } catch (err) {
      try {
        if (errnoCode(err) !== 'EEXIST') await fsImpl.rm(temp, { force: true });
      } catch {
        /* ignore cleanup failure; the original error is what matters */
      }
      throw err;
    }
  }

  async function readIndex(dir: string): Promise<StoredMeta> {
    await checkHistoryDir(dir);
    let raw: string;
    try {
      const file = join(dir, META_FILE_NAME);
      if (channel) {
        const st = await fsImpl.lstat(file);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) fail('CORRUPT');
      }
      raw = await fsImpl.readFile(file, 'utf8');
    } catch (err) {
      if (err instanceof RevisionFailure) throw err;
      if (isMissing(err)) return { version: 1, entries: [] };
      return fail('STORAGE');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fail('CORRUPT');
    }
    if (!isStoredMeta(parsed)) return fail('CORRUPT');
    if (channel && (typeof parsed.relativePath !== 'string' || sha256Hex(parsed.relativePath) !== basename(dir) ||
        parsed.entries.length > maxPerFile || new Set(parsed.entries.map(e => e.id)).size !== parsed.entries.length ||
        parsed.entries.some(e => e.size > maxFileBytes || !validRevisionId(e.id) || !Number.isSafeInteger(e.time) ||
          e.time < 0 || e.time > 8640000000000000 || (e.note?.length ?? 0) > 256 ||
          Object.keys(e).some(key => !['id','time','size','sha256','source','note'].includes(key))))) fail('CORRUPT');
    return parsed;
  }

  async function readMeta(dir: string): Promise<RevisionMeta[]> {
    return (await readIndex(dir)).entries;
  }

  async function writeMeta(dir: string, entries: readonly RevisionMeta[], normalized: string): Promise<void> {
    await checkHistoryDir(dir);
    await fsImpl.mkdir(dir, { recursive: true, mode: 0o700 });
    await checkHistoryDir(dir);
    const payload = `${JSON.stringify({ version: META_VERSION, entries, ...(channel ? { relativePath: normalized } : {}) }, null, 2)}\n`;
    await writeTempThenRename(dir, META_FILE_NAME, payload);
  }

  async function writeBlob(dir: string, sha256: string, buffer: Buffer): Promise<void> {
    await checkHistoryDir(dir);
    const blobPath = join(dir, sha256);
    try {
      const stat = await fsImpl.lstat(blobPath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        if (channel && (stat.size !== buffer.length || sha256Hex(await fsImpl.readFile(blobPath)) !== sha256)) fail('CORRUPT');
        return;
      }
      return fail('STORAGE');
    } catch (err) {
      if (err instanceof RevisionFailure) throw err;
      if (!isMissing(err)) throw err;
    }
    await fsImpl.mkdir(dir, { recursive: true, mode: 0o700 });
    await checkHistoryDir(dir);
    await writeTempThenRename(dir, sha256, buffer);
  }

  async function readBlob(dir: string, entry: RevisionMeta): Promise<Buffer> {
    let buffer: Buffer;
    try {
      const file = join(dir, entry.sha256);
      if (channel) {
        const st = await fsImpl.lstat(file);
        if (!st.isFile() || st.isSymbolicLink() || st.size !== entry.size || st.size > maxFileBytes) fail('CORRUPT');
      }
      buffer = await fsImpl.readFile(file);
    } catch {
      return fail('CORRUPT');
    }
    if (sha256Hex(buffer) !== entry.sha256) return fail('CORRUPT');
    return buffer;
  }

  async function cleanupOrphans(dir: string, entries: readonly RevisionMeta[]): Promise<void> {
    await checkHistoryDir(dir);
    const referenced = new Set(entries.map((entry) => entry.sha256));
    let dirents;
    try {
      dirents = await fsImpl.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isMissing(err)) return;
      throw err;
    }
    for (const dirent of dirents) {
      if (dirent.name === META_FILE_NAME || referenced.has(dirent.name)) continue;
      if (dirent.isDirectory() || (channel && !SHA256_PATTERN.test(dirent.name))) continue;
      try {
        await fsImpl.rm(join(dir, dirent.name), { force: true });
      } catch {
        /* best effort: an unreferenced leftover never breaks the store */
      }
    }
  }

  async function resolveRoot(root: string): Promise<string> {
    try {
      const real = await rootPath(root, knowledgeFs);
      if (channel && (relative(root, real) !== '' || (await fsImpl.lstat(root)).isSymbolicLink())) fail('INVALID_PATH');
      return real;
    } catch {
      return fail('INVALID_PATH');
    }
  }

  /** An existing regular file inside `rootDir`; symlinks and escapes are rejected. */
  async function resolveExistingFile(rootDir: string, relativePath: string): Promise<string> {
    let target: string;
    try {
      target = await existingChild(rootDir, relativePath, knowledgeFs);
    } catch (err) {
      if (isMissing(err)) return fail('NOT_FOUND');
      return fail('INVALID_PATH');
    }
    let stat;
    try {
      stat = await fsImpl.lstat(target);
    } catch (err) {
      if (isMissing(err)) return fail('NOT_FOUND');
      return fail('STORAGE');
    }
    if (stat.isSymbolicLink() || !stat.isFile() || (channel && 'nlink' in stat && stat.nlink !== 1)) return fail('INVALID_PATH');
    return target;
  }

  /** Resolve the store folder for (root, relativePath) without touching the file itself. */
  async function locateStoredPath(
    root: string,
    relativePath: string
  ): Promise<{ rootDir: string; normalized: string; dir: string }> {
    const normalized = normalizeRelative(relativePath);
    const rootDir = await resolveRoot(root);
    return { rootDir, normalized, dir: storeDir(rootDir, normalized) };
  }

  /**
   * Read-only path guard for list/read/diff. If the file still exists the
   * same no-symlink / inside-root rules apply; a deleted file keeps its log
   * readable (ENOENT is tolerated).
   */
  async function assertStoredPathSafe(rootDir: string, relativePath: string): Promise<void> {
    try {
      const target = await existingChild(rootDir, relativePath, knowledgeFs);
      const stat = await fsImpl.lstat(target);
      if (stat.isSymbolicLink()) fail('INVALID_PATH');
    } catch (err) {
      if (err instanceof RevisionFailure) throw err;
      if (!isMissing(err)) fail('INVALID_PATH');
    }
  }

  /** Core snapshot of an already validated regular file. */
  async function snapshotAt(
    rootDir: string,
    normalized: string,
    target: string,
    source: RevisionSource,
    note?: string
  ): Promise<RevisionSnapshotData> {
    let stat;
    try {
      stat = await fsImpl.lstat(target);
    } catch (err) {
      if (isMissing(err)) return fail('NOT_FOUND');
      return fail('STORAGE');
    }
    if (stat.isSymbolicLink() || !stat.isFile() || (channel && 'nlink' in stat && stat.nlink !== 1)) return fail('INVALID_PATH');
    if (stat.size > maxFileBytes) return fail('TOO_LARGE');
    let buffer: Buffer;
    try {
      buffer = await fsImpl.readFile(target);
    } catch (err) {
      if (isMissing(err)) return fail('NOT_FOUND');
      return fail('STORAGE');
    }
    if (buffer.length > maxFileBytes) return fail('TOO_LARGE');

    const sha256 = sha256Hex(buffer);
    const dir = storeDir(rootDir, normalized);
    const entries = await readMeta(dir);
    const latest = entries[entries.length - 1];
    if (latest && latest.sha256 === sha256) {
      if (channel) await readBlob(dir, latest);
      return { entry: latest, created: false };
    }

    const entry: RevisionMeta = {
      id: freshId(entries),
      time: clock.now(),
      size: buffer.length,
      sha256,
      source,
      ...(note !== undefined ? { note } : {}),
    };
    await writeBlob(dir, sha256, buffer);
    entries.push(entry);
    const kept = pruneEntries(entries, maxPerFile, maxBytesPerFile);
    await writeMeta(dir, kept, normalized);
    await cleanupOrphans(dir, kept);
    return { entry, created: true };
  }

  /** Atomic overwrite of the project file: temp file next to it, then rename. */
  async function overwriteTarget(target: string, content: Buffer, allowed?: () => Promise<boolean>): Promise<void> {
    const temp = join(dirname(target), `.${basename(target)}.tmp-${randomUUID()}`);
    try {
      await fsImpl.writeFile(temp, content, { mode: 0o600, flag: 'wx' });
      // Windows may delay a rename for an open Office document. Re-check on
      // every retry, including after the temporary output has been written.
      await renameWithRetry({
        async rename(from, to) {
          if (allowed && !await allowed()) fail('CHANGED');
          await fsImpl.rename(from, to);
        },
      }, temp, target);
    } catch (err) {
      try {
        if (errnoCode(err) !== 'EEXIST') await fsImpl.rm(temp, { force: true });
      } catch {
        /* ignore cleanup failure */
      }
      if (err instanceof RevisionFailure) throw err;
      return fail('STORAGE');
    }
  }

  return {
    files(root, maxDocuments = 4096) {
      return guard(async () => {
        const real = await resolveRoot(root);
        const folder = projectDir(real);
        const files: RevisionFile[] = [];
        await checkHistoryDir(folder);
        let dirs;
        try { dirs = await fsImpl.readdir(folder, { withFileTypes: true }); }
        catch (err) { if (isMissing(err)) return []; throw err; }
        if (dirs.length > Math.min(maxDocuments, 4096)) fail('TOO_LARGE');
        for (const item of dirs) {
          if (!item.isDirectory() || !SHA256_PATTERN.test(item.name)) continue;
          const dir = join(folder, item.name);
          const { relativePath, entries } = await queue.run(dir, () => readIndex(dir));
          if (!relativePath || !entries.length || normalizeRelative(relativePath) !== relativePath) continue;
          files.push({ relativePath, count: entries.length, latest: entries[entries.length - 1] });
        }
        return files.sort((a, b) => b.latest.time - a.latest.time);
      });
    },

    snapshot(root, relativePath, source, note) {
      return guard(async () => {
        if (!isRevisionSource(source)) return fail('INVALID_INPUT');
        if (note !== undefined && (typeof note !== 'string' || (channel && note.length > 256))) return fail('INVALID_INPUT');
        const normalized = normalizeRelative(relativePath);
        const rootDir = await resolveRoot(root);
        const dir = storeDir(rootDir, normalized);
        return runWrite(rootDir, normalized, dir, async () => {
          const target = await resolveExistingFile(rootDir, relativePath);
          return snapshotAt(rootDir, normalized, target, source, note);
        });
      });
    },

    list(root, relativePath) {
      return guard(async () => {
        const { rootDir, dir } = await locateStoredPath(root, relativePath);
        return queue.run(dir, async () => {
          await assertStoredPathSafe(rootDir, relativePath);
          const entries = await readMeta(dir);
          return entries.slice().reverse();
        });
      });
    },

    read(root, relativePath, id) {
      return guard(async () => {
        const { rootDir, dir } = await locateStoredPath(root, relativePath);
        return queue.run(dir, async () => {
          await assertStoredPathSafe(rootDir, relativePath);
          const entries = await readMeta(dir);
          const entry = findEntry(entries, id);
          if (!entry) return fail('NOT_FOUND');
          return readBlob(dir, entry);
        });
      });
    },

    restore(root, relativePath, id, beforeReplace) {
      return guard(async () => {
        const normalized = normalizeRelative(relativePath);
        const rootDir = await resolveRoot(root);
        const dir = storeDir(rootDir, normalized);
        // The whole three-step sequence is one queued unit for this file.
        return runWrite(rootDir, normalized, dir, async () => {
          const target = await resolveExistingFile(rootDir, relativePath);
          const entries = await readMeta(dir);
          const entry = findEntry(entries, id);
          if (!entry) return fail('NOT_FOUND');
          const content = await readBlob(dir, entry);
          if (content.length > maxFileBytes) return fail('TOO_LARGE');

          // 1. Keep the current state on record (source 'user'), then
          // 2. atomically overwrite the project file and
          // 3. record the restored content (source 'restore').
          const before = await snapshotAt(rootDir, normalized, target, 'user');
          await overwriteTarget(target, content, beforeReplace && (() => beforeReplace(before.entry)));
          const restored = await snapshotAt(rootDir, normalized, target, 'restore');
          return { before: before.entry, restored: restored.entry } satisfies RevisionRestoreData;
        });
      });
    },

    diff(root, relativePath, idA, idB) {
      return guard(async () => {
        const { rootDir, normalized, dir } = await locateStoredPath(root, relativePath);
        return queue.run(dir, async () => {
          await assertStoredPathSafe(rootDir, relativePath);
          // Knowledge can extract PDF pages, but revisions only compare text and Office sections.
          if (!supported(normalized) || extname(normalized).toLowerCase() === '.pdf') return fail('UNSUPPORTED');
          const entries = await readMeta(dir);
          const entryA = findEntry(entries, idA);
          const entryB = idB === null ? null : findEntry(entries, idB);
          if (!entryA || entryB === undefined) return fail('NOT_FOUND');
          const bufferA = await readBlob(dir, entryA);
          let bufferB: Buffer;
          if (entryB) {
            bufferB = await readBlob(dir, entryB);
          } else {
            const target = await resolveExistingFile(rootDir, relativePath);
            if ((await fsImpl.lstat(target)).size > maxFileBytes) fail('TOO_LARGE');
            bufferB = await fsImpl.readFile(target);
            if (bufferB.length > maxFileBytes) fail('TOO_LARGE');
          }
          const sectionsA = await sectionsFor(normalized, bufferA);
          const sectionsB = await sectionsFor(normalized, bufferB);
          const withSection = OFFICE_EXTENSIONS.has(extname(normalized).toLowerCase());
          return diffSections(sectionsA, sectionsB, withSection);
        });
      });
    },
  };
}
