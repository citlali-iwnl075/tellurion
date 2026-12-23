// S417: Telegram 备用入口的持久化。
// - token 用 safeStorage 加密（照 videoGen/keyStore.ts 的写法：临时档再改名、损坏回 CORRUPT、
//   加密不可用就拒绝存）。
// - 同一份档还存已配对的 chatId / userId / 显示名，以及 update offset（先落盘才交出消息）。
// - 档案路径、fs、加密器都可注入。

import { randomUUID } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from '../fsRetry';
import { isValidTelegramToken } from './client';

export const TELEGRAM_DIR = 'telegram';
export const TELEGRAM_STATE_FILE = 'state.json';
const DISPLAY_NAME_MAX = 128;

export type TelegramStoreCode = 'UNAVAILABLE' | 'INVALID' | 'CORRUPT' | 'STORAGE';

export type TelegramStoreResult<T = undefined> =
  | { ok: true; data: T }
  | { ok: false; code: TelegramStoreCode };

export interface TelegramPairing {
  chatId: number;
  userId: number;
  displayName: string;
}

export interface TelegramStoredState {
  pairing: TelegramPairing | null;
  offset: number;
}

export interface TelegramKeyCrypto {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type TelegramFs = Pick<typeof fsPromises, 'mkdir' | 'readFile' | 'writeFile' | 'rename' | 'rm'>;

export interface TelegramStoreOptions {
  userDataPath: string;
  safeStorage?: TelegramKeyCrypto;
  fs?: TelegramFs;
}

export interface TelegramStore {
  setToken(token: string): Promise<TelegramStoreResult<{ masked: string }>>;
  /** 只有主进程能用。 */
  getToken(): Promise<TelegramStoreResult<string | null>>;
  removeToken(): Promise<TelegramStoreResult<undefined>>;
  getState(): Promise<TelegramStoreResult<TelegramStoredState>>;
  setPairing(pairing: TelegramPairing): Promise<TelegramStoreResult<undefined>>;
  clearPairing(): Promise<TelegramStoreResult<undefined>>;
  setOffset(offset: number): Promise<TelegramStoreResult<undefined>>;
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function maskTelegramToken(token: string): string {
  return token.length > 4 ? `••••${token.slice(-4)}` : '••••';
}

export function isValidDisplayName(name: unknown): name is string {
  return typeof name === 'string' && name.length >= 1 && name.length <= DISPLAY_NAME_MAX && !/[\u0000-\u001f\u007f]/.test(name);
}

export function isValidPairing(p: unknown): p is TelegramPairing {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  const o = p as Record<string, unknown>;
  return (
    typeof o.chatId === 'number' &&
    Number.isSafeInteger(o.chatId) &&
    o.chatId !== 0 &&
    typeof o.userId === 'number' &&
    Number.isSafeInteger(o.userId) &&
    o.userId > 0 &&
    isValidDisplayName(o.displayName)
  );
}

interface StoredState {
  version: 1;
  token: { cipher: string } | null;
  pairing: TelegramPairing | null;
  offset: number;
}

type ReadResult = { ok: true; data: StoredState } | { ok: false; code: 'CORRUPT' | 'STORAGE' };

function emptyState(): StoredState {
  return { version: 1, token: null, pairing: null, offset: 0 };
}

async function readStored(fsImpl: TelegramFs, file: string): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await fsImpl.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { ok: true, data: emptyState() };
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

  let token: { cipher: string } | null = null;
  if (obj.token !== null && obj.token !== undefined) {
    if (typeof obj.token !== 'object' || Array.isArray(obj.token)) return { ok: false, code: 'CORRUPT' };
    const cipher = (obj.token as Record<string, unknown>).cipher;
    if (typeof cipher !== 'string' || cipher.length < 4 || cipher.length % 4 !== 0 || !BASE64.test(cipher)) {
      return { ok: false, code: 'CORRUPT' };
    }
    token = { cipher };
  }

  let pairing: TelegramPairing | null = null;
  if (obj.pairing !== null && obj.pairing !== undefined) {
    if (!isValidPairing(obj.pairing)) return { ok: false, code: 'CORRUPT' };
    pairing = { chatId: obj.pairing.chatId, userId: obj.pairing.userId, displayName: obj.pairing.displayName };
  }

  const offset = obj.offset;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return { ok: false, code: 'CORRUPT' };

  return { ok: true, data: { version: 1, token, pairing, offset } };
}

async function writeStored(fsImpl: TelegramFs, dir: string, file: string, state: StoredState): Promise<boolean> {
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    await fsImpl.mkdir(dir, { recursive: true });
    const body = JSON.stringify({ version: 1, token: state.token, pairing: state.pairing, offset: state.offset });
    await fsImpl.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(fsImpl, tmp, file);
    return true;
  } catch {
    await fsImpl.rm(tmp, { force: true }).catch(() => undefined);
    return false;
  }
}

/**
 * Create the main-process Telegram store rooted at `<userData>/telegram/state.json`.
 */
export function createTelegramStore(options: TelegramStoreOptions): TelegramStore {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fsImpl: TelegramFs = options.fs ?? fsPromises;
  const dir = join(options.userDataPath, TELEGRAM_DIR);
  const stateFile = join(dir, TELEGRAM_STATE_FILE);

  const cryptoImpl = (): TelegramKeyCrypto | undefined =>
    options.safeStorage ?? (globalThis as unknown as { safeStorage?: TelegramKeyCrypto }).safeStorage;

  const readableCrypto = (): TelegramKeyCrypto | null => {
    const crypto = cryptoImpl();
    if (!crypto) return null;
    try {
      return crypto.isEncryptionAvailable() ? crypto : null;
    } catch {
      return null;
    }
  };

  // Serialize mutations so token / pairing / offset writes cannot drop each other.
  let tail: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };

  const getToken = async (): Promise<TelegramStoreResult<string | null>> => {
    const crypto = readableCrypto();
    if (!crypto) return { ok: false, code: 'UNAVAILABLE' };
    const stored = await readStored(fsImpl, stateFile);
    if (!stored.ok) return stored;
    if (!stored.data.token) return { ok: true, data: null };
    try {
      const plain = crypto.decryptString(Buffer.from(stored.data.token.cipher, 'base64'));
      if (typeof plain !== 'string' || !plain) return { ok: false, code: 'CORRUPT' };
      return { ok: true, data: plain };
    } catch {
      return { ok: false, code: 'CORRUPT' };
    }
  };

  const setToken = (token: string): Promise<TelegramStoreResult<{ masked: string }>> => {
    const clean = typeof token === 'string' ? token.trim() : '';
    if (!isValidTelegramToken(clean)) return Promise.resolve({ ok: false, code: 'INVALID' });
    const crypto = readableCrypto();
    if (!crypto) return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    return enqueue(async () => {
      let cipher: Buffer;
      try {
        cipher = crypto.encryptString(clean);
      } catch {
        return { ok: false, code: 'STORAGE' as const };
      }
      if (!Buffer.isBuffer(cipher) || cipher.length === 0) return { ok: false, code: 'STORAGE' as const };
      // A token names one bot. Pairing and offset belong to the previous bot, so start clean
      // (this is also the way out of a damaged file).
      const next: StoredState = { ...emptyState(), token: { cipher: cipher.toString('base64') } };
      if (!(await writeStored(fsImpl, dir, stateFile, next))) return { ok: false, code: 'STORAGE' as const };
      return { ok: true, data: { masked: maskTelegramToken(clean) } } as const;
    });
  };

  const removeToken = (): Promise<TelegramStoreResult> => {
    return enqueue(async () => {
      if (!(await writeStored(fsImpl, dir, stateFile, emptyState()))) return { ok: false, code: 'STORAGE' as const };
      return { ok: true, data: undefined } as const;
    });
  };

  const getState = async (): Promise<TelegramStoreResult<TelegramStoredState>> => {
    const stored = await readStored(fsImpl, stateFile);
    if (!stored.ok) return stored;
    return {
      ok: true,
      data: {
        pairing: stored.data.pairing ? { ...stored.data.pairing } : null,
        offset: stored.data.offset,
      },
    };
  };

  const setPairing = (pairing: TelegramPairing): Promise<TelegramStoreResult> => {
    if (!isValidPairing(pairing)) return Promise.resolve({ ok: false, code: 'INVALID' });
    const clean: TelegramPairing = {
      chatId: pairing.chatId,
      userId: pairing.userId,
      displayName: pairing.displayName,
    };
    return enqueue(async () => {
      const before = await readStored(fsImpl, stateFile);
      if (!before.ok) return before;
      const next: StoredState = { ...before.data, pairing: clean };
      if (!(await writeStored(fsImpl, dir, stateFile, next))) return { ok: false, code: 'STORAGE' as const };
      return { ok: true, data: undefined } as const;
    });
  };

  const clearPairing = (): Promise<TelegramStoreResult> => {
    return enqueue(async () => {
      const before = await readStored(fsImpl, stateFile);
      if (!before.ok) return before;
      if (!before.data.pairing) return { ok: true, data: undefined } as const;
      const next: StoredState = { ...before.data, pairing: null };
      if (!(await writeStored(fsImpl, dir, stateFile, next))) return { ok: false, code: 'STORAGE' as const };
      return { ok: true, data: undefined } as const;
    });
  };

  const setOffset = (offset: number): Promise<TelegramStoreResult> => {
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      return Promise.resolve({ ok: false, code: 'INVALID' });
    }
    return enqueue(async () => {
      const before = await readStored(fsImpl, stateFile);
      if (!before.ok) return before;
      if (before.data.offset === offset) return { ok: true, data: undefined } as const;
      const next: StoredState = { ...before.data, offset };
      if (!(await writeStored(fsImpl, dir, stateFile, next))) return { ok: false, code: 'STORAGE' as const };
      return { ok: true, data: undefined } as const;
    });
  };

  return { setToken, getToken, removeToken, getState, setPairing, clearPairing, setOffset };
}
