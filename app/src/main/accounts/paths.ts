/**
 * S344b: account directory layout and env mapping for multi-account (Claude / Codex).
 *
 * - Claude account dir: `<root>\claude\<id>` → injected as `CLAUDE_CONFIG_DIR`
 * - Codex account dir:  `<root>\codex\<id>`  → injected as `CODEX_HOME`
 *
 * Only these two env keys are ever produced by {@link accountEnv}; the spawn layer keeps its
 * whitelist. The "系统默认" account is represented by `activeId: null` in the store and never
 * reaches this module (no env is injected for it).
 *
 * Credentials (`.credentials.json`, `auth.json`, `.claude.json`) live inside the directories but
 * this module never reads or copies them; `assertAccountDir` only stats / resolves directories.
 */
import { existsSync, promises as fsPromises } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  isAccountProvider,
  isValidAccountId,
  normalizeAccountsRoot,
  resolveDefaultAccountsRoot,
  type AccountProvider,
  type AccountsResult,
} from '../../shared/accounts/types';
import { errnoCode } from '../fsRetry';

/** Env vars a resolved account may contribute to a provider process. */
export const ACCOUNTS_ENV_KEYS: readonly string[] = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'];

export type AccountEnv = { CLAUDE_CONFIG_DIR: string } | { CODEX_HOME: string };

/** Directory name under the accounts root for each provider. */
export const ACCOUNT_PROVIDER_DIRS: Record<AccountProvider, string> = { claude: 'claude', codex: 'codex' };

/** Injectable disk probe (tests pass a fake so they never depend on a real D drive). */
export type DriveExists = (path: string) => boolean;

/** True when this computer has a D drive (the probe is injectable for tests). */
export function hasDriveD(exists: DriveExists = existsSync): boolean {
  try {
    return exists('D:\\') === true;
  } catch {
    return false;
  }
}

/**
 * Default accounts root for a fresh profile: `D:\Tellurion\accounts` when this computer has a
 * D drive, otherwise `<userData>\accounts`.
 * The D-drive probe is injectable so both cases can be tested without touching a real disk.
 */
export function defaultAccountsRoot(userDataPath: string, exists: DriveExists = existsSync): string {
  return resolveDefaultAccountsRoot({
    hasDDrive: process.platform === 'win32' && hasDriveD(exists),
    userDataAccountsRoot: join(userDataPath, 'accounts'),
  });
}

/** Validates and normalizes the accounts root; throws RangeError when invalid. */
export function accountsRootDir(root: string): string {
  const normalized = normalizeAccountsRoot(root);
  if (normalized === null) throw new RangeError('invalid accounts root');
  return normalized;
}

/**
 * `<root>\<provider>\<id>`. Validates provider, id and containment so no id can escape the root.
 * Throws TypeError/RangeError on invalid input (callers in the store validate first).
 */
export function accountDir(root: string, provider: AccountProvider, id: string): string {
  const base = accountsRootDir(root);
  if (!isAccountProvider(provider)) throw new TypeError(`unknown account provider: ${String(provider)}`);
  if (!isValidAccountId(id)) throw new RangeError(`invalid account id: ${String(id)}`);
  const dir = join(base, ACCOUNT_PROVIDER_DIRS[provider], id);
  const rel = relative(base, dir);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new RangeError('account dir escapes accounts root');
  return dir;
}

/**
 * Whitelisted env for one concrete account directory. Returns exactly one key:
 * `{ CLAUDE_CONFIG_DIR }` for Claude, `{ CODEX_HOME }` for Codex (value is the normalized
 * absolute directory). Throws on an invalid provider or a non-absolute directory.
 */
export function accountEnv(provider: AccountProvider, dir: string): AccountEnv {
  if (!isAccountProvider(provider)) throw new TypeError(`unknown account provider: ${String(provider)}`);
  const normalized = normalizeAccountsRoot(dir);
  if (normalized === null) throw new RangeError('account dir must be an absolute path');
  return provider === 'claude' ? { CLAUDE_CONFIG_DIR: normalized } : { CODEX_HOME: normalized };
}

/** Minimal fs surface used by {@link assertAccountDir}; `node:fs/promises` satisfies it. */
export interface AccountsDirFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  realpath(path: string): Promise<string>;
}

export interface AssertAccountDirOptions {
  /** Create the root / provider / account directories when missing (default false = only check). */
  create?: boolean;
}

type LstatResult = { ok: true; stat: { isSymbolicLink(): boolean; isDirectory(): boolean } | null } | { ok: false };

function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Verifies (and optionally creates) `<root>\<provider>\<id>`:
 * - invalid provider / id / root → INVALID (without touching the fs);
 * - any level (root, provider dir, account dir) that is a symlink or not a directory → INVALID;
 * - the resolved (realpath) account dir must stay inside the resolved accounts root → else INVALID;
 * - missing directories are allowed with `create: false` (nothing unsafe exists yet);
 * - unexpected fs failures (EACCES, realpath errors, mkdir errors) → STORAGE.
 * Returns the normalized account directory on success.
 */
export async function assertAccountDir(
  fsImpl: AccountsDirFs,
  root: string,
  provider: AccountProvider,
  id: string,
  options: AssertAccountDirOptions = {}
): Promise<AccountsResult<string>> {
  let base: string;
  let dir: string;
  try {
    base = accountsRootDir(root);
    dir = accountDir(base, provider, id);
  } catch {
    return { ok: false, code: 'INVALID' };
  }
  const create = options.create === true;

  const lstatSafe = async (target: string): Promise<LstatResult> => {
    try {
      return { ok: true, stat: await fsImpl.lstat(target) };
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return { ok: true, stat: null };
      return { ok: false };
    }
  };
  const isDirEntry = (stat: { isSymbolicLink(): boolean; isDirectory(): boolean }): boolean =>
    !stat.isSymbolicLink() && stat.isDirectory();

  // 1) accounts root
  const rootState = await lstatSafe(base);
  if (!rootState.ok) return { ok: false, code: 'STORAGE' };
  if (rootState.stat) {
    if (!isDirEntry(rootState.stat)) return { ok: false, code: 'INVALID' };
  } else if (create) {
    try {
      await fsImpl.mkdir(base, { recursive: true });
    } catch {
      return { ok: false, code: 'STORAGE' };
    }
  } else {
    return { ok: true, data: dir };
  }

  // 2) provider directory
  const providerDir = join(base, ACCOUNT_PROVIDER_DIRS[provider]);
  const providerState = await lstatSafe(providerDir);
  if (!providerState.ok) return { ok: false, code: 'STORAGE' };
  if (providerState.stat && !isDirEntry(providerState.stat)) return { ok: false, code: 'INVALID' };

  // 3) account directory
  const dirState = await lstatSafe(dir);
  if (!dirState.ok) return { ok: false, code: 'STORAGE' };
  if (!dirState.stat) {
    if (!create) return { ok: true, data: dir };
    try {
      await fsImpl.mkdir(dir, { recursive: true });
    } catch {
      return { ok: false, code: 'STORAGE' };
    }
  }
  const afterState = await lstatSafe(dir);
  if (!afterState.ok) return { ok: false, code: 'STORAGE' };
  if (!afterState.stat) return { ok: false, code: 'STORAGE' };
  if (!isDirEntry(afterState.stat)) return { ok: false, code: 'INVALID' };

  // 4) realpath containment
  let realRoot: string;
  let realDir: string;
  try {
    realRoot = await fsImpl.realpath(base);
    realDir = await fsImpl.realpath(dir);
  } catch {
    return { ok: false, code: 'STORAGE' };
  }
  if (!isInside(realRoot, realDir)) return { ok: false, code: 'INVALID' };

  return { ok: true, data: dir };
}

/** Default fs implementation for {@link assertAccountDir}. */
export const defaultAccountsDirFs: AccountsDirFs = fsPromises as unknown as AccountsDirFs;
