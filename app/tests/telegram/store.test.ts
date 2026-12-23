// @vitest-environment node
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  TELEGRAM_DIR,
  TELEGRAM_STATE_FILE,
  createTelegramStore,
  isValidDisplayName,
  isValidPairing,
  maskTelegramToken,
  type TelegramFs,
  type TelegramKeyCrypto,
  type TelegramPairing,
} from '../../src/main/telegram/store';

// Obviously fake token; no real credential is used anywhere in these tests.
const TOKEN = '123456:AAFakeTokenForTestsOnly_abc';
const PAIRING: TelegramPairing = { chatId: 111, userId: 222, displayName: 'Alice' };

const created: string[] = [];

async function makeUserData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-telegram-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function stateFileOf(userData: string): string {
  return join(userData, TELEGRAM_DIR, TELEGRAM_STATE_FILE);
}

async function writeRawState(userData: string, raw: string): Promise<void> {
  await mkdir(join(userData, TELEGRAM_DIR), { recursive: true });
  await writeFile(stateFileOf(userData), raw, 'utf8');
}

/** Stand-in for Electron safeStorage: reversible, never contains the plaintext token. */
function fakeCrypto(available = true): TelegramKeyCrypto {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from('tg-fake:' + Buffer.from(plain, 'utf8').toString('base64'), 'utf8'),
    decryptString: (encrypted) => {
      const text = encrypted.toString('utf8');
      if (!text.startsWith('tg-fake:')) throw new Error('cannot decrypt');
      return Buffer.from(text.slice('tg-fake:'.length), 'base64').toString('utf8');
    },
  };
}

function brokenDecryptCrypto(): TelegramKeyCrypto {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(plain, 'utf8'),
    decryptString: () => {
      throw new Error('keychain changed');
    },
  };
}

function throwingEncryptCrypto(): TelegramKeyCrypto {
  return {
    isEncryptionAvailable: () => true,
    encryptString: () => {
      throw new Error('keychain locked');
    },
    decryptString: () => '',
  };
}

function spyFs() {
  const writes: string[] = [];
  const renames: Array<[string, string]> = [];
  const fsImpl = new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'writeFile') {
        return (path: string, data: string, opts: unknown) => {
          writes.push(path);
          return fs.writeFile(path, data, opts as never);
        };
      }
      if (prop === 'rename') {
        return (from: string, to: string) => {
          renames.push([from, to]);
          return fs.rename(from, to);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as TelegramFs;
  return { fsImpl, writes, renames };
}

function failingRenameFs(code: string) {
  const removed: string[] = [];
  const fsImpl = new Proxy(fs, {
    get(target, prop, receiver) {
      if (prop === 'rename') {
        return () => Promise.reject(Object.assign(new Error(code), { code }));
      }
      if (prop === 'rm') {
        return (path: string, opts: unknown) => {
          removed.push(path);
          return fs.rm(path, opts as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as TelegramFs;
  return { fsImpl, removed };
}

describe('telegram store helpers', () => {
  it('masks tokens down to the last four characters', () => {
    expect(maskTelegramToken('123456:abcdefgh')).toBe('••••efgh');
    expect(maskTelegramToken('abcd')).toBe('••••');
    expect(maskTelegramToken('')).toBe('••••');
  });

  it('validates display names and pairing records', () => {
    expect(isValidDisplayName('Alice')).toBe(true);
    expect(isValidDisplayName('')).toBe(false);
    expect(isValidDisplayName('a'.repeat(128))).toBe(true);
    expect(isValidDisplayName('a'.repeat(129))).toBe(false);
    expect(isValidDisplayName('bad\u0001name')).toBe(false);
    expect(isValidDisplayName(42 as unknown as string)).toBe(false);

    expect(isValidPairing(PAIRING)).toBe(true);
    expect(isValidPairing({ ...PAIRING, chatId: 0 })).toBe(false);
    expect(isValidPairing({ ...PAIRING, chatId: 1.5 })).toBe(false);
    expect(isValidPairing({ ...PAIRING, userId: 0 })).toBe(false);
    expect(isValidPairing({ ...PAIRING, userId: -5 })).toBe(false);
    expect(isValidPairing({ ...PAIRING, displayName: '' })).toBe(false);
    expect(isValidPairing(null)).toBe(false);
    expect(isValidPairing([])).toBe(false);
  });

  it('requires a userDataPath', () => {
    expect(() => createTelegramStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createTelegramStore(undefined as never)).toThrow(TypeError);
  });
});

describe('telegram store token', () => {
  it('stores the token encrypted under <userData>/telegram/state.json, never plaintext', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });

    expect(await store.setToken(TOKEN)).toEqual({ ok: true, data: { masked: '••••_abc' } });
    const raw = await readFile(stateFileOf(userData), 'utf8');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain('AAFakeToken');
    const parsed = JSON.parse(raw) as { version: number; token: { cipher: string } | null; pairing: unknown; offset: number };
    expect(parsed.version).toBe(1);
    expect(typeof parsed.token?.cipher).toBe('string');
    expect(parsed.pairing).toBeNull();
    expect(parsed.offset).toBe(0);

    expect(await store.getToken()).toEqual({ ok: true, data: TOKEN });
    expect(await store.removeToken()).toEqual({ ok: true, data: undefined });
    expect(await store.getToken()).toEqual({ ok: true, data: null });
    expect(await store.removeToken()).toEqual({ ok: true, data: undefined });
  });

  it('trims surrounding whitespace before storing', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await store.setToken(`  ${TOKEN}  `)).toEqual({ ok: true, data: { masked: '••••_abc' } });
    expect(await store.getToken()).toEqual({ ok: true, data: TOKEN });
  });

  it('refuses to store when encryption is unavailable', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto(false) });
    expect(await store.setToken(TOKEN)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.getToken()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await readdir(userData)).toEqual([]);
  });

  it('treats missing safeStorage (plain node) as unavailable for token access', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData });
    expect(await store.setToken(TOKEN)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.getToken()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    // Non-secret state still reads fine without a crypto provider.
    expect(await store.getState()).toEqual({ ok: true, data: { pairing: null, offset: 0 } });
  });

  it('reads state but refuses token when encryption becomes unavailable later', async () => {
    const userData = await makeUserData();
    const good = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    await good.setToken(TOKEN);
    await good.setPairing(PAIRING);
    await good.setOffset(9);

    const locked = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto(false) });
    expect(await locked.getToken()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await locked.getState()).toEqual({ ok: true, data: { pairing: PAIRING, offset: 9 } });
  });

  it('rejects malformed tokens as INVALID without writing anything', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    for (const bad of ['', '   ', 'has space', 'slash/inside', 'a'.repeat(257)]) {
      expect(await store.setToken(bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await readdir(userData)).toEqual([]);
  });

  it('maps an encrypt failure to STORAGE and leaves no partial state', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: throwingEncryptCrypto() });
    expect(await store.setToken(TOKEN)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await readdir(userData)).toEqual([]);
  });

  it('maps a decrypt failure to CORRUPT', async () => {
    const userData = await makeUserData();
    const good = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    await good.setToken(TOKEN);
    const broken = createTelegramStore({ userDataPath: userData, safeStorage: brokenDecryptCrypto() });
    expect(await broken.getToken()).toEqual({ ok: false, code: 'CORRUPT' });
  });
});

describe('telegram store state', () => {
  it('starts empty and persists pairing + offset independently of the token', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await store.getState()).toEqual({ ok: true, data: { pairing: null, offset: 0 } });

    await store.setToken(TOKEN);
    expect(await store.setPairing(PAIRING)).toEqual({ ok: true, data: undefined });
    expect(await store.setOffset(55)).toEqual({ ok: true, data: undefined });
    expect(await store.getState()).toEqual({ ok: true, data: { pairing: PAIRING, offset: 55 } });
    expect(await store.getToken()).toEqual({ ok: true, data: TOKEN });

    // Reopening with a fresh instance sees the same state (restart persistence).
    const reopened = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await reopened.getState()).toEqual({ ok: true, data: { pairing: PAIRING, offset: 55 } });
    expect(await reopened.getToken()).toEqual({ ok: true, data: TOKEN });

    expect(await reopened.clearPairing()).toEqual({ ok: true, data: undefined });
    expect(await reopened.getState()).toEqual({ ok: true, data: { pairing: null, offset: 55 } });
    expect(await reopened.getToken()).toEqual({ ok: true, data: TOKEN });
    await reopened.removeToken();
    expect(await reopened.getState()).toEqual({ ok: true, data: { pairing: null, offset: 0 } });
  });

  it('starts clean for a new token: pairing and offset belong to the old bot', async () => {
    const store = createTelegramStore({ userDataPath: await makeUserData(), safeStorage: fakeCrypto() });
    await store.setToken(TOKEN);
    await store.setPairing(PAIRING);
    await store.setOffset(55);
    await store.setToken(`${TOKEN}2`);
    expect(await store.getState()).toEqual({ ok: true, data: { pairing: null, offset: 0 } });
  });

  it('validates pairing and offset inputs', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await store.setPairing({ ...PAIRING, userId: 0 })).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPairing({ ...PAIRING, displayName: '' })).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setOffset(-1)).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setOffset(2.5)).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setOffset(Number.NaN)).toEqual({ ok: false, code: 'INVALID' });
    expect(await readdir(userData)).toEqual([]);
  });

  it('serializes concurrent writes so none are dropped', async () => {
    const userData = await makeUserData();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    const results = await Promise.all([
      store.setToken(TOKEN),
      store.setPairing(PAIRING),
      store.setOffset(41),
      store.setOffset(42),
      store.setOffset(43),
    ]);
    for (const r of results) expect(r.ok).toBe(true);
    const reopened = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await reopened.getToken()).toEqual({ ok: true, data: TOKEN });
    expect(await reopened.getState()).toEqual({ ok: true, data: { pairing: PAIRING, offset: 43 } });
    // Only the final file remains; no temp leftovers.
    expect(await readdir(join(userData, TELEGRAM_DIR))).toEqual([TELEGRAM_STATE_FILE]);
  });
});

describe('telegram store atomic writes', () => {
  it('writes to a .tmp file first, then renames it onto state.json', async () => {
    const userData = await makeUserData();
    const spy = spyFs();
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto(), fs: spy.fsImpl });
    expect((await store.setToken(TOKEN)).ok).toBe(true);
    expect(spy.writes).toHaveLength(1);
    expect(spy.writes[0].startsWith(join(userData, TELEGRAM_DIR))).toBe(true);
    expect(spy.writes[0].endsWith('.tmp')).toBe(true);
    expect(spy.renames).toHaveLength(1);
    expect(spy.renames[0][0]).toBe(spy.writes[0]);
    expect(spy.renames[0][1]).toBe(stateFileOf(userData));
    expect(await readdir(join(userData, TELEGRAM_DIR))).toEqual([TELEGRAM_STATE_FILE]);
  });

  it('maps a rename failure to STORAGE, cleans the temp file and keeps the old state', async () => {
    const userData = await makeUserData();
    const good = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    await good.setOffset(7);
    const before = await readFile(stateFileOf(userData), 'utf8');

    const failing = failingRenameFs('ENOENT');
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto(), fs: failing.fsImpl });
    expect(await store.setOffset(8)).toEqual({ ok: false, code: 'STORAGE' });
    expect(failing.removed).toHaveLength(1);
    expect(failing.removed[0].endsWith('.tmp')).toBe(true);
    expect(await readFile(stateFileOf(userData), 'utf8')).toBe(before);
    expect(await readdir(join(userData, TELEGRAM_DIR))).toEqual([TELEGRAM_STATE_FILE]);
  });

  it('maps a non-ENOENT read failure to STORAGE', async () => {
    const userData = await makeUserData();
    const fsImpl = new Proxy(fs, {
      get(target, prop, receiver) {
        if (prop === 'readFile') {
          return () => Promise.reject(Object.assign(new Error('eacces'), { code: 'EACCES' }));
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as TelegramFs;
    const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto(), fs: fsImpl });
    expect(await store.getState()).toEqual({ ok: false, code: 'STORAGE' });
  });
});

describe('telegram store corruption handling', () => {
  const corruptSamples: Array<[string, string]> = [
    ['invalid JSON', '{not json'],
    ['not an object', '"hello"'],
    ['array root', '[]'],
    ['wrong version', JSON.stringify({ version: 2, token: null, pairing: null, offset: 0 })],
    ['cipher not base64', JSON.stringify({ version: 1, token: { cipher: 'not base64!' }, pairing: null, offset: 0 })],
    ['cipher too short', JSON.stringify({ version: 1, token: { cipher: 'AA' }, pairing: null, offset: 0 })],
    ['cipher bad length', JSON.stringify({ version: 1, token: { cipher: 'AAAAA' }, pairing: null, offset: 0 })],
    [
      'pairing invalid',
      JSON.stringify({ version: 1, token: null, pairing: { chatId: 1, userId: 0, displayName: 'x' }, offset: 0 }),
    ],
    ['offset negative', JSON.stringify({ version: 1, token: null, pairing: null, offset: -1 })],
    ['offset float', JSON.stringify({ version: 1, token: null, pairing: null, offset: 1.5 })],
    ['offset string', JSON.stringify({ version: 1, token: null, pairing: null, offset: '3' })],
  ];

  for (const [label, raw] of corruptSamples) {
    it(`returns CORRUPT for ${label} and changes nothing until the token is removed or replaced`, async () => {
      const userData = await makeUserData();
      await writeRawState(userData, raw);
      const store = createTelegramStore({ userDataPath: userData, safeStorage: fakeCrypto() });

      expect(await store.getState()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.getToken()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.setPairing(PAIRING)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.setOffset(12)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.clearPairing()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await readFile(stateFileOf(userData), 'utf8')).toBe(raw);
      expect(await readdir(join(userData, TELEGRAM_DIR))).toEqual([TELEGRAM_STATE_FILE]);
      expect(await store.removeToken()).toEqual({ ok: true, data: undefined });
      expect(await store.getState()).toEqual({ ok: true, data: { pairing: null, offset: 0 } });
    });
  }
});
