// @vitest-environment node
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createUpdreamConfig,
  UPDREAM_CREDITS_TTL_MS,
  updreamConfigFile,
  type UpdreamConfigDeps,
} from '../../src/main/updream/updreamConfig';
import { UPDREAM_KEYS_FILE, type UpdreamKeyCrypto } from '../../src/main/updream/updreamKeyStore';
import type { SpawnLike } from '../../src/main/updream/updreamRunner';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = { resume: vi.fn() };
  kill = vi.fn();
}

type SpawnCall = { command: string; args: string[]; options: Record<string, any> };

function fakeSpawn(onSpawn?: (child: FakeChild, call: SpawnCall) => void) {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  const spawn = ((command: string, args: string[], options: Record<string, any>) => {
    const child = new FakeChild();
    const call = { command, args: [...args], options };
    calls.push(call);
    children.push(child);
    // runUpdream attaches its listeners right after spawn() returns.
    if (onSpawn) queueMicrotask(() => onSpawn(child, call));
    return child;
  }) as unknown as SpawnLike;
  return { spawn, calls, children };
}

/** Stand-in for Electron safeStorage: reversible, but the ciphertext text is not the plaintext. */
function fakeSafeStorage(available = true) {
  let on = available;
  const crypto: UpdreamKeyCrypto = {
    isEncryptionAvailable: () => on,
    encryptString: (plain: string) => Buffer.from(`enc:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const text = buf.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('bad cipher');
      return Buffer.from(text.slice(4), 'base64').toString('utf8');
    },
  };
  return { crypto, setAvailable: (value: boolean) => (on = value) };
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tellurion-updream-config-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const CLI = 'C:\\tools\\updream.exe';
const API_KEY = 'sk-test1234567890abcdef';
const API_KEY_B = 'sk-second0987654321zzzz';
const OK_ENVELOPE = JSON.stringify({
  schema: 1,
  ok: true,
  data: { nickname: '小明', credits: { balance_credits: '120', frozen_credits: 5 } },
});

function setup(
  onSpawn?: (child: FakeChild, call: SpawnCall) => void,
  extra: Partial<UpdreamConfigDeps> = {},
  available = true
) {
  const dir = tempDir();
  const file = join(dir, 'updream.json');
  const keysFile = join(dir, UPDREAM_KEYS_FILE);
  const f = fakeSpawn(onSpawn);
  const safe = fakeSafeStorage(available);
  let clock = 1_000;
  const deps: UpdreamConfigDeps = {
    spawn: f.spawn,
    env: { PATH: '' },
    platform: 'win32',
    exists: (candidate) => candidate === CLI,
    now: () => clock,
    safeStorage: safe.crypto,
    ...extra,
  };
  const store = createUpdreamConfig(file, deps);
  return { dir, file, keysFile, f, store, deps, safe, advance: (ms: number) => (clock += ms) };
}

async function enabledStore(onSpawn?: (child: FakeChild, call: SpawnCall) => void) {
  const s = setup(onSpawn);
  expect(await s.store.setKey(API_KEY)).toMatchObject({ ok: true });
  expect(await s.store.set({ cliPath: CLI, enabled: true })).toMatchObject({ ok: true });
  return s;
}

describe('createUpdreamConfig', () => {
  it('starts disabled and creates no file until something is saved', async () => {
    const { file, keysFile, store } = setup();
    expect(await store.state()).toEqual({ enabled: false, hasKey: false });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(keysFile)).toBe(false);
  });

  it('refuses malformed keys with BAD_KEY and writes nothing', async () => {
    const { file, keysFile, store } = setup();
    for (const bad of ['not-a-key', 'sk-short', 'sk-has space 12345', 123, null, undefined, {}]) {
      expect(await store.setKey(bad)).toEqual({ ok: false, code: 'BAD_KEY' });
    }
    expect(existsSync(file)).toBe(false);
    expect(existsSync(keysFile)).toBe(false);
  });

  it('stores a valid key encrypted (safeStorage) and never returns it from state()', async () => {
    const { file, keysFile, store } = setup();

    const saved = await store.setKey(API_KEY);

    expect(saved).toEqual({
      ok: true,
      data: { enabled: false, hasKey: true, keyHint: 'sk-te…cdef', cliPath: undefined, cliFound: undefined },
    });
    expect(JSON.stringify(saved)).not.toContain(API_KEY);
    expect(JSON.stringify(await store.state())).not.toContain(API_KEY);

    // Saving a key does not touch updream.json (settings only) and never writes the key in plaintext.
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(keysFile, 'utf8')).not.toContain(API_KEY);

    // updream-keys.json holds a versioned cipher blob, not the key.
    const stored = JSON.parse(readFileSync(keysFile, 'utf8'));
    expect(stored).toEqual({ version: 1, key: { cipher: expect.any(String) } });
    expect(stored.key.cipher).not.toBe(API_KEY);
    expect(Buffer.from(stored.key.cipher, 'base64').toString('utf8')).not.toBe(API_KEY);
  });

  it('forgets the key and turns the tool off when setKey gets an empty string', async () => {
    const { file, keysFile, store } = setup();
    await store.setKey(API_KEY);

    const cleared = await store.setKey('   ');

    expect(cleared).toEqual({
      ok: true,
      data: { enabled: false, hasKey: false, keyHint: undefined, cliPath: undefined, cliFound: undefined },
    });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabled: false });
    expect(JSON.parse(readFileSync(keysFile, 'utf8'))).toEqual({ version: 1 });
  });

  it('needs a key, an absolute CLI path and a CLI that exists before turning on', async () => {
    const { file, store } = setup();

    expect(await store.set({ enabled: true })).toEqual({ ok: false, code: 'NO_KEY' });
    expect(existsSync(file)).toBe(false);

    await store.setKey(API_KEY);
    expect(await store.set({ enabled: true })).toEqual({ ok: false, code: 'NO_CLI' });
    expect(await store.set({ cliPath: 'tools\\updream.exe' })).toEqual({ ok: false, code: 'CLI' });
    expect(await store.set({ cliPath: 'C:\\missing\\updream.exe' })).toMatchObject({
      ok: true,
      data: { cliPath: 'C:\\missing\\updream.exe', cliFound: undefined, enabled: false },
    });
    expect(await store.set({ enabled: true })).toEqual({ ok: false, code: 'NO_CLI' });

    const configured = await store.set({ cliPath: CLI });
    expect(configured).toEqual({
      ok: true,
      data: { enabled: false, hasKey: true, keyHint: 'sk-te…cdef', cliPath: CLI, cliFound: CLI },
    });
    const on = await store.set({ enabled: true });
    expect(on).toEqual({
      ok: true,
      data: { enabled: true, hasKey: true, keyHint: 'sk-te…cdef', cliPath: CLI, cliFound: CLI },
    });
    // Enabled settings on disk still carry no key of any kind.
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    expect(onDisk).toEqual({ enabled: true, cliPath: CLI });
  });

  it('strips quotes from a pasted CLI path and can clear it again', async () => {
    const { store } = setup();
    await store.setKey(API_KEY);

    const quoted = await store.set({ cliPath: `"${CLI}"` });
    expect(quoted).toMatchObject({ ok: true, data: { cliPath: CLI, cliFound: CLI } });

    const cleared = await store.set({ cliPath: '' });
    expect(cleared).toEqual({
      ok: true,
      data: { enabled: false, hasKey: true, keyHint: 'sk-te…cdef', cliPath: undefined, cliFound: undefined },
    });
  });

  it('ignores a legacy plaintext apiKey in updream.json and keeps the key in the encrypted store', async () => {
    const { file, keysFile, store } = setup();
    writeFileSync(file, JSON.stringify({ enabled: true, apiKey: API_KEY, cliPath: CLI }));

    // Without an entry in the encrypted store there is no usable key.
    expect(await store.state()).toEqual({
      enabled: false,
      hasKey: false,
      keyHint: undefined,
      cliPath: CLI,
      cliFound: CLI,
    });
    expect(existsSync(keysFile)).toBe(false);
    const saved = await store.setKey(API_KEY);
    expect(saved).toMatchObject({ ok: true, data: { hasKey: true, keyHint: 'sk-te…cdef' } });
    // Saving settings never copies the key back into updream.json.
    await store.set({ enabled: true });
    expect(readFileSync(file, 'utf8')).not.toContain(API_KEY);
  });

  it('keeps the saved settings and key across a restart', async () => {
    const { file, deps, store } = setup();
    await store.setKey(API_KEY);
    await store.set({ cliPath: CLI, enabled: true });

    const again = createUpdreamConfig(file, deps);
    expect(await again.state()).toEqual({
      enabled: true,
      hasKey: true,
      keyHint: 'sk-te…cdef',
      cliPath: CLI,
      cliFound: CLI,
    });
  });

  it('reports UNAVAILABLE (and writes nothing) when safeStorage is unavailable', async () => {
    const { file, keysFile, store } = setup(undefined, {}, false);

    expect(await store.setKey(API_KEY)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(existsSync(file)).toBe(false);
    expect(existsSync(keysFile)).toBe(false);
    expect(await store.state()).toEqual({ enabled: false, hasKey: false });
    expect(await store.check()).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
  });

  it('reports CORRUPT when the key file or cipher cannot be read', async () => {
    const s = setup();
    writeFileSync(s.keysFile, 'not json at all');
    expect(await s.store.state()).toEqual({ enabled: false, hasKey: false });
    expect(await s.store.setKey(API_KEY)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await s.store.check()).toMatchObject({ ok: false, code: 'CORRUPT' });

    // A well-formed file whose cipher does not decrypt is corrupt too.
    writeFileSync(s.keysFile, JSON.stringify({ version: 1, key: { cipher: Buffer.from('nope').toString('base64') } }));
    expect(await s.store.state()).toEqual({ enabled: false, hasKey: false });
    expect(await s.store.setKey(API_KEY)).toEqual({ ok: false, code: 'CORRUPT' });
  });

  it('reports a storage failure as STORAGE', async () => {
    const dir = tempDir();
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'not a folder');
    const store = createUpdreamConfig(join(blocker, 'updream.json'), {
      spawn: fakeSpawn().spawn,
      env: { PATH: '' },
      platform: 'win32',
      exists: (candidate) => candidate === CLI,
      safeStorage: fakeSafeStorage().crypto,
    });

    expect(await store.setKey(API_KEY)).toEqual({ ok: false, code: 'STORAGE' });
  });

  it('check() explains a missing key or CLI without spawning anything', async () => {
    const s = setup();
    expect(await s.store.check()).toMatchObject({ ok: false, code: 'NO_KEY' });
    await s.store.setKey(API_KEY);
    expect(await s.store.check()).toMatchObject({ ok: false, code: 'NO_CLI' });
    expect(s.f.calls).toHaveLength(0);
  });

  it('check() runs auth status with the key only in the environment and summarizes the reply', async () => {
    const s = await enabledStore((child) => {
      child.stdout.emit('data', Buffer.from(OK_ENVELOPE));
      child.emit('close', 0);
    });

    const checked = await s.store.check();

    expect(checked).toEqual({ ok: true, account: '小明', credits: '120' });
    expect(s.f.calls).toHaveLength(1);
    expect(s.f.calls[0].args).toEqual(['auth', 'status']);
    expect(s.f.calls[0].command).toBe(CLI);
    expect(s.f.calls[0].options.env.UPDREAM_API_KEY).toBe(API_KEY);
    expect(s.f.calls[0].args.join(' ')).not.toContain(API_KEY);
    expect(s.f.calls[0].options.cwd).toBe(join(s.dir, 'updream-home'));
  });

  it('check() passes a CLI error through with the key redacted', async () => {
    const envelope = JSON.stringify({
      schema: 1,
      ok: false,
      error: { code: 'UNAUTHORIZED', message: `key ${API_KEY} is not valid` },
    });
    const s = await enabledStore((child) => {
      child.stdout.emit('data', Buffer.from(envelope));
      child.emit('close', 1);
    });

    const checked = await s.store.check();

    expect(checked).toMatchObject({ ok: false, code: 'UNAUTHORIZED' });
    if (checked.ok) return;
    expect(checked.message).toContain('not valid');
    expect(checked.message).not.toContain(API_KEY);
  });

  it('credits() is undefined while the tool is off or has no key, without running the CLI', async () => {
    const s = setup();
    expect(await s.store.credits()).toBeUndefined();
    await s.store.setKey(API_KEY);
    expect(await s.store.credits()).toBeUndefined();
    expect(s.f.calls).toHaveLength(0);
  });

  it('credits() reads the balance, caches it for 30 seconds, then asks again', async () => {
    const s = await enabledStore((child) => {
      child.stdout.emit('data', Buffer.from(OK_ENVELOPE));
      child.emit('close', 0);
    });

    expect(await s.store.credits()).toEqual({ available: 120, frozen: 5 });
    expect(await s.store.credits()).toEqual({ available: 120, frozen: 5 });
    expect(s.f.calls).toHaveLength(1);

    s.advance(UPDREAM_CREDITS_TTL_MS + 1);
    expect(await s.store.credits()).toEqual({ available: 120, frozen: 5 });
    expect(s.f.calls).toHaveLength(2);
  });

  it('saving a new key clears the credit cache and the next run uses the new key', async () => {
    const s = await enabledStore((child) => {
      child.stdout.emit('data', Buffer.from(OK_ENVELOPE));
      child.emit('close', 0);
    });
    await s.store.credits();
    expect(s.f.calls).toHaveLength(1);

    await s.store.setKey(API_KEY_B);
    await s.store.credits();

    expect(s.f.calls).toHaveLength(2);
    expect(s.f.calls[1].options.env.UPDREAM_API_KEY).toBe(API_KEY_B);
  });

  it('never shows a credit answer that arrives after the key changed', async () => {
    const s = await enabledStore();
    const pending = s.store.credits();
    // credits() reads the key store asynchronously before spawning the CLI.
    await vi.waitFor(() => expect(s.f.calls).toHaveLength(1));

    // The key is replaced while the CLI call for the old key is still in flight.
    await s.store.setKey(API_KEY_B);
    s.f.children[0].stdout.emit('data', Buffer.from(OK_ENVELOPE));
    s.f.children[0].emit('close', 0);

    expect(await pending).toBeUndefined();
  });

  it('updreamConfigFile() points at updream.json under userData', () => {
    expect(updreamConfigFile('C:\\Users\\x\\AppData\\Roaming\\Tellurion')).toBe(
      join('C:\\Users\\x\\AppData\\Roaming\\Tellurion', 'updream.json')
    );
  });
});
