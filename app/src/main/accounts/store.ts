/**
 * S344b: main-process store for multi-account settings (`<userData>/accounts.json`).
 *
 * - Settings only; credentials never live here. Account directories live under the accounts root
 *   (`<root>\claude\<id>` / `<root>\codex\<id>`), resolved through `./paths`; the default root is
 *   `D:\Tellurion\accounts` on machines with a D drive, otherwise `<userData>\accounts`.
 * - All reads and writes go through one Promise FIFO queue, and every mutation re-reads the
 *   file first, so concurrent edits never lose an update and the store never caches stale data.
 * - Writes are atomic: temp file in the same folder + `renameWithRetry` (Windows EPERM/EBUSY).
 * - A corrupt file (bad JSON or structurally invalid settings) reads AND writes `CORRUPT` and is
 *   never overwritten; callers must let the user fix or remove it.
 * - `activeId: null` = 系统默认 (no env injected). Removing the active account or an `activeId`
 *   that no longer exists falls back to null (系统默认), never to another account.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ACCOUNTS_FILE_NAME,
  DEFAULT_ACCOUNTS_ROOT,
  defaultAccountsSettings,
  isAccountProvider,
  isValidAccountId,
  normalizeAccountLabel,
  normalizeAccountsRoot,
  normalizeAccountsSettings,
  type AccountEntry,
  type AccountsErrorCode,
  type AccountsResult,
  type AccountsSettings,
} from '../../shared/accounts/types';
import { errnoCode, renameWithRetry } from '../fsRetry';
import { accountDir, accountEnv, defaultAccountsRoot, type AccountEnv, type DriveExists } from './paths';

/** Minimal fs surface used by the store; `node:fs/promises` satisfies it. */
export interface AccountsStoreFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode?: number }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rm(path: string, options: { force: true }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface AccountsStoreOptions {
  /** Electron userData folder; the file is `<userData>/accounts.json`. */
  userDataPath: string;
  /** Root used for the default snapshot when the file does not exist yet (default: D:\Tellurion\accounts on machines with a D drive, otherwise `<userData>\accounts`). */
  defaultRoot?: string;
  /** Injectable D-drive probe for the default root (tests pass a fake; default checks `D:\`). */
  driveExists?: DriveExists;
  /** Injectable for tests. */
  fs?: AccountsStoreFs;
  /** Injectable clock for `createdAt`. */
  now?: () => number;
  /** Injectable sleep passed to `renameWithRetry`. */
  sleep?: (ms: number) => Promise<void>;
}

export interface AccountsStore {
  /** `<userData>/accounts.json`. */
  readonly file: string;
  read(): Promise<AccountsResult<AccountsSettings>>;
  add(provider: unknown, input: unknown): Promise<AccountsResult<AccountsSettings>>;
  remove(provider: unknown, id: unknown): Promise<AccountsResult<AccountsSettings>>;
  setLabel(provider: unknown, id: unknown, label: unknown): Promise<AccountsResult<AccountsSettings>>;
  /** `id === null` selects 系统默认 (no env injected); otherwise the account must exist. */
  setActive(provider: unknown, id: unknown): Promise<AccountsResult<AccountsSettings>>;
  setAutoSwitch(value: unknown): Promise<AccountsResult<AccountsSettings>>;
  setRoot(root: unknown): Promise<AccountsResult<AccountsSettings>>;
  /** Env for the currently active account; `null` = 系统默认 (inject nothing). */
  activeEnv(provider: unknown): Promise<AccountsResult<AccountEnv | null>>;
}

export function accountsSettingsPath(userDataPath: string): string {
  return join(userDataPath, ACCOUNTS_FILE_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(record, key));
}

export function createAccountsStore(options: AccountsStoreOptions): AccountsStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('createAccountsStore requires userDataPath');
  }
  const fsImpl: AccountsStoreFs = options.fs ?? (fsPromises as unknown as AccountsStoreFs);
  const file = accountsSettingsPath(options.userDataPath);
  const defaultRoot =
    options.defaultRoot !== undefined
      ? normalizeAccountsRoot(options.defaultRoot) ?? DEFAULT_ACCOUNTS_ROOT
      : defaultAccountsRoot(options.userDataPath, options.driveExists);
  const now = options.now ?? (() => Date.now());

  let tail: Promise<unknown> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function load(): Promise<AccountsResult<AccountsSettings>> {
    let raw: string;
    try {
      raw = await fsImpl.readFile(file, 'utf8');
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return { ok: true, data: defaultAccountsSettings(defaultRoot) };
      return { ok: false, code: 'STORAGE' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, code: 'CORRUPT' };
    }
    const settings = normalizeAccountsSettings(parsed);
    if (!settings) return { ok: false, code: 'CORRUPT' };
    return { ok: true, data: settings };
  }

  async function save(next: AccountsSettings): Promise<AccountsResult<AccountsSettings>> {
    const dir = dirname(file);
    const tmp = join(dir, `.accounts-${randomUUID()}.tmp`);
    try {
      await fsImpl.mkdir(dir, { recursive: true });
      await fsImpl.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await renameWithRetry({ rename: (from, to) => fsImpl.rename(from, to) }, tmp, file, { sleep: options.sleep });
      return { ok: true, data: next };
    } catch {
      try {
        await fsImpl.rm(tmp, { force: true });
      } catch {
        // best effort cleanup of the half-written temp file
      }
      return { ok: false, code: 'STORAGE' };
    }
  }

  type Mutation = (current: AccountsSettings) => AccountsSettings | AccountsErrorCode;

  function mutate(fn: Mutation): Promise<AccountsResult<AccountsSettings>> {
    return enqueue(async () => {
      const before = await load();
      if (!before.ok) return before;
      const result = fn(before.data);
      if (typeof result === 'string') return { ok: false, code: result };
      return save(result);
    });
  }

  const invalid = (): Promise<AccountsResult<AccountsSettings>> => Promise.resolve({ ok: false, code: 'INVALID' });

  return {
    file,

    read: () => enqueue(load),

    add(provider, input) {
      if (!isAccountProvider(provider)) return Promise.resolve({ ok: false, code: 'UNKNOWN_PROVIDER' });
      if (!isPlainObject(input) || !hasOnlyKeys(input, ['id', 'label'])) return invalid();
      const id = input.id;
      if (!isValidAccountId(id)) return invalid();
      const label = normalizeAccountLabel(input.label);
      if (label === null) return invalid();
      const entry: AccountEntry = { id, label, createdAt: now() };
      return mutate((current) => {
        const block = current.providers[provider];
        // Duplicate id → INVALID (fixed error code set has no separate DUPLICATE).
        if (block.accounts.some((account) => account.id === id)) return 'INVALID';
        return {
          ...current,
          providers: {
            ...current.providers,
            [provider]: { ...block, accounts: [...block.accounts, entry] },
          },
        };
      });
    },

    remove(provider, id) {
      if (!isAccountProvider(provider)) return Promise.resolve({ ok: false, code: 'UNKNOWN_PROVIDER' });
      if (typeof id !== 'string' || !isValidAccountId(id)) return invalid();
      return mutate((current) => {
        const block = current.providers[provider];
        if (!block.accounts.some((account) => account.id === id)) return 'UNKNOWN_ACCOUNT';
        const accounts = block.accounts.filter((account) => account.id !== id);
        // Removing the active account falls back to 系统默认, never to another account.
        const activeId = block.activeId === id ? null : block.activeId;
        return {
          ...current,
          providers: { ...current.providers, [provider]: { activeId, accounts } },
        };
      });
    },

    setLabel(provider, id, label) {
      if (!isAccountProvider(provider)) return Promise.resolve({ ok: false, code: 'UNKNOWN_PROVIDER' });
      if (typeof id !== 'string' || !isValidAccountId(id)) return invalid();
      const nextLabel = normalizeAccountLabel(label);
      if (nextLabel === null) return invalid();
      return mutate((current) => {
        const block = current.providers[provider];
        if (!block.accounts.some((account) => account.id === id)) return 'UNKNOWN_ACCOUNT';
        const accounts = block.accounts.map((account) =>
          account.id === id ? { ...account, label: nextLabel } : account
        );
        return {
          ...current,
          providers: { ...current.providers, [provider]: { ...block, accounts } },
        };
      });
    },

    setActive(provider, id) {
      if (!isAccountProvider(provider)) return Promise.resolve({ ok: false, code: 'UNKNOWN_PROVIDER' });
      if (id !== null && (typeof id !== 'string' || !isValidAccountId(id))) return invalid();
      return mutate((current) => {
        const block = current.providers[provider];
        if (id !== null && !block.accounts.some((account) => account.id === id)) return 'UNKNOWN_ACCOUNT';
        return {
          ...current,
          providers: { ...current.providers, [provider]: { ...block, activeId: id } },
        };
      });
    },

    setAutoSwitch(value) {
      if (typeof value !== 'boolean') return invalid();
      return mutate((current) => ({ ...current, autoSwitch: value }));
    },

    setRoot(root) {
      const normalized = normalizeAccountsRoot(root);
      if (normalized === null) return invalid();
      return mutate((current) => ({ ...current, root: normalized }));
    },

    activeEnv(provider) {
      if (!isAccountProvider(provider)) return Promise.resolve({ ok: false, code: 'UNKNOWN_PROVIDER' });
      return enqueue(async (): Promise<AccountsResult<AccountEnv | null>> => {
        const before = await load();
        if (!before.ok) return before;
        const block = before.data.providers[provider];
        if (block.activeId === null) return { ok: true, data: null };
        const entry = block.accounts.find((account) => account.id === block.activeId);
        if (!entry) return { ok: true, data: null };
        try {
          return { ok: true, data: accountEnv(provider, accountDir(before.data.root, provider, entry.id)) };
        } catch {
          return { ok: false, code: 'INVALID' };
        }
      });
    },
  };
}
