// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, parse } from 'node:path';
import { createKnowledgeRoots, MAX_ROOTS } from '../../src/main/knowledge/rootsStore';
import { nodeKnowledgeFs } from '../../src/main/knowledge/paths';
import type { KnowledgeFs } from '../../src/shared/knowledge/types';

const created: string[] = [];

async function makeTemp(label = 'kr'): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), `tellurion-${label}-`));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

function fixedClock(start = 1000): { now: () => number; tick: () => void } {
  let value = start;
  return {
    now: () => value,
    tick: () => {
      value += 1;
    },
  };
}

describe('knowledge roots store', () => {
  it('adds a folder, stores its real path and persists roots.json', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Docs');
    await fsp.mkdir(folder);
    const clock = fixedClock(5000);
    const store = createKnowledgeRoots({ userDataPath: userData, clock });

    expect(await store.list()).toEqual({ ok: true, data: [] });
    const added = await store.add(join(folder, '.'));
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.data.dir).toBe(await fsp.realpath(folder));
    expect(added.data.name).toBe('Docs');
    expect(added.data.addedAt).toBe(5000);
    expect(added.data.id).toMatch(/^[0-9a-f-]{36}$/);

    const saved = JSON.parse(await fsp.readFile(join(userData, 'knowledge', 'roots.json'), 'utf8'));
    expect(saved).toEqual({ version: 1, roots: [added.data] });

    // A fresh store reads the same entry from disk.
    const again = createKnowledgeRoots({ userDataPath: userData });
    expect(await again.list()).toEqual({ ok: true, data: [added.data] });

    // No temp files left behind.
    const leftovers = await fsp.readdir(join(userData, 'knowledge'));
    expect(leftovers).toEqual(['roots.json']);
  });

  it('does not add the same real path twice and returns the original entry', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Same');
    await fsp.mkdir(folder);
    const clock = fixedClock();
    const store = createKnowledgeRoots({ userDataPath: userData, clock });

    const first = await store.add(folder);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    clock.tick();
    const second = await store.add(join(folder, '..', basename(folder)));
    const third = await store.add(folder);
    expect(second).toEqual({ ok: true, data: first.data });
    expect(third).toEqual({ ok: true, data: first.data });

    const listed = await store.list();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0].addedAt).toBe(first.data.addedAt);
  });

  it(`caps the list at ${MAX_ROOTS} folders`, async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const store = createKnowledgeRoots({ userDataPath: userData, clock: fixedClock() });
    const dirs: string[] = [];
    for (let i = 0; i < MAX_ROOTS + 1; i += 1) {
      const dir = join(workspace, `f${i}`);
      await fsp.mkdir(dir);
      dirs.push(dir);
    }

    const ids: string[] = [];
    for (let i = 0; i < MAX_ROOTS; i += 1) {
      const result = await store.add(dirs[i]);
      expect(result.ok).toBe(true);
      if (result.ok) ids.push(result.data.id);
    }
    expect(await store.add(dirs[MAX_ROOTS])).toEqual({ ok: false, code: 'LIMIT' });
    // A duplicate still resolves to its original entry even when the list is full.
    const duplicate = await store.add(dirs[0]);
    expect(duplicate.ok && duplicate.data.id).toBe(ids[0]);

    expect(await store.remove(ids[0])).toEqual({ ok: true, data: { id: ids[0], removed: true } });
    const afterRemove = await store.add(dirs[MAX_ROOTS]);
    expect(afterRemove.ok).toBe(true);

    const listed = await store.list();
    expect(listed.ok && listed.data.length).toBe(MAX_ROOTS);
    const removedDir = await real(dirs[0]);
    expect(listed.ok && listed.data.some((entry) => entry.dir === removedDir)).toBe(false);
  });

  it('rejects drive roots, relative paths, missing paths and files that are not folders', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const file = join(workspace, 'file.txt');
    await fsp.writeFile(file, 'x');
    const store = createKnowledgeRoots({ userDataPath: userData });

    expect(await store.add(parse(workspace).root)).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.add('relative/folder')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.add(join(workspace, 'missing'))).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.add(file)).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.add('')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.add('   ')).toEqual({ ok: false, code: 'INVALID_PATH' });

    expect(await store.list()).toEqual({ ok: true, data: [] });
    await expect(fsp.stat(join(userData, 'knowledge', 'roots.json'))).rejects.toThrow();
  });

  it('treats bad JSON as corrupt without overwriting the file', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Docs');
    await fsp.mkdir(folder);
    const knowledgeDir = join(userData, 'knowledge');
    await fsp.mkdir(knowledgeDir, { recursive: true });
    const file = join(knowledgeDir, 'roots.json');
    const bad = '{ not json at all';
    await fsp.writeFile(file, bad);
    const store = createKnowledgeRoots({ userDataPath: userData });

    expect(await store.list()).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.add(folder)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.remove('any-id')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await fsp.readFile(file, 'utf8')).toBe(bad);
    expect(await fsp.readdir(knowledgeDir)).toEqual(['roots.json']);
  });

  it('treats structurally invalid roots.json as corrupt and never rewrites it', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Docs');
    await fsp.mkdir(folder);
    const knowledgeDir = join(userData, 'knowledge');
    await fsp.mkdir(knowledgeDir, { recursive: true });
    const file = join(knowledgeDir, 'roots.json');
    const badShapes = [
      'null',
      '[]',
      '{"version":2,"roots":[]}',
      '{"version":1}',
      '{"version":1,"roots":{}}',
      '{"version":1,"roots":[{"id":"","dir":"x","name":"x","addedAt":1}]}',
      '{"version":1,"roots":[{"id":"a","dir":"x","name":"x","addedAt":"soon"}]}',
    ];
    for (const body of badShapes) {
      await fsp.writeFile(file, body);
      const store = createKnowledgeRoots({ userDataPath: userData });
      expect(await store.list()).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await store.add(folder)).toEqual({ ok: false, code: 'CORRUPT' });
      expect(await fsp.readFile(file, 'utf8')).toBe(body);
    }
  });

  it('remove fails for unknown ids and persists the remaining entries', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const a = join(workspace, 'A');
    const b = join(workspace, 'B');
    await fsp.mkdir(a);
    await fsp.mkdir(b);
    const store = createKnowledgeRoots({ userDataPath: userData });

    expect(await store.remove('missing-id')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await store.remove('')).toEqual({ ok: false, code: 'INVALID_INPUT' });
    expect(await store.remove(undefined as unknown as string)).toEqual({ ok: false, code: 'INVALID_INPUT' });

    const first = await store.add(a);
    const second = await store.add(b);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;

    expect(await store.remove(first.data.id)).toEqual({ ok: true, data: { id: first.data.id, removed: true } });
    expect(await store.remove(first.data.id)).toEqual({ ok: false, code: 'NOT_FOUND' });

    const listed = await store.list();
    expect(listed.ok && listed.data.map((entry) => entry.id)).toEqual([second.data.id]);
    const saved = JSON.parse(await fsp.readFile(join(userData, 'knowledge', 'roots.json'), 'utf8'));
    expect(saved.roots.map((entry: { id: string }) => entry.id)).toEqual([second.data.id]);
  });

  it('serialises concurrent adds without losing entries', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const dirs: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const dir = join(workspace, `c${i}`);
      await fsp.mkdir(dir);
      dirs.push(dir);
    }
    const store = createKnowledgeRoots({ userDataPath: userData, clock: fixedClock() });
    const results = await Promise.all(dirs.map((dir) => store.add(dir)));
    expect(results.every((result) => result.ok)).toBe(true);
    const listed = await store.list();
    expect(listed.ok && listed.data.length).toBe(8);

    const reloaded = createKnowledgeRoots({ userDataPath: userData });
    const again = await reloaded.list();
    expect(again.ok && again.data.length).toBe(8);
  });

  it('returns STORAGE when the atomic write fails and keeps the previous state', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Retry');
    await fsp.mkdir(folder);
    let failRename = true;
    const flaky: KnowledgeFs = {
      ...nodeKnowledgeFs,
      rename: async (from, to) => {
        if (failRename) throw new Error('disk full');
        return nodeKnowledgeFs.rename(from, to);
      },
    };
    const store = createKnowledgeRoots({ userDataPath: userData, fs: flaky });

    expect(await store.add(folder)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.list()).toEqual({ ok: true, data: [] });
    // Temp file cleaned up after the failed rename.
    expect(await fsp.readdir(join(userData, 'knowledge'))).toEqual([]);

    failRename = false;
    const retried = await store.add(folder);
    expect(retried.ok).toBe(true);
    const listed = await store.list();
    expect(listed.ok && listed.data.length).toBe(1);
  });

  it('retries transient rename errors (EPERM/EBUSY/EACCES) before giving up', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Busy');
    await fsp.mkdir(folder);
    const codes = ['EPERM', 'EBUSY', 'EACCES'];
    let renameCalls = 0;
    const flaky: KnowledgeFs = {
      ...nodeKnowledgeFs,
      rename: async (from, to) => {
        const attempt = renameCalls;
        renameCalls += 1;
        if (attempt < codes.length) throw Object.assign(new Error('busy'), { code: codes[attempt] });
        return nodeKnowledgeFs.rename(from, to);
      },
    };
    const store = createKnowledgeRoots({ userDataPath: userData, fs: flaky });

    const added = await store.add(folder);
    expect(added.ok).toBe(true);
    expect(renameCalls).toBe(4);
    expect(await fsp.readdir(join(userData, 'knowledge'))).toEqual(['roots.json']);
    const listed = await store.list();
    expect(listed.ok && listed.data.length).toBe(1);
  });

  it('gives up with STORAGE after repeated transient rename errors and cleans the temp file', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'AlwaysBusy');
    await fsp.mkdir(folder);
    let renameCalls = 0;
    const stuck: KnowledgeFs = {
      ...nodeKnowledgeFs,
      rename: async () => {
        renameCalls += 1;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
    };
    const store = createKnowledgeRoots({ userDataPath: userData, fs: stuck });

    expect(await store.add(folder)).toEqual({ ok: false, code: 'STORAGE' });
    expect(renameCalls).toBe(10);
    expect(await store.list()).toEqual({ ok: true, data: [] });
    expect(await fsp.readdir(join(userData, 'knowledge'))).toEqual([]);
  });

  it('does not retry non-transient rename errors (ENOENT)', async () => {
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const folder = join(workspace, 'Gone');
    await fsp.mkdir(folder);
    let renameCalls = 0;
    const missing: KnowledgeFs = {
      ...nodeKnowledgeFs,
      rename: async () => {
        renameCalls += 1;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
    };
    const store = createKnowledgeRoots({ userDataPath: userData, fs: missing });

    expect(await store.add(folder)).toEqual({ ok: false, code: 'STORAGE' });
    expect(renameCalls).toBe(1);
    expect(await fsp.readdir(join(userData, 'knowledge'))).toEqual([]);
  });

  it('returns STORAGE when the file cannot be read', async () => {
    const userData = await makeTemp('ud');
    const broken: KnowledgeFs = {
      ...nodeKnowledgeFs,
      readFile: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    };
    const store = createKnowledgeRoots({ userDataPath: userData, fs: broken });
    expect(await store.list()).toEqual({ ok: false, code: 'STORAGE' });
  });

  it.skipIf(process.platform !== 'win32')('deduplicates Windows paths that differ only in case', async () => {
    const userData = await makeTemp('ud');
    const fakeDir = join(tmpdir(), 'TellurionCaseRoot');
    // realpath is an identity here so the two spellings stay different in case;
    // only the store's own path comparison can make them match.
    const fakeFs: KnowledgeFs = {
      ...nodeKnowledgeFs,
      realpath: async (p) => p,
      lstat: (async () => ({
        isDirectory: () => true,
        isSymbolicLink: () => false,
        isFile: () => false,
        size: 0,
        mtimeMs: 0,
      })) as KnowledgeFs['lstat'],
    };
    const upper = fakeDir.toUpperCase();
    const lower = fakeDir.toLowerCase();
    expect(upper).not.toBe(lower);
    const store = createKnowledgeRoots({ userDataPath: userData, fs: fakeFs, clock: fixedClock() });

    const first = await store.add(upper);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await store.add(lower);
    expect(second).toEqual({ ok: true, data: first.data });
    const listed = await store.list();
    expect(listed.ok && listed.data.length).toBe(1);
    expect(listed.ok && listed.data[0].dir).toBe(upper);
  });

  it('requires userDataPath and defaults fs/clock', async () => {
    expect(() => createKnowledgeRoots({} as never)).toThrow(TypeError);
    const userData = await makeTemp('ud');
    const workspace = await makeTemp('ws');
    const store = createKnowledgeRoots({ userDataPath: userData });
    const before = Date.now();
    const added = await store.add(workspace);
    expect(added.ok && added.data.addedAt >= before).toBe(true);
  });
});

async function real(target: string): Promise<string> {
  return fsp.realpath(target);
}
