// @vitest-environment node
import { existsSync, promises as fs } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createVideoSettingsStore, type SettingsResult } from '../../src/main/videoGen/settingsStore';
import type { VideoGenFs } from '../../src/main/videoGen/keyStore';

// Obvious fake key; settings must never carry it.
const FAKE_KEY = 'test-key-0000';
const MINIMAX = { vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com/v1' };
const ARK = {
  vendor: 'ark',
  model: 'doubao-seedance-2-0-260128',
  origin: 'https://ark.cn-beijing.volces.com',
  endpoint: 'ep-20261216123456-abcde',
} as const;

const created: string[] = [];

async function makeUserData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-videogen-'));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function proxyFs(overrides: Partial<Record<keyof VideoGenFs, unknown>>): VideoGenFs {
  return new Proxy(fs, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in overrides) return overrides[prop as keyof VideoGenFs];
      return Reflect.get(target, prop, receiver);
    },
  }) as VideoGenFs;
}

const codeError = (code: string) => Object.assign(new Error(code), { code });

describe('video settings store', () => {
  it('treats a missing settings file as off', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    expect(await store.read()).toEqual({ ok: true, data: { enabled: false } });
    expect(existsSync(join(userData, 'video-gen'))).toBe(false);
  });

  it('saves validated non-secret settings to <userData>/video-gen/settings.json', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    const saved = await store.patch({ enabled: true, ...MINIMAX });
    expect(saved).toEqual({
      ok: true,
      data: { enabled: true, vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com' },
    });
    const file = join(userData, 'video-gen', 'settings.json');
    const raw = await readFile(file, 'utf8');
    expect(JSON.parse(raw)).toEqual({
      enabled: true,
      vendor: 'minimax',
      model: 'MiniMax-H3',
      origin: 'https://api.minimaxi.com',
    });
    expect(await store.read()).toEqual(saved);
  });

  it('keeps an Ark endpoint on Ark settings', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    const saved = await store.patch({ enabled: true, ...ARK });
    expect(saved).toEqual({
      ok: true,
      data: {
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedance-2-0-260128',
        origin: 'https://ark.cn-beijing.volces.com',
        endpoint: 'ep-20261216123456-abcde',
      },
    });
    expect(await store.patch({ endpoint: null })).toEqual({
      ok: true,
      data: {
        enabled: true,
        vendor: 'ark',
        model: 'doubao-seedance-2-0-260128',
        origin: 'https://ark.cn-beijing.volces.com',
      },
    });
  });

  it('drops an Ark endpoint on MiniMax settings', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    const saved = await store.patch({ enabled: true, ...MINIMAX, endpoint: 'ep-20261216123456-abcde' });
    expect(saved).toEqual({
      ok: true,
      data: { enabled: true, vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com' },
    });
  });

  it('refuses to turn on an unusable combination with INVALID and writes nothing', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    const bad = [
      { enabled: true },
      { enabled: true, model: 'MiniMax-H3' },
      { enabled: true, ...MINIMAX, origin: 'https://evil.example' },
      { enabled: true, ...MINIMAX, origin: 'https://ark.cn-beijing.volces.com' },
      { enabled: true, vendor: 'ark', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com' },
      { enabled: true, ...MINIMAX, endpoint: 'ep-20261216123456-abcde', origin: 'https://ark.cn-beijing.volces.com' },
    ];
    for (const patch of bad) {
      expect(await store.patch(patch)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(existsSync(join(userData, 'video-gen', 'settings.json'))).toBe(false);
  });

  it('rejects keys and malformed patches with INVALID', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    const bad: unknown[] = [
      null,
      'text',
      [],
      { apiKey: FAKE_KEY },
      { ...MINIMAX, apiKey: FAKE_KEY, enabled: true },
      { enabled: 'yes' },
      { vendor: 'openai' },
      { model: 42 },
      { endpoint: true },
      { ...MINIMAX, unknown: 'x' },
    ];
    for (const patch of bad) {
      expect(await store.patch(patch)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(existsSync(join(userData, 'video-gen', 'settings.json'))).toBe(false);
  });

  it('clears fields with null and recomputes enabled', async () => {
    const userData = await makeUserData();
    const store = createVideoSettingsStore({ userDataPath: userData });
    await store.patch({ enabled: true, ...MINIMAX });
    const cleared = await store.patch({ origin: null });
    expect(cleared).toEqual({
      ok: true,
      data: { enabled: false, vendor: 'minimax', model: 'MiniMax-H3' },
    });
    expect(await store.read()).toEqual(cleared);
    expect(await store.patch({ enabled: true })).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.patch({ origin: 'https://api.minimax.io/v1', enabled: true })).toEqual({
      ok: true,
      data: { enabled: true, vendor: 'minimax', model: 'MiniMax-H3', origin: 'https://api.minimax.io' },
    });
  });

  it('returns CORRUPT for a malformed file and never overwrites it', async () => {
    const userData = await makeUserData();
    const dir = join(userData, 'video-gen');
    const file = join(dir, 'settings.json');
    await mkdir(dir, { recursive: true });
    for (const bad of ['not json', '[]', '"text"']) {
      await writeFile(file, bad, 'utf8');
      const store = createVideoSettingsStore({ userDataPath: userData });
      const result: SettingsResult = { ok: false, code: 'CORRUPT' };
      expect(await store.read()).toEqual(result);
      expect(await store.patch({ enabled: false })).toEqual(result);
      expect(await readFile(file, 'utf8')).toBe(bad);
    }
  });

  it('normalizes an inconsistent stored file to off on read', async () => {
    const userData = await makeUserData();
    const dir = join(userData, 'video-gen');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'settings.json'),
      JSON.stringify({ enabled: true, vendor: 'ark', model: 'MiniMax-H3', origin: 'https://api.minimaxi.com' }),
      'utf8'
    );
    const store = createVideoSettingsStore({ userDataPath: userData });
    expect(await store.read()).toEqual({ ok: true, data: { enabled: false, vendor: 'ark' } });
  });

  it('returns STORAGE when writing or reading fails', async () => {
    const userData = await makeUserData();
    const failingFs = proxyFs({
      rename: async () => {
        throw codeError('ENOSPC');
      },
    });
    const store = createVideoSettingsStore({ userDataPath: userData, fs: failingFs });
    expect(await store.patch({ enabled: true, ...MINIMAX })).toEqual({ ok: false, code: 'STORAGE' });
    const names = await readdir(join(userData, 'video-gen'));
    expect(names.filter((name) => name.endsWith('.tmp'))).toEqual([]);

    const unreadable = proxyFs({
      readFile: async () => {
        throw codeError('EACCES');
      },
    });
    const store2 = createVideoSettingsStore({ userDataPath: userData, fs: unreadable });
    expect(await store2.read()).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store2.patch({ enabled: false })).toEqual({ ok: false, code: 'STORAGE' });
  });

  it('requires a userDataPath', () => {
    expect(() => createVideoSettingsStore({ userDataPath: '' })).toThrow(TypeError);
  });
});
