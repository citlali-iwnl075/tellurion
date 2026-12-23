import { createHash } from 'node:crypto';
import rawCatalog from './catalog.json';
import { SKILL_CATALOG } from '../../shared/batch8/skillCatalog';

/**
 * Trusted skill catalogue (main process only).
 *
 * `catalog.json` is copied verbatim from the legacy aionui-extension
 * `skill_catalog/catalog.json`: every entry pins the GitHub repository, a
 * 40-hex commit, the folder inside that repository (`subdir`, empty for repo
 * root) and the sha256 of every file. Download URLs are always derived from
 * these fields; the renderer only ever sends an `id`, never a URL.
 *
 * Size limits are the same as the legacy Rust installer (`skill_catalog/mod.rs`):
 * 10 MiB per file, 50 MiB in total, 500 files per skill, 60 s per request.
 */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_FILES = 500;
export const DOWNLOAD_TIMEOUT_MS = 60_000;

export const SKILLS_DIR_NAME = 'skills';
export const STAGING_PREFIX = '.tmp-';
export const INSTALLED_RECORD_NAME = 'installed.json';
export const INSTALLED_RECORD_VERSION = 1;

const COMMIT_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// Windows refuses these names even with an extension (CON, NUL, COM1, ...).
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const ALLOWED_DOWNLOAD_HOST = 'raw.githubusercontent.com';
const CATALOG_ENTRY_KEYS = new Set([
  'repo',
  'commit',
  'subdir',
  'name',
  'license',
  'root_license',
  'files',
  'individual_files',
]);

export interface SkillCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly commit: string;
  readonly subdir: string;
  readonly license: string;
  readonly rootLicense: boolean;
  readonly individualFiles: boolean;
  /** Relative path inside the skill folder (or repo root for `LICENSE`) -> sha256 hex. */
  readonly files: Readonly<Record<string, string>>;
}

/** A single path component that is safe on Windows and POSIX. */
export function isSafePathSegment(segment: unknown): segment is string {
  if (typeof segment !== 'string') return false;
  if (segment.length === 0 || segment.length > 128) return false;
  if (segment === '.' || segment === '..') return false;
  if (!SEGMENT_RE.test(segment)) return false;
  if (segment.endsWith('.')) return false;
  if (WINDOWS_RESERVED_RE.test(segment)) return false;
  return true;
}

/** Relative POSIX path: no backslash, no absolute path, no drive letter, no `.`/`..` segments. */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 240) return false;
  if (value.includes('\\') || value.includes('\0')) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every(isSafePathSegment);
}

function isSafeRepoSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment.length <= 100 &&
    REPO_SEGMENT_RE.test(segment) &&
    !segment.endsWith('.') &&
    !WINDOWS_RESERVED_RE.test(segment)
  );
}

/** Splits `owner/repo` and rejects anything that could escape the raw URL layout. */
export function parseRepo(repo: unknown): { owner: string; name: string } | null {
  if (typeof repo !== 'string' || repo.length === 0 || repo.length > 200) return null;
  if (repo.includes('\\') || /\s/.test(repo)) return null;
  const parts = repo.split('/');
  if (parts.length !== 2) return null;
  const [owner, name] = parts;
  if (!owner || !name || !isSafeRepoSegment(owner) || !isSafeRepoSegment(name)) return null;
  return { owner, name };
}

/**
 * GitHub's official raw download URL for a pinned commit:
 * `https://raw.githubusercontent.com/<owner>/<repo>/<40-hex commit>/<safe path>`.
 * Only that exact shape is accepted (https, no port, no userinfo, no query/hash).
 */
export function isAllowedDownloadUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  // Our derived URLs never contain whitespace, control chars, backslashes or percent-escapes; refuse
  // them up front so WHATWG URL normalisation cannot turn `\` into `/` or `%2e%2e` into `..`.
  if (/[\s\u0000-\u001f\u007f\\%]/.test(value)) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname !== ALLOWED_DOWNLOAD_HOST || parsed.port !== '') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.search !== '' || parsed.hash !== '') return false;
  if (!parsed.pathname.startsWith('/')) return false;
  const segments = parsed.pathname.slice(1).split('/');
  if (segments.length < 4) return false;
  const [owner, repo, commit, ...rest] = segments;
  if (!owner || !repo || !commit || !isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) return false;
  if (!COMMIT_RE.test(commit)) return false;
  if (rest.length === 0) return false;
  return rest.every(isSafePathSegment);
}

/** Builds the only URL the store may download for `relative` inside `entry`. */
export function skillFileUrl(entry: SkillCatalogEntry, relative: string): string {
  if (!isSafeRelativePath(relative)) throw new Error(`Unsafe skill file path: ${relative}`);
  const repo = parseRepo(entry.repo);
  if (!repo) throw new Error(`Unsafe skill repo: ${String(entry.repo)}`);
  if (!COMMIT_RE.test(entry.commit)) throw new Error(`Unsafe skill commit: ${String(entry.commit)}`);

  let repoPath: string;
  if (entry.rootLicense && relative === 'LICENSE') {
    repoPath = relative;
  } else if (entry.subdir === '') {
    repoPath = relative;
  } else {
    if (!isSafeRelativePath(entry.subdir)) throw new Error(`Unsafe skill subdir: ${entry.subdir}`);
    repoPath = `${entry.subdir}/${relative}`;
  }

  const url = `https://${ALLOWED_DOWNLOAD_HOST}/${repo.owner}/${repo.name}/${entry.commit}/${repoPath}`;
  if (!isAllowedDownloadUrl(url)) throw new Error('Derived download URL is not allowed');
  return url;
}

/** Stable sha256 over the sorted `path + sha256` manifest; recorded in installed.json. */
export function skillEntryHash(entry: SkillCatalogEntry): string {
  const hash = createHash('sha256');
  for (const relative of Object.keys(entry.files).sort()) {
    hash.update(relative, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(entry.files[relative] ?? '', 'utf8');
    hash.update('\n', 'utf8');
  }
  return hash.digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates the raw catalogue against the display catalogue in
 * `shared/batch8/skillCatalog.ts` and throws on the first problem.
 */
export function validateCatalog(raw: unknown): Map<string, SkillCatalogEntry> {
  if (!isPlainObject(raw)) throw new Error('Skill catalog must be an object');
  const sharedById = new Map(SKILL_CATALOG.map((item) => [item.id, item] as const));
  const rawIds = Object.keys(raw);
  for (const id of rawIds) {
    if (!sharedById.has(id)) throw new Error(`Skill catalog has unknown id: ${id}`);
  }
  for (const id of sharedById.keys()) {
    if (!Object.prototype.hasOwnProperty.call(raw, id)) {
      throw new Error(`Skill catalog is missing id: ${id}`);
    }
  }

  const result = new Map<string, SkillCatalogEntry>();
  for (const [id, shared] of sharedById) {
    const rawEntry = raw[id];
    if (!isPlainObject(rawEntry)) throw new Error(`Skill ${id}: entry must be an object`);
    for (const key of Object.keys(rawEntry)) {
      if (!CATALOG_ENTRY_KEYS.has(key)) throw new Error(`Skill ${id}: unknown field ${key}`);
    }

    const name = rawEntry['name'];
    if (typeof name !== 'string' || name !== shared.skillName) {
      throw new Error(`Skill ${id}: name must match shared skillName`);
    }
    if (!isSafePathSegment(name)) throw new Error(`Skill ${id}: unsafe name`);

    const repo = rawEntry['repo'];
    if (!parseRepo(repo)) throw new Error(`Skill ${id}: invalid repo`);

    const commit = rawEntry['commit'];
    if (typeof commit !== 'string' || !COMMIT_RE.test(commit)) {
      throw new Error(`Skill ${id}: commit must be 40 lowercase hex chars`);
    }

    const subdir = rawEntry['subdir'];
    if (typeof subdir !== 'string' || (subdir !== '' && !isSafeRelativePath(subdir))) {
      throw new Error(`Skill ${id}: invalid subdir`);
    }

    const license = rawEntry['license'];
    if (typeof license !== 'string' || license.length === 0 || license.length > 80) {
      throw new Error(`Skill ${id}: invalid license`);
    }

    const rootLicense = rawEntry['root_license'] ?? false;
    if (typeof rootLicense !== 'boolean') throw new Error(`Skill ${id}: root_license must be boolean`);
    const individualFiles = rawEntry['individual_files'] ?? false;
    if (typeof individualFiles !== 'boolean') {
      throw new Error(`Skill ${id}: individual_files must be boolean`);
    }

    const rawFiles = rawEntry['files'];
    if (!isPlainObject(rawFiles)) throw new Error(`Skill ${id}: files must be an object`);
    const paths = Object.keys(rawFiles);
    if (paths.length === 0) throw new Error(`Skill ${id}: files must not be empty`);
    if (paths.length > MAX_FILES) throw new Error(`Skill ${id}: too many files`);

    const files: Record<string, string> = {};
    const seenLower = new Set<string>();
    for (const relative of paths) {
      if (!isSafeRelativePath(relative)) throw new Error(`Skill ${id}: unsafe file path ${relative}`);
      const lower = relative.toLowerCase();
      if (seenLower.has(lower)) throw new Error(`Skill ${id}: duplicate file path ${relative}`);
      seenLower.add(lower);
      const sha256 = rawFiles[relative];
      if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
        throw new Error(`Skill ${id}: invalid sha256 for ${relative}`);
      }
      files[relative] = sha256;
    }

    const entry: SkillCatalogEntry = {
      id,
      name,
      repo: repo as string,
      commit,
      subdir,
      license,
      rootLicense,
      individualFiles,
      files,
    };
    for (const relative of paths) skillFileUrl(entry, relative);
    result.set(id, entry);
  }
  return result;
}

/** The validated, frozen catalogue used by the main process. Built at import time. */
export const SKILL_CATALOG_BY_ID: ReadonlyMap<string, SkillCatalogEntry> = validateCatalog(rawCatalog);
export const SKILL_CATALOG_ENTRIES: readonly SkillCatalogEntry[] = [...SKILL_CATALOG_BY_ID.values()];

export function getSkillEntry(id: string): SkillCatalogEntry | null {
  return SKILL_CATALOG_BY_ID.get(id) ?? null;
}
