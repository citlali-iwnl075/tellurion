// Main-process encrypted store for the Updream API key.
// Same scheme as the S43 video generation key store: the key is encrypted with Electron
// `safeStorage` and written to `<userData>/updream-keys.json` (mode 0600 on POSIX; on Windows
// the protection is the OS encryption backend, not the file mode).
// Plaintext keys are never written to disk, never returned over IPC, and never included in
// error codes or logs.

import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import * as electron from 'electron';
import { renameWithRetry } from '../fsRetry';
import { updreamKeyHint } from '../../shared/batch8/updream';

export const UPDREAM_KEYS_FILE = 'updream-keys.json';
const KEY_MAX_LENGTH = 4096;

export type UpdreamKeyFs = Pick<typeof fsPromises, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'rm'>;

export type UpdreamKeyStoreCode = 'UNAVAILABLE' | 'INVALID' | 'CORRUPT' | 'STORAGE';
export type UpdreamKeyStoreResult<T> = { ok: true; data: T } | { ok: false; code: UpdreamKeyStoreCode };

/** The subset of Electron's `safeStorage` this store needs; injectable for tests. */
export interface UpdreamKeyCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface UpdreamKeyStoreOptions {
  /** Folder that holds `updream-keys.json` (the same folder as `updream.json`). */
  dir: string;
  /** Defaults to Electron's `safeStorage` (main process only). */
  safeStorage?: UpdreamKeyCrypto;
  /** Defaults to `node:fs/promises`. */
  fs?: UpdreamKeyFs;
}

export interface UpdreamKeyStore {
  /** Encrypt and store the key; `UNAVAILABLE` when the OS backend is missing (nothing is written). */
  set(key: string): Promise<UpdreamKeyStoreResult<{ hint: string }>>;
  /** Drop the stored key; harmless when nothing is stored. */
  remove(): Promise<UpdreamKeyStoreResult<undefined>>;
  has(): Promise<boolean>;
  /** Short hint such as `sk-te…cdef`; null when absent. */
  hint(): Promise<string | null>;
  /**
   * Plaintext key for the main process only. Never expose this over IPC.
   * `data` is null when no key is stored.
   */
  getForMain(): Promise<UpdreamKeyStoreResult<string | null>>;
}

type StoredKeys = { version: 1; key?: { cipher: string } };
type ReadResult = { ok: true; data: StoredKeys } | { ok: false; code: 'CORRUPT' | 'STORAGE' };

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

async function readStored(fsImpl: UpdreamKeyFs, file: string): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await fsImpl.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { ok: true, data: { version: 1 } };
    return { ok: false, code: 'STORAGE' };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'CORRUPT' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, code: 'CORRUPT' };
  const obj = value as Record<string, unknown>;
  if (obj.version !== 1) return { ok: false, code: 'CORRUPT' };
  if (obj.key === undefined || obj.key === null) return { ok: true, data: { version: 1 } };
  if (typeof obj.key !== 'object' || Array.isArray(obj.key)) return { ok: false, code: 'CORRUPT' };
  const cipher = (obj.key as Record<string, unknown>).cipher;
  if (typeof cipher !== 'string' || cipher.length < 4 || cipher.length % 4 !== 0 || !BASE64.test(cipher)) {
    return { ok: false, code: 'CORRUPT' };
  }
  return { ok: true, data: { version: 1, key: { cipher } } };
}

async function writeStored(
  fsImpl: UpdreamKeyFs,
  dir: string,
  file: string,
  stored: StoredKeys
): Promise<boolean> {
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    await fsImpl.mkdir(dir, { recursive: true });
    await fsImpl.writeFile(tmp, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(fsImpl, tmp, file);
    return true;
  } catch {
    await fsImpl.rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Create the encrypted Updream key store rooted at `options.dir` (`updream-keys.json`).
 * `safeStorage` and `fs` can be injected; by default Electron's `safeStorage` and
 * `node:fs/promises` are used.
 */
export function createUpdreamKeyStore(options: UpdreamKeyStoreOptions): UpdreamKeyStore {
  if (!options || typeof options.dir !== 'string' || !options.dir.trim()) {
    throw new TypeError('dir is required');
  }
  const fsImpl: UpdreamKeyFs = options.fs ?? fsPromises;
  const file = join(options.dir, UPDREAM_KEYS_FILE);

  const cryptoImpl = (): UpdreamKeyCrypto | undefined =>
    options.safeStorage ?? (electron as unknown as { safeStorage?: UpdreamKeyCrypto }).safeStorage;

  const readableCrypto = (): UpdreamKeyCrypto | null => {
    const crypto = cryptoImpl();
    if (!crypto) return null;
    try {
      return crypto.isEncryptionAvailable() ? crypto : null;
    } catch {
      return null;
    }
  };

  // Serialize mutations so two concurrent `set` calls cannot drop each other's write.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const get = async (): Promise<UpdreamKeyStoreResult<string | null>> => {
    const crypto = readableCrypto();
    if (!crypto) return { ok: false, code: 'UNAVAILABLE' };
    const stored = await readStored(fsImpl, file);
    if (!stored.ok) return stored;
    if (!stored.data.key) return { ok: true, data: null };
    try {
      const plain = crypto.decryptString(Buffer.from(stored.data.key.cipher, 'base64'));
      if (typeof plain !== 'string' || !plain) return { ok: false, code: 'CORRUPT' };
      return { ok: true, data: plain };
    } catch {
      return { ok: false, code: 'CORRUPT' };
    }
  };

  const set = (key: string): Promise<UpdreamKeyStoreResult<{ hint: string }>> => {
    const clean = typeof key === 'string' ? key.trim() : '';
    if (!clean || clean.length > KEY_MAX_LENGTH || /[\s\u0000-\u001f\u007f]/.test(clean)) {
      return Promise.resolve({ ok: false, code: 'INVALID' });
    }
    const crypto = readableCrypto();
    if (!crypto) return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    return enqueue(async () => {
      const before = await readStored(fsImpl, file);
      if (!before.ok) return before;
      if (before.data.key) {
        // An existing cipher that cannot be decrypted is corrupt: never silently overwrite it.
        let old: string;
        try {
          old = crypto.decryptString(Buffer.from(before.data.key.cipher, 'base64'));
        } catch {
          return { ok: false, code: 'CORRUPT' as const };
        }
        if (typeof old !== 'string' || !old) return { ok: false, code: 'CORRUPT' as const };
      }
      let cipher: Buffer;
      try {
        cipher = crypto.encryptString(clean);
      } catch {
        return { ok: false, code: 'STORAGE' as const };
      }
      if (!Buffer.isBuffer(cipher) || cipher.length === 0) return { ok: false, code: 'STORAGE' as const };
      const stored: StoredKeys = { version: 1, key: { cipher: cipher.toString('base64') } };
      if (!(await writeStored(fsImpl, options.dir, file, stored))) return { ok: false, code: 'STORAGE' as const };
      const hint = updreamKeyHint(clean);
      if (!hint) return { ok: false, code: 'INVALID' as const };
      return { ok: true, data: { hint } } as const;
    });
  };

  const remove = (): Promise<UpdreamKeyStoreResult<undefined>> =>
    enqueue(async () => {
      const before = await readStored(fsImpl, file);
      if (!before.ok) return before;
      if (!before.data.key) return { ok: true, data: undefined };
      if (!(await writeStored(fsImpl, options.dir, file, { version: 1 }))) return { ok: false, code: 'STORAGE' };
      return { ok: true, data: undefined };
    });

  return {
    set,
    remove,
    getForMain: get,
    has: async () => {
      const result = await get();
      return result.ok && result.data !== null;
    },
    hint: async () => {
      const result = await get();
      return result.ok && result.data ? (updreamKeyHint(result.data) ?? null) : null;
    },
  };
}
