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

import type { VideoKeyCrypto } from '../../src/main/videoGen/keyStore';
import {
  destroyVideoGenIpc,
  MAX_VIDEO_KEY_LENGTH,
  MIN_VIDEO_KEY_LENGTH,
  registerVideoGenIpc,
  VIDEO_GEN_CHANNELS,
  type VideoGenIpcController,
  type VideoGenStatusData,
} from '../../src/main/videoGen/videoGenIpc';

// Obvious fake keys; no real credential is used anywhere in these tests.
const FAKE_KEY = 'test-key-0000';
const FAKE_KEY_B = 'test-key-1111';

const MAIN_WIN = { id: 1 } as unknown as BrowserWindow;
const OTHER_WIN = { id: 2 } as unknown as BrowserWindow;

function call(channel: string, event: unknown, ...args: unknown[]): unknown {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return handler!(event, ...args);
}

/** Stand-in for Electron safeStorage: a reversible transform that never looks like the plaintext. */
function fakeCrypto(available = true): VideoKeyCrypto {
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
const controllers: VideoGenIpcController[] = [];

async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-vgi-'));
  created.push(dir);
  return dir;
}

interface Env {
  userData: string;
  controller: VideoGenIpcController;
}

async function makeEnv(options: { crypto?: VideoKeyCrypto | null } = {}): Promise<Env> {
  const userData = await makeTemp();
  const controller = registerVideoGenIpc(() => MAIN_WIN, {
    userDataPath: userData,
    // `null` means: do not inject safeStorage (the mocked electron has none).
    safeStorage: options.crypto === null ? undefined : (options.crypto ?? fakeCrypto(true)),
  });
  controllers.push(controller);
  return { userData, controller };
}

const okStatus = async (): Promise<VideoGenStatusData> => {
  const result = (await call(VIDEO_GEN_CHANNELS.status, MAIN_WIN)) as { ok: true; data: VideoGenStatusData } | { ok: false; code: string };
  expect(result.ok).toBe(true);
  return (result as { ok: true; data: VideoGenStatusData }).data;
};

beforeEach(() => {
  fake.handlers.clear();
});

afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.dispose();
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('videoGen Ipc registration', () => {
  it('registers every channel and dispose removes them', async () => {
    const env = await makeEnv();
    expect([...fake.handlers.keys()].sort()).toEqual(Object.values(VIDEO_GEN_CHANNELS).sort());
    env.controller.dispose();
    env.controller.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('destroyVideoGenIpc disposes the active controller', async () => {
    await makeEnv();
    expect(fake.handlers.size).toBe(6);
    destroyVideoGenIpc();
    expect(fake.handlers.size).toBe(0);
    // Calling it again (or with nothing registered) is a no-op.
    destroyVideoGenIpc();
    expect(fake.handlers.size).toBe(0);
  });

  it('refuses calls from any window other than the main window', async () => {
    await makeEnv();
    const cases: Array<[string, unknown[]]> = [
      [VIDEO_GEN_CHANNELS.status, []],
      [VIDEO_GEN_CHANNELS.patch, [{ enabled: false }]],
      [VIDEO_GEN_CHANNELS.setKey, ['minimax', FAKE_KEY]],
      [VIDEO_GEN_CHANNELS.removeKey, ['minimax']],
    ];
    for (const [channel, args] of cases) {
      await expect(call(channel, OTHER_WIN, ...args)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
      await expect(call(channel, null, ...args)).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    }
  });
});

describe('videoGen:status', () => {
  it('reports empty settings, unset keys and available encryption without any key', async () => {
    await makeEnv();
    const status = await okStatus();
    expect(status).toEqual({
      settings: { enabled: false },
      keys: { minimax: { set: false }, ark: { set: false } },
      encryption: 'available',
    });
    expect(JSON.stringify(status)).not.toContain(FAKE_KEY);
  });

  it('never returns the plaintext key, only the masked tail', async () => {
    await makeEnv();
    const set = await call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY);
    expect(set).toEqual({ ok: true, data: { masked: '••••0000' } });
    const status = await okStatus();
    expect(status.keys.minimax).toEqual({ set: true, masked: '••••0000' });
    expect(status.keys.ark).toEqual({ set: false });
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain(FAKE_KEY);
    expect(serialized).not.toContain('test-key');
    expect(serialized).not.toContain(Buffer.from(FAKE_KEY, 'utf8').toString('base64'));
    // Only the masked string is present in the setKey answer.
    expect(Object.keys((set as { data: Record<string, unknown> }).data)).toEqual(['masked']);
  });

  it('rejects extra arguments', async () => {
    await makeEnv();
    await expect(call(VIDEO_GEN_CHANNELS.status, MAIN_WIN, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
  });

  it('reports encryption unavailable and unset keys when safeStorage is missing or throws', async () => {
    await makeEnv({ crypto: null });
    const status = await okStatus();
    expect(status.encryption).toBe('unavailable');
    expect(status.keys).toEqual({ minimax: { set: false }, ark: { set: false } });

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
    const dir = join(env.userData, 'video-gen');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'settings.json'), 'not json', 'utf8');
    await expect(call(VIDEO_GEN_CHANNELS.status, MAIN_WIN)).resolves.toEqual({ ok: false, code: 'CORRUPT' });

    await fsp.rm(join(dir, 'settings.json'));
    await fsp.writeFile(join(dir, 'keys.json'), '{"version":1,"keys":"nope"}', 'utf8');
    await expect(call(VIDEO_GEN_CHANNELS.status, MAIN_WIN)).resolves.toEqual({ ok: false, code: 'CORRUPT' });
  });
});

describe('videoGen:setKey / removeKey', () => {
  it('stores a trimmed key and answers with the masked form only', async () => {
    const env = await makeEnv();
    const result = await call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'ark', `  ${FAKE_KEY_B}  `);
    expect(result).toEqual({ ok: true, data: { masked: '••••1111' } });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY_B);
    expect((await okStatus()).keys.ark).toEqual({ set: true, masked: '••••1111' });
    const keysFile = join(env.userData, 'video-gen', 'keys.json');
    expect(await fsp.readFile(keysFile, 'utf8')).not.toContain(FAKE_KEY_B);
  });

  it('returns UNAVAILABLE when safeStorage is unavailable and writes no keys file', async () => {
    const env = await makeEnv({ crypto: fakeCrypto(false) });
    await expect(call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
    expect(existsSync(join(env.userData, 'video-gen', 'keys.json'))).toBe(false);
    expect((await okStatus()).encryption).toBe('unavailable');
  });

  it('returns UNAVAILABLE when safeStorage is missing (no safeStorage in electron)', async () => {
    const env = await makeEnv({ crypto: null });
    await expect(call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
    expect(existsSync(join(env.userData, 'video-gen', 'keys.json'))).toBe(false);
  });

  it('rejects bad vendors, bad keys and wrong argument counts with INVALID', async () => {
    const env = await makeEnv();
    const badSetCalls: unknown[][] = [
      [],
      ['minimax'],
      ['minimax', FAKE_KEY, 'extra'],
      ['openai', FAKE_KEY],
      [null, FAKE_KEY],
      [42, FAKE_KEY],
      ['minimax', 42],
      ['minimax', null],
      ['minimax', 'short'],
      ['minimax', 'x'.repeat(MIN_VIDEO_KEY_LENGTH - 1)],
      ['minimax', 'x'.repeat(MAX_VIDEO_KEY_LENGTH + 1)],
      ['minimax', `   ${'x'.repeat(MIN_VIDEO_KEY_LENGTH - 1)}   `],
      ['minimax', 'test-key\n0000'],
      ['minimax', 'test-key\r0000'],
      ['minimax', 'test key 0000'],
    ];
    for (const args of badSetCalls) {
      await expect(call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    const badRemoveCalls: unknown[][] = [[], ['minimax', 'extra'], ['openai'], [null], [1]];
    for (const args of badRemoveCalls) {
      await expect(call(VIDEO_GEN_CHANNELS.removeKey, MAIN_WIN, ...args)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(existsSync(join(env.userData, 'video-gen', 'keys.json'))).toBe(false);
  });

  it('removes a key and reports set:false afterwards', async () => {
    await makeEnv();
    await call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY);
    await call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'ark', FAKE_KEY_B);
    await expect(call(VIDEO_GEN_CHANNELS.removeKey, MAIN_WIN, 'minimax')).resolves.toEqual({
      ok: true,
      data: null,
    });
    const status = await okStatus();
    expect(status.keys.minimax).toEqual({ set: false });
    expect(status.keys.ark).toEqual({ set: true, masked: '••••1111' });
    await expect(call(VIDEO_GEN_CHANNELS.removeKey, MAIN_WIN, 'minimax')).resolves.toEqual({
      ok: true,
      data: null,
    });
  });

  it('reports CORRUPT when the keys file is bad', async () => {
    const env = await makeEnv();
    const dir = join(env.userData, 'video-gen');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'keys.json'), 'not json', 'utf8');
    await expect(call(VIDEO_GEN_CHANNELS.setKey, MAIN_WIN, 'minimax', FAKE_KEY)).resolves.toEqual({
      ok: false,
      code: 'CORRUPT',
    });
    await expect(call(VIDEO_GEN_CHANNELS.removeKey, MAIN_WIN, 'minimax')).resolves.toEqual({
      ok: false,
      code: 'CORRUPT',
    });
    expect(await fsp.readFile(join(dir, 'keys.json'), 'utf8')).toBe('not json');
  });
});

describe('videoGen:patch', () => {
  const VALID = {
    enabled: true,
    vendor: 'minimax',
    model: 'MiniMax-H3',
    origin: 'https://api.minimaxi.com/v1',
  };

  it('saves whitelisted settings and reflects them in status', async () => {
    await makeEnv();
    const result = await call(VIDEO_GEN_CHANNELS.patch, MAIN_WIN, VALID);
    const expected = { enabled: true, vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com' };
    expect(result).toEqual({ ok: true, data: expected });
    expect((await okStatus()).settings).toEqual(expected);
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
      null,
      'text',
      [],
    ];
    for (const patch of bad) {
      await expect(call(VIDEO_GEN_CHANNELS.patch, MAIN_WIN, patch)).resolves.toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    await expect(call(VIDEO_GEN_CHANNELS.patch, MAIN_WIN)).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(call(VIDEO_GEN_CHANNELS.patch, MAIN_WIN, VALID, 'extra')).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(existsSync(join(env.userData, 'video-gen', 'settings.json'))).toBe(false);
  });

  it('never writes a key into settings.json', async () => {
    const env = await makeEnv();
    await call(VIDEO_GEN_CHANNELS.patch, MAIN_WIN, VALID);
    const raw = await fsp.readFile(join(env.userData, 'video-gen', 'settings.json'), 'utf8');
    expect(raw).not.toContain(FAKE_KEY);
    expect(JSON.parse(raw)).toEqual({
      enabled: true,
      vendor: 'minimax',
      model: 'MiniMax-H3',
      origin: 'https://api.minimaxi.com',
    });
  });

  it('returns CORRUPT for a broken settings file', async () => {
    const env = await makeEnv();
    const dir = join(env.userData, 'video-gen');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'settings.json'), '[]', 'utf8');
    await expect(call(VIDEO_GEN_CHANNELS.patch, MAIN_WIN, VALID)).resolves.toEqual({
      ok: false,
      code: 'CORRUPT',
    });
  });
});

describe('videoGen:jobs / showJob', () => {
  it('lists jobs and only opens files that still exist, for the main window', async () => {
    const dir = await makeTemp();
    const file = join(dir, 'v.mp4');
    await fsp.writeFile(file, 'x');
    const showItem = vi.fn();
    const list = [{ id: 'a', state: 'done' as const, model: 'm', prompt: 'p', at: 1 }];
    controllers.push(registerVideoGenIpc(() => MAIN_WIN, {
      userDataPath: dir, safeStorage: fakeCrypto(true), showItem,
      jobs: () => ({ list: async () => list, path: async id => (id === 'a' ? file : id === 'gone' ? join(dir, 'no.mp4') : null) }),
    }));
    expect(await call(VIDEO_GEN_CHANNELS.jobs, MAIN_WIN)).toEqual({ ok: true, data: list });
    expect(await call(VIDEO_GEN_CHANNELS.jobs, OTHER_WIN)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await call(VIDEO_GEN_CHANNELS.showJob, OTHER_WIN, 'a')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await call(VIDEO_GEN_CHANNELS.showJob, MAIN_WIN, 1)).toEqual({ ok: false, code: 'INVALID' });
    for (const id of ['gone', 'unknown']) expect(await call(VIDEO_GEN_CHANNELS.showJob, MAIN_WIN, id)).toEqual({ ok: false, code: 'MISSING' });
    expect(showItem).not.toHaveBeenCalled();
    expect(await call(VIDEO_GEN_CHANNELS.showJob, MAIN_WIN, 'a')).toEqual({ ok: true, data: null });
    expect(showItem).toHaveBeenCalledWith(file);
  });
});
