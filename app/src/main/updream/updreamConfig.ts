// Updream settings for the desktop main process.
//
// - `<userData>/updream.json` keeps only non-secret settings: `{ enabled, cliPath }`.
// - The API key is NOT kept there: it goes through `updreamKeyStore` (Electron safeStorage,
//   `<userData>/updream-keys.json` cipher). `state()` only returns `hasKey` and a short hint.
// - `status` runs `updream auth status` (key only in the child's environment) and the credit
//   balance is cached for 30 seconds.
// Port of the old `process/teamPlus/updreamConfig.ts` with the S43 key-store scheme; everything
// that touches the outside world (CLI spawn, clock, file probe, safeStorage) is injectable.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { findUpdreamCli, summarizeStatus, updreamCredits, type Exists } from '../../shared/batch8/updreamCore';
import {
  UPDREAM_HOME_DIR,
  normalizeUpdreamKey,
  updreamKeyHint,
  type UpdreamCheck,
  type UpdreamState,
} from '../../shared/batch8/updream';
import { renameWithRetry } from '../fsRetry';
import {
  createUpdreamKeyStore,
  type UpdreamKeyCrypto,
  type UpdreamKeyFs,
  type UpdreamKeyStore,
  type UpdreamKeyStoreCode,
} from './updreamKeyStore';
import { runUpdream, type SpawnLike } from './updreamRunner';

export const UPDREAM_CREDITS_TTL_MS = 30_000;
export const UPDREAM_STATUS_TIMEOUT_MS = 30_000;

export type UpdreamConfigCode = 'CLI' | 'NO_KEY' | 'NO_CLI' | 'BAD_KEY' | 'STORAGE' | 'UNAVAILABLE' | 'CORRUPT';
export type UpdreamConfigResult<T> = { ok: true; data: T } | { ok: false; code: UpdreamConfigCode };

export type UpdreamCredits = ReturnType<typeof updreamCredits>;

export type UpdreamPatch = { enabled?: boolean; cliPath?: string };

/** Non-secret settings stored in `updream.json`. */
type UpdreamSettings = { enabled: boolean; cliPath?: string };

export interface UpdreamConfigDeps {
  /** CLI spawn; defaults to `child_process.spawn`. */
  spawn?: SpawnLike;
  /** Environment for the child; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** File probe for `findUpdreamCli`; defaults to `fs.statSync(file).isFile()`. */
  exists?: Exists;
  now?: () => number;
  /** Defaults to `findUpdreamCli` bound to this machine. */
  findCli?: (configured: string | undefined) => string | undefined;
  /** Encrypted key store; defaults to `updream-keys.json` next to `updream.json` + safeStorage. */
  keyStore?: UpdreamKeyStore;
  /** Passed to the default key store: Electron's `safeStorage` (injectable for tests). */
  safeStorage?: UpdreamKeyCrypto;
  /** Passed to the default key store; defaults to `node:fs/promises`. */
  keyFs?: UpdreamKeyFs;
}

const realExists: Exists = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const mapKeyCode = (code: UpdreamKeyStoreCode): UpdreamConfigCode => {
  if (code === 'UNAVAILABLE') return 'UNAVAILABLE';
  if (code === 'CORRUPT') return 'CORRUPT';
  if (code === 'INVALID') return 'BAD_KEY';
  return 'STORAGE';
};

const keyErrorMessages: Record<string, string> = {
  UNAVAILABLE: 'System key encryption is not available on this machine.',
  CORRUPT: 'The saved Updream key could not be read.',
  STORAGE: 'The saved Updream key could not be read.',
};

export function createUpdreamConfig(file: string, deps: UpdreamConfigDeps = {}) {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const pathLib = platform === 'win32' ? path.win32 : path.posix;
  const now = deps.now ?? Date.now;
  const exists = deps.exists ?? realExists;
  const findCli = deps.findCli ?? ((configured: string | undefined) => findUpdreamCli(configured, env, exists, platform));
  const dir = pathLib.dirname(file);
  const home = pathLib.join(dir, UPDREAM_HOME_DIR);
  const keyStore =
    deps.keyStore ?? createUpdreamKeyStore({ dir, safeStorage: deps.safeStorage, fs: deps.keyFs });

  /** `updream.json` holds only `{ enabled, cliPath }`; a legacy plaintext `apiKey` is ignored. */
  const read = (): UpdreamSettings => {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { enabled: false };
      const cliPath = typeof value.cliPath === 'string' && value.cliPath.trim() ? value.cliPath.trim() : undefined;
      return { enabled: value.enabled === true, cliPath };
    } catch {
      return { enabled: false };
    }
  };

  const write = async (settings: UpdreamSettings): Promise<void> => {
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${now()}.tmp`;
    try {
      const body = JSON.stringify({ enabled: settings.enabled, cliPath: settings.cliPath }, null, 2);
      await fsp.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
      await renameWithRetry(fsp, tmp, file);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const publicState = (settings: UpdreamSettings, key: string | null): UpdreamState => {
    const cliFound = findCli(settings.cliPath);
    return {
      enabled: settings.enabled && !!key && !!cliFound,
      hasKey: !!key,
      keyHint: updreamKeyHint(key ?? undefined),
      cliPath: settings.cliPath,
      cliFound,
    };
  };

  /** Read the encrypted key and turn it into the public state (never the key itself). */
  const currentState = async (settings: UpdreamSettings): Promise<UpdreamState> => {
    const result = await keyStore.getForMain();
    return publicState(settings, result.ok ? result.data : null);
  };

  const status = async (settings: UpdreamSettings, apiKey: string) => {
    const cli = findCli(settings.cliPath);
    if (!cli) return { ok: false as const, code: 'NO_CLI', message: 'The updream CLI was not found.' };
    return runUpdream({
      cli,
      apiKey,
      home,
      cwd: home,
      args: ['auth', 'status'],
      timeoutMs: UPDREAM_STATUS_TIMEOUT_MS,
      spawn: deps.spawn,
      env,
    });
  };

  let cache: { expires: number; value: Promise<UpdreamCredits | undefined> } | undefined;

  const commit = async (settings: UpdreamSettings): Promise<UpdreamConfigResult<UpdreamState>> => {
    try {
      await write(settings);
    } catch {
      return { ok: false, code: 'STORAGE' };
    }
    cache = undefined;
    return { ok: true, data: await currentState(settings) };
  };

  return {
    /** What the renderer may see; never the key itself. */
    async state(): Promise<UpdreamState> {
      return currentState(read());
    },

    /** Change `enabled` and/or `cliPath`. Turning it on needs a saved key and a CLI that is found. */
    async set(patch: UpdreamPatch): Promise<UpdreamConfigResult<UpdreamState>> {
      const current = read();
      const next: UpdreamSettings = { ...current };
      if (typeof patch?.cliPath === 'string') {
        const cliPath = patch.cliPath.trim().replace(/^"(.*)"$/, '$1');
        if (cliPath && !pathLib.isAbsolute(cliPath)) return { ok: false, code: 'CLI' };
        next.cliPath = cliPath || undefined;
      }
      if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;
      if (next.enabled) {
        const keyResult = await keyStore.getForMain();
        if (!keyResult.ok) return { ok: false, code: mapKeyCode(keyResult.code) };
        if (!keyResult.data) return { ok: false, code: 'NO_KEY' };
        if (!findCli(next.cliPath)) return { ok: false, code: 'NO_CLI' };
      }
      return commit(next);
    },

    /**
     * Store a new key (encrypted through safeStorage), or remove it with an empty string
     * (removing it also turns the tool off). The plaintext key never touches `updream.json`.
     */
    async setKey(key: unknown): Promise<UpdreamConfigResult<UpdreamState>> {
      const current = read();
      if (typeof key === 'string' && key.trim() === '') {
        const removed = await keyStore.remove();
        if (!removed.ok) return { ok: false, code: mapKeyCode(removed.code) };
        return commit({ ...current, enabled: false });
      }
      const apiKey = normalizeUpdreamKey(key);
      if (!apiKey) return { ok: false, code: 'BAD_KEY' };
      const saved = await keyStore.set(apiKey);
      if (!saved.ok) return { ok: false, code: mapKeyCode(saved.code) };
      cache = undefined;
      return { ok: true, data: await currentState(current) };
    },

    /** Run `updream auth status` with the stored key and summarize the answer. */
    async check(): Promise<UpdreamCheck> {
      try {
        const settings = read();
        const keyResult = await keyStore.getForMain();
        if (!keyResult.ok) {
          return { ok: false, code: mapKeyCode(keyResult.code), message: keyErrorMessages[keyResult.code] };
        }
        if (!keyResult.data) return { ok: false, code: 'NO_KEY', message: 'No Updream key saved.' };
        const result = await status(settings, keyResult.data);
        if (result.ok === false) return { ok: false, code: result.code, message: result.message };
        return { ok: true, ...summarizeStatus(result.data) };
      } catch {
        return { ok: false, code: 'CLI_NOT_STARTED', message: 'The updream CLI could not be checked.' };
      }
    },

    /**
     * Credit balance from `auth status`, or `undefined` when the tool is off / has no key.
     * Answers are reused for 30 seconds; a saved change clears the cache. The settings and the
     * key are checked again after the CLI answers so a late reply for an old key is never shown.
     */
    async credits(): Promise<UpdreamCredits | undefined> {
      const settings = read();
      if (!settings.enabled) return undefined;
      const keyResult = await keyStore.getForMain();
      if (!keyResult.ok || !keyResult.data) return undefined;
      const apiKey = keyResult.data;
      if (cache && cache.expires > now()) return cache.value;
      const value = status(settings, apiKey)
        .then(async (result) => {
          const settingsNow = read();
          const keyNow = await keyStore.getForMain();
          if (!settingsNow.enabled || !keyNow.ok || keyNow.data !== apiKey) return undefined;
          return updreamCredits(result.ok ? result.data : {});
        })
        .catch(() => {
          cache = undefined;
          return undefined;
        });
      cache = { expires: now() + UPDREAM_CREDITS_TTL_MS, value };
      return value;
    },
  };
}

export type UpdreamConfigStore = ReturnType<typeof createUpdreamConfig>;

/** Default config file path: `<userData>/updream.json` (non-secret settings only). */
export function updreamConfigFile(userDataPath: string): string {
  return path.join(userDataPath, 'updream.json');
}
