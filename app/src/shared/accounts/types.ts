/**
 * S344b: multi-account (Claude / Codex) shared types, path rules and validation.
 *
 * Platform-neutral on purpose (shared by the main process, preload and the renderer);
 * filesystem helpers live in `app/src/main/accounts/paths.ts` and the JSON store in
 * `app/src/main/accounts/store.ts`.
 *
 * Data model (matches Orca):
 * - `activeId === null` means the built-in 系统默认 account: Tellurion injects NO env var, so
 *   Claude / Codex keep using the user's own `~/.claude` / `~/.codex`. An empty account list
 *   is the same as selecting 系统默认.
 * - Extra accounts live under the accounts root: `<root>\claude\<id>` (injected as CLAUDE_CONFIG_DIR)
 *   and `<root>\codex\<id>` (injected as CODEX_HOME). Only `accounts.json` (settings, no
 *   credentials) lives under `<userData>`; credentials stay inside each account's directory
 *   and are never read or moved by the app.
 */

export const ACCOUNT_PROVIDERS = ['claude', 'codex'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];

export const ACCOUNTS_VERSION = 1;
export type AccountsVersion = typeof ACCOUNTS_VERSION;

export const ACCOUNTS_FILE_NAME = 'accounts.json';
/**
 * Preferred accounts root on machines that have a D drive (same level as the default workspace
 * D:\Tellurion\workspace). Machines without a D drive use `<userData>\accounts` instead; the
 * choice is made by {@link resolveDefaultAccountsRoot} (see main/accounts/paths.ts for the probe).
 */
export const DEFAULT_ACCOUNTS_ROOT = 'D:\\Tellurion\\accounts';
export const MAX_ROOT_LENGTH = 260;
export const MAX_ACCOUNT_LABEL_LENGTH = 40;

/** Directory-name id: lowercase ascii, starts and ends with a letter/digit, at most 32 chars. */
export const ACCOUNT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** `system` is reserved for the built-in 系统默认 account (represented by `activeId: null`). */
export const RESERVED_ACCOUNT_IDS: ReadonlySet<string> = new Set(['system']);

export interface AccountEntry {
  id: string;
  /** Display name only (never put on a command line). */
  label: string;
  /** Epoch ms when the entry was added. */
  createdAt: number;
}

export interface ProviderAccounts {
  /** null = 系统默认 (no env injected); otherwise an id present in `accounts`. */
  activeId: string | null;
  accounts: AccountEntry[];
}

export interface AccountsSettings {
  version: AccountsVersion;
  /** Absolute accounts root, normalized with backslashes. */
  root: string;
  /** Auto-switch after quota exhaustion; default false (only used from batch 4 on). */
  autoSwitch: boolean;
  providers: Record<AccountProvider, ProviderAccounts>;
}

/** Full snapshot read from `<userData>/accounts.json`. */
export type AccountsSnapshot = AccountsSettings;

/**
 * Fixed error codes shared by the store and (from batch 2 on) the IPC layer.
 * `BUSY` is reserved for switching/login locks, `UNAVAILABLE` for later feature gates.
 */
export type AccountsErrorCode =
  | 'INVALID'
  | 'UNKNOWN_PROVIDER'
  | 'UNKNOWN_ACCOUNT'
  | 'CORRUPT'
  | 'STORAGE'
  | 'BUSY'
  | 'UNAVAILABLE';

export type AccountsResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: AccountsErrorCode };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BAD_SEGMENT_CHARS = /[<>:"|?*]/;
/** Windows device names are not usable as a directory segment. */
const RESERVED_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  if (own.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(record, key));
}

export function isAccountProvider(value: unknown): value is AccountProvider {
  return value === 'claude' || value === 'codex';
}

export function isValidAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value) && !RESERVED_ACCOUNT_IDS.has(value);
}

/** Trims and checks a display label: 1–40 chars, no control characters. Returns null when invalid. */
export function normalizeAccountLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ACCOUNT_LABEL_LENGTH || CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

function normalizeSegments(rest: string): string[] | null {
  if (!rest) return null;
  const parts = rest.split(/[\\/]+/);
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
    // Windows silently strips trailing dots/spaces and rejects these characters.
    if (/[. ]$/.test(part) || BAD_SEGMENT_CHARS.test(part) || RESERVED_DEVICE_NAMES.test(part)) return null;
  }
  return parts;
}

/**
 * Validates and normalizes the accounts root: absolute drive path (`D:\Tellurion\accounts`) or
 * UNC (`\\server\share\folder`, never the share root), never a drive root, no `.`/`..` segments.
 * Forward slashes and lowercase drive letters are normalized to `D:\...`. Returns null when invalid.
 */
export function normalizeAccountsRoot(value: unknown, platform = typeof process !== 'undefined'
  ? process.platform : (globalThis as { tellurion?: { platform?: string } }).tellurion?.platform): string | null {
  if (typeof value !== 'string') return null;
  if (value !== value.trim()) return null;
  if (!value || value.length > MAX_ROOT_LENGTH || CONTROL_CHARS.test(value)) return null;
  if (platform === 'darwin') {
    if (!value.startsWith('/') || value.includes('\\')) return null;
    const parts = value.replace(/\/+$/, '').slice(1).split('/');
    if (parts.some(part => !part || part === '.' || part === '..')) return null;
    return '/' + parts.join('/');
  }
  // Accept a trailing separator ("D:\Tellurion\accounts\") but never let it turn into a drive root.
  const cleaned = value.replace(/[\\/]+$/, '');
  if (!cleaned) return null;

  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(cleaned);
  if (drive) {
    const segments = normalizeSegments(drive[2]);
    if (!segments) return null;
    return `${drive[1].toUpperCase()}:\\${segments.join('\\')}`;
  }

  const unc = /^\\\\([^\\/]+)[\\/]([^\\/]+)(?:[\\/](.*))?$/.exec(cleaned);
  if (unc) {
    const [, server, share, rest] = unc;
    if (BAD_SEGMENT_CHARS.test(server) || BAD_SEGMENT_CHARS.test(share)) return null;
    if (/[. ]$/.test(server) || /[. ]$/.test(share)) return null;
    const segments = normalizeSegments(rest ?? '');
    if (!segments) return null;
    return `\\\\${server}\\${share}\\${segments.join('\\')}`;
  }

  return null;
}

/** Strict parser for one stored account entry; any unknown key or bad field drops the entry. */
export function parseAccountEntry(value: unknown): AccountEntry | null {
  if (!isPlainObject(value) || !hasExactKeys(value, ['id', 'label', 'createdAt'])) return null;
  const id = value.id;
  if (!isValidAccountId(id)) return null;
  const label = normalizeAccountLabel(value.label);
  if (label === null) return null;
  const createdAt = value.createdAt;
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) return null;
  return { id, label, createdAt };
}

/**
 * Normalizes one provider block from disk: invalid / duplicate entries are dropped (first wins);
 * an `activeId` that no longer exists falls back to null (系统默认). Structural problems return null.
 */
export function parseProviderAccounts(value: unknown): ProviderAccounts | null {
  if (!isPlainObject(value) || !hasExactKeys(value, ['activeId', 'accounts'])) return null;
  if (value.activeId !== null && typeof value.activeId !== 'string') return null;
  if (!Array.isArray(value.accounts)) return null;
  const accounts: AccountEntry[] = [];
  const seen = new Set<string>();
  for (const raw of value.accounts) {
    const entry = parseAccountEntry(raw);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    accounts.push(entry);
  }
  const activeId = typeof value.activeId === 'string' && seen.has(value.activeId) ? value.activeId : null;
  return { activeId, accounts };
}

/**
 * Validates the whole stored file. Returns null (→ CORRUPT, never overwritten) for a bad version,
 * an invalid root, a non-boolean `autoSwitch`, a missing provider block or unknown keys.
 */
export function normalizeAccountsSettings(raw: unknown): AccountsSettings | null {
  if (!isPlainObject(raw) || !hasExactKeys(raw, ['version', 'root', 'autoSwitch', 'providers'])) return null;
  if (raw.version !== ACCOUNTS_VERSION) return null;
  const root = normalizeAccountsRoot(raw.root);
  if (root === null) return null;
  if (typeof raw.autoSwitch !== 'boolean') return null;
  const providersRaw = raw.providers;
  if (!isPlainObject(providersRaw) || !hasExactKeys(providersRaw, ACCOUNT_PROVIDERS)) return null;
  const claude = parseProviderAccounts(providersRaw.claude);
  const codex = parseProviderAccounts(providersRaw.codex);
  if (!claude || !codex) return null;
  return {
    version: ACCOUNTS_VERSION,
    root,
    autoSwitch: raw.autoSwitch,
    providers: { claude, codex },
  };
}

export interface DefaultAccountsRootOptions {
  /** true when this computer has a D drive (injected by the caller; tests pass both ways). */
  hasDDrive: boolean;
  /** `<userData>\accounts` candidate used when this computer has no D drive. */
  userDataAccountsRoot: string;
}

/**
 * Default accounts root for a fresh profile: machines with a D drive keep
 * `D:\Tellurion\accounts`; machines without one use `<userData>\accounts`.
 * Pure (no fs probe) so both cases are testable; the disk probe lives in `main/accounts/paths.ts`.
 */
export function resolveDefaultAccountsRoot(options: DefaultAccountsRootOptions): string {
  if (options.hasDDrive) return DEFAULT_ACCOUNTS_ROOT;
  return normalizeAccountsRoot(options.userDataAccountsRoot) ?? DEFAULT_ACCOUNTS_ROOT;
}

/** Fresh settings for a missing file: no accounts, 系统默认 selected, auto-switch off. */
export function defaultAccountsSettings(defaultRoot: string = DEFAULT_ACCOUNTS_ROOT): AccountsSettings {
  const root = normalizeAccountsRoot(defaultRoot) ?? DEFAULT_ACCOUNTS_ROOT;
  return {
    version: ACCOUNTS_VERSION,
    root,
    autoSwitch: false,
    providers: {
      claude: { activeId: null, accounts: [] },
      codex: { activeId: null, accounts: [] },
    },
  };
}

/** S344d IPC only: the call did not come from the main window's renderer. */
export type AccountsIpcErrorCode = AccountsErrorCode | 'FORBIDDEN';

export type AccountsIpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: AccountsIpcErrorCode };

/** S404: a partner waiting for its quota, with the accounts it could go on with. */
export interface AccountLimit {
  provider: AccountProvider;
  /** Reset time of the account in use, epoch ms. */
  until: number;
  /** Changes with every new quota failure, so "wait" only covers the one it was pressed for. */
  key: string;
  /** Accounts not known to be used up; `id: null` = 系统默认. */
  options: { id: string | null; label: string }[];
}

/** S344d preload bridge exposed as `window.tellurion.accounts` (main/accounts/accountsIpc.ts). */
export interface AccountsBridge {
  read(): Promise<AccountsIpcResult<AccountsSettings>>;
  add(provider: AccountProvider, input: { id: string; label: string }): Promise<AccountsIpcResult<AccountsSettings>>;
  remove(provider: AccountProvider, id: string): Promise<AccountsIpcResult<AccountsSettings>>;
  setLabel(provider: AccountProvider, id: string, label: string): Promise<AccountsIpcResult<AccountsSettings>>;
  setActive(provider: AccountProvider, id: string | null): Promise<AccountsIpcResult<AccountsSettings>>;
  login(provider: AccountProvider, id: string): Promise<AccountsIpcResult<null>>;
  /** S404: optional so older test bridges keep working. */
  limits?(): Promise<AccountsIpcResult<AccountLimit[]>>;
}
