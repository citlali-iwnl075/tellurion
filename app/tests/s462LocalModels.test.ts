// @vitest-environment node
import { it, expect, afterEach, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquire } from '../src/main/localModels/download';
import { assets, catalog, recommend, speech, turbo, engines } from '../src/main/localModels/catalog';
import { pcm, Runtime } from '../src/main/localModels/runtime';
import { Manager } from '../src/main/localModels/manager';

let root = '';
async function temp() { return root = await mkdtemp(join(tmpdir(), 's462-')); }
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); if (root) await rm(root, { recursive: true, force: true }); root = ''; });
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const a = { file: 'demo', bytes: 6, url: 'https://example.invalid/', sha: hash('abcdef') };
const signal = new AbortController().signal;
it('restarts at the verified prefix length and never fetches an installed asset', async () => {
  const dir = await temp();
  await writeFile(join(dir, 'demo.part'), 'abc');
  const get = vi.fn(async (_url: unknown, init?: RequestInit) => {
    expect(init?.headers).toMatchObject({ Range: 'bytes=3-' });
    return new Response('def', { status: 206, headers: { 'content-range': 'bytes 3-5/6' } });
  });
  await acquire(dir, a, signal, vi.fn(), true, get);
  await acquire(dir, a, signal, vi.fn(), false, get);
  expect(get).toHaveBeenCalledTimes(1);
  expect(await readFile(join(dir, 'demo'), 'utf8')).toBe('abcdef');
});
it('a full 200 response replaces an incomplete part; a bad hash never publishes', async () => {
  const dir = await temp();
  await writeFile(join(dir, 'demo.part'), 'ab');
  await expect(acquire(dir, a, signal, vi.fn(), true, async () => new Response('abcdef'.toUpperCase()))).rejects.toThrow('CHECKSUM');
  expect(existsSync(join(dir, 'demo'))).toBe(false);
  expect(existsSync(join(dir, 'demo.part'))).toBe(false);
  await writeFile(join(dir, 'demo.part'), 'ab');
  await acquire(dir, a, signal, vi.fn(), true, async () => new Response('abcdef'));
  expect(await readFile(join(dir, 'demo'), 'utf8')).toBe('abcdef');
});
it('rejects links without writing through them', async () => {
  const dir = await temp();
  await mkdir(join(dir, 'other'));
  await symlink(join(dir, 'other'), join(dir, 'demo'), 'junction');
  await expect(acquire(dir, a, signal, vi.fn(), false)).rejects.toThrow('STORAGE');
});
it('uses pinned files and the same default across hardware', () => {
  expect(new Set(assets.map(a => a.file)).size).toBe(assets.length);
  for (const f of assets) { expect(f.sha).toMatch(/^[0-9a-f]{64}$/); expect(f.url).toMatch(/^https:\/\/(github.com\/ggml-org\/|huggingface.co\/)/); }
  expect(recommend().id).toBe('nanbeige-4.3-3b');
  expect(recommend().asset.url).toContain('Nanbeige/Nanbeige4.3-3B-GGUF/');
});
it('accepts only bounded mono 16k PCM', () => {
  const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000', 'hex');
  expect(pcm(wav)).toBe(true);
  wav[22] = 2;
  expect(pcm(wav)).toBe(false);
  expect(pcm(Buffer.alloc(960046))).toBe(false);
});
async function fixture(failure = 'no driver', free = 10 * 2 ** 30) {
  const base = await temp(), dir = join(base, 'Tellurion-Models-' + randomUUID());
  const config = join(base, 'state.json');
  const tried: string[] = [];
  const make = () => new Manager(config, dir, { engine: 'cuda', gpu: 'test', vramBytes: 12000000000 }, vi.fn(), () => ({
    async start(engine: string) { tried.push(engine); if (engine === 'cuda') throw Error(failure); },
    alive() { return true; },
    async stop() { },
  } as unknown as Runtime), async () => free, {
    unpack: async () => ({ folder: 'bin-abcdef', stamps: 'mock' }),
    checkInstall: async () => ({}), discard: async () => {},
  });
  const manager = make();
  return { base, dir, manager, make, tried };
}
it('two components share progress, accelerator failure falls back, restart stays offline, removal is scoped', async () => {
  const { dir, manager, make, tried } = await fixture();
  const mock = vi.fn(async (url: string) => new Response(url));
  vi.stubGlobal('fetch', mock);
  const old = assets.map(a => ({ ...a }));
  try {
    for (const a of assets) { a.sha = hash(a.url); a.bytes = a.url.length; }
    manager.download(catalog[0].id);
    expect(() => manager.download(catalog[0].id)).toThrow('BUSY');
    await vi.waitFor(() => expect(manager.current()).toBeTruthy(), { timeout: 5000 });
    expect(tried).toEqual(['cuda', 'cpu']);
    const status = await manager.status();
    expect(status.downloadedBytes).toEqual(status.totalBytes);
    expect(status.engine).toBe('cpu');
    expect(mock).toHaveBeenCalledTimes(1 + speech.length + turbo.length + engines.cuda.length + engines.cpu.length);
    await manager.close();
    mock.mockClear();
    const second = make(); await second.init();
    await vi.waitFor(() => expect(second.current()).toBeTruthy(), { timeout: 5000 });
    expect(mock).not.toHaveBeenCalled();
    expect(tried).toEqual(['cuda', 'cpu']);
    const note = join(dir, 'my-note'); await writeFile(note, 'safe');
    await second.remove(catalog[0].id);
    expect(existsSync(note)).toBe(true);
    expect(existsSync(join(dir, speech[1].file))).toBe(false);
    expect(second.current()).toBeUndefined();
  } finally { assets.forEach((a, i) => Object.assign(a, old[i])); }
});
it('a speech self-test failure never marks the assistant ready or retries the graphics driver', async () => {
  const { manager, tried } = await fixture('SPEECH');
  vi.stubGlobal('fetch', async (url: string) => new Response(url));
  const old = assets.map(a => ({ ...a }));
  try {
    for (const a of assets) { a.sha = hash(a.url); a.bytes = a.url.length; }
    manager.download(catalog[0].id);
    await vi.waitFor(async () => expect(await manager.status()).toMatchObject({ phase: 'error', error: 'ENGINE' }), { timeout: 5000 });
    expect(manager.current()).toBeUndefined();
    expect(tried).toEqual(['cuda']);
  } finally { assets.forEach((a, i) => Object.assign(a, old[i])); }
});
it('cancel preserves partial files; invalid model cannot trigger a network call', async () => {
  const { manager, dir, base } = await fixture();
  const mock = vi.fn(); vi.stubGlobal('fetch', mock);
  expect(() => manager.download('../' as never)).toThrow('INVALID');
  await mkdir(dir); const file = catalog[0].asset.file + '.part';
  await writeFile(join(dir, file), 'part');
  manager.download(catalog[0].id); await manager.cancel();
  expect((await manager.status()).phase).toBe('paused');
  expect(mock).not.toHaveBeenCalled();
  if (process.platform === 'win32') {
    await manager.move(base);
    const state = await manager.status();
    expect(state.directory).not.toBe(dir);
    expect(await readFile(join(state.directory, file), 'utf8')).toBe('part');
    expect(existsSync(join(dir, file))).toBe(false);
  }
});

it('uses CPU immediately when free VRAM cannot cover weights plus context', async () => {
  const { manager, tried } = await fixture('SPEECH', 1024);
  vi.stubGlobal('fetch', async (url: string) => new Response(url));
  const old = assets.map(a => ({ ...a }));
  try {
    for (const a of assets) { a.sha = hash(a.url); a.bytes = a.url.length; }
    manager.download(recommend().id);
    await vi.waitFor(() => expect(manager.current()).toBeTruthy(), { timeout: 5000 });
    expect(tried).toEqual(['cpu']);
  } finally {
    await manager.close();
    assets.forEach((a, i) => Object.assign(a, old[i]));
  }
});
