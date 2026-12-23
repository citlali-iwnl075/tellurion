// @vitest-environment node
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
    removeHandler: (channel: string): void => {
      fake.handlers.delete(channel);
    },
  },
  app: { getPath: () => 'C:\\unused-user-data' },
  // Present but undefined: the store's default safeStorage lookup finds nothing.
  safeStorage: undefined,
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import type { ImageKeyCrypto } from '../../src/main/imageGen/keyStore';
import {
  destroyImageGenIpc,
  IMAGE_GEN_CHANNELS,
  MAX_IMAGE_KEY_LENGTH,
  MIN_IMAGE_KEY_LENGTH,
  registerImageGenIpc,
  type ImageGenIpcController,
  type ImageGenStatusData,
} from '../../src/main/imageGen/imageGenIpc';

// Obvious fake keys; no real credential is used anywhere in these tests.
const FAKE_KEY = 'test-key-0000';
const FAKE_KEY_B = 'test-key-1111';
const FAKE_KEY_C = 'test-key-3333';

const MAIN_WIN = { id: 1 } as unknown as BrowserWindow;
const OTHER_WIN = { id: 2 } as unknown as BrowserWindow;

function call(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return handler!(event, ...args);
}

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

const created: string[] = [];
const controllers: ImageGenIpcController[] = [];

async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-igi-'));
  created.push(dir);
  return dir;
}

interface Env {
  userData: string;
  controller: ImageGenIpcController;
}

async function makeEnv(options: { crypto?: ImageKeyCrypto | null } = {}): Promise<Env> {
  const userData = await makeTemp();
  const controller = registerImageGenIpc(() => MAIN_WIN, {
    userDataPath: userData,
    // `null` means: do not inject safeStorage (the mocked electron has none).
    safeStorage: options.crypto === null ? undefined : (options.crypto ?? fakeCrypto(true)),
  });
  controllers.push(controller);
  return { userData, controller };
}

const okStatus = async (): Promise<ImageGenStatusData> => {
  const result = (await call(IMAGE_GEN_CHANNELS.status, MAIN_WIN)) as
    | { ok: true; data: ImageGenStatusData }
    | { ok: false; code: string };
  expect(result.ok).toBe(true);
  return (result as { ok: true; data: ImageGenStatusData }).data;
};

beforeEach(() => {
  fake.handlers.clear();
});

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('imageGen IPC registration', () => {
  it('registers the four channels and dispose removes them', async () => {
    const env = await makeEnv();
    expect([...fake.handlers.keys()].sort()).toEqual(Object.values(IMAGE_GEN_CHANNELS).sort());
    env.controller.dispose();
    env.controller.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('destroyImageGenIpc disposes the active controller', async () => {
    await makeEnv();
    expect(fake.handlers.size).toBe(4);
    destroyImageGenIpc();
    expect(fake.handlers.size).toBe(0);
    // Calling it again (or with nothing registered) is a no-op.
    destroyImageGenIpc();
    expect(fake.handlers.size).toBe(0);
  });

  it('refuses calls from any window other than the main window', async () => {
    await makeEnv();
    const cases: Array<[string, unknown[]]> = [
      [IMAGE_GEN_CHANNELS.status, []],
      [IMAGE_GEN_CHANNELS.patch, [{ enabled: false }]],
      [IMAGE_GEN_CHANNELS.setKey, ['minimax', FAKE_KEY]],
      [IMAGE_GEN_CHANNELS.removeKey, ['minimax']],
    ];
    for (const [channel, args] of cases) {
      await expect(call(channel, OTHER_WIN, ...args)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
      await expect(call(channel, null, ...args)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    }
  });
});

describe('imageGen:status', () => {
  it('reports empty settings, unset keys and available encryption without any key', async () => {
    await makeEnv();
    const status = await okStatus();
    expect(status).toEqual({
      settings: { enabled: false },
      keys: { minimax: { set: false }, ark: { set: false }, openai: { set: false } },
      encryption: 'available',
    });
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY);
  });

  it('never returns the plaintext key, only the masked tail', async () => {
    await makeEnv();
    const set = await call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY);
    expect(set).toEqual({ ok: true, data: { masked: '••••0000' } });
    const status = await okStatus();
    expect(status.keys.minimax).toEqual({ set: true, masked: '••••0000' });
    expect(status.keys.ark).toEqual({ set: false });
    expect(status.keys.openai).toEqual({ set: false });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(FAKE_KEY);
    expect(serialized).not.toContain('test-key');
    expect(serialized).not.toContain(Buffer.from(FAKE_KEY, 'utf8').toString('base64'));
    // Only the masked string is present in the setKey answer.
    expect(Object.keys((set as { data: Record<string, unknown> }).data)).toEqual(['masked']);
  });

  it('rejects extra arguments', async () => {
    await makeEnv();
    await expect(call(IMAGE_GEN_CHANNELS.status, MAIN_WIN, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
  });

  it('reports encryption unavailable and unset keys when safeStorage is missing or throws', async () => {
    await makeEnv({ crypto: null });
    const status = await okStatus();
    expect(status.encryption).toBe('unavailable');
    expect(status.keys).toEqual({ minimax: { set: false }, ark: { set: false }, openai: { set: false } });

    fake.handlers.clear();
    const throwing = fakeCrypto(true);
    throwing.isEncryptionAvailable = () => {
      throw new Error('no keyring');
    };
    await makeEnv({ crypto: throwing });
    expect((await okStatus()).encryption).toBe('unavailable');
  });

  it('returns CORRUPT when the keys or settings file is bad', async () => {
    const env = await makeEnv();
    const dir = join(env.userData, 'image-gen');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'settings.json'), 'not json', 'utf8');
    await expect(call(IMAGE_GEN_CHANNELS.status, MAIN_WIN)).resolves.toEqual({ ok: false, code: 'CORRUPT' });

    await fsp.rm(join(dir, 'settings.json'));
    await fsp.writeFile(join(dir, 'keys.json'), '{"version":1,"keys":"nope"}', 'utf8');
    await expect(call(IMAGE_GEN_CHANNELS.status, MAIN_WIN)).resolves.toEqual({ ok: false, code: 'CORRUPT' });
  });
});

describe('imageGen:setKey / removeKey', () => {
  it('stores a trimmed key and answers with the masked form only', async () => {
    const env = await makeEnv();
    const result = await call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'ark', `  ${FAKE_KEY_B}  `);
    expect(result).toEqual({ ok: true, data: { masked: '••••1111' } });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY_B);
    expect((await okStatus()).keys.ark).toEqual({ set: true, masked: '••••1111' });
    const keysFile = join(env.userData, 'image-gen', 'keys.json');
    expect(await fsp.readFile(keysFile, 'utf8')).not.toContain(FAKE_KEY_B);
  });

  it('accepts each of the three vendors, including openai', async () => {
    const env = await makeEnv();
    await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: true,
      data: { masked: '••••0000' },
    });
    await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'ark', FAKE_KEY_B)).resolves.toEqual({
      ok: true,
      data: { masked: '••••1111' },
    });
    await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'openai', FAKE_KEY_C)).resolves.toEqual({
      ok: true,
      data: { masked: '••••3333' },
    });
    const status = await okStatus();
    expect(status.keys).toEqual({
      minimax: { set: true, masked: '••••0000' },
      ark: { set: true, masked: '••••1111' },
      openai: { set: true, masked: '••••3333' },
    });
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY);
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY_B);
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY_C);
    // All three live in the same encrypted keys file, none in settings.json.
    await expect(fsp.readFile(join(env.userData, 'image-gen', 'keys.json'), 'utf8')).resolves.toContain('cipher');
    expect(existsSync(join(env.userData, 'image-gen', 'settings.json'))).toBe(false);
  });

  it('returns UNAVAILABLE when safeStorage is unavailable and writes no keys file', async () => {
    const env = await makeEnv({ crypto: fakeCrypto(false) });
    await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
    expect(existsSync(join(env.userData, 'image-gen', 'keys.json'))).toBe(false);
    expect((await okStatus()).encryption).toBe('unavailable');
  });

  it('returns UNAVAILABLE when safeStorage is missing (no safeStorage in electron)', async () => {
    const env = await makeEnv({ crypto: null });
    await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
    expect(existsSync(join(env.userData, 'image-gen', 'keys.json'))).toBe(false);
  });

  it('rejects bad vendors, bad keys and wrong argument counts with INVALID', async () => {
    const env = await makeEnv();
    const badSetCalls: unknown[][] = [
      [],
      ['minimax'],
      ['minimax', FAKE_KEY, 'extra'],
      ['gemini', FAKE_KEY],
      [null, FAKE_KEY],
      [42, FAKE_KEY],
      ['minimax', 42],
      ['minimax', null],
      ['minimax', 'short'],
      ['minimax', 'x'.repeat(MIN_IMAGE_KEY_LENGTH - 1)],
      ['minimax', 'x'.repeat(MAX_IMAGE_KEY_LENGTH + 1)],
      ['minimax', `   ${'x'.repeat(MIN_IMAGE_KEY_LENGTH - 1)}   `],
      ['minimax', 'test-key\n0000'],
      ['minimax', 'test-key\r0000'],
      ['minimax', 'test key 0000'],
    ];
    for (const args of badSetCalls) {
      await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    const badRemoveCalls: unknown[][] = [[], ['minimax', 'extra'], ['gemini'], [null], [1]];
    for (const args of badRemoveCalls) {
      await expect(call(IMAGE_GEN_CHANNELS.removeKey, MAIN_WIN, ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(existsSync(join(env.userData, 'image-gen', 'keys.json'))).toBe(false);
  });

  it('removes a key and reports set:false afterwards', async () => {
    await makeEnv();
    await call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY);
    await call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'ark', FAKE_KEY_B);
    await expect(call(IMAGE_GEN_CHANNELS.removeKey, MAIN_WIN, 'minimax')).resolves.toEqual({
      ok: true,
      data: null,
    });
    const status = await okStatus();
    expect(status.keys.minimax).toEqual({ set: false });
    expect(status.keys.ark).toEqual({ set: true, masked: '••••1111' });
    await expect(call(IMAGE_GEN_CHANNELS.removeKey, MAIN_WIN, 'minimax')).resolves.toEqual({
      ok: true,
      data: null,
    });
  });

  it('reports CORRUPT when the keys file is bad', async () => {
    const env = await makeEnv();
    const dir = join(env.userData, 'image-gen');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'keys.json'), 'not json', 'utf8');
    await expect(call(IMAGE_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: false,
      code: 'CORRUPT',
    });
    await expect(call(IMAGE_GEN_CHANNELS.removeKey, MAIN_WIN, 'minimax')).resolves.toEqual({
      ok: false,
      code: 'CORRUPT',
    });
    expect(await fsp.readFile(join(dir, 'keys.json'), 'utf8')).toBe('not json');
  });
});

describe('imageGen:patch', () => {
  const VALID = {
    enabled: true,
    vendor: 'minimax',
    model: 'image-01',
    origin: 'https://api.minimaxi.com/v1',
  };

  it('saves whitelisted settings and reflects them in status', async () => {
    await makeEnv();
    const result = await call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, VALID);
    const expected = { enabled: true, vendor: 'minimax', model: 'image-01', origin: 'https://api.minimaxi.com' };
    expect(result).toEqual({ ok: true, data: expected });
    expect((await okStatus()).settings).toEqual(expected);
  });

  it('saves an Ark endpoint and clears it with null', async () => {
    await makeEnv();
    const result = await call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, {
      enabled: true,
      vendor: 'ark',
      model: 'doubao-seedream-5-5-261028',
      origin: 'https://ark.cn-beijing.volces.com/api/v3',
      endpoint: 'ep-20261216123456-abcde',
    });
    expect(result).toEqual({
      ok: true,
      data: {
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedream-5-5-261028',
        origin: 'https://ark.cn-beijing.volces.com',
        endpoint: 'ep-20261216123456-abcde',
      },
    });
    await expect(call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, { endpoint: null })).resolves.toEqual({
      ok: true,
      data: {
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedream-5-5-261028',
        origin: 'https://ark.cn-beijing.volces.com',
      },
    });
  });

  it('rejects patches carrying apiKey or extra fields, and leaves the file untouched', async () => {
    const env = await makeEnv();
    const bad: unknown[] = [
      { ...VALID, apiKey: FAKE_KEY },
      { apiKey: FAKE_KEY },
      { ...VALID, key: FAKE_KEY },
      { ...VALID, extra: 1 },
      { enabled: true },
      { enabled: 'yes' },
      { ...VALID, vendor: 'gemini' },
      null,
      'text',
      [],
    ];
    for (const patch of bad) {
      await expect(call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, patch)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    await expect(call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, VALID, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(existsSync(join(env.userData, 'image-gen', 'settings.json'))).toBe(false);
  });

  it('never writes a key into settings.json', async () => {
    const env = await makeEnv();
    await call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, VALID);
    const raw = await fsp.readFile(join(env.userData, 'image-gen', 'settings.json'), 'utf8');
    expect(raw).not.toContain(FAKE_KEY);
    expect(JSON.parse(raw)).toEqual({
      enabled: true,
      vendor: 'minimax',
      model: 'image-01',
      origin: 'https://api.minimaxi.com',
    });
  });

  it('returns CORRUPT for a broken settings file', async () => {
    const env = await makeEnv();
    const dir = join(env.userData, 'image-gen');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'settings.json'), '[]', 'utf8');
    await expect(call(IMAGE_GEN_CHANNELS.patch, MAIN_WIN, VALID)).resolves.toEqual({
      ok: false,
      code: 'CORRUPT',
    });
  });
});
