// @vitest-environment node
import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SKILL_CATALOG_ENTRIES,
  getSkillEntry,
  skillEntryHash,
  skillFileUrl,
  type SkillCatalogEntry,
} from '../../src/main/skills/catalog';
import {
  createSkillStore,
  resolveSkillDir,
  type SkillFetch,
  type SkillFetchResponse,
  type SkillFs,
} from '../../src/main/skills/skillStore';

const encoder = new TextEncoder();
const COMMIT = 'a'.repeat(40);
const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

const CONTENT: Record<string, string> = {
  'SKILL.md': 'hello skill',
  'scripts/run.sh': 'echo hi',
};

function makeEntry(overrides: Partial<SkillCatalogEntry> = {}, contents: Record<string, string> = CONTENT): SkillCatalogEntry {
  const files: Record<string, string> = {};
  for (const [relative, content] of Object.entries(contents)) files[relative] = sha256(encoder.encode(content));
  const id = overrides.id ?? 'test-skill';
  return {
    id,
    name: overrides.name ?? id,
    repo: overrides.repo ?? 'example/skills-repo',
    commit: overrides.commit ?? COMMIT,
    subdir: overrides.subdir ?? 'skills/test',
    license: overrides.license ?? 'MIT',
    rootLicense: overrides.rootLicense ?? false,
    individualFiles: overrides.individualFiles ?? false,
    files: overrides.files ?? files,
  };
}

type Route = (url: string, init: Parameters<SkillFetch>[1]) => Promise<SkillFetchResponse> | SkillFetchResponse;

function fakeFetch(routes: Record<string, Route>): {
  fn: SkillFetch;
  calls: Array<{ url: string; init: Parameters<SkillFetch>[1] }>;
} {
  const calls: Array<{ url: string; init: Parameters<SkillFetch>[1] }> = [];
  const fn: SkillFetch = async (url, init) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    return route(url, init);
  };
  return { fn, calls };
}

function okBody(text: string, headers: Record<string, string> = {}): SkillFetchResponse {
  return new Response(encoder.encode(text), { status: 200, headers }) as unknown as SkillFetchResponse;
}

const tempDirs: string[] = [];

async function makeUserData(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-skills-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

function routesFor(entry: SkillCatalogEntry, contents: Record<string, string> = CONTENT): Record<string, Route> {
  const routes: Record<string, Route> = {};
  for (const [relative, content] of Object.entries(contents)) {
    routes[skillFileUrl(entry, relative)] = () => okBody(content);
  }
  return routes;
}

const SKILLS = (userData: string): string => join(userData, 'skills');
const installedRecord = async (userData: string, name: string): Promise<Record<string, unknown>> =>
  JSON.parse(await fsp.readFile(join(SKILLS(userData), name, 'installed.json'), 'utf8')) as Record<string, unknown>;

describe('skillStore list()', () => {
  it('lists every catalog entry with installed=false before anything is installed', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch({});
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });
    const result = await store.list();
    expect(result).toEqual({
      ok: true,
      data: [{ id: 'test-skill', name: 'test-skill', commit: COMMIT, fileCount: 2, installed: false }],
    });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('skillStore install()', () => {
  it('downloads only catalog-derived raw URLs, verifies sha256, writes atomically and records commit/hash', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      randomName: () => 'abc123',
      now: () => new Date('2026-12-16T01:02:03.000Z'),
    });

    const result = await store.install('test-skill');
    expect(result).toEqual({ ok: true, data: { id: 'test-skill', name: 'test-skill' } });

    const skillDir = join(SKILLS(userData), 'test-skill');
    expect(await fsp.readFile(join(skillDir, 'SKILL.md'), 'utf8')).toBe('hello skill');
    expect(await fsp.readFile(join(skillDir, 'scripts', 'run.sh'), 'utf8')).toBe('echo hi');
    expect(await installedRecord(userData, 'test-skill')).toMatchObject({
      version: 1,
      id: 'test-skill',
      name: 'test-skill',
      commit: COMMIT,
      hash: skillEntryHash(entry),
      fileCount: 2,
      installedAt: '2026-12-16T01:02:03.000Z',
    });

    expect(fake.calls.map((call) => call.url)).toEqual([
      skillFileUrl(entry, 'SKILL.md'),
      skillFileUrl(entry, 'scripts/run.sh'),
    ]);
    for (const call of fake.calls) {
      expect(call.url.startsWith('https://raw.githubusercontent.com/')).toBe(true);
      expect(call.init.method).toBe('GET');
      expect(call.init.redirect).toBe('error');
      expect(call.init.signal).toBeDefined();
    }

    expect(await fsp.readdir(SKILLS(userData))).toEqual(['test-skill']);
    expect(await store.list()).toEqual({
      ok: true,
      data: [{ id: 'test-skill', name: 'test-skill', commit: COMMIT, fileCount: 2, installed: true }],
    });
  });

  it('accepts only a catalog id, never a URL or unknown id', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });
    expect(await store.install('https://evil.example/SKILL.md')).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect(await store.install('not-a-skill')).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect(fake.calls).toHaveLength(0);
    await expect(fsp.lstat(SKILLS(userData))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects sha256 mismatch on a later file and removes the staging folder', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const routes = routesFor(entry);
    routes[skillFileUrl(entry, 'scripts/run.sh')] = () => okBody('tampered');
    const fake = fakeFetch(routes);
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      randomName: () => 'stage1',
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'HASH_MISMATCH' });
    expect(fake.calls).toHaveLength(2);
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
    await expect(fsp.lstat(join(SKILLS(userData), 'test-skill'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await store.list())).toMatchObject({ ok: true, data: [{ installed: false }] });
  });

  it('enforces the per-file limit while streaming and cleans up', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      maxFileBytes: 4,
      maxTotalBytes: 1000,
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'LIMIT' });
    expect(fake.calls).toHaveLength(1);
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
  });

  it('rejects early when content-length already exceeds the per-file limit', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const routes = routesFor(entry);
    routes[skillFileUrl(entry, 'SKILL.md')] = () => okBody('hi', { 'content-length': '999999' });
    const fake = fakeFetch(routes);
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      maxFileBytes: 1000,
      maxTotalBytes: 1000,
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'LIMIT' });
    expect(fake.calls).toHaveLength(1);
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
  });

  it('enforces the total size limit across files and cleans up', async () => {
    const userData = await makeUserData();
    const entry = makeEntry({}, { 'SKILL.md': '12345', 'scripts/run.sh': '12345' });
    const fake = fakeFetch(routesFor(entry, { 'SKILL.md': '12345', 'scripts/run.sh': '12345' }));
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      maxFileBytes: 10,
      maxTotalBytes: 8,
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'LIMIT' });
    expect(fake.calls).toHaveLength(2);
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
  });

  it('enforces the file-count limit before any fetch', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      maxFiles: 1,
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'LIMIT' });
    expect(fake.calls).toHaveLength(0);
    await expect(fsp.lstat(SKILLS(userData))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('times out a stalled request, aborts it and removes staging', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const routes: Record<string, Route> = {};
    routes[skillFileUrl(entry, 'SKILL.md')] = (_url, init) =>
      new Promise<SkillFetchResponse>((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    routes[skillFileUrl(entry, 'scripts/run.sh')] = () => okBody('echo hi');
    const fake = fakeFetch(routes);
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      timeoutMs: 25,
      randomName: () => 'timeout1',
    });

    const started = Date.now();
    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.init.signal.aborted).toBe(true);
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
    await expect(fsp.lstat(join(SKILLS(userData), 'test-skill'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('maps a network failure on a later file to NETWORK and removes the staging folder', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const first = routesFor(entry);
    const fake = fakeFetch({
      [skillFileUrl(entry, 'SKILL.md')]: first[skillFileUrl(entry, 'SKILL.md')]!,
      [skillFileUrl(entry, 'scripts/run.sh')]: () => {
        throw new Error('socket reset');
      },
    });
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'NETWORK' });
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
  });

  it('maps an HTTP error status to NETWORK and removes the staging folder', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch({
      [skillFileUrl(entry, 'SKILL.md')]: () => ({ ok: false, status: 404, headers: { get: () => null }, body: null }),
      [skillFileUrl(entry, 'scripts/run.sh')]: () => okBody('echo hi'),
    });
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'NETWORK' });
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
  });

  it('returns BUSY to a second concurrent install and resets afterwards', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const routes = routesFor(entry);
    routes[skillFileUrl(entry, 'SKILL.md')] = async () => {
      await gate;
      return okBody('hello skill');
    };
    const fake = fakeFetch(routes);
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });

    const first = store.install('test-skill');
    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'BUSY' });
    release();
    expect(await first).toEqual({ ok: true, data: { id: 'test-skill', name: 'test-skill' } });
    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'CONFLICT' });
  });

  it('refuses to overwrite an existing skill folder', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const target = join(SKILLS(userData), 'test-skill');
    await fsp.mkdir(target, { recursive: true });
    await fsp.writeFile(join(target, 'keep.txt'), 'keep');
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'CONFLICT' });
    expect(fake.calls).toHaveLength(0);
    expect(await fsp.readFile(join(target, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await fsp.readdir(SKILLS(userData))).toEqual(['test-skill']);
  });

  it('cleans up the staging folder and returns STORAGE when the filesystem fails mid-write', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const failingFs: SkillFs = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      writeFile: async (path, data) => {
        if (path.endsWith('run.sh')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return fsp.writeFile(path, data);
      },
      rename: (from, to) => fsp.rename(from, to),
      rm: (path, options) => fsp.rm(path, options),
      lstat: async (path) => {
        const stat = await fsp.lstat(path);
        return { isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
      },
    };
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      fs: failingFs,
      randomName: () => 'fails1',
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'STORAGE' });
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
    await expect(fsp.lstat(join(SKILLS(userData), 'test-skill'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans up staging and returns CONFLICT when the final rename hits an existing entry', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const conflictFs: SkillFs = {
      mkdir: (path, options) => fsp.mkdir(path, options),
      readdir: (path) => fsp.readdir(path),
      readFile: (path, encoding) => fsp.readFile(path, encoding),
      writeFile: (path, data) => fsp.writeFile(path, data),
      rename: async () => {
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      },
      rm: (path, options) => fsp.rm(path, options),
      lstat: async (path) => {
        const stat = await fsp.lstat(path);
        return { isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
      },
    };
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: [entry],
      fs: conflictFs,
      randomName: () => 'rename1',
    });

    expect(await store.install('test-skill')).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await fsp.readdir(SKILLS(userData))).toEqual([]);
  });

  it('derives raw.githubusercontent.com URLs from the real pinned catalog', async () => {
    const userData = await makeUserData();
    const real = getSkillEntry('data-analysis');
    expect(real).not.toBeNull();
    const fake = fakeFetch({});
    const store = createSkillStore({
      userDataPath: userData,
      fetch: fake.fn,
      catalog: SKILL_CATALOG_ENTRIES,
    });

    expect(await store.install('data-analysis')).toEqual({ ok: false, code: 'NETWORK' });
    expect(fake.calls).toHaveLength(1);
    const firstFile = Object.keys(real!.files).sort()[0]!;
    expect(fake.calls[0]!.url).toBe(skillFileUrl(real!, firstFile));
    expect(fake.calls[0]!.url.startsWith(`https://raw.githubusercontent.com/${real!.repo}/${real!.commit}/`)).toBe(true);
    expect(real!.files[firstFile]).toMatch(/^[0-9a-f]{64}$/);
  });

  it('blocks unsafe catalog entries before any fetch (traversal path, bad repo)', async () => {
    const userData = await makeUserData();
    const fake = fakeFetch({});
    const badPathEntry = makeEntry({ files: { '../escape.md': 'a'.repeat(64) } });
    const storeBadPath = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [badPathEntry] });
    expect(await storeBadPath.install('test-skill')).toEqual({ ok: false, code: 'INVALID_CATALOG' });

    const badRepoEntry = makeEntry({ id: 'bad-repo', repo: 'https://evil.example/x' });
    const storeBadRepo = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [badRepoEntry] });
    expect(await storeBadRepo.install('bad-repo')).toEqual({ ok: false, code: 'INVALID_CATALOG' });

    expect(fake.calls).toHaveLength(0);
    await expect(fsp.lstat(SKILLS(userData))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('skillStore remove()', () => {
  it('removes an installed skill, is idempotent and rejects unknown ids', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });

    expect(await store.remove('test-skill')).toEqual({ ok: true, data: { id: 'test-skill', removed: false } });
    expect(await store.install('test-skill')).toMatchObject({ ok: true });
    expect((await store.list()).ok).toBe(true);

    expect(await store.remove('test-skill')).toEqual({ ok: true, data: { id: 'test-skill', removed: true } });
    await expect(fsp.lstat(join(SKILLS(userData), 'test-skill'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await store.remove('test-skill')).toEqual({ ok: true, data: { id: 'test-skill', removed: false } });
    expect(await store.remove('nope')).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: false }] });
  });

  it('refuses to remove a non-directory entry at the skill path', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    await fsp.mkdir(SKILLS(userData), { recursive: true });
    await fsp.writeFile(join(SKILLS(userData), 'test-skill'), 'not a dir');
    const fake = fakeFetch({});
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });

    expect(await store.remove('test-skill')).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await fsp.readFile(join(SKILLS(userData), 'test-skill'), 'utf8')).toBe('not a dir');
  });

  it('never deletes outside skills/ even with a tampered catalog name', async () => {
    const userData = await makeUserData();
    const victim = join(userData, 'victim');
    await fsp.mkdir(victim, { recursive: true });
    await fsp.writeFile(join(victim, 'keep.txt'), 'keep');
    const evil = makeEntry({ id: 'evil', name: '../victim' });
    const fake = fakeFetch({});
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [evil] });

    expect(await store.remove('evil')).toEqual({ ok: false, code: 'INVALID_CATALOG' });
    expect(await store.install('evil')).toEqual({ ok: false, code: 'INVALID_CATALOG' });
    expect(fake.calls).toHaveLength(0);
    expect(await fsp.readFile(join(victim, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('resolveSkillDir accepts one plain component and refuses anything else', () => {
    const root = join('C:\\fake\\userData', 'skills');
    expect(resolveSkillDir(root, 'docx')).toBe(join(root, 'docx'));
    for (const bad of ['', '.', '..', '../victim', '..\\victim', 'a/b', 'a\\b', '/abs', 'C:\\abs', 'docx.', 'CON', 'nul.txt', 'a b']) {
      expect(resolveSkillDir(root, bad), bad).toBeNull();
    }
  });
});

describe('skillStore installed record validation in list()', () => {
  it('treats corrupt or mismatched installed.json as not installed', async () => {
    const userData = await makeUserData();
    const entry = makeEntry();
    const fake = fakeFetch(routesFor(entry));
    const store = createSkillStore({ userDataPath: userData, fetch: fake.fn, catalog: [entry] });
    expect(await store.install('test-skill')).toMatchObject({ ok: true });

    const recordPath = join(SKILLS(userData), 'test-skill', 'installed.json');
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: true }] });
    const record = await installedRecord(userData, 'test-skill');

    await fsp.writeFile(recordPath, '{not json');
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: false }] });

    await fsp.writeFile(recordPath, JSON.stringify({ ...record, commit: 'b'.repeat(40) }));
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: false }] });

    await fsp.writeFile(recordPath, JSON.stringify({ ...record, hash: 'c'.repeat(64) }));
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: false }] });

    await fsp.writeFile(recordPath, JSON.stringify({ ...record, version: 2 }));
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: false }] });

    await fsp.writeFile(recordPath, JSON.stringify(record));
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: true }] });

    await fsp.rm(join(SKILLS(userData), 'test-skill', 'installed.json'));
    expect(await store.list()).toMatchObject({ ok: true, data: [{ installed: false }] });
  });
});
