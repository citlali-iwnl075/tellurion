// @vitest-environment node
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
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
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));

import {
  destroyUpdreamIpc,
  MAX_UPDREAM_CLI_PATH,
  MAX_UPDREAM_KEY_INPUT,
  registerUpdreamIpc,
  UPDREAM_CHANNELS,
  type UpdreamIpcController,
} from '../../src/main/updream/updreamIpc';
import type { SpawnLike } from '../../src/main/updream/updreamRunner';
import type { UpdreamKeyCrypto } from '../../src/main/updream/updreamKeyStore';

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
    onSpawn?.(child, call);
    return child;
  }) as unknown as SpawnLike;
  return { spawn, calls, children };
}

const MAIN_WIN = { id: 1 } as unknown as BrowserWindow;
const OTHER_WIN = { id: 2 } as unknown as BrowserWindow;
const CLI = 'C:\\tools\\updream.exe';
const API_KEY = 'sk-test1234567890abcdef';
const OK_ENVELOPE = JSON.stringify({
  schema: 1,
  ok: true,
  data: { nickname: '小明', credits: { balance_credits: '120', frozen_credits: 5 } },
});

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
let f: ReturnType<typeof fakeSpawn>;
let controller: UpdreamIpcController;

function start(getMainWindow: () => BrowserWindow | null = () => MAIN_WIN, safeAvailable = true): void {
  const dir = mkdtempSync(join(tmpdir(), 'tellurion-updream-ipc-'));
  dirs.push(dir);
  f = fakeSpawn((child) => {
    // Success by default: the CLI answers auth status right after spawn.
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.from(OK_ENVELOPE));
      child.emit('close', 0);
    });
  });
  controller = registerUpdreamIpc(getMainWindow, {
    userDataPath: dir,
    configDeps: {
      spawn: f.spawn,
      env: { PATH: '' },
      platform: 'win32',
      exists: (candidate) => candidate === CLI,
      safeStorage: fakeSafeStorage(safeAvailable),
    },
  });
}

function call(channel: string, event: unknown, ...args: unknown[]): Promise<any> {
  const handler = fake.handlers.get(channel);
  expect(handler, `handler for ${channel}`).toBeTypeOf('function');
  return Promise.resolve(handler!(event, ...args));
}

async function enableViaIpc(): Promise<void> {
  expect(await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, API_KEY)).toMatchObject({ ok: true });
  expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN, { cliPath: CLI, enabled: true })).toMatchObject({ ok: true });
}

beforeEach(() => {
  fake.handlers.clear();
  start();
});

afterEach(() => {
  destroyUpdreamIpc();
  controller?.dispose();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('registerUpdreamIpc', () => {
  it('registers the five fixed channels and dispose removes them', () => {
    expect([...fake.handlers.keys()].sort()).toEqual(
      [
        'updream:state',
        'updream:set',
        'updream:setKey',
        'updream:check',
        'updream:credits',
      ].sort()
    );

    controller.dispose();
    controller.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('refuses every channel when the caller is not the main window', async () => {
    for (const channel of Object.values(UPDREAM_CHANNELS)) {
      expect(await call(channel, OTHER_WIN)).toEqual({ ok: false, code: 'FORBIDDEN' });
      // The sender check comes before any argument checks.
      expect(await call(channel, OTHER_WIN, 'x', 'y', 'z')).toEqual({ ok: false, code: 'FORBIDDEN' });
    }
  });

  it('refuses every channel when there is no main window', async () => {
    destroyUpdreamIpc();
    start(() => null);
    for (const channel of Object.values(UPDREAM_CHANNELS)) {
      expect(await call(channel, MAIN_WIN)).toEqual({ ok: false, code: 'FORBIDDEN' });
    }
  });

  it('state takes no arguments and only answers with the public state', async () => {
    expect(await call(UPDREAM_CHANNELS.state, MAIN_WIN)).toEqual({
      ok: true,
      data: { enabled: false, hasKey: false, keyHint: undefined, cliPath: undefined, cliFound: undefined },
    });
    expect(await call(UPDREAM_CHANNELS.state, MAIN_WIN, 'extra')).toEqual({ ok: false, code: 'INVALID' });
  });

  it('set accepts only a strict patch object', async () => {
    const bad: unknown[] = [
      null,
      undefined,
      'enabled',
      123,
      [],
      { foo: 1 },
      { enabled: 'yes' },
      { enabled: 1 },
      { cliPath: 5 },
      { cliPath: 'a\nb' },
      { cliPath: 'a\rb' },
      { cliPath: 'x'.repeat(MAX_UPDREAM_CLI_PATH + 1) },
    ];
    for (const patch of bad) {
      expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN, patch), JSON.stringify(patch)).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
    expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN, {}, {})).toEqual({ ok: false, code: 'INVALID' });
  });

  it('setKey checks the argument shape before reaching the store', async () => {
    for (const bad of [123, null, {}, [], 'x'.repeat(MAX_UPDREAM_KEY_INPUT + 1), 'sk-abc\ndef12345']) {
      expect(await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await call(UPDREAM_CHANNELS.setKey, MAIN_WIN)).toEqual({ ok: false, code: 'INVALID' });
    expect(await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, API_KEY, API_KEY)).toEqual({ ok: false, code: 'INVALID' });

    expect(await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, 'garbage')).toEqual({ ok: false, code: 'BAD_KEY' });
  });

  it('stores a valid key and never sends it back', async () => {
    const saved = await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, API_KEY);
    expect(saved).toEqual({
      ok: true,
      data: { enabled: false, hasKey: true, keyHint: 'sk-te…cdef', cliPath: undefined, cliFound: undefined },
    });
    expect(JSON.stringify(saved)).not.toContain(API_KEY);
    expect(JSON.stringify(await call(UPDREAM_CHANNELS.state, MAIN_WIN))).not.toContain(API_KEY);
  });

  it('turning on needs a key and a CLI; once both are there the state flips to enabled', async () => {
    expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN, { enabled: true })).toEqual({ ok: false, code: 'NO_KEY' });

    await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, API_KEY);
    expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN, { enabled: true })).toEqual({ ok: false, code: 'NO_CLI' });
    expect(await call(UPDREAM_CHANNELS.set, MAIN_WIN, { cliPath: 'relative\\updream.exe' })).toEqual({
      ok: false,
      code: 'CLI',
    });

    const configured = await call(UPDREAM_CHANNELS.set, MAIN_WIN, { cliPath: CLI });
    expect(configured).toMatchObject({ ok: true, data: { cliPath: CLI, cliFound: CLI, enabled: false } });

    const on = await call(UPDREAM_CHANNELS.set, MAIN_WIN, { enabled: true });
    expect(on).toMatchObject({ ok: true, data: { enabled: true, hasKey: true, cliFound: CLI } });
  });

  it('check wraps the summarized CLI answer and takes no arguments', async () => {
    expect(await call(UPDREAM_CHANNELS.check, MAIN_WIN, 'extra')).toEqual({ ok: false, code: 'INVALID' });

    // Nothing configured yet: the store explains why, inside the data.
    expect(await call(UPDREAM_CHANNELS.check, MAIN_WIN)).toMatchObject({
      ok: true,
      data: { ok: false, code: 'NO_KEY' },
    });

    await enableViaIpc();
    const checked = await call(UPDREAM_CHANNELS.check, MAIN_WIN);
    expect(checked).toEqual({ ok: true, data: { ok: true, account: '小明', credits: '120' } });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].args).toEqual(['auth', 'status']);
    expect(f.calls[0].options.env.UPDREAM_API_KEY).toBe(API_KEY);
  });

  it('credits answers null until the tool is enabled, then the cached counters', async () => {
    expect(await call(UPDREAM_CHANNELS.credits, MAIN_WIN, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await call(UPDREAM_CHANNELS.credits, MAIN_WIN)).toEqual({ ok: true, data: null });
    expect(f.calls).toHaveLength(0);

    await enableViaIpc();
    expect(await call(UPDREAM_CHANNELS.credits, MAIN_WIN)).toEqual({
      ok: true,
      data: { available: 120, frozen: 5 },
    });
    // Second read inside 30 seconds comes from the cache.
    expect(await call(UPDREAM_CHANNELS.credits, MAIN_WIN)).toEqual({
      ok: true,
      data: { available: 120, frozen: 5 },
    });
    expect(f.calls).toHaveLength(1);
  });

  it('setKey answers UNAVAILABLE (and saves nothing) when safeStorage is unavailable', async () => {
    destroyUpdreamIpc();
    start(() => MAIN_WIN, false);
    expect(await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, API_KEY)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(await call(UPDREAM_CHANNELS.state, MAIN_WIN)).toMatchObject({ ok: true, data: { hasKey: false } });
    expect(await call(UPDREAM_CHANNELS.check, MAIN_WIN)).toMatchObject({
      ok: true,
      data: { ok: false, code: 'UNAVAILABLE' },
    });
  });

  it('keeps the key out of the state and out of any plaintext IPC payload', async () => {
    const saved = await call(UPDREAM_CHANNELS.setKey, MAIN_WIN, API_KEY);
    expect(JSON.stringify(saved)).not.toContain(API_KEY);
    await call(UPDREAM_CHANNELS.set, MAIN_WIN, { cliPath: CLI, enabled: true });
    const state = await call(UPDREAM_CHANNELS.state, MAIN_WIN);
    expect(JSON.stringify(state)).not.toContain(API_KEY);
    expect(state.data.keyHint).toBe('sk-te…cdef');
  });

  it('destroyUpdreamIpc is idempotent and clears the active controller', () => {
    destroyUpdreamIpc();
    expect(fake.handlers.size).toBe(0);
    destroyUpdreamIpc();
    expect(fake.handlers.size).toBe(0);
  });
});
