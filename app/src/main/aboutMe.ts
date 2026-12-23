/**
 * S323「关于我」: main-process store for the user's self-introduction.
 *
 * `<userData>/about-me.json` → `{ "version": 1, "text": string }`.
 * Mirrors claudeUserSettings: tolerant reads (missing / unreadable / malformed file = empty),
 * atomic writes (temp file + renameWithRetry), serialized mutations.
 * Local only: never written into CLAUDE.md / AGENTS.md / `~/.claude` / `~/.codex`. The service
 * reads it on every partner run through `providers.aboutUser`, so an edit takes effect on the
 * next run. Blank text means "not set" and is not attached to any prompt.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { dirname, join } from 'node:path';
import { renameWithRetry } from './fsRetry';
import { ABOUT_ME_MAX_LENGTH, type AboutMeResult } from '../shared/aboutMe/types';

export const ABOUT_ME_FILE = 'about-me.json';
const FILE_VERSION = 1;

export interface AboutMeFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface AboutMeStoreOptions {
  userDataPath: string;
  /** Defaults to `node:fs/promises`; tests may inject a small fake. */
  fs?: AboutMeFs;
}

export interface AboutMeStore {
  /** Absolute path of the settings file. */
  readonly file: string;
  /** Stored text; any missing/bad file = '' (not set). Never throws. */
  get(): Promise<string>;
  /** `{ ok: true, data: { text } }` — tolerant read, same as {@link get}. */
  state(): Promise<AboutMeResult>;
  /** String of at most 1500 characters only; anything else → INVALID / TOO_LONG without touching the file. */
  set(value: unknown): Promise<AboutMeResult>;
}

export function aboutMePath(userDataPath: string): string {
  return join(userDataPath, ABOUT_ME_FILE);
}

/** Exact `{ version: 1, text: string }` → text; anything else (bad JSON, other shape, too long) → ''. */
function parseText(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    const record = parsed as Record<string, unknown>;
    if (record.version !== FILE_VERSION || typeof record.text !== 'string') return '';
    return record.text.length <= ABOUT_ME_MAX_LENGTH ? record.text : '';
  } catch {
    return '';
  }
}

export function createAboutMeStore(options: AboutMeStoreOptions): AboutMeStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: AboutMeFs = options.fs ?? (fsPromises as unknown as AboutMeFs);
  const file = aboutMePath(options.userDataPath);

  // Serialize writes so two quick saves never race each other.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const get = async (): Promise<string> => {
    let raw: string;
    try {
      raw = await fsImpl.readFile(file, 'utf8');
    } catch {
      return '';
    }
    return parseText(raw);
  };

  const write = async (text: string): Promise<boolean> => {
    const dir = dirname(file);
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    try {
      await fsImpl.mkdir(dir, { recursive: true });
      await fsImpl.writeFile(tmp, `${JSON.stringify({ version: FILE_VERSION, text }, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await renameWithRetry(fsImpl, tmp, file);
      return true;
    } catch {
      try {
        await fsImpl.rm(tmp, { force: true });
      } catch {
        // best effort
      }
      return false;
    }
  };

  return {
    file,
    get,
    async state() {
      const text = await get();
      return { ok: true, data: { text } };
    },
    set(value) {
      if (typeof value !== 'string') return Promise.resolve({ ok: false as const, code: 'INVALID' as const });
      if (value.length > ABOUT_ME_MAX_LENGTH) return Promise.resolve({ ok: false as const, code: 'TOO_LONG' as const });
      const text = value;
      return enqueue(async () => {
        if (!(await write(text))) return { ok: false as const, code: 'STORAGE' as const };
        return { ok: true as const, data: { text } };
      });
    },
  };
}
