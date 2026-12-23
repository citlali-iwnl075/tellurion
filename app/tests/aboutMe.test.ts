// @vitest-environment node
// S323「关于我」— main-process store (<userData>/about-me.json) and its IPC (aboutMe:get / aboutMe:set).
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown): boolean => win !== null && win !== undefined && event === win,
}));

import { ABOUT_ME_FILE, aboutMePath, createAboutMeStore, type AboutMeFs } from '../src/main/aboutMe';
import { ABOUT_ME_CHANNELS, registerAboutMeIpc } from '../src/main/aboutMeIpc';
import { ABOUT_ME_MAX_LENGTH } from '../src/shared/aboutMe/types';

const realFs = fsp as unknown as AboutMeFs;
const tempDirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-about-me-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  fake.handlers.clear();
});

describe('createAboutMeStore', () => {
  it('defaults to empty when the file is missing and reports the file path under userData', async () => {
    const dir = await makeDir();
    const store = createAboutMeStore({ userDataPath: dir });
    expect(store.file).toBe(aboutMePath(dir));
    expect(store.file).toBe(join(dir, ABOUT_ME_FILE));
    expect(await store.get()).toBe('');
    expect(await store.state()).toEqual({ ok: true, data: { text: '' } });
  });

  it('set writes { version: 1, text } atomically and a fresh store reads it back', async () => {
    const dir = await makeDir();
    const store = createAboutMeStore({ userDataPath: dir });
    const text = '我是小明，喜欢把话说清楚，不喜欢被叫错名字。';
    expect(await store.set(text)).toEqual({ ok: true, data: { text } });
    expect(await store.get()).toBe(text);
    expect(await store.state()).toEqual({ ok: true, data: { text } });
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, text });
    // No temp files left next to the settings file.
    expect(await fsp.readdir(dir)).toEqual([ABOUT_ME_FILE]);
    // Another store instance (the service creates its own) sees the change without restart.
    expect(await createAboutMeStore({ userDataPath: dir }).get()).toBe(text);
    // Empty string clears it again.
    expect(await store.set('')).toEqual({ ok: true, data: { text: '' } });
    expect(await createAboutMeStore({ userDataPath: dir }).get()).toBe('');
  });

  it('accepts exactly 1500 characters and rejects 1501 with TOO_LONG without touching the file', async () => {
    const dir = await makeDir();
    const store = createAboutMeStore({ userDataPath: dir });
    const atLimit = '字'.repeat(ABOUT_ME_MAX_LENGTH);
    expect(ABOUT_ME_MAX_LENGTH).toBe(1500);
    expect(await store.set(atLimit)).toEqual({ ok: true, data: { text: atLimit } });
    expect(await store.get()).toBe(atLimit);
    const before = await fsp.readFile(store.file, 'utf8');

    const tooLong = '字'.repeat(ABOUT_ME_MAX_LENGTH + 1);
    expect(await store.set(tooLong)).toEqual({ ok: false, code: 'TOO_LONG' });
    expect(await store.get()).toBe(atLimit);
    expect(await fsp.readFile(store.file, 'utf8')).toBe(before);

    // A fresh dir stays empty when the very first value is too long.
    const dir2 = await makeDir();
    const store2 = createAboutMeStore({ userDataPath: dir2 });
    expect(await store2.set(tooLong)).toEqual({ ok: false, code: 'TOO_LONG' });
    expect(await fsp.readdir(dir2)).toEqual([]);
  });

  it('reads any malformed or foreign file as empty (bad JSON, wrong version, non-string text, arrays)', async () => {
    const dir = await makeDir();
    const store = createAboutMeStore({ userDataPath: dir });
    const bad = [
      'not json at all',
      '',
      'null',
      '[]',
      'true',
      '"hello"',
      '{"text":"hi"}',
      '{"version":2,"text":"hi"}',
      '{"version":1,"text":123}',
      '{"version":1}',
      `{"version":1,"text":"${'字'.repeat(1501)}"}`,
    ];
    for (const raw of bad) {
      await fsp.writeFile(store.file, raw, 'utf8');
      expect(await store.get(), raw).toBe('');
      expect(await store.state(), raw).toEqual({ ok: true, data: { text: '' } });
    }
    await fsp.writeFile(store.file, JSON.stringify({ version: 1, text: 'hi' }), 'utf8');
    expect(await store.get()).toBe('hi');
  });

  it('a file that cannot be read is treated as empty and never throws', async () => {
    const dir = await makeDir();
    const fs: AboutMeFs = {
      ...realFs,
      readFile: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const store = createAboutMeStore({ userDataPath: dir, fs });
    expect(await store.get()).toBe('');
    expect(await store.state()).toEqual({ ok: true, data: { text: '' } });
  });

  it('set rejects anything that is not a string with INVALID without touching the file', async () => {
    const dir = await makeDir();
    const store = createAboutMeStore({ userDataPath: dir });
    await store.set('hello');
    const before = await fsp.readFile(store.file, 'utf8');
    for (const bad of [1, 0, true, null, undefined, {}, [], ['hi'], { text: 'hi' }]) {
      expect(await store.set(bad), String(bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await fsp.readFile(store.file, 'utf8')).toBe(before);
    const dir2 = await makeDir();
    expect(await createAboutMeStore({ userDataPath: dir2 }).set(null)).toEqual({ ok: false, code: 'INVALID' });
    expect(await fsp.readdir(dir2)).toEqual([]);
  });

  it('a failed write reports STORAGE, removes the temp file and keeps the old value', async () => {
    const dir = await makeDir();
    await fsp.writeFile(join(dir, ABOUT_ME_FILE), JSON.stringify({ version: 1, text: 'old' }), 'utf8');
    const fs: AboutMeFs = {
      ...realFs,
      writeFile: async () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
    };
    const store = createAboutMeStore({ userDataPath: dir, fs });
    expect(await store.set('new')).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.get()).toBe('old');
    expect(await fsp.readdir(dir)).toEqual([ABOUT_ME_FILE]);
  });

  it('retries rename on transient EPERM (Windows) and still lands on the final file', async () => {
    const dir = await makeDir();
    let attempts = 0;
    const fs: AboutMeFs = {
      ...realFs,
      rename: async (from, to) => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return realFs.rename(from, to);
      },
    };
    const store = createAboutMeStore({ userDataPath: dir, fs });
    expect(await store.set('hi')).toEqual({ ok: true, data: { text: 'hi' } });
    expect(attempts).toBe(3);
    expect(await createAboutMeStore({ userDataPath: dir }).get()).toBe('hi');
    expect(await fsp.readdir(dir)).toEqual([ABOUT_ME_FILE]);
  });

  it('serializes quick saves so the last call wins and the file stays valid JSON', async () => {
    const dir = await makeDir();
    const store = createAboutMeStore({ userDataPath: dir });
    const results = await Promise.all([store.set('a'), store.set('b'), store.set('c')]);
    expect(results).toEqual([
      { ok: true, data: { text: 'a' } },
      { ok: true, data: { text: 'b' } },
      { ok: true, data: { text: 'c' } },
    ]);
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, text: 'c' });
    expect(await fsp.readdir(dir)).toEqual([ABOUT_ME_FILE]);
  });
});

describe('registerAboutMeIpc', () => {
  const win = {} as BrowserWindow;
  const caller = (channel: string, event: unknown, ...args: unknown[]) => {
    const handler = fake.handlers.get(channel);
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler(event, ...args);
  };

  it('registers both channels and answers get/set for the main window sender', async () => {
    const dir = await makeDir();
    const ctl = registerAboutMeIpc(() => win, { userDataPath: dir });
    expect([...fake.handlers.keys()].sort()).toEqual(
      [ABOUT_ME_CHANNELS.get, ABOUT_ME_CHANNELS.set].sort()
    );
    expect(await caller(ABOUT_ME_CHANNELS.get, win)).toEqual({ ok: true, data: { text: '' } });
    expect(await caller(ABOUT_ME_CHANNELS.set, win, '我是小明')).toEqual({ ok: true, data: { text: '我是小明' } });
    expect(await caller(ABOUT_ME_CHANNELS.get, win)).toEqual({ ok: true, data: { text: '我是小明' } });
    expect(await createAboutMeStore({ userDataPath: dir }).get()).toBe('我是小明');
    ctl.dispose();
  });

  it('rejects other senders with FORBIDDEN and leaves the store untouched', async () => {
    const dir = await makeDir();
    const ctl = registerAboutMeIpc(() => win, { userDataPath: dir });
    const other = {};
    expect(await caller(ABOUT_ME_CHANNELS.get, other)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await caller(ABOUT_ME_CHANNELS.set, other, 'hi')).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await createAboutMeStore({ userDataPath: dir }).get()).toBe('');
    ctl.dispose();
  });

  it('rejects wrong argument counts and non-string values with INVALID', async () => {
    const dir = await makeDir();
    const ctl = registerAboutMeIpc(() => win, { userDataPath: dir });
    expect(await caller(ABOUT_ME_CHANNELS.get, win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await caller(ABOUT_ME_CHANNELS.set, win)).toEqual({ ok: false, code: 'INVALID' });
    expect(await caller(ABOUT_ME_CHANNELS.set, win, 'a', 'b')).toEqual({ ok: false, code: 'INVALID' });
    for (const bad of [1, null, undefined, {}, []]) {
      expect(await caller(ABOUT_ME_CHANNELS.set, win, bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await caller(ABOUT_ME_CHANNELS.get, win)).toEqual({ ok: true, data: { text: '' } });
    ctl.dispose();
  });

  it('rejects strings over 1500 characters with TOO_LONG and keeps the previous text', async () => {
    const dir = await makeDir();
    const ctl = registerAboutMeIpc(() => win, { userDataPath: dir });
    expect(await caller(ABOUT_ME_CHANNELS.set, win, 'ok')).toEqual({ ok: true, data: { text: 'ok' } });
    expect(await caller(ABOUT_ME_CHANNELS.set, win, '字'.repeat(1501))).toEqual({ ok: false, code: 'TOO_LONG' });
    expect(await caller(ABOUT_ME_CHANNELS.get, win)).toEqual({ ok: true, data: { text: 'ok' } });
    ctl.dispose();
  });

  it('dispose removes the handlers and is idempotent', async () => {
    const dir = await makeDir();
    const ctl = registerAboutMeIpc(() => win, { userDataPath: dir });
    ctl.dispose();
    expect(fake.handlers.size).toBe(0);
    expect(() => ctl.dispose()).not.toThrow();
  });
});
