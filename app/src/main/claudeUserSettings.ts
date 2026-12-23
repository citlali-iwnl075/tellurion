/**
 * S221: main-process store for the "带上我自己的 Claude 设置" switch.
 *
 * `<userData>/claude-user-settings.json` → `{ "version": 1, "enabled": boolean }`.
 * Mirrors toolDeliverySettings: tolerant reads (missing / unreadable / malformed file = off),
 * atomic writes (temp file + renameWithRetry), serialized mutations.
 * The service reads it on every Claude CLI run through `providers.claudeUserSettings`, so a
 * toggle takes effect without restarting the app.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { dirname, join } from 'node:path';
import { renameWithRetry } from './fsRetry';
import type { ClaudeUserSettingsResult, ClaudeUserSettingsState } from '../shared/claudeSettings/types';

export const CLAUDE_USER_SETTINGS_FILE = 'claude-user-settings.json';
const FILE_VERSION = 1;

export interface ClaudeUserSettingsFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface ClaudeUserSettingsStoreOptions {
  userDataPath: string;
  /** Defaults to `node:fs/promises`; tests may inject a small fake. */
  fs?: ClaudeUserSettingsFs;
}

export interface ClaudeUserSettingsStore {
  /** Absolute path of the settings file. */
  readonly file: string;
  /** True only when the file says `enabled: true`; any missing/bad file = false (default off). Never throws. */
  get(): Promise<boolean>;
  /** `{ ok: true, data: { enabled } }` — tolerant read, same default as {@link get}. */
  state(): Promise<ClaudeUserSettingsResult>;
  /** Boolean only; anything else → INVALID without touching the file. */
  set(value: unknown): Promise<ClaudeUserSettingsResult>;
}

export function claudeUserSettingsPath(userDataPath: string): string {
  return join(userDataPath, CLAUDE_USER_SETTINGS_FILE);
}

/** Exact `{ version: 1, enabled: true }` → true; anything else (bad JSON, other shape) → false. */
function parseEnabled(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const record = parsed as Record<string, unknown>;
    return record.version === FILE_VERSION && record.enabled === true;
  } catch {
    return false;
  }
}

export function createClaudeUserSettingsStore(options: ClaudeUserSettingsStoreOptions): ClaudeUserSettingsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: ClaudeUserSettingsFs = options.fs ?? (fsPromises as unknown as ClaudeUserSettingsFs);
  const file = claudeUserSettingsPath(options.userDataPath);

  // Serialize writes so two quick toggle clicks never race each other.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const get = async (): Promise<boolean> => {
    let raw: string;
    try {
      raw = await fsImpl.readFile(file, 'utf8');
    } catch {
      return false;
    }
    return parseEnabled(raw);
  };

  const write = async (enabled: boolean): Promise<boolean> => {
    const dir = dirname(file);
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    try {
      await fsImpl.mkdir(dir, { recursive: true });
      await fsImpl.writeFile(tmp, `${JSON.stringify({ version: FILE_VERSION, enabled }, null, 2)}\n`, {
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
      const enabled = await get();
      const data: ClaudeUserSettingsState = { enabled };
      return { ok: true, data };
    },
    set(value) {
      if (typeof value !== 'boolean') return Promise.resolve({ ok: false as const, code: 'INVALID' as const });
      const enabled = value;
      return enqueue(async () => {
        if (!(await write(enabled))) return { ok: false as const, code: 'STORAGE' as const };
        return { ok: true as const, data: { enabled } };
      });
    },
  };
}
