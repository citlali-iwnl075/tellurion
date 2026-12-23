import * as fsp from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  INSTALLED_RECORD_NAME,
  SKILL_CATALOG_ENTRIES,
  isSafePathSegment,
  type SkillCatalogEntry,
} from './catalog';
import {
  inspectInstalledSkill,
  isPathInside,
  resolveSkillDir,
  type SkillFsStat,
} from './skillStore';
import { LOCAL_SKILL_FILE, isValidLocalSkillName } from '../../shared/skills/localSkill';

/**
 * Delivers installed skills from Tellurion's own library into a task working
 * directory so a CLI partner can pick them up without touching user-global
 * settings:
 *
 *   claude        -> <taskCwd>/.claude/skills/<skillName>/
 *   codex / agy   -> <taskCwd>/.agents/skills/<skillName>/
 *
 * Only skills whose S29 installed.json still matches the pinned catalogue
 * (commit + manifest hash, via `inspectInstalledSkill`) are copied. The
 * `installed.json` record itself is never copied, symlinks are refused on both
 * sides and every destination is re-checked to stay inside `taskCwd`.
 */

export type SkillDeliveryCli = 'claude' | 'codex' | 'agy' | 'gemini';

export type SkillDeliverySkipReason =
  | 'UNSUPPORTED_CLI'
  | 'INVALID_TASK_CWD'
  | 'INVALID_SKILLS_ROOT'
  | 'INVALID_NAME'
  | 'UNKNOWN_SKILL'
  | 'NOT_INSTALLED'
  | 'NOT_VERIFIED'
  | 'SOURCE_SYMLINK'
  | 'TARGET_SYMLINK'
  | 'UNSAFE_SOURCE'
  | 'UNSAFE_TARGET'
  | 'TARGET_EXISTS'
  | 'COPY_FAILED'
  // S194 (#122): local custom skills
  | 'NAME_CONFLICT';

export interface SkillDeliverySkip {
  name: string;
  reason: SkillDeliverySkipReason;
}

export interface SkillDeliveryResult {
  copied: string[];
  skipped: SkillDeliverySkip[];
}

/** Narrow fs surface so tests can inject failures/symlinks without mocking node:fs. */
export interface SkillDeliveryFs {
  lstat(path: string): Promise<SkillFsStat>;
  readdir(path: string): Promise<string[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  copyFile(source: string, destination: string): Promise<void>;
  rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
}

export interface CopySkillsIntoOptions {
  cli: string;
  taskCwd: string;
  skillsRoot: string;
  /** Skill folder names (`entry.name`) or catalogue ids (`entry.id`). */
  names: readonly string[];
  /**
   * S194 (#122): names of local custom skills (`<skillsRoot>/<name>/SKILL.md`).
   * No catalogue pin / sha256 is checked: only the folder's regular `SKILL.md`
   * is copied, symlinks are still refused on both sides.
   */
  localNames?: readonly string[];
  fs?: SkillDeliveryFs;
  /** Defaults to the pinned catalogue; tests may inject a tiny one. */
  catalog?: readonly SkillCatalogEntry[];
}

const nodeDeliveryFs: SkillDeliveryFs = {
  lstat: async (path) => {
    const stat = await fsp.lstat(path);
    return { isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
  },
  readdir: (path) => fsp.readdir(path),
  mkdir: (path, options) => fsp.mkdir(path, options),
  readFile: (path, encoding) => fsp.readFile(path, encoding),
  copyFile: (source, destination) => fsp.copyFile(source, destination),
  rm: (path, options) => fsp.rm(path, options),
};

class DeliveryError extends Error {
  constructor(readonly code: SkillDeliverySkipReason) {
    super(code);
    this.name = 'SkillDeliveryError';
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
  return code === 'EEXIST';
}

async function lstatMaybe(fsImpl: SkillDeliveryFs, path: string): Promise<SkillFsStat | null> {
  try {
    return await fsImpl.lstat(path);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

function isAgentsCli(cli: string): boolean {
  // `gemini` is Tellurion's partner id for the Antigravity CLI (`agy`), so both
  // names map to the `.agents/skills` layout that agy reads.
  return cli === 'codex' || cli === 'agy' || cli === 'gemini';
}

function isSupportedCli(cli: string): boolean {
  return cli === 'claude' || isAgentsCli(cli);
}

/**
 * Maps a partner CLI to the folder where it looks for per-task skills.
 * Returns null for unsupported partners (`deepseek`, `custom-*`, ...) or a
 * non-absolute `taskCwd`.
 */
export function skillTargetDir(cli: string, taskCwd: string): string | null {
  if (typeof cli !== 'string' || typeof taskCwd !== 'string') return null;
  if (taskCwd.length === 0 || !isAbsolute(taskCwd)) return null;
  const dotDir = cli === 'claude' ? '.claude' : isAgentsCli(cli) ? '.agents' : null;
  if (dotDir === null) return null;
  return resolve(taskCwd, dotDir, 'skills');
}

/** Creates `<taskCwd>/.claude/skills` or `<taskCwd>/.agents/skills`, refusing symlinks. */
async function ensureTargetBase(
  fsImpl: SkillDeliveryFs,
  taskRoot: string,
  cli: string
): Promise<SkillDeliverySkipReason | null> {
  const first = resolve(taskRoot, cli === 'claude' ? '.claude' : '.agents');
  const base = resolve(first, 'skills');
  if (!isPathInside(taskRoot, first) || !isPathInside(taskRoot, base)) return 'UNSAFE_TARGET';
  for (const dir of [first, base]) {
    const stat = await lstatMaybe(fsImpl, dir);
    if (stat) {
      if (stat.isSymbolicLink()) return 'TARGET_SYMLINK';
      if (!stat.isDirectory()) return 'UNSAFE_TARGET';
      continue;
    }
    try {
      await fsImpl.mkdir(dir);
    } catch (error) {
      if (!isAlreadyExists(error)) return 'COPY_FAILED';
      const again = await lstatMaybe(fsImpl, dir);
      if (again) {
        if (again.isSymbolicLink()) return 'TARGET_SYMLINK';
        if (again.isDirectory()) continue;
      }
      return 'UNSAFE_TARGET';
    }
    const created = await lstatMaybe(fsImpl, dir);
    if (!created || created.isSymbolicLink()) return 'TARGET_SYMLINK';
    if (!created.isDirectory()) return 'UNSAFE_TARGET';
  }
  return null;
}

interface SourceTree {
  dirs: string[];
  files: string[];
}

/** Walks the source skill folder, refusing symlinks and unsafe names; skips installed.json. */
async function collectSourceTree(fsImpl: SkillDeliveryFs, sourceDir: string): Promise<SourceTree> {
  const dirs: string[] = [];
  const files: string[] = [];
  const walk = async (absoluteDir: string, relativeDir: string): Promise<void> => {
    const entryNames = (await fsImpl.readdir(absoluteDir)).slice().sort();
    for (const entryName of entryNames) {
      if (
        typeof entryName !== 'string' ||
        entryName.length === 0 ||
        entryName === '.' ||
        entryName === '..' ||
        entryName.includes('/') ||
        entryName.includes('\\')
      ) {
        throw new DeliveryError('UNSAFE_SOURCE');
      }
      const absolutePath = resolve(absoluteDir, entryName);
      if (!isPathInside(sourceDir, absolutePath)) throw new DeliveryError('UNSAFE_SOURCE');
      const stat = await fsImpl.lstat(absolutePath);
      if (stat.isSymbolicLink()) throw new DeliveryError('SOURCE_SYMLINK');
      const relativePath = relativeDir === '' ? entryName : `${relativeDir}/${entryName}`;
      if (stat.isDirectory()) {
        dirs.push(relativePath);
        await walk(absolutePath, relativePath);
      } else {
        // The S29 record lives at the skill root and is not part of the skill itself.
        if (relativeDir === '' && entryName === INSTALLED_RECORD_NAME) continue;
        files.push(relativePath);
      }
    }
  };
  await walk(sourceDir, '');
  return { dirs, files };
}

async function deliverOne(
  fsImpl: SkillDeliveryFs,
  taskRoot: string,
  skillsRoot: string,
  targetBase: string,
  cli: string,
  entry: SkillCatalogEntry
): Promise<void> {
  const sourceDir = resolveSkillDir(skillsRoot, entry.name);
  if (!sourceDir || !isPathInside(skillsRoot, sourceDir)) throw new DeliveryError('UNSAFE_SOURCE');

  const rootStat = await lstatMaybe(fsImpl, skillsRoot);
  if (!rootStat) throw new DeliveryError('NOT_INSTALLED');
  if (rootStat.isSymbolicLink()) throw new DeliveryError('SOURCE_SYMLINK');
  if (!rootStat.isDirectory()) throw new DeliveryError('NOT_INSTALLED');

  const dirStat = await lstatMaybe(fsImpl, sourceDir);
  if (!dirStat) throw new DeliveryError('NOT_INSTALLED');
  if (dirStat.isSymbolicLink()) throw new DeliveryError('SOURCE_SYMLINK');
  if (!dirStat.isDirectory()) throw new DeliveryError('NOT_INSTALLED');

  const inspection = await inspectInstalledSkill(fsImpl, skillsRoot, entry);
  if (inspection.status === 'not_installed') throw new DeliveryError('NOT_INSTALLED');
  if (inspection.status !== 'installed') throw new DeliveryError('NOT_VERIFIED');

  const tree = await collectSourceTree(fsImpl, sourceDir);

  const baseProblem = await ensureTargetBase(fsImpl, taskRoot, cli);
  if (baseProblem) throw new DeliveryError(baseProblem);

  const resolvedBase = resolve(targetBase);
  const targetDir = resolve(resolvedBase, entry.name);
  if (
    dirname(targetDir) !== resolvedBase ||
    !isPathInside(taskRoot, targetDir) ||
    !isPathInside(resolvedBase, targetDir)
  ) {
    throw new DeliveryError('UNSAFE_TARGET');
  }

  const destStat = await lstatMaybe(fsImpl, targetDir);
  if (destStat) {
    if (destStat.isSymbolicLink()) throw new DeliveryError('TARGET_SYMLINK');
    throw new DeliveryError('TARGET_EXISTS');
  }

  let createdTarget = false;
  try {
    await fsImpl.mkdir(targetDir);
    createdTarget = true;
    for (const relativeDir of tree.dirs) {
      const destDir = resolve(targetDir, ...relativeDir.split('/'));
      if (!isPathInside(targetDir, destDir)) throw new DeliveryError('UNSAFE_TARGET');
      await fsImpl.mkdir(destDir);
    }
    for (const relativeFile of tree.files) {
      const sourceFile = resolve(sourceDir, ...relativeFile.split('/'));
      const destFile = resolve(targetDir, ...relativeFile.split('/'));
      if (!isPathInside(sourceDir, sourceFile)) throw new DeliveryError('UNSAFE_SOURCE');
      if (!isPathInside(targetDir, destFile)) throw new DeliveryError('UNSAFE_TARGET');
      await fsImpl.copyFile(sourceFile, destFile);
    }
  } catch (error) {
    if (createdTarget) {
      try {
        await fsImpl.rm(targetDir, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    }
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError('COPY_FAILED');
  }
}

/**
 * S194 (#122): delivers one local custom skill. Only `<skillsRoot>/<name>/SKILL.md`
 * is copied (never executed, never hash-pinned); other files are not copied and
 * any symlink in the folder refuses the whole skill.
 */
async function deliverOneLocal(
  fsImpl: SkillDeliveryFs,
  taskRoot: string,
  skillsRoot: string,
  targetBase: string,
  cli: string,
  name: string
): Promise<void> {
  const sourceDir = resolveSkillDir(skillsRoot, name);
  if (!sourceDir || !isPathInside(skillsRoot, sourceDir)) throw new DeliveryError('UNSAFE_SOURCE');

  const rootStat = await lstatMaybe(fsImpl, skillsRoot);
  if (!rootStat) throw new DeliveryError('NOT_INSTALLED');
  if (rootStat.isSymbolicLink()) throw new DeliveryError('SOURCE_SYMLINK');
  if (!rootStat.isDirectory()) throw new DeliveryError('NOT_INSTALLED');

  const dirStat = await lstatMaybe(fsImpl, sourceDir);
  if (!dirStat) throw new DeliveryError('NOT_INSTALLED');
  if (dirStat.isSymbolicLink()) throw new DeliveryError('SOURCE_SYMLINK');
  if (!dirStat.isDirectory()) throw new DeliveryError('NOT_INSTALLED');

  const entryNames = await fsImpl.readdir(sourceDir);
  let sawSkillFile = false;
  for (const entryName of entryNames) {
    if (
      typeof entryName !== 'string' ||
      entryName.length === 0 ||
      entryName === '.' ||
      entryName === '..' ||
      entryName.includes('/') ||
      entryName.includes('\\')
    ) {
      throw new DeliveryError('UNSAFE_SOURCE');
    }
    const absolutePath = resolve(sourceDir, entryName);
    if (!isPathInside(sourceDir, absolutePath)) throw new DeliveryError('UNSAFE_SOURCE');
    const stat = await fsImpl.lstat(absolutePath);
    if (stat.isSymbolicLink()) throw new DeliveryError('SOURCE_SYMLINK');
    if (entryName === LOCAL_SKILL_FILE) {
      if (stat.isDirectory()) throw new DeliveryError('UNSAFE_SOURCE');
      sawSkillFile = true;
    }
  }
  if (!sawSkillFile) throw new DeliveryError('NOT_INSTALLED');

  const baseProblem = await ensureTargetBase(fsImpl, taskRoot, cli);
  if (baseProblem) throw new DeliveryError(baseProblem);

  const resolvedBase = resolve(targetBase);
  const targetDir = resolve(resolvedBase, name);
  if (
    dirname(targetDir) !== resolvedBase ||
    !isPathInside(taskRoot, targetDir) ||
    !isPathInside(resolvedBase, targetDir)
  ) {
    throw new DeliveryError('UNSAFE_TARGET');
  }

  const destStat = await lstatMaybe(fsImpl, targetDir);
  if (destStat) {
    if (destStat.isSymbolicLink()) throw new DeliveryError('TARGET_SYMLINK');
    throw new DeliveryError('TARGET_EXISTS');
  }

  let createdTarget = false;
  try {
    await fsImpl.mkdir(targetDir);
    createdTarget = true;
    const sourceFile = resolve(sourceDir, LOCAL_SKILL_FILE);
    const destFile = resolve(targetDir, LOCAL_SKILL_FILE);
    if (!isPathInside(sourceDir, sourceFile)) throw new DeliveryError('UNSAFE_SOURCE');
    if (!isPathInside(targetDir, destFile)) throw new DeliveryError('UNSAFE_TARGET');
    await fsImpl.copyFile(sourceFile, destFile);
  } catch (error) {
    if (createdTarget) {
      try {
        await fsImpl.rm(targetDir, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    }
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError('COPY_FAILED');
  }
}

/**
 * Copies verified installed skills into `taskCwd` for `cli`.
 *
 * Never throws for invalid inputs/per-skill problems: those show up in
 * `skipped` with a reason. Each successfully copied name appears in `copied`.
 */
export async function copySkillsInto(options: CopySkillsIntoOptions): Promise<SkillDeliveryResult> {
  const fsImpl = options.fs ?? nodeDeliveryFs;
  const rawNames: readonly unknown[] = Array.isArray(options.names) ? options.names : [];
  const rawLocal: readonly unknown[] = Array.isArray(options.localNames) ? options.localNames : [];
  const displayName = (value: unknown): string => (typeof value === 'string' ? value : String(value));
  const skipAll = (reason: SkillDeliverySkipReason): SkillDeliveryResult => ({
    copied: [],
    skipped: [...rawNames, ...rawLocal].map((value) => ({ name: displayName(value), reason })),
  });

  if (typeof options.cli !== 'string' || !isSupportedCli(options.cli)) return skipAll('UNSUPPORTED_CLI');
  if (typeof options.taskCwd !== 'string' || options.taskCwd.length === 0 || !isAbsolute(options.taskCwd)) {
    return skipAll('INVALID_TASK_CWD');
  }
  if (typeof options.skillsRoot !== 'string' || options.skillsRoot.length === 0 || !isAbsolute(options.skillsRoot)) {
    return skipAll('INVALID_SKILLS_ROOT');
  }

  const taskRoot = resolve(options.taskCwd);
  const skillsRoot = resolve(options.skillsRoot);
  const targetBase = skillTargetDir(options.cli, taskRoot);
  if (targetBase === null) return skipAll('UNSUPPORTED_CLI');
  if (!isPathInside(taskRoot, targetBase)) return skipAll('UNSAFE_TARGET');

  try {
    const taskStat = await lstatMaybe(fsImpl, taskRoot);
    if (!taskStat || taskStat.isSymbolicLink() || !taskStat.isDirectory()) return skipAll('INVALID_TASK_CWD');
  } catch {
    return skipAll('INVALID_TASK_CWD');
  }

  const entries = options.catalog ?? SKILL_CATALOG_ENTRIES;
  const byId = new Map<string, SkillCatalogEntry>();
  const byName = new Map<string, SkillCatalogEntry>();
  for (const entry of entries) {
    byId.set(entry.id, entry);
    byName.set(entry.name, entry);
  }

  const result: SkillDeliveryResult = { copied: [], skipped: [] };
  for (const rawName of rawNames) {
    const name = displayName(rawName);
    if (typeof rawName !== 'string' || rawName.length > 128 || !isSafePathSegment(rawName)) {
      result.skipped.push({ name, reason: 'INVALID_NAME' });
      continue;
    }
    const entry = byName.get(rawName) ?? byId.get(rawName);
    if (!entry) {
      result.skipped.push({ name, reason: 'UNKNOWN_SKILL' });
      continue;
    }
    try {
      await deliverOne(fsImpl, taskRoot, skillsRoot, targetBase, options.cli, entry);
      result.copied.push(name);
    } catch (error) {
      result.skipped.push({
        name,
        reason: error instanceof DeliveryError ? error.code : 'COPY_FAILED',
      });
    }
  }
  // S194 (#122): local custom skills (single SKILL.md, no catalogue pin).
  for (const rawName of rawLocal) {
    const name = displayName(rawName);
    if (typeof rawName !== 'string' || !isValidLocalSkillName(rawName)) {
      result.skipped.push({ name, reason: 'INVALID_NAME' });
      continue;
    }
    if (byName.has(rawName) || byId.has(rawName)) {
      result.skipped.push({ name, reason: 'NAME_CONFLICT' });
      continue;
    }
    try {
      await deliverOneLocal(fsImpl, taskRoot, skillsRoot, targetBase, options.cli, rawName);
      result.copied.push(name);
    } catch (error) {
      result.skipped.push({
        name,
        reason: error instanceof DeliveryError ? error.code : 'COPY_FAILED',
      });
    }
  }
  return result;
}
