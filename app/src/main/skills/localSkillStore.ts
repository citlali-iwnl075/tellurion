/**
 * Store for user-authored ("local") skills (S194 / #122).
 *
 * Layout under `<userData>/skills/` (the same folder the catalogue uses):
 *   local-skills.json          index: { version: 1, skills: [{ name, description, createdAt }] }
 *   <name>/SKILL.md            the single file a local skill consists of
 *
 * Rules:
 *  - names are lowercase slugs (`isValidLocalSkillName`) that never collide with a
 *    catalogue skill id/name, an existing folder or another local skill;
 *  - every path is resolved inside the skills root (`localSkillDir`), `..` can never
 *    pass the name check;
 *  - writes go to a `.tmp-local-<random>` staging folder first and are renamed into
 *    place with `renameWithRetry`; a failed index write rolls the folder back;
 *  - a corrupt index is never overwritten (reads/writes return STORAGE);
 *  - nothing is executed: the only bytes written are the generated `SKILL.md`.
 */
import { dirname, join, resolve } from 'node:path';
import {
  LOCAL_SKILLS_RECORD,
  LOCAL_SKILL_DESCRIPTION_MAX,
  LOCAL_SKILL_FILE,
  buildLocalSkillMarkdown,
  isValidLocalSkillName,
  validateLocalSkillInput,
  type LocalSkillResult,
  type LocalSkillSummary,
} from '../../shared/skills/localSkill';
import { errnoCode, renameWithRetry } from '../fsRetry';
import { STAGING_PREFIX, isSafePathSegment, type SkillCatalogEntry } from './catalog';
import type { SkillFs, SkillFsStat } from './skillStore';

export interface LocalSkillRecord {
  name: string;
  description: string;
  createdAt: string;
}

export interface LocalSkillsFile {
  version: 1;
  skills: LocalSkillRecord[];
}

export interface LocalSkillStoreOptions {
  /** `<userData>/skills` — same root the catalogue store uses. */
  skillsRoot: string;
  fs: SkillFs;
  catalog: readonly SkillCatalogEntry[];
  now?: () => Date;
  randomName?: () => string;
}

export interface LocalSkillStore {
  list(): Promise<LocalSkillResult<LocalSkillSummary[]>>;
  create(input: unknown): Promise<LocalSkillResult<LocalSkillSummary>>;
  remove(name: unknown): Promise<LocalSkillResult<{ removed: boolean }>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultRandomName(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Resolves `<skillsRoot>/<name>` and refuses anything that is not a single safe segment. */
export function localSkillDir(skillsRoot: string, name: unknown): string | null {
  if (!isValidLocalSkillName(name) || !isSafePathSegment(name)) return null;
  const root = resolve(skillsRoot);
  const dir = resolve(root, name);
  return dirname(dir) === root ? dir : null;
}

export function createLocalSkillStore(options: LocalSkillStoreOptions): LocalSkillStore {
  const fsImpl = options.fs;
  const root = resolve(options.skillsRoot);
  const recordPath = join(root, LOCAL_SKILLS_RECORD);
  const now = options.now ?? (() => new Date());
  const randomName = options.randomName ?? defaultRandomName;
  let busy = false;

  async function lstatOrNull(path: string): Promise<SkillFsStat | null> {
    try {
      return await fsImpl.lstat(path);
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return null;
      throw err;
    }
  }

  /** 'ok' only when the folder is a real directory holding a regular `SKILL.md`. */
  async function inspectLocalDir(dir: string): Promise<'ok' | 'missing' | 'unsafe'> {
    const dirStat = await lstatOrNull(dir);
    if (!dirStat) return 'missing';
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 'unsafe';
    const fileStat = await lstatOrNull(join(dir, LOCAL_SKILL_FILE));
    if (!fileStat) return 'missing';
    if (fileStat.isSymbolicLink() || fileStat.isDirectory()) return 'unsafe';
    return 'ok';
  }

  async function readRecord(): Promise<{ ok: true; skills: LocalSkillRecord[] } | { ok: false }> {
    let raw: string;
    try {
      raw = await fsImpl.readFile(recordPath, 'utf8');
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return { ok: true, skills: [] };
      return { ok: false };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed) || parsed.version !== 1 || !Array.isArray(parsed.skills)) return { ok: false };
      const skills: LocalSkillRecord[] = [];
      const seen = new Set<string>();
      for (const item of parsed.skills) {
        if (!isPlainObject(item)) continue;
        const name = item.name;
        if (!isValidLocalSkillName(name) || seen.has(name)) continue;
        const description =
          typeof item.description === 'string' ? item.description.slice(0, LOCAL_SKILL_DESCRIPTION_MAX) : '';
        const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
        seen.add(name);
        skills.push({ name, description, createdAt });
      }
      return { ok: true, skills };
    } catch {
      return { ok: false };
    }
  }

  async function writeRecord(skills: LocalSkillRecord[]): Promise<boolean> {
    const tmp = join(root, `.${LOCAL_SKILLS_RECORD}.${randomName()}.tmp`);
    try {
      const rootStat = await lstatOrNull(root);
      if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) return false;
      await fsImpl.mkdir(root, { recursive: true });
      const body: LocalSkillsFile = { version: 1, skills };
      await fsImpl.writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`);
      await renameWithRetry(fsImpl, tmp, recordPath);
      return true;
    } catch {
      try {
        await fsImpl.rm(tmp, { recursive: false, force: true });
      } catch {
        /* best effort */
      }
      return false;
    }
  }

  function catalogCollides(name: string): boolean {
    return options.catalog.some((entry) => entry.name === name || entry.id === name);
  }

  return {
    async list() {
      const record = await readRecord();
      if (!record.ok) return { ok: false, code: 'STORAGE' };
      const out: LocalSkillSummary[] = [];
      for (const item of record.skills) {
        const dir = localSkillDir(root, item.name);
        if (!dir) continue;
        if ((await inspectLocalDir(dir)) !== 'ok') continue;
        out.push({ name: item.name, description: item.description, createdAt: item.createdAt });
      }
      return { ok: true, data: out };
    },

    async create(input: unknown) {
      if (busy) return { ok: false, code: 'BUSY' };
      const validation = validateLocalSkillInput(input);
      if (!validation.ok) return { ok: false, code: validation.code };
      const draft = validation.draft;
      if (catalogCollides(draft.name)) return { ok: false, code: 'CONFLICT' };
      busy = true;
      let staging: string | null = null;
      let target: string | null = null;
      try {
        const record = await readRecord();
        if (!record.ok) return { ok: false, code: 'STORAGE' };
        const dir = localSkillDir(root, draft.name);
        if (!dir) return { ok: false, code: 'INVALID_NAME' };
        const rootStat = await lstatOrNull(root);
        if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
          return { ok: false, code: 'STORAGE' };
        }
        // An existing folder (installed catalogue skill, foreign folder, or a leftover
        // local skill) is never overwritten.
        if (await lstatOrNull(dir)) return { ok: false, code: 'CONFLICT' };
        await fsImpl.mkdir(root, { recursive: true });
        staging = join(root, `${STAGING_PREFIX}local-${randomName()}`);
        await fsImpl.mkdir(staging, { recursive: true });
        await fsImpl.writeFile(join(staging, LOCAL_SKILL_FILE), buildLocalSkillMarkdown(draft));
        await renameWithRetry(fsImpl, staging, dir);
        staging = null;
        target = dir;
        const saved: LocalSkillRecord = {
          name: draft.name,
          description: draft.description,
          createdAt: now().toISOString(),
        };
        // Replace any stale index entry with the same name (its folder is gone).
        const next = record.skills.filter((entry) => entry.name !== saved.name).concat(saved);
        if (!(await writeRecord(next))) {
          try {
            await fsImpl.rm(dir, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
          target = null;
          return { ok: false, code: 'STORAGE' };
        }
        target = null; // committed
        return { ok: true, data: saved };
      } catch {
        if (staging !== null) {
          try {
            await fsImpl.rm(staging, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
        }
        if (target !== null) {
          try {
            await fsImpl.rm(target, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
        }
        return { ok: false, code: 'STORAGE' };
      } finally {
        busy = false;
      }
    },

    async remove(name: unknown) {
      if (busy) return { ok: false, code: 'BUSY' };
      if (!isValidLocalSkillName(name)) return { ok: false, code: 'INVALID_NAME' };
      busy = true;
      try {
        const record = await readRecord();
        if (!record.ok) return { ok: false, code: 'STORAGE' };
        if (!record.skills.some((entry) => entry.name === name)) return { ok: false, code: 'UNKNOWN_SKILL' };
        const dir = localSkillDir(root, name);
        if (!dir) return { ok: false, code: 'INVALID_NAME' };
        const dirStat = await lstatOrNull(dir);
        let removed = false;
        if (dirStat) {
          if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
            try {
              await fsImpl.rm(dir, { recursive: true, force: true });
              removed = true;
            } catch {
              return { ok: false, code: 'STORAGE' };
            }
          }
          // A symlink / foreign file at that path is never touched; only the index entry goes.
        }
        const remaining = record.skills.filter((entry) => entry.name !== name);
        if (!(await writeRecord(remaining))) return { ok: false, code: 'STORAGE' };
        return { ok: true, data: { removed } };
      } catch {
        return { ok: false, code: 'STORAGE' };
      } finally {
        busy = false;
      }
    },
  };
}
