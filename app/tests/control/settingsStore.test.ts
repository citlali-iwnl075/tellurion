// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROL_SETTINGS_FILE,
  createControlSettingsStore,
} from '../../src/main/control/settingsStore';
import {
  DEFAULT_CONTROL,
  settingsFromStored,
  validateControlPatch,
  type DesktopControlSettings,
} from '../../src/shared/control/settings';

let dir = '';
let file = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'tellurion-control-settings-'));
  file = join(dir, CONTROL_SETTINGS_FILE);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const readStart = { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' } as const;

function storeWith(onRevoke?: () => void) {
  return createControlSettingsStore({ filePath: file, onRevoke });
}

describe('control settings store', () => {
  it('missing file reads as the defaults without creating anything', async () => {
    const result = await storeWith().read();
    expect(result).toEqual({ ok: true, data: DEFAULT_CONTROL });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('corrupt or incomplete files fall back to everything off', async () => {
    const cases = [
      '{not json',
      '',
      JSON.stringify({ enabled: true, scope: 'desktop', commandBarEnabled: false }),
      JSON.stringify({ enabled: true, scope: 'all', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' }),
      JSON.stringify({ enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Space' }),
      JSON.stringify({ enabled: 'true', scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' }),
      JSON.stringify({ ...readStart, extra: 1 }),
    ];
    for (const raw of cases) {
      writeFileSync(file, raw, 'utf8');
      const result = await createControlSettingsStore({ filePath: file }).read();
      expect(result).toEqual({ ok: true, data: DEFAULT_CONTROL });
    }
    expect(settingsFromStored('{"__proto__":{"enabled":true}}')).toEqual(DEFAULT_CONTROL);
  });

  it('read failures report IO without leaking the path', async () => {
    const asDir = join(dir, 'blocked');
    mkdirSync(asDir);
    const result = await createControlSettingsStore({ filePath: asDir }).read();
    expect(result).toEqual({ ok: false, code: 'IO' });
    expect(JSON.stringify(result)).not.toContain('blocked');
  });

  it('rejects empty, unknown, mistyped, array and prototype patches before touching disk', async () => {
    const bad: unknown[] = [
      null,
      undefined,
      [],
      'desktop',
      1,
      {},
      { unknown: true },
      { enabled: 1 },
      { enabled: 'true' },
      { scope: 'all' },
      { shortcut: 'Ctrl+Space' },
      { commandBarEnabled: 1 },
      { enabled: true, extra: 1 },
      JSON.parse('{"__proto__":{"enabled":true}}'),
      JSON.parse('{"constructor":{"enabled":true}}'),
      JSON.parse('{"prototype":{"enabled":true}}'),
    ];
    const store = storeWith();
    for (const input of bad) {
      expect(await store.patch(input)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(validateControlPatch({ enabled: true })).toEqual({ enabled: true });
    expect(validateControlPatch(bad[bad.length - 1] as object)).toBeNull();
  });

  it('merges successive patches by latest value and writes only the four fields', async () => {
    const store = storeWith();
    expect(await store.patch({ enabled: true })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(await store.patch({ scope: 'window' })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(await store.patch({ commandBarEnabled: true })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(await store.patch({ shortcut: 'Alt+Shift+Space' })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' },
    });

    const saved = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(saved).toEqual({ enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' });
    expect(Object.keys(saved).sort()).toEqual(['commandBarEnabled', 'enabled', 'scope', 'shortcut']);
    expect(readdirSync(dir)).toEqual([CONTROL_SETTINGS_FILE]);

    // A fresh store (restart) reads back the same value.
    expect(await createControlSettingsStore({ filePath: file }).read()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' },
    });
  });

  it('serialises concurrent read-modify-write patches without losing fields', async () => {
    const store = storeWith();
    const results = await Promise.all([
      store.patch({ enabled: true }),
      store.patch({ scope: 'window' }),
      store.patch({ commandBarEnabled: true }),
      store.patch({ shortcut: 'Ctrl+Shift+Space' }),
    ]);
    for (const result of results) expect(result.ok).toBe(true);
    const expected: DesktopControlSettings = {
      enabled: true,
      scope: 'window',
      commandBarEnabled: true,
      shortcut: 'Ctrl+Shift+Space',
    };
    expect(await createControlSettingsStore({ filePath: file }).read()).toEqual({ ok: true, data: expected });
    expect(readdirSync(dir)).toEqual([CONTROL_SETTINGS_FILE]);
  });

  it('a failed replace keeps the last successful value, cleans the temp file and does not block the next patch', async () => {
    const store = storeWith();
    expect((await store.patch({ enabled: true })).ok).toBe(true);
    const spy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
    const failed = await store.patch({ commandBarEnabled: true });
    expect(failed).toEqual({ ok: false, code: 'IO' });
    expect(JSON.stringify(failed)).not.toContain(CONTROL_SETTINGS_FILE);
    spy.mockRestore();

    expect(await store.read()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    expect(readdirSync(dir)).toEqual([CONTROL_SETTINGS_FILE]);

    expect(await store.patch({ commandBarEnabled: true })).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: true, shortcut: 'Ctrl+Alt+Space' },
    });
  });

  it('notifies the internal revoke hook synchronously before awaiting the disk write', async () => {
    const events: string[] = [];
    const store = storeWith(() => events.push('revoke'));
    await store.patch({ enabled: true });
    await store.patch({ shortcut: 'Ctrl+Shift+Space' });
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

    const pending = store.patch({ enabled: false });
    await vi.waitFor(() => expect(events).toContain('write'));
    expect(events).toEqual(['revoke', 'write']); // revoke happened before the write could complete
    release();
    expect(await pending).toEqual({
      ok: true,
      data: { enabled: false, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Shift+Space' },
    });
    spy.mockRestore();
  });

  it('a scope change revokes even when the save fails, and never signals a restore', async () => {
    const events: string[] = [];
    const store = storeWith(() => events.push('revoke'));
    await store.patch({ enabled: true });
    expect(events).toEqual([]);

    const spy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
    expect(await store.patch({ scope: 'window' })).toEqual({ ok: false, code: 'IO' });
    expect(events).toEqual(['revoke']);
    spy.mockRestore();

    // Last confirmed value is still the old one, but no second callback (no restore) fires.
    expect(await store.read()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    await store.patch({ shortcut: 'Alt+Shift+Space' });
    expect(events).toEqual(['revoke']);

    // The handler is replaceable for wiring; disabled→scope changes do not fire it.
    const replaced = vi.fn();
    store.setRevokeHandler(replaced);
    await store.patch({ enabled: false });
    expect(events).toEqual(['revoke']);
    expect(replaced).toHaveBeenCalledTimes(1);
    await store.patch({ scope: 'window' });
    expect(replaced).toHaveBeenCalledTimes(1);
  });

  it('an invalid patch never revokes even when the confirmed state is on', async () => {
    const events: string[] = [];
    const store = storeWith(() => events.push('revoke'));
    expect((await store.patch({ enabled: true })).ok).toBe(true);
    expect(events).toEqual([]);

    const badInputs: unknown[] = [
      {},
      { enabled: 'off' },
      { unknown: true },
      [],
      null,
      JSON.parse('{"__proto__":{"enabled":false}}'),
    ];
    for (const bad of badInputs) {
      expect(await store.patch(bad)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(events).toEqual([]);
    expect(await store.read()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
  });

  it('checks the latest confirmed value inside the queue once when nothing was loaded yet', async () => {
    writeFileSync(file, JSON.stringify(readStart), 'utf8');
    const events: string[] = [];
    const store = storeWith(() => events.push('revoke'));
    expect(await store.patch({ enabled: false })).toEqual({
      ok: true,
      data: { enabled: false, scope: 'window', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' },
    });
    expect(events).toEqual(['revoke']);
  });

  it('a closing patch revokes synchronously while an earlier rename is still blocked, exactly once', async () => {
    const events: string[] = [];
    const store = storeWith(() => events.push('revoke'));
    await store.patch({ enabled: true });
    expect(events).toEqual([]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writes = 0;
    const realRename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      writes += 1;
      if (writes === 1) await gate; // 第一笔（改快捷键）卡在 rename
      return realRename(from, to);
    });

    const shortcut = store.patch({ shortcut: 'Ctrl+Shift+Space' });
    await vi.waitFor(() => expect(writes).toBe(1));
    expect(events).toEqual([]);

    const closing = store.patch({ enabled: false });
    // Revoked immediately, while the previous rename is still blocked and this patch
    // is still waiting in the queue behind it.
    expect(events).toEqual(['revoke']);
    await Promise.resolve();
    expect(events).toEqual(['revoke']);

    release();
    expect(await shortcut).toMatchObject({ ok: true });
    expect(await closing).toEqual({
      ok: true,
      data: { enabled: false, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Shift+Space' },
    });
    expect(events).toEqual(['revoke']); // the single patch only revokes once
    expect(writes).toBe(2);
    spy.mockRestore();
  });

  it('a failed closing write keeps revoking without restoring the grant', async () => {
    const events: string[] = [];
    const store = storeWith(() => events.push('revoke'));
    await store.patch({ enabled: true });
    const spy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('disk full'));
    expect(await store.patch({ enabled: false })).toEqual({ ok: false, code: 'IO' });
    spy.mockRestore();
    expect(events).toEqual(['revoke']);
    expect(await store.read()).toEqual({
      ok: true,
      data: { enabled: true, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' },
    });
    // A later successful change must not signal any "restore".
    await store.patch({ shortcut: 'Alt+Shift+Space' });
    expect(events).toEqual(['revoke']);
  });
});
