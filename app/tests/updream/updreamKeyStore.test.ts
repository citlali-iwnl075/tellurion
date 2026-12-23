// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createUpdreamKeyStore,
  UPDREAM_KEYS_FILE,
  type UpdreamKeyCrypto,
} from '../../src/main/updream/updreamKeyStore';

/** Stand-in for Electron safeStorage: reversible, but the ciphertext text is not the plaintext. */
function fakeSafeStorage(available = true): UpdreamKeyCrypto {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(text.slice(4), 'base64').toString('utf8');
    },
  };
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tellurion-updream-keys-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const API_KEY = 'sk-test1234567890abcdef';
const API_KEY_B = 'sk-second0987654321zzzz';

function setup(available = true) {
  const dir = tempDir();
  const file = join(dir, UPDREAM_KEYS_FILE);
  const store = createUpdreamKeyStore({ dir, safeStorage: fakeSafeStorage(available) });
  return { dir, file, store };
}

describe('createUpdreamKeyStore', () => {
  it('starts empty without creating a file', async () => {
    const { file, store } = setup();
    expect(await store.getForMain()).toEqual({ ok: true, data: null });
    expect(await store.has()).toBe(false);
    expect(await store.hint()).toBe(null);
    expect(existsSync(file)).toBe(false);
  });

  it('rejects an empty dir', () => {
    expect(() => createUpdreamKeyStore({ dir: '' })).toThrow(TypeError);
  });

  it('encrypts the key on disk and decrypts it only for the main process', async () => {
    const { file, store } = setup();

    const saved = await store.set(API_KEY);

    expect(saved).toEqual({ ok: true, data: { hint: 'sk-te…cdef' } });
    expect(await store.getForMain()).toEqual({ ok: true, data: API_KEY });
    expect(await store.has()).toBe(true);
    expect(await store.hint()).toBe('sk-te…cdef');

    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain(API_KEY);
    const stored = JSON.parse(raw);
    expect(stored).toEqual({ version: 1, key: { cipher: expect.any(String) } });
    expect(Buffer.from(stored.key.cipher, 'base64').toString('utf8')).not.toBe(API_KEY);
  });

  it('rejects malformed keys with INVALID and writes nothing', async () => {
    const { file, store } = setup();
    for (const bad of ['', '   ', 'sk-has space', 'sk-new\nline', 'x'.repeat(5000), 123 as unknown as string]) {
      expect(await store.set(bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(existsSync(file)).toBe(false);
  });

  it('answers UNAVAILABLE and writes nothing when safeStorage is unavailable', async () => {
    const { file, store } = setup(false);
    expect(await store.set(API_KEY)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.getForMain()).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await store.has()).toBe(false);
    expect(await store.hint()).toBe(null);
    expect(existsSync(file)).toBe(false);
  });

  it('removes the stored key and stays safe when repeated', async () => {
    const { file, store } = setup();
    await store.set(API_KEY);

    expect(await store.remove()).toEqual({ ok: true, data: undefined });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1 });
    expect(await store.getForMain()).toEqual({ ok: true, data: null });
    expect(await store.has()).toBe(false);
    expect(await store.remove()).toEqual({ ok: true, data: undefined });
  });

  it('reports CORRUPT for an unreadable file or a cipher that does not decrypt, and never overwrites it', async () => {
    const { file, store } = setup();

    writeFileSync(file, 'not json');
    expect(await store.getForMain()).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.set(API_KEY)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(readFileSync(file, 'utf8')).toBe('not json');

    writeFileSync(file, JSON.stringify({ version: 2, key: { cipher: 'QUJD' } }));
    expect(await store.getForMain()).toEqual({ ok: false, code: 'CORRUPT' });

    writeFileSync(file, JSON.stringify({ version: 1, key: { cipher: '***' } }));
    expect(await store.getForMain()).toEqual({ ok: false, code: 'CORRUPT' });

    // Proper base64 but the fake backend cannot decrypt it.
    writeFileSync(file, JSON.stringify({ version: 1, key: { cipher: Buffer.from('garbage').toString('base64') } }));
    expect(await store.getForMain()).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.set(API_KEY)).toEqual({ ok: false, code: 'CORRUPT' });
  });

  it('serializes concurrent saves so the last one wins', async () => {
    const { store } = setup();
    const results = await Promise.all([store.set(API_KEY), store.set(API_KEY_B)]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await store.getForMain()).toEqual({ ok: true, data: API_KEY_B });
  });

  it('reports STORAGE when the key folder cannot be written', async () => {
    const dir = tempDir();
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a folder');
    const store = createUpdreamKeyStore({ dir: join(blocker, 'sub'), safeStorage: fakeSafeStorage() });

    expect(await store.set(API_KEY)).toEqual({ ok: false, code: 'STORAGE' });
    // Windows reports ENOENT when a path crosses a file, which reads back as "no key yet";
    // on POSIX the same probe surfaces ENOTDIR and maps to STORAGE. Either way nothing was saved.
    expect(await store.getForMain()).toEqual({ ok: true, data: null });
  });
});
