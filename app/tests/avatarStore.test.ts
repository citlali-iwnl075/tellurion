// @vitest-environment node
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAvatarStore, type Fetcher } from '../src/main/avatarStore';

const RAW = 'https://raw.githubusercontent.com/shuaizenge/ai-girls/main/';
const jpeg = (n = 10) => Buffer.concat([Buffer.from('ffd8ffe0', 'hex'), Buffer.alloc(n, 1)]);
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(8, 2)]);

const CATALOG = {
  sources: { pix: { page_url: 'https://www.pixiv.net/artworks/1' } },
  assets: [
    { character_id: 'claude', form: 'chibi', asset_type: 'video_frame_reference', preview: 'previews/claude-chibi.jpg', creators: ['ZipZipPipe'], source_id: 'pix' },
    { character_id: 'claude', form: 'adult', asset_type: 'original_portrait', preview: 'previews/claude-adult.jpg', creators: ['ZipZipPipe'], source_id: 'pix' },
    { character_id: 'gpt', form: 'chibi', asset_type: 'video_frame_reference', preview: 'previews/gpt-chibi.jpg', creators: ['ZipZipPipe'], license: { identifier: 'CC-BY-NC-4.0' } },
    // A path outside previews/ is never fetched.
    { character_id: 'gemini', form: 'chibi', asset_type: 'original_portrait', preview: '../../evil.jpg', creators: ['x'] },
    // Not a JPEG: dropped.
    { character_id: 'deepseek', form: 'chibi', asset_type: 'original_portrait', preview: 'previews/deepseek-chibi.jpg', creators: ['y'] },
  ],
};

function fakeFetch(files: Record<string, Buffer>, calls: string[] = []): Fetcher {
  return async (url) => {
    calls.push(url);
    const body = files[url];
    return {
      ok: Boolean(body),
      headers: { get: () => null },
      arrayBuffer: async () => (body ?? Buffer.alloc(0)).buffer.slice(body?.byteOffset ?? 0, (body?.byteOffset ?? 0) + (body?.length ?? 0)) as ArrayBuffer,
    };
  };
}

const FILES = {
  [RAW + 'catalog.json']: Buffer.from(JSON.stringify(CATALOG)),
  [RAW + 'previews/claude-chibi.jpg']: jpeg(),
  [RAW + 'previews/claude-adult.jpg']: jpeg(),
  [RAW + 'previews/gpt-chibi.jpg']: jpeg(),
  [RAW + 'previews/deepseek-chibi.jpg']: Buffer.from('<html>not a picture</html>'),
};

let dir: string;
beforeEach(async () => {
  const base = join(tmpdir(), 'tellurion-test');
  await mkdir(base, { recursive: true });
  dir = await mkdtemp(join(base, 'avatars-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('avatar store', () => {
  it('starts with brand marks and nothing downloaded', async () => {
    const store = createAvatarStore({ dir, fetch: fakeFetch({}), crop: () => png });
    expect(await store.state()).toEqual({ prefs: { style: 'brand', form: 'chibi' }, credits: [] });
    expect(await store.faces()).toEqual({});
  });

  it('downloads the catalog pictures with credits and switches avatars on', async () => {
    const calls: string[] = [];
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES, calls), crop: () => png });
    const r = await store.download();
    expect(r.state.prefs.style).toBe('character');
    expect(r.state.credits.map((c) => `${c.partnerId}-${c.form}`).sort()).toEqual(['claude-adult', 'claude-chibi', 'codex-chibi']);
    const claude = r.state.credits.find((c) => c.partnerId === 'claude' && c.form === 'adult')!;
    expect(claude).toMatchObject({ creators: ['ZipZipPipe'], workUrl: 'https://www.pixiv.net/artworks/1' });
    expect(r.state.credits.find((c) => c.partnerId === 'codex')!.licence).toBe('CC-BY-NC-4.0');
    expect(r.failed).toEqual(['gemini', 'deepseek']);
    expect(calls.some((u) => u.includes('evil'))).toBe(false);

    const faces = await store.faces();
    expect(Object.keys(faces).sort()).toEqual(['claude', 'codex']);
    expect(faces.claude).toMatch(/^data:image\/png;base64,/);
    const full = await store.full('claude');
    expect(full?.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(full?.credit.form).toBe('chibi');
    expect(await store.full('../etc')).toBeNull();
  });

  it('falls back to the other form when the chosen one is missing', async () => {
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES), crop: () => png });
    await store.download();
    await store.setPrefs({ form: 'adult' });
    expect((await store.full('codex'))?.credit.form).toBe('chibi');
    expect((await store.full('claude'))?.credit.form).toBe('adult');
  });

  it('brand style hides the faces without deleting them', async () => {
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES), crop: () => png });
    await store.download();
    await store.setPrefs({ style: 'brand', junk: 1 });
    expect(await store.faces()).toEqual({});
    expect((await store.state()).credits).toHaveLength(3);
  });

  it('drops a picture whose face crop fails', async () => {
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES), crop: () => null });
    const r = await store.download();
    expect(r.state.credits).toEqual([]);
    expect(r.state.prefs.style).toBe('brand');
  });

  it('two presses share one download', async () => {
    const calls: string[] = [];
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES, calls), crop: () => png });
    await Promise.all([store.download(), store.download()]);
    expect(calls.filter((u) => u.endsWith('catalog.json'))).toHaveLength(1);
  });

  it('keeps earlier pictures when offline later', async () => {
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES), crop: () => png });
    await store.download();
    const offline = createAvatarStore({ dir, fetch: fakeFetch({}), crop: () => png });
    const r = await offline.download();
    expect(r.state.credits).toHaveLength(3);
  });

  it('remove deletes every picture and goes back to brand marks', async () => {
    const store = createAvatarStore({ dir, fetch: fakeFetch(FILES), crop: () => png });
    await store.download();
    const s = await store.remove();
    expect(s).toEqual({ prefs: { style: 'brand', form: 'chibi' }, credits: [] });
    expect((await readdir(dir)).filter((n) => n !== 'state.json')).toEqual([]);
  });
});
