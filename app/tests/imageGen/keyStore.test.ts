// @vitest-environment node
import { existsSync, promises as fs } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createImageKeyStore, maskKey, type ImageGenFs, type ImageKeyCrypto } from '../../src/main/imageGen/keyStore';

// Obvious fake keys; no real credential is used anywhere in these tests.
const FAKE_KEY = 'test-key-0000';
const FAKE_KEY_B = 'test-key-2222';

const created: string[] = [];

async function makeUserData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-imagegen-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Stand-in for Electron safeStorage: a reversible transform that never looks like the plaintext. */
function fakeCrypto(available = true): ImageKeyCrypto {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from('fake-enc:' + Buffer.from(plain, 'utf8').toString('base64'), 'utf8'),
    decryptString: (encrypted) => {
      const text = encrypted.toString('utf8');
      if (!text.startsWith('fake-enc:')) throw new Error('cannot decrypt');
      return Buffer.from(text.slice('fake-enc:'.length), 'base64').toString('utf8');
    },
  };
}

function proxyFs(overrides: Partial<Record<keyof ImageGenFs, unknown>>): ImageGenFs {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof ImageGenFs];
      return Reflect.get(target, prop, receiver);
    },
  }) as ImageGenFs;
}

const codeError = (code: string) => Object.assign(new Error(code), { code });

describe('image key store', () => {
  it('stores keys encrypted under <userData>/image-gen/keys.json, never in plaintext', async () => {
    const userData = await makeUserData();
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });

    expect(await store.set('minimax', FAKE_KEY)).toEqual({ ok: true, data: { masked: '••••0000' } });
    expect(await store.has('minimax')).toBe(true);
    expect(await store.has('ark')).toBe(false);
    expect(await store.masked('minimax')).toBe('••••0000');
    expect(await store.masked('ark')).toBeNull();
    expect(await store.getForMain('minimax')).toEqual({ ok: true, data: FAKE_KEY });

    const keysFile = join(userData, 'image-gen', 'keys.json');
    const raw = await readFile(keysFile, 'utf8');
    // Neither the key nor its base64 form nor its last-4 tail is written in clear.
    expect(raw).not.toContain(FAKE_KEY);
    expect(raw).not.toContain('test-key');
    expect(raw).not.toContain('0000');
    expect(raw).not.toContain(Buffer.from(FAKE_KEY, 'utf8').toString('base64'));
    const parsed = JSON.parse(raw) as { version: number; keys: Record<string, { cipher: string }> };
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.keys)).toEqual(['minimax']);
    expect(parsed.keys.minimax).not.toHaveProperty('key');
    expect(parsed.keys.minimax.cipher).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it('masks keys to the last 4 characters only', () => {
    expect(maskKey(FAKE_KEY)).toBe('••••0000');
    expect(maskKey('abcd')).toBe('••••');
    expect(maskKey('abcde')).toBe('••••bcde');
    expect(maskKey('ab')).toBe('••••');
    expect(maskKey(FAKE_KEY)).not.toContain('test-key');
  });

  it('returns the latest key after overwriting and keeps vendors separate', async () => {
    const userData = await makeUserData();
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    await store.set('minimax', FAKE_KEY);
    await store.set('ark', 'test-key-1111');
    await store.set('openai', 'test-key-3333');
    expect(await store.set('minimax', FAKE_KEY_B)).toEqual({ ok: true, data: { masked: '••••2222' } });
    expect(await store.getForMain('minimax')).toEqual({ ok: true, data: FAKE_KEY_B });
    expect(await store.getForMain('ark')).toEqual({ ok: true, data: 'test-key-1111' });
    expect(await store.getForMain('openai')).toEqual({ ok: true, data: 'test-key-3333' });
    expect(await store.masked('minimax')).toBe('••••2222');
    expect(await store.masked('ark')).toBe('••••1111');
    expect(await store.masked('openai')).toBe('••••3333');
  });

  it('serializes concurrent sets so none of the entries is lost', async () => {
    const userData = await makeUserData();
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    const results = await Promise.all([
      store.set('minimax', FAKE_KEY),
      store.set('ark', FAKE_KEY_B),
      store.set('openai', 'test-key-3333'),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await store.getForMain('minimax')).toEqual({ ok: true, data: FAKE_KEY });
    expect(await store.getForMain('ark')).toEqual({ ok: true, data: FAKE_KEY_B });
    expect(await store.getForMain('openai')).toEqual({ ok: true, data: 'test-key-3333' });
  });

  it('removes one vendor without touching the others, and remove is idempotent', async () => {
    const userData = await makeUserData();
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    await store.set('minimax', FAKE_KEY);
    await store.set('ark', FAKE_KEY_B);
    expect(await store.remove('minimax')).toEqual({ ok: true, data: undefined });
    expect(await store.has('minimax')).toBe(false);
    expect(await store.masked('minimax')).toBeNull();
    expect(await store.getForMain('minimax')).toEqual({ ok: true, data: null });
    expect(await store.getForMain('ark')).toEqual({ ok: true, data: FAKE_KEY_B });
    expect(await store.remove('minimax')).toEqual({ ok: true, data: undefined });
    expect(await store.remove('ark')).toEqual({ ok: true, data: undefined });
    expect(await store.has('ark')).toBe(false);
    const raw = await readFile(join(userData, 'image-gen', 'keys.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual({ version: 1, keys: {} });
  });

  it('returns UNAVAILABLE when safeStorage is not available and writes nothing', async () => {
    const userData = await makeUserData();
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto(false) });
    expect(await store.set('minimax', FAKE_KEY)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(existsSync(join(userData, 'image-gen'))).toBe(false);
    expect(await store.has('minimax')).toBe(false);
    expect(await store.masked('minimax')).toBeNull();
    expect(await store.getForMain('minimax')).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('treats a throwing safeStorage as UNAVAILABLE and writes nothing', async () => {
    const userData = await makeUserData();
    const crypto = fakeCrypto();
    crypto.isEncryptionAvailable = () => {
      throw new Error('no keyring');
    };
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: crypto });
    expect(await store.set('minimax', FAKE_KEY)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(existsSync(join(userData, 'image-gen', 'keys.json'))).toBe(false);
  });

  it('returns CORRUPT for a bad keys file without overwriting it', async () => {
    const userData = await makeUserData();
    const keysDir = join(userData, 'image-gen');
    const keysFile = join(keysDir, 'keys.json');
    await mkdir(keysDir, { recursive: true });
    const badFiles = [
      'not json',
      '[]',
      '{"version":2,"keys":{}}',
      '{"version":1,"keys":{"minimax":"test-key-0000"}}',
      '{"version":1,"keys":{"gemini":{"cipher":"ZmFrZQ=="}}}',
      '{"version":1,"keys":{"minimax":{"cipher":"not base64!"}}}',
      '{"version":1,"keys":{"minimax":{"cipher":""}}}',
    ];
    for (const bad of badFiles) {
      await writeFile(keysFile, bad, 'utf8');
      const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });
      expect(await store.getForMain('minimax')).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.has('minimax')).toBe(false);
      expect(await store.masked('minimax')).toBeNull();
      expect(await store.set('minimax', FAKE_KEY)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.remove('minimax')).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await readFile(keysFile, 'utf8')).toBe(bad);
    }
  });

  it('returns CORRUPT when a stored ciphertext cannot be decrypted', async () => {
    const userData = await makeUserData();
    const keysDir = join(userData, 'image-gen');
    await mkdir(keysDir, { recursive: true });
    const cipher = Buffer.from('garbage-that-our-fake-crypto-rejects', 'utf8').toString('base64');
    await writeFile(join(keysDir, 'keys.json'), JSON.stringify({ version: 1, keys: { minimax: { cipher } } }), 'utf8');
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await store.getForMain('minimax')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.has('minimax')).toBe(false);
    expect(await store.masked('minimax')).toBeNull();
  });

  it('rejects unknown vendors and malformed keys with INVALID and writes nothing', async () => {
    const userData = await makeUserData();
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto() });
    expect(await store.set('gemini', FAKE_KEY)).toEqual({ ok: false, code: 'INVALID' });
    for (const bad of ['', '   ', 'has space', 'line\nbreak', 'x'.repeat(4097), 42 as unknown as string]) {
      expect(await store.set('minimax', bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await store.getForMain('nope')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.has('nope')).toBe(false);
    expect(await store.masked('nope')).toBeNull();
    expect(await store.remove('nope')).toEqual({ ok: false, code: 'INVALID' });
    expect(existsSync(join(userData, 'image-gen'))).toBe(false);
  });

  it('returns STORAGE and cleans up the temp file when writing fails', async () => {
    const userData = await makeUserData();
    const failingFs = proxyFs({
      rename: async () => {
        throw codeError('ENOSPC');
      },
    });
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto(), fs: failingFs });
    expect(await store.set('minimax', FAKE_KEY)).toEqual({ ok: false, code: 'STORAGE' });
    const names = await readdir(join(userData, 'image-gen'));
    expect(names.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(await store.has('minimax')).toBe(false);
  });

  it('returns STORAGE when the keys file cannot be read', async () => {
    const userData = await makeUserData();
    const unreadable = proxyFs({
      readFile: async () => {
        throw codeError('EACCES');
      },
    });
    const store = createImageKeyStore({ userDataPath: userData, safeStorage: fakeCrypto(), fs: unreadable });
    expect(await store.set('minimax', FAKE_KEY)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.getForMain('minimax')).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.has('minimax')).toBe(false);
  });

  it('requires a userDataPath', () => {
    expect(() => createImageKeyStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createImageKeyStore({ userDataPath: '   ' })).toThrow(TypeError);
  });
});
