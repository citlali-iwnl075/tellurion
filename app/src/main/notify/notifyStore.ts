/**
 * S154 (#113): main-process store for the desktop notification switch.
 *
 * File: `<userData>/notify/settings.json` → `{ "version": 1, "enabled": true }`.
 * Missing or unreadable JSON falls back to the default (notifications ON); a bad
 * patch is refused with INVALID instead of touching the file. Writes are queued,
 * atomic (temp file + renameWithRetry) and never keep a half-written file.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { errnoCode, renameWithRetry, type RenameFs } from '../fsRetry';
import {
  DEFAULT_NOTIFY_SETTINGS,
  parseNotifyPatch,
  parseNotifySettings,
  type NotifySettings,
  type NotifySettingsResult,
} from '../../shared/notify/settings';

export interface NotifyFs extends RenameFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
}

export interface NotifyStoreOptions {
  userDataPath: string;
  fs?: NotifyFs;
}

export interface NotifyStore {
  /** Read the current switch (default ON when there is no file yet). */
  read(): Promise<NotifySettingsResult>;
  /** Validate and persist `{ enabled }`; INVALID patch leaves the file alone. */
  patch(patch: unknown): Promise<NotifySettingsResult>;
}

const FILE_VERSION = 1;

function isMissing(err: unknown): boolean {
  return errnoCode(err) === 'ENOENT';
}

function defaults(): NotifySettingsResult {
  return { ok: true, data: { ...DEFAULT_NOTIFY_SETTINGS } };
}

export function createNotifyStore(options: NotifyStoreOptions): NotifyStore {
  const fs = options.fs ?? (fsPromises as unknown as NotifyFs);
  const dir = join(options.userDataPath, 'notify');
  const file = join(dir, 'settings.json');

  const readSettings = async (): Promise<NotifySettingsResult> => {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      return isMissing(err) ? defaults() : { ok: false, code: 'IO' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A corrupt file never breaks the switch: treat it as "not configured yet".
      return defaults();
    }
    const settings = parseNotifySettings(parsed);
    return settings ? { ok: true, data: settings } : defaults();
  };

  const writeSettings = async (settings: NotifySettings): Promise<NotifySettingsResult> => {
    const tmp = join(dir, `.settings.${randomUUID()}.tmp`);
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, `${JSON.stringify({ version: FILE_VERSION, enabled: settings.enabled }, null, 2)}\n`, 'utf8');
      await renameWithRetry(fs, tmp, file);
      return { ok: true, data: settings };
    } catch {
      try {
        await fs.rm(tmp, { force: true });
      } catch {
        /* best effort */
      }
      return { ok: false, code: 'IO' };
    }
  };

  // Writes go one at a time so two quick toggles cannot interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  return {
    read: () => readSettings(),
    patch: (patch: unknown) => {
      const clean = parseNotifyPatch(patch);
      if (!clean) return Promise.resolve({ ok: false, code: 'INVALID' });
      return enqueue(() => writeSettings({ enabled: clean.enabled }));
    },
  };
}
