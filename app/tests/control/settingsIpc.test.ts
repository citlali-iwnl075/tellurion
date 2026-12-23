// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_GET_SETTINGS_CHANNEL,
  CONTROL_PATCH_SETTINGS_CHANNEL,
  controlSettingsPath,
  registerControlSettingsIpc,
} from '../../src/main/control/settingsIpc';
import { CONTROL_SETTINGS_FILE } from '../../src/main/control/settingsStore';
import { DEFAULT_CONTROL, type DesktopControlSettings } from '../../src/shared/control/settings';

const fake = vi.hoisted(() => ({
  dir: '',
  mainWin: { id: 'main-window' },
  sender: 'main' as unknown,
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  removed: [] as string[],
  getPathCalls: [] as string[],
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      fake.getPathCalls.push(name);
      return fake.dir;
    },
  },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      fake.handlers.set(name, handler);
    },
    removeHandler: (name: string) => {
      fake.removed.push(name);
      fake.handlers.delete(name);
    },
  },
}));

vi.mock('../../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => event === fake.sender && win === fake.mainWin,
}));

let dir = '';
let file = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tellurion-control-ipc-'));
  file = join(dir, CONTROL_SETTINGS_FILE);
  fake.dir = dir;
  fake.sender = 'main';
  fake.handlers.clear();
  fake.removed.length = 0;
  fake.getPathCalls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function register(options: { onRevoke?: () => void; onChange?: (settings: DesktopControlSettings) => void } = {}) {
  return registerControlSettingsIpc(() => fake.mainWin as never, { filePath: file, ...options });
}

function call(channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get(channel);
  if (!handler) throw new Error('handler not registered: ' + channel);
  return handler(event, ...args) as Promise<unknown>;
}

const get = (event: unknown = 'main', ...args: unknown[]) => call(CONTROL_GET_SETTINGS_CHANNEL, event, ...args);
const patch = (input: unknown, event: unknown = 'main', ...rest: unknown[]) =>
  call(CONTROL_PATCH_SETTINGS_CHANNEL, event, input, ...rest);

describe('control settings IPC', () => {
  it('registers only the two named settings channels', () => {
    register();
    expect([...fake.handlers.keys()].sort()).toEqual([
      CONTROL_GET_SETTINGS_CHANNEL,
      CONTROL_PATCH_SETTINGS_CHANNEL,
    ]);
    expect(CONTROL_GET_SETTINGS_CHANNEL).toBe('control:getSettings');
    expect(CONTROL_PATCH_SETTINGS_CHANNEL).toBe('control:patchSettings');
    // Registering again (e.g. after a reload) replaces the handlers instead of throwing.
    expect(() => register()).not.toThrow();
    expect(fake.handlers.size).toBe(2);
  });

  it('denies the pet window and any other source before reading or writing anything', async () => {
    register();
    expect(await get('pet')).toEqual({ ok: false, code: 'DENIED' });
    expect(await patch({ enabled: true }, 'pet')).toEqual({ ok: false, code: 'DENIED' });
    expect(await get('pet', { extra: true })).toEqual({ ok: false, code: 'DENIED' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('treats a missing main window as denied too', async () => {
    registerControlSettingsIpc(() => null, { filePath: file });
    expect(await get('main')).toEqual({ ok: false, code: 'DENIED' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('rejects missing or extra arguments with INVALID and does not touch disk', async () => {
    register();
    expect(await get('main', {})).toEqual({ ok: false, code: 'INVALID' });
    expect(await call(CONTROL_PATCH_SETTINGS_CHANNEL, 'main')).toEqual({ ok: false, code: 'INVALID' });
    expect(await patch({ enabled: true }, 'main', 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('rejects invalid patches with INVALID before loading the file', async () => {
    writeFileSync(file, '{corrupt', 'utf8');
    register();
    const bad: unknown[] = [
      null,
      [],
      {},
      { unknown: true },
      { enabled: 1 },
      { scope: 'all' },
      { shortcut: 'Ctrl+Space' },
      { commandBarEnabled: 'yes' },
      JSON.parse('{"__proto__":{"enabled":true}}'),
    ];
    for (const input of bad) {
      expect(await patch(input)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(readFileSync(file, 'utf8')).toBe('{corrupt');
  });

  it('reads defaults, merges patches, persists and survives a restart', async () => {
    register();
    expect(await get()).toEqual({ ok: true, data: DEFAULT_CONTROL });
    expect(await patch({ enabled: true })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(await patch({ scope: 'window' })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(await patch({ commandBarEnabled: true })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(await get()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
    });

    // New registration with the same file behaves like a fresh app start.
    register();
    expect(await get()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
    });
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(saved).sort()).toEqual(['commandBarEnabled', 'enabled', 'scope', 'shortcut']);
  });

  it('reports IO on write failure while keeping the last confirmed value', async () => {
    register();
    await patch({ enabled: true });
    const spy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
    const failed = await patch({ enabled: false });
    expect(failed).toEqual({ ok: false, code: 'IO' });
    expect(JSON.stringify(failed)).not.toContain(CONTROL_SETTINGS_FILE);
    spy.mockRestore();
    expect(await get()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
  });

  it('fires the internal revoke hook on disable or scope switch before awaiting the write', async () => {
    const events: string[] = [];
    register({ onRevoke: () => events.push('revoke') });
    await patch({ enabled: true });
    await patch({ shortcut: 'Ctrl+Shift+Space' });
    expect(events).toEqual([]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      events.push('write');
      await gate;
      return realRename(from, to);
    });
    const pending = patch({ scope: 'window', enabled: false });
    await vi.waitFor(() => expect(events).toContain('write'));
    expect(events).toEqual(['revoke', 'write']);
    release();
    expect(await pending).toEqual({
      ok: true,
      data: { enabled: false, scope: 'window', commandBarEnabled: false, shortcut: 'Ctrl+Shift+Space' },
    });
    spy.mockRestore();
  });

  it('reports every successful patch to onChange (for the command bar shortcut) and stays silent on failure', async () => {
    const seen: DesktopControlSettings[] = [];
    register({ onChange: (settings) => seen.push({ ...settings }) });
    await patch({ commandBarEnabled: true });
    await patch({ shortcut: 'Alt+Shift+Space' });
    expect(seen).toEqual([
      { enabled: false, scope: 'desktop', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
      { enabled: false, scope: 'desktop', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' },
    ]);

    expect(await patch({ shortcut: 'Ctrl+Space' })).toEqual({ ok: false, code: 'INVALID' });
    expect(seen).toHaveLength(2);

    const spy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
    expect(await patch({ commandBarEnabled: false })).toEqual({ ok: false, code: 'IO' });
    spy.mockRestore();
    expect(seen).toHaveLength(2);
  });

  it('resolves the default file under app.getPath("userData")', async () => {
    expect(controlSettingsPath()).toBe(join(dir, CONTROL_SETTINGS_FILE));
    expect(fake.getPathCalls).toContain('userData');
    registerControlSettingsIpc(() => fake.mainWin as never);
    expect(await patch({ commandBarEnabled: true })).toEqual({
      ok: true,
      data: { enabled: false, scope: 'desktop', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(readdirSync(dir)).toEqual([CONTROL_SETTINGS_FILE]);
  });
});
