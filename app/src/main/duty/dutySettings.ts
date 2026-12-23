/**
 * S239: main-process store for the "值班模型" (on-duty) master switch, `dutyEnabled`.
 *
 * `<userData>/duty-settings.json` → `{ "version": 1, "enabled": boolean }`.
 * Mirrors claudeUserSettings: tolerant reads, atomic writes (temp file + renameWithRetry),
 * serialized mutations. Unlike that switch, the default here is ON: only an explicit
 * `{ version: 1, enabled: false }` turns duty off.
 * The service's duty watcher re-reads it every tick through `enabled: () => store.get()`,
 * so a toggle takes effect without restarting the app.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { dirname, join } from 'node:path';
import { renameWithRetry } from '../fsRetry';
import type { DutyEnabledResult, DutyEnabledState } from '../../shared/duty/types';

export const DUTY_SETTINGS_FILE = 'duty-settings.json';
const FILE_VERSION = 1;

export interface DutySettingsFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface DutySettingsStoreOptions {
  userDataPath: string;
  /** Defaults to `node:fs/promises`; tests may inject a small fake. */
  fs?: DutySettingsFs;
}

export interface DutySettingsStore {
  /** Absolute path of the settings file. */
  readonly file: string;
  /** False only when the file says `{ version: 1, enabled: false }`; missing/bad file = true (default on). Never throws. */
  get(): Promise<boolean>;
  /** `{ ok: true, data: { enabled } }` — tolerant read, same default as {@link get}. */
  state(): Promise<DutyEnabledResult>;
  /** Boolean only; anything else → INVALID without touching the file. */
  set(value: unknown): Promise<DutyEnabledResult>;
}

export function dutySettingsPath(userDataPath: string): string {
  return join(userDataPath, DUTY_SETTINGS_FILE);
}

/** Exact `{ version: 1, enabled: false }` → false; missing / bad JSON / other shape → true (default on). */
function parseEnabled(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true;
    const record = parsed as Record<string, unknown>;
    if (record.version !== FILE_VERSION || typeof record.enabled !== 'boolean') return true;
    return record.enabled;
  } catch {
    return true;
  }
}

export function createDutySettingsStore(options: DutySettingsStoreOptions): DutySettingsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: DutySettingsFs = options.fs ?? (fsPromises as unknown as DutySettingsFs);
  const file = dutySettingsPath(options.userDataPath);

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
      return true;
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
      const data: DutyEnabledState = { enabled };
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
