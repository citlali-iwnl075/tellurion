// @vitest-environment node
// S154 (#113): <userData>/notify/settings.json store (default ON, atomic writes, INVALID/IO).
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNotifyStore, type NotifyFs } from '../src/main/notify/notifyStore';

let dir = '';

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'tellurion-notify-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('S154 notify store', () => {
  it('defaults to enabled when the file is missing', async () => {
    const store = createNotifyStore({ userDataPath: dir });
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: true } });
  });

  it('persists { enabled: false } atomically and reads it back', async () => {
    const store = createNotifyStore({ userDataPath: dir });
    await expect(store.patch({ enabled: false })).resolves.toEqual({ ok: true, data: { enabled: false } });
    const raw = JSON.parse(await fs.readFile(join(dir, 'notify', 'settings.json'), 'utf8'));
    expect(raw).toEqual({ version: 1, enabled: false });
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: false } });
    // no temp files left behind
    expect(await fs.readdir(join(dir, 'notify'))).toEqual(['settings.json']);
    await expect(store.patch({ enabled: true })).resolves.toEqual({ ok: true, data: { enabled: true } });
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: true } });
  });

  it('refuses malformed patches without touching the file', async () => {
    const store = createNotifyStore({ userDataPath: dir });
    await store.patch({ enabled: false });
    for (const bad of [null, undefined, 'yes', {}, { enabled: 'false' }, { enabled: 1 }, [], { enabled: false, extra: 1 }]) {
      await expect(store.patch(bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: false } });
  });

  it('falls back to enabled on a corrupt file and repairs it on the next patch', async () => {
    await fs.mkdir(join(dir, 'notify'), { recursive: true });
    await fs.writeFile(join(dir, 'notify', 'settings.json'), '{not json', 'utf8');
    const store = createNotifyStore({ userDataPath: dir });
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: true } });
    await expect(store.patch({ enabled: false })).resolves.toEqual({ ok: true, data: { enabled: false } });
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: false } });
  });

  it('serializes concurrent patches: the last one wins', async () => {
    const store = createNotifyStore({ userDataPath: dir });
    const results = await Promise.all([
      store.patch({ enabled: false }),
      store.patch({ enabled: true }),
      store.patch({ enabled: false }),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    await expect(store.read()).resolves.toEqual({ ok: true, data: { enabled: false } });
  });

  it('reports IO when writing fails and cleans up the temp file', async () => {
    const real = fs as unknown as NotifyFs;
    const removed: string[] = [];
    const failing: NotifyFs = {
      readFile: real.readFile.bind(fs),
      mkdir: real.mkdir.bind(fs),
      writeFile: async () => undefined,
      rename: async () => {
        throw new Error('disk full');
      },
      rm: async (path) => {
        removed.push(path);
      },
    };
    const store = createNotifyStore({ userDataPath: dir, fs: failing });
    await expect(store.patch({ enabled: false })).resolves.toEqual({ ok: false, code: 'IO' });
    expect(removed.some((p) => p.endsWith('.tmp'))).toBe(true);
    // nothing written to the real settings file
    await expect(fs.stat(join(dir, 'notify', 'settings.json'))).rejects.toThrow();
  });

  it('reports IO when the file cannot be read (not ENOENT)', async () => {
    const real = fs as unknown as NotifyFs;
    const failing: NotifyFs = {
      readFile: async () => {
        const err = new Error('denied') as Error & { code?: string };
        err.code = 'EACCES';
        throw err;
      },
      writeFile: real.writeFile.bind(fs),
      mkdir: real.mkdir.bind(fs),
      rename: real.rename.bind(fs),
      rm: real.rm.bind(fs),
    };
    const store = createNotifyStore({ userDataPath: dir, fs: failing });
    await expect(store.read()).resolves.toEqual({ ok: false, code: 'IO' });
  });
});
