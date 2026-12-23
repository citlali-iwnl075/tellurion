// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CACHE_VERSION, knowledgeCacheFile } from '../../src/main/knowledge/index';
import { listKnowledgeFiles, searchKnowledgeFileNames } from '../../src/main/knowledge/browse';
import type { KnowledgeRootEntry } from '../../src/main/knowledge/rootsStore';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `tellurion-knowledge-${label}-`));
  tempDirs.push(dir);
  return dir;
}

async function put(root: string, rel: string, text = 'content'): Promise<void> {
  const file = join(root, rel);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

type SeedEntry = { mtimeMs: number; size: number; reason?: string };

/** Write the same per-root JSON cache shape the index worker produces. */
async function seedIndex(userDataPath: string, rootDir: string, entries: [string, SeedEntry][]): Promise<string> {
  const real = await realpath(rootDir);
  const cacheDir = join(userDataPath, 'knowledge');
  await mkdir(cacheDir, { recursive: true });
  const doc = {
    version: CACHE_VERSION,
    entries: entries.map(([rel, entry]) => [
      rel,
      {
        mtimeMs: entry.mtimeMs,
        size: entry.size,
        sections: entry.reason ? [] : [{ locator: { line: 1 }, text: 'indexed text' }],
        ...(entry.reason ? { reason: entry.reason } : {}),
      },
    ]),
  };
  await writeFile(knowledgeCacheFile(cacheDir, real), JSON.stringify(doc), 'utf8');
  return real;
}

async function seedFromDisk(
  userDataPath: string,
  rootDir: string,
  rels: string[],
  skipped: Record<string, string> = {}
): Promise<string> {
  const entries: [string, SeedEntry][] = [];
  for (const rel of rels) {
    const info = await stat(join(rootDir, rel));
    entries.push([rel, { mtimeMs: info.mtimeMs, size: info.size, ...(skipped[rel] ? { reason: skipped[rel] } : {}) }]);
  }
  return seedIndex(userDataPath, rootDir, entries);
}

function rootEntry(id: string, dir: string): KnowledgeRootEntry {
  return { id, dir, name: 'library', addedAt: 1 };
}

describe('knowledge filename search', () => {
  it('matches indexed file names partially and case-insensitively', async () => {
    const root = await tempDir('root');
    const userData = await tempDir('user');
    await put(root, '报告-2024.txt', 'hello');
    await put(root, 'notes/REPORT-final.md', 'hello');
    await put(root, 'notes/Report_Draft.txt', 'hello');
    await put(root, 'notes/REPORT-old.txt', 'hello');
    await put(root, 'fresh-report.txt', 'not indexed yet');
    const real = await seedFromDisk(userData, root, ['报告-2024.txt', 'notes/REPORT-final.md', 'notes/Report_Draft.txt', 'notes/REPORT-old.txt'], {
      'notes/REPORT-old.txt': 'no-text',
    });
    const entry = rootEntry('root-a', real);

    const latin = await searchKnowledgeFileNames([entry], 'report', 10, { userDataPath: userData });
    expect(latin).toEqual({
      ok: true,
      data: {
        items: [
          { pe_id: 'root-a', relative_path: 'notes/REPORT-final.md', name: 'REPORT-final.md', size: 5, mtimeMs: expect.any(Number) },
          { pe_id: 'root-a', relative_path: 'notes/Report_Draft.txt', name: 'Report_Draft.txt', size: 5, mtimeMs: expect.any(Number) },
        ],
        total: 2,
      },
    });

    const chinese = await searchKnowledgeFileNames([entry], '  报告 ', 10, { userDataPath: userData });
    expect(chinese.ok).toBe(true);
    if (chinese.ok) {
      expect(chinese.data.total).toBe(1);
      expect(chinese.data.items[0]?.name).toBe('报告-2024.txt');
    }

    const limited = await searchKnowledgeFileNames([entry], 'REPORT', 1, { userDataPath: userData });
    expect(limited.ok).toBe(true);
    if (limited.ok) {
      expect(limited.data.items).toHaveLength(1);
      expect(limited.data.total).toBe(2);
    }

    const none = await searchKnowledgeFileNames([entry], 'zzz', 10, { userDataPath: userData });
    expect(none).toEqual({ ok: true, data: { items: [], total: 0 } });
  });

  it('searches indexed names across roots and rejects bad queries', async () => {
    const rootA = await tempDir('a');
    const rootB = await tempDir('b');
    const userData = await tempDir('user');
    await put(rootA, 'alpha-plan.txt', 'a');
    await put(rootB, 'beta-alpha.txt', 'b');
    const realA = await seedFromDisk(userData, rootA, ['alpha-plan.txt']);
    const realB = await seedFromDisk(userData, rootB, ['beta-alpha.txt']);

    const found = await searchKnowledgeFileNames(
      [rootEntry('a', realA), rootEntry('b', realB)],
      'ALPHA',
      10,
      { userDataPath: userData }
    );
    expect(found.ok).toBe(true);
    if (found.ok) {
      expect(found.data.total).toBe(2);
      expect(found.data.items.map((hit) => `${hit.pe_id}:${hit.name}`)).toEqual(['a:alpha-plan.txt', 'b:beta-alpha.txt']);
    }

    expect(await searchKnowledgeFileNames([rootEntry('a', realA)], '   ', 10, { userDataPath: userData })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await searchKnowledgeFileNames([rootEntry('a', realA)], 'alpha', 0, { userDataPath: userData })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await searchKnowledgeFileNames([rootEntry('a', realA)], 'alpha', 21, { userDataPath: userData })).toEqual({
      ok: false,
      code: 'INVALID',
    });
  });
});

describe('knowledge file listing', () => {
  it('pages files with path, size, mtime and indexed flag', async () => {
    const root = await tempDir('root');
    const userData = await tempDir('user');
    await put(root, 'a.txt', 'abc');
    await put(root, 'b.txt', '12345');
    await put(root, 'c.txt', '1234567');
    await put(root, 'sub/d.md', 'dd');
    await put(root, 'skip.exe', 'not supported');
    await put(root, '.hidden.txt', 'hidden');
    await put(root, 'node_modules/x.txt', 'ignored');
    const real = await seedFromDisk(userData, root, ['a.txt', 'b.txt', 'sub/d.md']);
    const entry = rootEntry('root-a', real);
    const aStat = await stat(join(root, 'a.txt'));

    const first = await listKnowledgeFiles(entry, '', 0, 2, { userDataPath: userData });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.data.total).toBe(4);
      expect(first.data.offset).toBe(0);
      expect(first.data.limit).toBe(2);
      expect(first.data.items.map((file) => file.relative_path)).toEqual(['a.txt', 'b.txt']);
      expect(first.data.items[0]).toEqual({
        pe_id: 'root-a',
        relative_path: 'a.txt',
        name: 'a.txt',
        size: 3,
        mtimeMs: aStat.mtimeMs,
        indexed: true,
      });
    }

    const second = await listKnowledgeFiles(entry, '', 2, 2, { userDataPath: userData });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.data.total).toBe(4);
      expect(second.data.items.map((file) => file.relative_path)).toEqual(['c.txt', 'sub/d.md']);
      expect(second.data.items.map((file) => file.indexed)).toEqual([false, true]);
    }

    const tail = await listKnowledgeFiles(entry, '', 3, 2, { userDataPath: userData });
    expect(tail.ok).toBe(true);
    if (tail.ok) expect(tail.data.items.map((file) => file.relative_path)).toEqual(['sub/d.md']);

    const pastEnd = await listKnowledgeFiles(entry, '', 9, 2, { userDataPath: userData });
    expect(pastEnd).toEqual({ ok: true, data: { items: [], total: 4, offset: 9, limit: 2 } });

    const sub = await listKnowledgeFiles(entry, 'sub', 0, 10, { userDataPath: userData });
    expect(sub.ok).toBe(true);
    if (sub.ok) {
      expect(sub.data.total).toBe(1);
      expect(sub.data.items[0]?.relative_path).toBe('sub/d.md');
      expect(sub.data.items[0]?.name).toBe('d.md');
    }

    for (const [offset, limit] of [
      [-1, 10],
      [1.5, 10],
      [0, 0],
      [0, 101],
    ]) {
      expect(await listKnowledgeFiles(entry, '', offset, limit, { userDataPath: userData })).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
  });

  it('returns an empty page for an empty library', async () => {
    const root = await tempDir('empty');
    const userData = await tempDir('user');
    const real = await realpath(root);
    const entry = rootEntry('root-empty', real);

    expect(await listKnowledgeFiles(entry, '', 0, 20, { userDataPath: userData })).toEqual({
      ok: true,
      data: { items: [], total: 0, offset: 0, limit: 20 },
    });
    expect(await searchKnowledgeFileNames([entry], 'anything', 20, { userDataPath: userData })).toEqual({
      ok: true,
      data: { items: [], total: 0 },
    });
    expect(await searchKnowledgeFileNames([], 'anything', 20, { userDataPath: userData })).toEqual({
      ok: true,
      data: { items: [], total: 0 },
    });
  });

  it('rejects relative paths that escape the library root', async () => {
    const base = await tempDir('bounds');
    const root = join(base, 'library');
    const outside = join(base, 'outside');
    const userData = await tempDir('user');
    await put(root, 'inside.txt', 'inside');
    await put(outside, 'secret.txt', 'secret');
    const real = await realpath(root);
    const entry = rootEntry('root-a', real);

    for (const bad of ['..', '../outside', '..\\outside', 'sub/../../outside', outside, '/etc', 'C:\\Windows']) {
      expect(await listKnowledgeFiles(entry, bad, 0, 10, { userDataPath: userData })).toEqual({
        ok: false,
        code: 'OUTSIDE_ROOT',
      });
    }

    expect(await listKnowledgeFiles(entry, 'missing', 0, 10, { userDataPath: userData })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    expect(await listKnowledgeFiles(entry, 'inside.txt', 0, 10, { userDataPath: userData })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });

    const ok = await listKnowledgeFiles(entry, '', 0, 10, { userDataPath: userData });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.items.map((file) => file.relative_path)).toEqual(['inside.txt']);
    }
  });
});
