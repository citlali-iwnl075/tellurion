// @vitest-environment node
// S239: "值班模型" master switch — main-process store (<userData>/duty-settings.json, default ON)
// and its IPC (dutyEnabled:get / dutyEnabled:set).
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

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown): boolean => win !== null && win !== undefined && event === win,
}));

import {
  DUTY_SETTINGS_FILE,
  createDutySettingsStore,
  dutySettingsPath,
  type DutySettingsFs,
} from '../../src/main/duty/dutySettings';
import { DUTY_ENABLED_CHANNELS, registerDutySettingsIpc } from '../../src/main/duty/dutySettingsIpc';

const realFs = fsp as unknown as DutySettingsFs;
const tempDirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-duty-settings-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  fake.handlers.clear();
});

describe('createDutySettingsStore', () => {
  it('defaults to ON when the file is missing and reports the file path under userData', async () => {
    const dir = await makeDir();
    const store = createDutySettingsStore({ userDataPath: dir });
    expect(store.file).toBe(dutySettingsPath(dir));
    expect(store.file).toBe(join(dir, DUTY_SETTINGS_FILE));
    expect(await store.get()).toBe(true);
    expect(await store.state()).toEqual({ ok: true, data: { enabled: true } });
  });

  it('set(false) writes { version: 1, enabled: false } atomically and a fresh store reads it back', async () => {
    const dir = await makeDir();
    const store = createDutySettingsStore({ userDataPath: dir });
    expect(await store.set(false)).toEqual({ ok: true, data: { enabled: false } });
    expect(await store.get()).toBe(false);
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, enabled: false });
    expect(await fsp.readdir(dir)).toEqual([DUTY_SETTINGS_FILE]);
    expect(await createDutySettingsStore({ userDataPath: dir }).get()).toBe(false);
    expect(await createDutySettingsStore({ userDataPath: dir }).state()).toEqual({
      ok: true,
      data: { enabled: false },
    });
    expect(await store.set(true)).toEqual({ ok: true, data: { enabled: true } });
    expect(await createDutySettingsStore({ userDataPath: dir }).get()).toBe(true);
  });

  it('reads any malformed or foreign file as ON (default), never off (bad JSON, wrong version, non-boolean)', async () => {
    for (const raw of [
      '',
      '{',
      'null',
      '[]',
      JSON.stringify({ enabled: false }),
      JSON.stringify({ version: 2, enabled: false }),
      JSON.stringify({ version: 1, enabled: 'false' }),
      JSON.stringify({ version: 1 }),
    ]) {
      const dir = await makeDir();
      await fsp.writeFile(join(dir, DUTY_SETTINGS_FILE), raw, 'utf8');
      expect(await createDutySettingsStore({ userDataPath: dir }).get()).toBe(true);
    }
  });

  it('a file that cannot be read is treated as ON and never throws', async () => {
    const dir = await makeDir();
    const fs: DutySettingsFs = {
      ...realFs,
      readFile: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const store = createDutySettingsStore({ userDataPath: dir, fs });
    expect(await store.get()).toBe(true);
    expect(await store.state()).toEqual({ ok: true, data: { enabled: true } });
  });

  it('set rejects anything that is not a boolean with INVALID without touching the file', async () => {
    const dir = await makeDir();
    const store = createDutySettingsStore({ userDataPath: dir });
    for (const bad of ['true', 'false', 0, 1, null, undefined, {}, [], '']) {
      expect(await store.set(bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await fsp.readdir(dir)).toEqual([]);
    expect(await store.get()).toBe(true);
  });

  it('a failed write reports STORAGE, removes the temp file and keeps the old value', async () => {
    const dir = await makeDir();
    await fsp.writeFile(join(dir, DUTY_SETTINGS_FILE), JSON.stringify({ version: 1, enabled: false }), 'utf8');
    const fs: DutySettingsFs = {
      ...realFs,
      writeFile: async () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
    };
    const store = createDutySettingsStore({ userDataPath: dir, fs });
    expect(await store.set(true)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.get()).toBe(false);
    expect(await fsp.readdir(dir)).toEqual([DUTY_SETTINGS_FILE]);
  });

  it('a rename that keeps failing reports STORAGE and removes the temp file', async () => {
    const dir = await makeDir();
    const fs: DutySettingsFs = {
      ...realFs,
      rename: async () => {
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      },
    };
    const store = createDutySettingsStore({ userDataPath: dir, fs });
    expect(await store.set(false)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.get()).toBe(true);
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  it('retries rename on transient EPERM (Windows) and still lands on the final file', async () => {
    const dir = await makeDir();
    let attempts = 0;
    const fs: DutySettingsFs = {
      ...realFs,
      rename: async (from, to) => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return realFs.rename(from, to);
      },
    };
    const store = createDutySettingsStore({ userDataPath: dir, fs });
    expect(await store.set(false)).toEqual({ ok: true, data: { enabled: false } });
    expect(attempts).toBe(3);
    expect(await createDutySettingsStore({ userDataPath: dir }).get()).toBe(false);
    expect(await fsp.readdir(dir)).toEqual([DUTY_SETTINGS_FILE]);
  });

  it('serializes quick toggles so the last call wins and the file stays valid JSON', async () => {
    const dir = await makeDir();
    const store = createDutySettingsStore({ userDataPath: dir });
    const results = await Promise.all([store.set(false), store.set(true), store.set(false)]);
    expect(results).toEqual([
      { ok: true, data: { enabled: false } },
      { ok: true, data: { enabled: true } },
      { ok: true, data: { enabled: false } },
    ]);
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, enabled: false });
    expect(await fsp.readdir(dir)).toEqual([DUTY_SETTINGS_FILE]);
  });
});

describe('registerDutySettingsIpc', () => {
  const win = {} as BrowserWindow;
  const caller = (channel: string, event: unknown, ...args: unknown[]) => {
    const handler = fake.handlers.get(channel);
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler(event, ...args);
  };

  it('registers both channels and answers get/set for the main window sender (default ON)', async () => {
    const dir = await makeDir();
    const ctl = registerDutySettingsIpc(() => win, { userDataPath: dir });
    expect([...fake.handlers.keys()].sort()).toEqual([DUTY_ENABLED_CHANNELS.get, DUTY_ENABLED_CHANNELS.set].sort());
    expect(await caller(DUTY_ENABLED_CHANNELS.get, win)).toEqual({ ok: true, data: { enabled: true } });
    expect(await caller(DUTY_ENABLED_CHANNELS.set, win, false)).toEqual({ ok: true, data: { enabled: false } });
    expect(await caller(DUTY_ENABLED_CHANNELS.get, win)).toEqual({ ok: true, data: { enabled: false } });
    expect(await createDutySettingsStore({ userDataPath: dir }).get()).toBe(false);
    ctl.dispose();
  });

  it('rejects other senders with FORBIDDEN and leaves the store untouched', async () => {
    const dir = await makeDir();
    const ctl = registerDutySettingsIpc(() => win, { userDataPath: dir });
    const other = {};
    expect(await caller(DUTY_ENABLED_CHANNELS.get, other)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await caller(DUTY_ENABLED_CHANNELS.set, other, false)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await createDutySettingsStore({ userDataPath: dir }).get()).toBe(true);
    ctl.dispose();
  });

  it('rejects wrong argument counts and non-boolean values with INVALID', async () => {
    const dir = await makeDir();
    const ctl = registerDutySettingsIpc(() => win, { userDataPath: dir });
    expect(await caller(DUTY_ENABLED_CHANNELS.get, win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await caller(DUTY_ENABLED_CHANNELS.set, win)).toEqual({ ok: false, code: 'INVALID' });
    expect(await caller(DUTY_ENABLED_CHANNELS.set, win, false, true)).toEqual({ ok: false, code: 'INVALID' });
    for (const bad of ['false', 0, 1, null, undefined, {}, []]) {
      expect(await caller(DUTY_ENABLED_CHANNELS.set, win, bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await caller(DUTY_ENABLED_CHANNELS.get, win)).toEqual({ ok: true, data: { enabled: true } });
    ctl.dispose();
  });

  it('takes an injected store and disposes idempotently', async () => {
    const dir = await makeDir();
    const store = createDutySettingsStore({ userDataPath: dir });
    const ctl = registerDutySettingsIpc(() => win, { store });
    expect(await caller(DUTY_ENABLED_CHANNELS.set, win, false)).toEqual({ ok: true, data: { enabled: false } });
    expect(await store.get()).toBe(false);
    ctl.dispose();
    expect(fake.handlers.size).toBe(0);
    expect(() => ctl.dispose()).not.toThrow();
  });
});
