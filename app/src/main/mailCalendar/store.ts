/**
 * Encrypted storage for mail account + calendar subscription URL, plus the
 * master switch ("没开开关就不读信箱和行程").
 *
 * Everything sensitive (mail host/user/app-password and the calendar URL, which
 * is itself a secret) is encrypted with Electron safeStorage before touching the
 * disk; the file at <userData>/mailCalendar/state.json only ever holds base64
 * ciphertext and the non-secret enabled flag. Writes go to a temp file and are
 * renamed with retry. The master switch defaults to OFF and every read path
 * (getMailAccount / getCalendarUrl / readMail / readCalendar) refuses with
 * DISABLED before any decryption or network activity.
 */
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from '../fsRetry';

export const MAIL_CALENDAR_DIR = 'mailCalendar';
export const MAIL_CALENDAR_STATE_FILE = 'state.json';

export type MailCalendarStoreCode =
  | 'DISABLED'
  | 'NOT_CONFIGURED'
  | 'UNAVAILABLE'
  | 'INVALID'
  | 'CORRUPT'
  | 'STORAGE'
  | 'FAILED';

export type MailCalendarResult<T> = { ok: true; data: T } | { ok: false; code: MailCalendarStoreCode };

export interface MailAccount {
  host: string;
  user: string;
  password: string;
}

export interface MailCalendarCrypto {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface MailCalendarFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, options: { encoding: 'utf8'; mode: number }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
}

export interface MailCalendarStoreOptions {
  userDataPath: string;
  safeStorage?: MailCalendarCrypto;
  fs?: MailCalendarFs;
}

export interface MailCalendarStatus {
  enabled: boolean;
  hasMail: boolean;
  hasCalendar: boolean;
}

export interface MailCalendarStore {
  getStatus(): Promise<MailCalendarResult<MailCalendarStatus>>;
  setEnabled(enabled: boolean): Promise<MailCalendarResult<undefined>>;
  setMailAccount(account: MailAccount): Promise<MailCalendarResult<undefined>>;
  clearMailAccount(): Promise<MailCalendarResult<undefined>>;
  getMailAccount(): Promise<MailCalendarResult<MailAccount>>;
  setCalendarUrl(url: string): Promise<MailCalendarResult<undefined>>;
  clearCalendarUrl(): Promise<MailCalendarResult<undefined>>;
  getCalendarUrl(): Promise<MailCalendarResult<string>>;
  /** Refuses with DISABLED before calling `run` when the master switch is off. */
  readMail<T>(run: (account: MailAccount) => Promise<MailCalendarResult<T>>): Promise<MailCalendarResult<T>>;
  /** Refuses with DISABLED before calling `run` when the master switch is off. */
  readCalendar<T>(run: (url: string) => Promise<MailCalendarResult<T>>): Promise<MailCalendarResult<T>>;
}

interface StoredState {
  version: 1;
  enabled: boolean;
  mailCipher: string | null;
  calendarCipher: string | null;
}

function emptyState(): StoredState {
  return { version: 1, enabled: false, mailCipher: null, calendarCipher: null };
}

function isSafeString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\u0000');
}

export function isValidMailHost(host: unknown): host is string {
  if (typeof host !== 'string') return false;
  if (host.length === 0 || host.length > 253) return false;
  if (host !== host.trim()) return false;
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host);
}

export function isValidMailAccount(value: unknown): value is MailAccount {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    isValidMailHost(v.host) &&
    typeof v.user === 'string' &&
    v.user.length > 0 &&
    v.user.length <= 1024 &&
    !v.user.includes('\u0000') &&
    typeof v.password === 'string' &&
    v.password.length > 0 &&
    v.password.length <= 1024 &&
    !v.password.includes('\u0000')
  );
}

export function isValidCalendarUrl(value: unknown): value is string {
  if (!isSafeString(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (!url.hostname) return false;
  return true;
}

function isValidCipher(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length < 4 || value.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

function parseStored(raw: string): StoredState | null {
  if (raw.length > 128 * 1024) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.enabled !== 'boolean') return null;
  const mailCipher = obj.mailCipher;
  const calendarCipher = obj.calendarCipher;
  if (mailCipher !== null && !isValidCipher(mailCipher)) return null;
  if (calendarCipher !== null && !isValidCipher(calendarCipher)) return null;
  return { version: 1, enabled: obj.enabled, mailCipher, calendarCipher };
}

function resolveCrypto(provided: MailCalendarCrypto | undefined): MailCalendarCrypto | null {
  if (provided) return provided;
  const candidate = (globalThis as unknown as { safeStorage?: MailCalendarCrypto }).safeStorage;
  return candidate ?? null;
}

export function createMailCalendarStore(options: MailCalendarStoreOptions): MailCalendarStore {
  if (!options || typeof options !== 'object' || typeof options.userDataPath !== 'string' || options.userDataPath.length === 0) {
    throw new TypeError('userDataPath is required');
  }
  const dir = join(options.userDataPath, MAIL_CALENDAR_DIR);
  const stateFile = join(dir, MAIL_CALENDAR_STATE_FILE);
  const fs: MailCalendarFs = (options.fs ?? (fsPromises as unknown as MailCalendarFs));
  const cryptoProvider = resolveCrypto(options.safeStorage);
  function availableCrypto() {
    try {
      if (cryptoProvider?.isEncryptionAvailable() && cryptoProvider.getSelectedStorageBackend?.() !== 'basic_text') {
        return cryptoProvider;
      }
    } catch { /* platform unavailable, never propagate details */ }
    return null;
  }

  let queue: Promise<unknown> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function readStored(): Promise<{ ok: true; state: StoredState } | { ok: false; code: 'CORRUPT' | 'STORAGE' }> {
    let raw: string;
    try {
      raw = await fs.readFile(stateFile, 'utf8');
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ENOENT') return { ok: true, state: emptyState() };
      return { ok: false, code: 'STORAGE' };
    }
    const parsed = parseStored(raw);
    if (!parsed) return { ok: false, code: 'CORRUPT' };
    return { ok: true, state: parsed };
  }

  async function writeStored(state: StoredState): Promise<MailCalendarResult<undefined>> {
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    let wrote = false;
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      wrote = true;
      await renameWithRetry(fs, tmp, stateFile);
      return { ok: true, data: undefined };
    } catch {
      if (wrote) {
        try {
          await fs.rm(tmp, { force: true });
        } catch {
          /* ignore cleanup failure */
        }
      }
      return { ok: false, code: 'STORAGE' };
    }
  }

  function encryptJson(payload: unknown): string | null {
    const crypto = availableCrypto();
    if (!crypto) return null;
    try {
      const encrypted = crypto.encryptString(JSON.stringify(payload));
      if (!Buffer.isBuffer(encrypted) || !encrypted.length) return null;
      return encrypted.toString('base64');
    } catch {
      return null;
    }
  }

  function decryptJson(cipher: string): { ok: true; value: unknown } | { ok: false; code: 'UNAVAILABLE' | 'CORRUPT' } {
    const crypto = availableCrypto();
    if (!crypto) return { ok: false, code: 'UNAVAILABLE' };
    try {
      const plain = crypto.decryptString(Buffer.from(cipher, 'base64'));
      return { ok: true, value: JSON.parse(plain) as unknown };
    } catch {
      return { ok: false, code: 'CORRUPT' };
    }
  }

  function decodeMail(cipher: string): MailCalendarResult<MailAccount> {
    const dec = decryptJson(cipher);
    if (!dec.ok) return dec;
    if (!isValidMailAccount(dec.value)) return { ok: false, code: 'CORRUPT' };
    const value = dec.value as MailAccount;
    return { ok: true, data: { host: value.host, user: value.user, password: value.password } };
  }

  function decodeCalendar(cipher: string): MailCalendarResult<string> {
    const dec = decryptJson(cipher);
    if (!dec.ok) return dec;
    const value = dec.value as { url?: unknown } | null;
    if (!value || typeof value !== 'object' || !isValidCalendarUrl(value.url)) {
      return { ok: false, code: 'CORRUPT' };
    }
    return { ok: true, data: value.url };
  }

  return {
    getStatus() {
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        return {
          ok: true as const,
          data: {
            enabled: stored.state.enabled,
            hasMail: stored.state.mailCipher !== null,
            hasCalendar: stored.state.calendarCipher !== null,
          },
        };
      });
    },

    setEnabled(enabled: boolean) {
      if (typeof enabled !== 'boolean') {
        return Promise.resolve({ ok: false, code: 'INVALID' });
      }
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        const next: StoredState = { ...stored.state, enabled };
        return writeStored(next);
      });
    },

    setMailAccount(account: MailAccount) {
      if (!isValidMailAccount(account)) {
        return Promise.resolve({ ok: false, code: 'INVALID' });
      }
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        const cipher = encryptJson({ host: account.host, user: account.user, password: account.password });
        if (cipher === null) return { ok: false, code: 'UNAVAILABLE' as const };
        return writeStored({ ...stored.state, mailCipher: cipher });
      });
    },

    clearMailAccount() {
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        return writeStored({ ...stored.state, mailCipher: null });
      });
    },

    getMailAccount() {
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        if (!stored.state.enabled) return { ok: false as const, code: 'DISABLED' as const };
        if (stored.state.mailCipher === null) return { ok: false as const, code: 'NOT_CONFIGURED' as const };
        return decodeMail(stored.state.mailCipher);
      });
    },

    setCalendarUrl(url: string) {
      if (!isValidCalendarUrl(url)) {
        return Promise.resolve({ ok: false, code: 'INVALID' });
      }
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        const cipher = encryptJson({ url });
        if (cipher === null) return { ok: false, code: 'UNAVAILABLE' as const };
        return writeStored({ ...stored.state, calendarCipher: cipher });
      });
    },

    clearCalendarUrl() {
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        return writeStored({ ...stored.state, calendarCipher: null });
      });
    },

    getCalendarUrl() {
      return enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        if (!stored.state.enabled) return { ok: false as const, code: 'DISABLED' as const };
        if (stored.state.calendarCipher === null) return { ok: false as const, code: 'NOT_CONFIGURED' as const };
        return decodeCalendar(stored.state.calendarCipher);
      });
    },

    async readMail<T>(run: (account: MailAccount) => Promise<MailCalendarResult<T>>): Promise<MailCalendarResult<T>> {
      // Gate first: while the master switch is off, nothing is decrypted and
      // `run` (which would open the IMAP connection) is never invoked.
      const gate = await enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        if (!stored.state.enabled) return { ok: false as const, code: 'DISABLED' as const };
        if (stored.state.mailCipher === null) return { ok: false as const, code: 'NOT_CONFIGURED' as const };
        return decodeMail(stored.state.mailCipher);
      });
      if (!gate.ok) return gate;
      if (typeof run !== 'function') return { ok: false, code: 'INVALID' };
      try {
        return await run(gate.data);
      } catch {
        return { ok: false, code: 'FAILED' };
      }
    },

    async readCalendar<T>(run: (url: string) => Promise<MailCalendarResult<T>>): Promise<MailCalendarResult<T>> {
      const gate = await enqueue(async () => {
        const stored = await readStored();
        if (!stored.ok) return stored;
        if (!stored.state.enabled) return { ok: false as const, code: 'DISABLED' as const };
        if (stored.state.calendarCipher === null) return { ok: false as const, code: 'NOT_CONFIGURED' as const };
        return decodeCalendar(stored.state.calendarCipher);
      });
      if (!gate.ok) return gate;
      if (typeof run !== 'function') return { ok: false, code: 'INVALID' };
      try {
        return await run(gate.data);
      } catch {
        return { ok: false, code: 'FAILED' };
      }
    },
  };
}
