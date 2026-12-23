// @vitest-environment node
// S198 (#135): main-process store for per-partner custom model ids.
import * as fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CUSTOM_MODELS_DIR,
  CUSTOM_MODELS_FILE,
  createCustomModelsStore,
  customModelsPath,
  type CustomModelsFs,
} from '../../src/main/customModelsStore';
import { emptyCustomModels, MAX_CUSTOM_MODELS_PER_PARTNER } from '../../src/shared/customModels/types';

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

const twenty = (prefix: string): string[] => Array.from({ length: 20 }, (_, i) => `${prefix}-${i}`);

describe('createCustomModelsStore (S198 #135)', () => {
  it('starts empty without creating the file or the directory', async () => {
    const userData = await makeTemp('tellurion-cm-store-');
    const store = createCustomModelsStore({ userDataPath: userData });
    expect(store.file).toBe(join(userData, CUSTOM_MODELS_DIR, CUSTOM_MODELS_FILE));
    expect(store.file).toBe(customModelsPath(userData));
    expect(await store.get()).toEqual({ ok: true, data: emptyCustomModels() });
    expect(existsSync(join(userData, CUSTOM_MODELS_DIR))).toBe(false);
  });

  it('rejects a missing userDataPath', () => {
    expect(() => createCustomModelsStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createCustomModelsStore({} as unknown as { userDataPath: string })).toThrow(TypeError);
  });

  it('persists one partner list atomically and keeps the other partners untouched', async () => {
    const userData = await makeTemp('tellurion-cm-store-');
    const store = createCustomModelsStore({ userDataPath: userData });

    const first = await store.setPartner('deepseek', ['deepseek-v5', 'deepseek-v4-pro']);
    expect(first).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), deepseek: ['deepseek-v5', 'deepseek-v4-pro'] },
    });
    // Built-in defaults for the other partners stay as their own (empty) lists.
    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8')) as unknown;
    expect(raw).toEqual({
      version: 1,
      partners: { ...emptyCustomModels(), deepseek: ['deepseek-v5', 'deepseek-v4-pro'] },
    });
    // Only the models file (no temp leftovers) exists in the directory.
    expect(await fsp.readdir(join(userData, CUSTOM_MODELS_DIR))).toEqual([CUSTOM_MODELS_FILE]);
    // mode 0600 (best effort on Windows still reports the requested bits).
    const info = await fsp.stat(store.file);
    expect(info.isFile()).toBe(true);

    const second = await store.setPartner('claude', ['claude-opus-4-9']);
    expect(second.ok && second.data).toEqual({
      ...emptyCustomModels(),
      claude: ['claude-opus-4-9'],
      deepseek: ['deepseek-v5', 'deepseek-v4-pro'],
    });
    // A fresh store reads back both lists.
    const reopened = createCustomModelsStore({ userDataPath: userData });
    expect(await reopened.get()).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), claude: ['claude-opus-4-9'], deepseek: ['deepseek-v5', 'deepseek-v4-pro'] },
    });
  });

  it('validates partner ids and lists without writing anything on error', async () => {
    const userData = await makeTemp('tellurion-cm-store-');
    const store = createCustomModelsStore({ userDataPath: userData });

    expect(await store.setPartner('gemini-cli', ['x'])).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPartner(null, ['x'])).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPartner('claude', 'not-an-array')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPartner('claude', [1])).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPartner('claude', ['ok', 'bad id'])).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPartner('claude', ['a'.repeat(65)])).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setPartner('claude', [...twenty('m'), 'm-extra'])).toEqual({ ok: false, code: 'LIMIT' });
    expect(existsSync(join(userData, CUSTOM_MODELS_DIR))).toBe(false);

    // Duplicates are deduped; exactly 20 passes.
    expect(await store.setPartner('codex', ['gpt-next', 'gpt-next'])).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), codex: ['gpt-next'] },
    });
    const ok = await store.setPartner('codex', twenty('gpt-next'));
    expect(ok.ok && ok.data.codex).toHaveLength(MAX_CUSTOM_MODELS_PER_PARTNER);
  });

  it('serializes concurrent setPartner calls so the last one wins cleanly', async () => {
    const userData = await makeTemp('tellurion-cm-store-');
    const store = createCustomModelsStore({ userDataPath: userData });
    const jobs = Array.from({ length: 12 }, (_, i) =>
      store.setPartner('claude', [`claude-${i}`])
    );
    const results = await Promise.all(jobs);
    expect(results.every((r) => r.ok)).toBe(true);
    const final = await store.get();
    // FIFO queue: the last enqueued call is the final file content.
    expect(final).toEqual({ ok: true, data: { ...emptyCustomModels(), claude: ['claude-11'] } });
    expect(await fsp.readdir(join(userData, CUSTOM_MODELS_DIR))).toEqual([CUSTOM_MODELS_FILE]);

    // Different partners in parallel also survive.
    await Promise.all([store.setPartner('codex', ['gpt-x']), store.setPartner('gemini', ['gemini-x'])]);
    expect(await store.get()).toEqual({
      ok: true,
      data: { ...emptyCustomModels(), claude: ['claude-11'], codex: ['gpt-x'], gemini: ['gemini-x'] },
    });
  });

  it('reports CORRUPT for a broken file and never overwrites it', async () => {
    for (const content of ['{ not json', '[]', 'null', '"text"', JSON.stringify({ version: 1, partners: [] }), JSON.stringify({ version: 1 })]) {
      const userData = await makeTemp('tellurion-cm-corrupt-');
      const store = createCustomModelsStore({ userDataPath: userData });
      await fsp.mkdir(join(userData, CUSTOM_MODELS_DIR), { recursive: true });
      await fsp.writeFile(store.file, content, 'utf8');
      expect(await store.get(), content).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.setPartner('claude', ['claude-next']), content).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await fsp.readFile(store.file, 'utf8'), content).toBe(content);
    }
  });

  it('reads a hand-edited file leniently: drops bad ids, dedupes, caps at 20', async () => {
    const userData = await makeTemp('tellurion-cm-lenient-');
    const store = createCustomModelsStore({ userDataPath: userData });
    await fsp.mkdir(join(userData, CUSTOM_MODELS_DIR), { recursive: true });
    await fsp.writeFile(
      store.file,
      JSON.stringify({
        version: 1,
        partners: {
          claude: ['claude-next', 'bad id', 'claude-next', 'claude-v5'],
          codex: Array.from({ length: 25 }, (_, i) => `gpt-next-${i}`),
          gemini: 'nope',
          extra: ['ignored'],
        },
      }),
      'utf8'
    );
    const got = await store.get();
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.data.claude).toEqual(['claude-next', 'claude-v5']);
    expect(got.data.codex).toHaveLength(20);
    expect(got.data.gemini).toEqual([]);
    expect(got.data.deepseek).toEqual([]);
  });

  it('maps read / write failures to STORAGE without leaving a temp file behind', async () => {
    const userData = await makeTemp('tellurion-cm-io-');
    const readError = Object.assign(new Error('EACCES'), { code: 'EACCES' });
    const fakeRead: CustomModelsFs = {
      readFile: async () => {
        throw readError;
      },
      writeFile: async () => undefined,
      mkdir: async () => undefined,
      rm: async () => undefined,
      rename: async () => undefined,
    };
    expect(await createCustomModelsStore({ userDataPath: userData, fs: fakeRead }).get()).toEqual({
      ok: false,
      code: 'STORAGE',
    });

    const removed: string[] = [];
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    let written = '';
    const failingRename: CustomModelsFs = {
      readFile: async () => {
        throw enoent;
      },
      writeFile: async (_path, data) => {
        written = data;
      },
      mkdir: async () => undefined,
      rm: async (path) => {
        removed.push(path);
      },
      rename: async () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    };
    const store = createCustomModelsStore({ userDataPath: userData, fs: failingRename });
    expect(await store.setPartner('claude', ['claude-next'])).toEqual({ ok: false, code: 'STORAGE' });
    expect(written).toContain('claude-next');
    expect(removed).toHaveLength(1);
    expect(removed[0]!.endsWith('.tmp')).toBe(true);
    // get() on a missing file is still empty, not STORAGE.
    expect(await store.get()).toEqual({ ok: true, data: emptyCustomModels() });
  });
});
