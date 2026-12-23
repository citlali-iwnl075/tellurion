// @vitest-environment node
// S221: "带上我自己的 Claude 设置" switch — main-process store (<userData>/claude-user-settings.json)
// and its IPC (claudeUserSettings:get / claudeUserSettings:set).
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

import {
  CLAUDE_USER_SETTINGS_FILE,
  claudeUserSettingsPath,
  createClaudeUserSettingsStore,
  type ClaudeUserSettingsFs,
} from '../src/main/claudeUserSettings';
import { CLAUDE_USER_SETTINGS_CHANNELS, registerClaudeUserSettingsIpc } from '../src/main/claudeUserSettingsIpc';

const realFs = fsp as unknown as ClaudeUserSettingsFs;
const tempDirs: string[] = [];

async function makeDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-claude-settings-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  fake.handlers.clear();
});

describe('createClaudeUserSettingsStore', () => {
  it('defaults to off when the file is missing and reports the file path under userData', async () => {
    const dir = await makeDir();
    const store = createClaudeUserSettingsStore({ userDataPath: dir });
    expect(store.file).toBe(claudeUserSettingsPath(dir));
    expect(store.file).toBe(join(dir, CLAUDE_USER_SETTINGS_FILE));
    expect(await store.get()).toBe(false);
    expect(await store.state()).toEqual({ ok: true, data: { enabled: false } });
  });

  it('set(true) writes { version: 1, enabled: true } atomically and a fresh store reads it back', async () => {
    const dir = await makeDir();
    const store = createClaudeUserSettingsStore({ userDataPath: dir });
    expect(await store.set(true)).toEqual({ ok: true, data: { enabled: true } });
    expect(await store.get()).toBe(true);
    expect(await store.state()).toEqual({ ok: true, data: { enabled: true } });
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, enabled: true });
    // No temp files left next to the settings file.
    expect(await fsp.readdir(dir)).toEqual([CLAUDE_USER_SETTINGS_FILE]);
    // Another store instance (the service creates its own) sees the change without restart.
    expect(await createClaudeUserSettingsStore({ userDataPath: dir }).get()).toBe(true);

    expect(await store.set(false)).toEqual({ ok: true, data: { enabled: false } });
    expect(await createClaudeUserSettingsStore({ userDataPath: dir }).get()).toBe(false);
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, enabled: false });
  });

  it('reads any malformed or foreign file as off (bad JSON, wrong version, non-boolean enabled, arrays)', async () => {
    const dir = await makeDir();
    const store = createClaudeUserSettingsStore({ userDataPath: dir });
    const bad = [
      'not json at all',
      '',
      'null',
      '[]',
      'true',
      '{"enabled":true}',
      '{"version":2,"enabled":true}',
      '{"version":1,"enabled":"yes"}',
      '{"version":1,"enabled":1}',
      '{"version":1}',
    ];
    for (const raw of bad) {
      await fsp.writeFile(store.file, raw, 'utf8');
      expect(await store.get(), raw).toBe(false);
      expect(await store.state(), raw).toEqual({ ok: true, data: { enabled: false } });
    }
    await fsp.writeFile(store.file, JSON.stringify({ version: 1, enabled: true }), 'utf8');
    expect(await store.get()).toBe(true);
  });

  it('a file that cannot be read is treated as off and never throws', async () => {
    const dir = await makeDir();
    const fs: ClaudeUserSettingsFs = {
      ...realFs,
      readFile: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const store = createClaudeUserSettingsStore({ userDataPath: dir, fs });
    expect(await store.get()).toBe(false);
    expect(await store.state()).toEqual({ ok: true, data: { enabled: false } });
  });

  it('set rejects anything that is not a boolean with INVALID without touching the file', async () => {
    const dir = await makeDir();
    const store = createClaudeUserSettingsStore({ userDataPath: dir });
    await store.set(true);
    const before = await fsp.readFile(store.file, 'utf8');
    for (const bad of ['true', 'false', 1, 0, null, undefined, {}, [], 'yes']) {
      expect(await store.set(bad), String(bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await fsp.readFile(store.file, 'utf8')).toBe(before);
    // Nothing was created in a fresh dir either.
    const dir2 = await makeDir();
    const store2 = createClaudeUserSettingsStore({ userDataPath: dir2 });
    expect(await store2.set('nope')).toEqual({ ok: false, code: 'INVALID' });
    expect(await fsp.readdir(dir2)).toEqual([]);
  });

  it('a failed write reports STORAGE, removes the temp file and keeps the old value', async () => {
    const dir = await makeDir();
    await fsp.writeFile(join(dir, CLAUDE_USER_SETTINGS_FILE), JSON.stringify({ version: 1, enabled: true }), 'utf8');
    const fs: ClaudeUserSettingsFs = {
      ...realFs,
      writeFile: async () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
    };
    const store = createClaudeUserSettingsStore({ userDataPath: dir, fs });
    expect(await store.set(false)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.get()).toBe(true);
    expect(await fsp.readdir(dir)).toEqual([CLAUDE_USER_SETTINGS_FILE]);
  });

  it('retries rename on transient EPERM (Windows) and still lands on the final file', async () => {
    const dir = await makeDir();
    let attempts = 0;
    const fs: ClaudeUserSettingsFs = {
      ...realFs,
      rename: async (from, to) => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return realFs.rename(from, to);
      },
    };
    const store = createClaudeUserSettingsStore({ userDataPath: dir, fs });
    expect(await store.set(true)).toEqual({ ok: true, data: { enabled: true } });
    expect(attempts).toBe(3);
    expect(await createClaudeUserSettingsStore({ userDataPath: dir }).get()).toBe(true);
    expect(await fsp.readdir(dir)).toEqual([CLAUDE_USER_SETTINGS_FILE]);
  });

  it('serializes quick toggles so the last call wins and the file stays valid JSON', async () => {
    const dir = await makeDir();
    const store = createClaudeUserSettingsStore({ userDataPath: dir });
    const results = await Promise.all([store.set(true), store.set(false), store.set(true)]);
    expect(results).toEqual([
      { ok: true, data: { enabled: true } },
      { ok: true, data: { enabled: false } },
      { ok: true, data: { enabled: true } },
    ]);
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({ version: 1, enabled: true });
    expect(await fsp.readdir(dir)).toEqual([CLAUDE_USER_SETTINGS_FILE]);
  });
});

describe('registerClaudeUserSettingsIpc', () => {
  const win = {} as BrowserWindow;
  const caller = (channel: string, event: unknown, ...args: unknown[]) => {
    const handler = fake.handlers.get(channel);
    if (!handler) throw new Error(`no handler for ${channel}`);
    return handler(event, ...args);
  };

  it('registers both channels and answers get/set for the main window sender', async () => {
    const dir = await makeDir();
    const ctl = registerClaudeUserSettingsIpc(() => win, { userDataPath: dir });
    expect([...fake.handlers.keys()].sort()).toEqual(
      [CLAUDE_USER_SETTINGS_CHANNELS.get, CLAUDE_USER_SETTINGS_CHANNELS.set].sort()
    );
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.get, win)).toEqual({ ok: true, data: { enabled: false } });
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.set, win, true)).toEqual({ ok: true, data: { enabled: true } });
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.get, win)).toEqual({ ok: true, data: { enabled: true } });
    expect(await createClaudeUserSettingsStore({ userDataPath: dir }).get()).toBe(true);
    ctl.dispose();
  });

  it('rejects other senders with FORBIDDEN and leaves the store untouched', async () => {
    const dir = await makeDir();
    const ctl = registerClaudeUserSettingsIpc(() => win, { userDataPath: dir });
    const other = {};
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.get, other)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.set, other, true)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await createClaudeUserSettingsStore({ userDataPath: dir }).get()).toBe(false);
    ctl.dispose();
  });

  it('rejects wrong argument counts and non-boolean values with INVALID', async () => {
    const dir = await makeDir();
    const ctl = registerClaudeUserSettingsIpc(() => win, { userDataPath: dir });
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.get, win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.set, win)).toEqual({ ok: false, code: 'INVALID' });
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.set, win, true, false)).toEqual({ ok: false, code: 'INVALID' });
    for (const bad of ['true', 1, null, undefined, {}, []]) {
      expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.set, win, bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(await caller(CLAUDE_USER_SETTINGS_CHANNELS.get, win)).toEqual({ ok: true, data: { enabled: false } });
    ctl.dispose();
  });

  it('dispose removes the handlers and is idempotent', async () => {
    const dir = await makeDir();
    const ctl = registerClaudeUserSettingsIpc(() => win, { userDataPath: dir });
    ctl.dispose();
    expect(fake.handlers.size).toBe(0);
    expect(() => ctl.dispose()).not.toThrow();
  });
});
