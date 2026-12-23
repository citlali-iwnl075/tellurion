// Main-process encrypted store for image generation API keys.
// Keys are encrypted with Electron `safeStorage` and written to
// `<userData>/image-gen/keys.json`. Plaintext keys are never written to disk,
// never returned by the non-main API, and never included in error codes/logs.
import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import * as electron from 'electron';
import { renameWithRetry } from '../fsRetry';
import type { ImageVendor } from '../../shared/imageGen/types';

/** Folder under `<userData>` that holds the image generation keys and settings. */
export const IMAGE_GEN_DIR = 'image-gen';
export const IMAGE_KEYS_FILE = 'keys.json';
export const IMAGE_SETTINGS_FILE = 'settings.json';

const KEY_MAX_LENGTH = 4096;

export type ImageGenFs = Pick<typeof fsPromises, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'rm'>;

export type KeyStoreCode = 'UNAVAILABLE' | 'INVALID' | 'CORRUPT' | 'STORAGE';
export type KeyStoreResult<T = undefined> = { ok: true; data: T } | { ok: false; code: KeyStoreCode };

/** The subset of Electron's `safeStorage` this store needs; injectable for tests. */
export interface ImageKeyCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface ImageKeyStoreOptions {
  userDataPath: string;
  /** Defaults to Electron's `safeStorage` (main process only). */
  safeStorage?: ImageKeyCrypto;
  /** Defaults to `node:fs/promises`. */
  fs?: ImageGenFs;
}

export interface ImageKeyStore {
  /**
   * Encrypt and store the key for a vendor. Returns `UNAVAILABLE` when the OS
   * encryption backend is not available (nothing is written in that case).
   */
  set(provider: string, key: string): Promise<KeyStoreResult<{ masked: string }>>;
  has(provider: string): Promise<boolean>;
  /** Masked form that only reveals the last 4 characters; null when absent. */
  masked(provider: string): Promise<string | null>;
  remove(provider: string): Promise<KeyStoreResult>;
  /**
   * Plaintext key for the main process only. Never expose this over IPC.
   * `data` is null when no key is stored.
   */
  getForMain(provider: string): Promise<KeyStoreResult<string | null>>;
}

type StoredKey = { cipher: string };
type StoredKeys = { version: 1; keys: Partial<Record<ImageVendor, StoredKey>> };
type ReadResult = { ok: true; data: StoredKeys } | { ok: false; code: 'CORRUPT' | 'STORAGE' };

const isVendor = (value: string): value is ImageVendor =>
  value === 'minimax' || value === 'ark' || value === 'openai';

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Only the last 4 characters are shown; keys of 4 characters or fewer reveal nothing. */
export function maskKey(key: string): string {
  return key.length > 4 ? `••••${key.slice(-4)}` : '••••';
}

async function readStored(fsImpl: ImageGenFs, file: string): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await fsImpl.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { ok: true, data: { version: 1, keys: {} } };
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
  if (obj.version !== 1 || !obj.keys || typeof obj.keys !== 'object' || Array.isArray(obj.keys)) {
    return { ok: false, code: 'CORRUPT' };
  }
  const stored: StoredKeys = { version: 1, keys: {} };
  for (const [name, entry] of Object.entries(obj.keys as Record<string, unknown>)) {
    if (!isVendor(name)) return { ok: false, code: 'CORRUPT' };
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, code: 'CORRUPT' };
    const cipher = (entry as Record<string, unknown>).cipher;
    if (typeof cipher !== 'string' || cipher.length < 4 || cipher.length % 4 !== 0 || !BASE64.test(cipher)) {
      return { ok: false, code: 'CORRUPT' };
    }
    stored.keys[name] = { cipher };
  }
  return { ok: true, data: stored };
}

async function writeStored(
  fsImpl: ImageGenFs,
  dir: string,
  file: string,
  keys: StoredKeys['keys']
): Promise<boolean> {
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    await fsImpl.mkdir(dir, { recursive: true });
    const body = JSON.stringify({ version: 1, keys });
    await fsImpl.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(fsImpl, tmp, file);
    return true;
  } catch {
    await fsImpl.rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Create the main-process key store rooted at `<userData>/image-gen`.
 * `safeStorage` and `fs` can be injected; by default Electron's `safeStorage`
 * and `node:fs/promises` are used.
 */
export function createImageKeyStore(options: ImageKeyStoreOptions): ImageKeyStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: ImageGenFs = options.fs ?? fsPromises;
  const dir = join(options.userDataPath, IMAGE_GEN_DIR);
  const keysFile = join(dir, IMAGE_KEYS_FILE);

  const cryptoImpl = (): ImageKeyCrypto | undefined =>
    options.safeStorage ?? (electron as unknown as { safeStorage?: ImageKeyCrypto }).safeStorage;

  const readableCrypto = (): ImageKeyCrypto | null => {
    const crypto = cryptoImpl();
    if (!crypto) return null;
    try {
      return crypto.isEncryptionAvailable() ? crypto : null;
    } catch {
      return null;
    }
  };

  // Serialize mutations so two concurrent `set` calls cannot drop each other's entry.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const get = async (provider: string): Promise<KeyStoreResult<string | null>> => {
    if (!isVendor(provider)) return { ok: false, code: 'INVALID' };
    const crypto = readableCrypto();
    if (!crypto) return { ok: false, code: 'UNAVAILABLE' };
    const stored = await readStored(fsImpl, keysFile);
    if (!stored.ok) return stored;
    const entry = stored.data.keys[provider];
    if (!entry) return { ok: true, data: null };
    try {
      const plain = crypto.decryptString(Buffer.from(entry.cipher, 'base64'));
      if (typeof plain !== 'string' || !plain) return { ok: false, code: 'CORRUPT' };
      return { ok: true, data: plain };
    } catch {
      return { ok: false, code: 'CORRUPT' };
    }
  };

  const set = (provider: string, key: string): Promise<KeyStoreResult<{ masked: string }>> => {
    if (!isVendor(provider)) return Promise.resolve({ ok: false, code: 'INVALID' });
    const clean = typeof key === 'string' ? key.trim() : '';
    if (!clean || clean.length > KEY_MAX_LENGTH || /[\s\u0000-\u001f\u007f]/.test(clean)) {
      return Promise.resolve({ ok: false, code: 'INVALID' });
    }
    const crypto = readableCrypto();
    if (!crypto) return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    return enqueue(async () => {
      const before = await readStored(fsImpl, keysFile);
      if (!before.ok) return before;
      let cipher: Buffer;
      try {
        cipher = crypto.encryptString(clean);
      } catch {
        return { ok: false, code: 'STORAGE' as const };
      }
      if (!Buffer.isBuffer(cipher) || cipher.length === 0) return { ok: false, code: 'STORAGE' as const };
      const keys: StoredKeys['keys'] = { ...before.data.keys, [provider]: { cipher: cipher.toString('base64') } };
      if (!(await writeStored(fsImpl, dir, keysFile, keys))) return { ok: false, code: 'STORAGE' as const };
      return { ok: true, data: { masked: maskKey(clean) } } as const;
    });
  };

  const remove = (provider: string): Promise<KeyStoreResult> => {
    if (!isVendor(provider)) return Promise.resolve({ ok: false, code: 'INVALID' });
    return enqueue(async () => {
      const before = await readStored(fsImpl, keysFile);
      if (!before.ok) return before;
      if (!before.data.keys[provider]) return { ok: true, data: undefined };
      const keys: StoredKeys['keys'] = { ...before.data.keys };
      delete keys[provider];
      if (!(await writeStored(fsImpl, dir, keysFile, keys))) return { ok: false, code: 'STORAGE' };
      return { ok: true, data: undefined };
    });
  };

  return {
    set,
    remove,
    getForMain: get,
    has: async (provider) => {
      const result = await get(provider);
      return result.ok && result.data !== null;
    },
    masked: async (provider) => {
      const result = await get(provider);
      return result.ok && result.data ? maskKey(result.data) : null;
    },
  };
}
