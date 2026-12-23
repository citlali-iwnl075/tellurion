// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { createRevisionQueue } from '../../src/main/revisions/queue';
import { createRevisionStore, META_FILE_NAME, REVISIONS_DIR_NAME } from '../../src/main/revisions/store';
import type {
  RevisionFs,
  RevisionMeta,
  RevisionResult,
  RevisionSource,
} from '../../src/shared/revisions/types';
import { makeDocx } from '../knowledge/fixtures';
import { makePptx, makeXlsx } from './fixtures';

const temps: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of temps.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function expectOk<T>(result: RevisionResult<T>): T {
  if (!result.ok) throw new Error(`expected ok but got ${result.code}`);
  return result.data;
}

async function writeProjectFile(root: string, relative: string, data: string | Buffer): Promise<string> {
  const path = join(root, relative);
  await fsp.mkdir(dirname(path), { recursive: true });
  await fsp.writeFile(path, data);
  return path;
}

async function revisionDir(userData: string, root: string, normalizedRelative: string): Promise<string> {
  const real = await fsp.realpath(root);
  return join(userData, REVISIONS_DIR_NAME, sha256(real), sha256(normalizedRelative));
}

async function blobNames(dir: string): Promise<string[]> {
  return (await fsp.readdir(dir)).filter((name) => name !== META_FILE_NAME).sort();
}

function makeClock(start = 1000, step = 10): { now: () => number } {
  let current = start;
  return {
    now: () => {
      current += step;
      return current;
    },
  };
}

/** Wrapper around the real fs that records rename calls (temp file -> final name). */
function makeRenameSpy(): { fs: RevisionFs; renames: Array<{ from: string; to: string }> } {
  const base = fsp as unknown as RevisionFs;
  const renames: Array<{ from: string; to: string }> = [];
  const wrapped = {
    lstat: (path: string) => base.lstat(path),
    realpath: (path: string) => base.realpath(path),
    readdir: (path: string, options: { withFileTypes: true }) => base.readdir(path, options),
    readFile: (path: string, encoding?: BufferEncoding) =>
      encoding === undefined ? base.readFile(path) : base.readFile(path, encoding),
    writeFile: (path: string, data: string | Buffer, options?: { mode?: number; flag?: string }) =>
      base.writeFile(path, data, options),
    mkdir: (path: string, options?: { recursive?: boolean; mode?: number }) => base.mkdir(path, options),
    rename: async (oldPath: string, newPath: string) => {
      renames.push({ from: oldPath, to: newPath });
      return base.rename(oldPath, newPath);
    },
    rm: (path: string, options?: { force?: boolean; recursive?: boolean }) => base.rm(path, options),
  } as unknown as RevisionFs;
  return { fs: wrapped, renames };
}

describe('revision store: snapshot / list / read', () => {
  it('stores content blobs and meta under hashed folders and reads them back', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const clock = makeClock(1000, 10);
    const store = createRevisionStore({ userDataPath: userData, clock });
    const file = await writeProjectFile(root, 'notes.txt', 'hello\nworld\n');

    const first = await store.snapshot(root, 'notes.txt', 'agent', 'first pass');
    const data = expectOk(first);
    expect(data.created).toBe(true);
    expect(data.entry.source).toBe('agent');
    expect(data.entry.note).toBe('first pass');
    expect(data.entry.time).toBe(1010);
    expect(data.entry.size).toBe(Buffer.byteLength('hello\nworld\n'));
    expect(data.entry.sha256).toBe(sha256('hello\nworld\n'));
    expect(data.entry.id.length).toBeGreaterThan(0);

    const dir = await revisionDir(userData, root, 'notes.txt');
    expect(dir).toBe(
      join(userData, REVISIONS_DIR_NAME, sha256(await fsp.realpath(root)), sha256('notes.txt'))
    );
    expect(await fsp.readFile(join(dir, data.entry.sha256))).toEqual(Buffer.from('hello\nworld\n'));
    const meta = JSON.parse(await fsp.readFile(join(dir, META_FILE_NAME), 'utf8'));
    expect(meta).toEqual({ version: 1, entries: [data.entry] });
    expect((await fsp.readdir(dir)).sort()).toEqual([META_FILE_NAME, data.entry.sha256].sort());

    expect(await store.list(root, 'notes.txt')).toEqual({ ok: true, data: [data.entry] });
    const read = expectOk(await store.read(root, 'notes.txt', data.entry.id));
    expect(Buffer.isBuffer(read)).toBe(true);
    expect(read.toString('utf8')).toBe('hello\nworld\n');
    expect(await fsp.readFile(file, 'utf8')).toBe('hello\nworld\n');

    // A fresh store instance on the same userData sees the same log.
    const reopened = createRevisionStore({ userDataPath: userData });
    expect(await reopened.list(root, 'notes.txt')).toEqual({ ok: true, data: [data.entry] });
    expect(expectOk(await reopened.read(root, 'notes.txt', data.entry.id)).toString('utf8')).toBe(
      'hello\nworld\n'
    );
  });

  it('does not add a revision when the content equals the latest entry', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    await writeProjectFile(root, 'a.txt', 'v1\n');

    const first = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    expect(first.created).toBe(true);
    expect('note' in first.entry).toBe(false);

    const again = expectOk(await store.snapshot(root, 'a.txt', 'user', 'ignored note'));
    expect(again.created).toBe(false);
    expect(again.entry).toEqual(first.entry);
    expect('note' in again.entry).toBe(false);
    expect(expectOk(await store.list(root, 'a.txt'))).toEqual([first.entry]);

    const dir = await revisionDir(userData, root, 'a.txt');
    expect((await fsp.readdir(dir)).sort()).toEqual([META_FILE_NAME, first.entry.sha256].sort());

    // Changed content adds an entry; content matching an older (not latest) entry is a new entry,
    // but the blob is stored only once.
    await writeProjectFile(root, 'a.txt', 'v2\n');
    const second = expectOk(await store.snapshot(root, 'a.txt', 'agent', 'second'));
    expect(second.created).toBe(true);
    expect(second.entry.sha256).toBe(sha256('v2\n'));

    await writeProjectFile(root, 'a.txt', 'v1\n');
    const third = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    expect(third.created).toBe(true);
    expect(third.entry.sha256).toBe(first.entry.sha256);
    expect(third.entry.id).not.toBe(first.entry.id);

    const listed = expectOk(await store.list(root, 'a.txt'));
    expect(listed.map((entry) => entry.id)).toEqual([third.entry.id, second.entry.id, first.entry.id]);
    expect(await blobNames(dir)).toEqual([first.entry.sha256, second.entry.sha256].sort());
  });

  it('normalizes relative paths so spelling variants share one log', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    await writeProjectFile(root, 'sub/b.txt', 'x');

    const first = expectOk(await store.snapshot(root, 'sub/b.txt', 'agent'));
    await writeProjectFile(root, 'sub/b.txt', 'y');
    const second = expectOk(await store.snapshot(root, 'sub/./b.txt', 'agent'));
    expect(second.created).toBe(true);

    const listed = expectOk(await store.list(root, 'sub\\b.txt'));
    expect(listed.map((entry) => entry.id)).toEqual([second.entry.id, first.entry.id]);
    expect(expectOk(await store.read(root, 'sub\\b.txt', first.entry.id)).toString('utf8')).toBe('x');

    // A trailing separator on the root resolves to the same real path and store folder.
    expect(expectOk(await store.list(root + sep, 'sub/b.txt')).length).toBe(2);
    const dir = await revisionDir(userData, root, 'sub/b.txt');
    expect((await fsp.readdir(dir)).sort()).toEqual(
      [META_FILE_NAME, first.entry.sha256, second.entry.sha256].sort()
    );
  });
});

describe('revision store: path safety and errors', () => {
  it('rejects absolute paths, parent traversal and drive/stream syntax', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const outside = await makeTemp('rev-out-');
    await writeProjectFile(outside, 'secret.txt', 'secret');
    await writeProjectFile(root, 'a.txt', 'a');
    const store = createRevisionStore({ userDataPath: userData });

    const badPaths = [
      '',
      '.',
      './',
      '../secret.txt',
      '..\\secret.txt',
      'sub/../../secret.txt',
      join(outside, 'secret.txt'),
      '/etc/passwd',
      'C:\\Windows\\win.ini',
      'a:b.txt',
      'bad\u0000name.txt',
    ];
    for (const bad of badPaths) {
      expect(await store.snapshot(root, bad, 'agent')).toEqual({ ok: false, code: 'INVALID_PATH' });
      expect(await store.list(root, bad)).toEqual({ ok: false, code: 'INVALID_PATH' });
      expect(await store.read(root, bad, 'id')).toEqual({ ok: false, code: 'INVALID_PATH' });
      expect(await store.diff(root, bad, 'id', 'id')).toEqual({ ok: false, code: 'INVALID_PATH' });
      expect(await store.restore(root, bad, 'id')).toEqual({ ok: false, code: 'INVALID_PATH' });
    }
    expect(await fsp.readFile(join(outside, 'secret.txt'), 'utf8')).toBe('secret');

    // A path component that is an existing regular file is not a folder.
    expect(await store.snapshot(root, 'a.txt/child.txt', 'agent')).toEqual({ ok: false, code: 'INVALID_PATH' });

    // Invalid roots.
    expect(await store.snapshot(join(root, 'missing-root'), 'a.txt', 'agent')).toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    expect(await store.snapshot(join(root, 'a.txt'), 'a.txt', 'agent')).toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    expect(await store.list('relative-root', 'a.txt')).toEqual({ ok: false, code: 'INVALID_PATH' });
    // Nothing was stored for the rejected root/paths.
    expect(await fsp.readdir(userData)).toEqual([]);
  });

  it('reports NOT_FOUND for missing files and unknown revision ids', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });

    expect(await store.snapshot(root, 'missing.txt', 'agent')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await store.list(root, 'missing.txt')).toEqual({ ok: true, data: [] });
    expect(await fsp.readdir(userData)).toEqual([]);

    await writeProjectFile(root, 'a.txt', 'a');
    const saved = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    expect(await store.read(root, 'a.txt', 'nope')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await store.read(root, 'a.txt', '')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await store.restore(root, 'a.txt', 'nope')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await store.diff(root, 'a.txt', saved.entry.id, 'nope')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await store.diff(root, 'a.txt', 'nope', 'nope')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await fsp.readFile(join(root, 'a.txt'), 'utf8')).toBe('a');
  });

  it('returns TOO_LARGE when the file exceeds maxFileBytes', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData, maxFileBytes: 8 });

    await writeProjectFile(root, 'small.txt', '12345678');
    const small = expectOk(await store.snapshot(root, 'small.txt', 'agent'));
    expect(small.entry.size).toBe(8);

    await writeProjectFile(root, 'big.txt', '123456789');
    expect(await store.snapshot(root, 'big.txt', 'agent')).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(await store.list(root, 'big.txt')).toEqual({ ok: true, data: [] });
    await expect(fsp.stat(await revisionDir(userData, root, 'big.txt'))).rejects.toThrow();

    // Empty files are valid revisions.
    await writeProjectFile(root, 'empty.txt', '');
    const empty = expectOk(await store.snapshot(root, 'empty.txt', 'agent'));
    expect(empty.entry.size).toBe(0);
    const emptyRead = expectOk(await store.read(root, 'empty.txt', empty.entry.id));
    expect(emptyRead.length).toBe(0);
  });

  it('reports INVALID_INPUT for bad arguments and throws on bad constructor options', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    await writeProjectFile(root, 'a.txt', 'a');

    expect(await store.snapshot(root, 'a.txt', 'robot' as unknown as RevisionSource)).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
    });
    expect(await store.snapshot(root, 'a.txt', 'agent', 42 as unknown as string)).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
    });
    expect(await store.list(root, 'a.txt')).toEqual({ ok: true, data: [] });

    expect(() => createRevisionStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createRevisionStore({ userDataPath: userData, maxPerFile: 1 })).toThrow(RangeError);
    expect(() => createRevisionStore({ userDataPath: userData, maxPerFile: 2.5 })).toThrow(RangeError);
    expect(() => createRevisionStore({ userDataPath: userData, maxBytesPerFile: 0 })).toThrow(RangeError);
    expect(() =>
      createRevisionStore({ userDataPath: userData, maxBytesPerFile: Number.NaN })
    ).toThrow(RangeError);
    expect(() => createRevisionStore({ userDataPath: userData, maxFileBytes: -1 })).toThrow(RangeError);
  });

  it('detects tampered or missing blobs and unreadable meta with CORRUPT', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });

    await writeProjectFile(root, 'a.txt', 'original\n');
    const first = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    await writeProjectFile(root, 'a.txt', 'changed\n');
    const second = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    const dir = await revisionDir(userData, root, 'a.txt');

    await fsp.writeFile(join(dir, first.entry.sha256), 'tampered\n');
    expect(await store.read(root, 'a.txt', first.entry.id)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.diff(root, 'a.txt', first.entry.id, second.entry.id)).toEqual({
      ok: false,
      code: 'CORRUPT',
    });
    // The untouched revision still reads fine.
    expect(expectOk(await store.read(root, 'a.txt', second.entry.id)).toString('utf8')).toBe('changed\n');

    // A referenced blob that disappeared is corrupt as well.
    await fsp.rm(join(dir, second.entry.sha256));
    expect(await store.read(root, 'a.txt', second.entry.id)).toEqual({ ok: false, code: 'CORRUPT' });

    // Broken meta JSON or unexpected meta shapes are rejected.
    await fsp.writeFile(join(dir, META_FILE_NAME), '{broken');
    expect(await store.list(root, 'a.txt')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.snapshot(root, 'a.txt', 'agent')).toEqual({ ok: false, code: 'CORRUPT' });
    await fsp.writeFile(join(dir, META_FILE_NAME), JSON.stringify({ version: 2, entries: [] }));
    expect(await store.list(root, 'a.txt')).toEqual({ ok: false, code: 'CORRUPT' });
    await fsp.writeFile(join(dir, META_FILE_NAME), JSON.stringify({ version: 1, entries: [{ id: 'x' }] }));
    expect(await store.list(root, 'a.txt')).toEqual({ ok: false, code: 'CORRUPT' });
  });
});

describe('revision store: retention', () => {
  it('prunes oldest entries over maxPerFile but always keeps the original and newest', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData, maxPerFile: 3 });
    const dir = await revisionDir(userData, root, 'a.txt');

    const saved: RevisionMeta[] = [];
    for (const content of ['v1', 'v2', 'v3', 'v4']) {
      await writeProjectFile(root, 'a.txt', content);
      saved.push(expectOk(await store.snapshot(root, 'a.txt', 'agent')).entry);
    }

    // [v1, v2, v3] -> push v4 -> drop v2 -> [v1, v3, v4]
    let listed = expectOk(await store.list(root, 'a.txt'));
    expect(listed.map((entry) => entry.sha256)).toEqual([sha256('v4'), sha256('v3'), sha256('v1')]);
    expect(listed[2].id).toBe(saved[0].id);
    expect(await blobNames(dir)).toEqual([sha256('v1'), sha256('v3'), sha256('v4')].sort());
    await expect(fsp.stat(join(dir, sha256('v2')))).rejects.toThrow();
    expect(await store.read(root, 'a.txt', saved[1].id)).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(expectOk(await store.read(root, 'a.txt', saved[0].id)).toString('utf8')).toBe('v1');

    // Keep going: the first entry survives and only the two newest followers stay.
    await writeProjectFile(root, 'a.txt', 'v5');
    expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    // Stray leftovers that no meta references are cleaned up as orphans.
    await fsp.writeFile(join(dir, 'stale-leftover.tmp'), 'junk');
    await writeProjectFile(root, 'a.txt', 'v6');
    expectOk(await store.snapshot(root, 'a.txt', 'agent'));

    listed = expectOk(await store.list(root, 'a.txt'));
    expect(listed.map((entry) => entry.sha256)).toEqual([sha256('v6'), sha256('v5'), sha256('v1')]);
    expect(listed[2].id).toBe(saved[0].id);
    expect(await blobNames(dir)).toEqual([sha256('v1'), sha256('v5'), sha256('v6')].sort());
    expect(await fsp.readdir(dir)).not.toContain('stale-leftover.tmp');

    const meta = JSON.parse(await fsp.readFile(join(dir, META_FILE_NAME), 'utf8'));
    expect(meta.entries.map((entry: RevisionMeta) => entry.sha256)).toEqual([
      sha256('v1'),
      sha256('v5'),
      sha256('v6'),
    ]);
  });

  it('prunes over maxBytesPerFile from the oldest removable entry and never drops first or newest', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData, maxBytesPerFile: 25 });
    const dir = await revisionDir(userData, root, 'a.txt');

    const contents = ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc'];
    const saved: RevisionMeta[] = [];
    for (const content of contents) {
      await writeProjectFile(root, 'a.txt', content);
      saved.push(expectOk(await store.snapshot(root, 'a.txt', 'agent')).entry);
    }
    // 10 + 20 + 30 bytes: the middle one is dropped, original + newest stay.
    let listed = expectOk(await store.list(root, 'a.txt'));
    expect(listed.map((entry) => entry.sha256)).toEqual([sha256(contents[2]), sha256(contents[0])]);
    expect(await blobNames(dir)).toEqual([sha256(contents[0]), sha256(contents[2])].sort());
    expect(listed[1].id).toBe(saved[0].id);

    // A budget smaller than the original itself still keeps original and newest.
    const tinyRoot = await makeTemp('rev-root-');
    const tinyData = await makeTemp('rev-data-');
    const tiny = createRevisionStore({ userDataPath: tinyData, maxBytesPerFile: 5 });
    await writeProjectFile(tinyRoot, 'b.txt', 'dddddddddd');
    const first = expectOk(await tiny.snapshot(tinyRoot, 'b.txt', 'agent'));
    await writeProjectFile(tinyRoot, 'b.txt', 'eeeeeeeeee');
    const second = expectOk(await tiny.snapshot(tinyRoot, 'b.txt', 'agent'));
    listed = expectOk(await tiny.list(tinyRoot, 'b.txt'));
    expect(listed.map((entry) => entry.id)).toEqual([second.entry.id, first.entry.id]);
  });
});

describe('revision store: restore', () => {
  it('snapshots the current state first, restores atomically and records the restored content', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    const file = await writeProjectFile(root, 'doc.txt', 'v1\n');
    const v1 = expectOk(await store.snapshot(root, 'doc.txt', 'agent', 'original'));

    await writeProjectFile(root, 'doc.txt', 'v2\n');
    const v2 = expectOk(await store.snapshot(root, 'doc.txt', 'agent'));

    // A change that was never snapshotted must be captured as source 'user' before restoring.
    await writeProjectFile(root, 'doc.txt', 'dirty\n');
    const restored = expectOk(await store.restore(root, 'doc.txt', v1.entry.id));
    expect(restored.before.source).toBe('user');
    expect(restored.before.sha256).toBe(sha256('dirty\n'));
    expect(restored.before.note).toBeUndefined();
    expect(restored.restored.source).toBe('restore');
    expect(restored.restored.sha256).toBe(sha256('v1\n'));
    expect(await fsp.readFile(file, 'utf8')).toBe('v1\n');

    const listed = expectOk(await store.list(root, 'doc.txt'));
    expect(listed.map((entry) => entry.id)).toEqual([
      restored.restored.id,
      restored.before.id,
      v2.entry.id,
      v1.entry.id,
    ]);
    expect(expectOk(await store.read(root, 'doc.txt', restored.before.id)).toString('utf8')).toBe('dirty\n');
    expect(expectOk(await store.read(root, 'doc.txt', v1.entry.id)).toString('utf8')).toBe('v1\n');

    // No temp files are left behind in the project folder or the store folder.
    expect(await fsp.readdir(root)).toEqual(['doc.txt']);
    const dir = await revisionDir(userData, root, 'doc.txt');
    expect(
      (await fsp.readdir(dir)).every((name) => name === META_FILE_NAME || /^[0-9a-f]{64}$/.test(name))
    ).toBe(true);

    // Restoring while the current content already matches the latest entry reuses that entry
    // as 'before' instead of adding a duplicate.
    await writeProjectFile(root, 'doc.txt', 'v1\n');
    const toV2 = expectOk(await store.restore(root, 'doc.txt', v2.entry.id));
    expect(toV2.before.id).toBe(restored.restored.id);
    expect(toV2.restored.source).toBe('restore');
    expect(toV2.restored.sha256).toBe(sha256('v2\n'));
    expect(await fsp.readFile(file, 'utf8')).toBe('v2\n');
    const listedAfter = expectOk(await store.list(root, 'doc.txt'));
    expect(listedAfter.length).toBe(5);
    expect(listedAfter[0].id).toBe(toV2.restored.id);
    expect(listedAfter[1].id).toBe(restored.restored.id);

    // Restoring to the content that is already current is a no-op on the log.
    const noop = expectOk(await store.restore(root, 'doc.txt', toV2.restored.id));
    expect(noop.before.id).toBe(toV2.restored.id);
    expect(noop.restored.id).toBe(toV2.restored.id);
    expect(expectOk(await store.list(root, 'doc.txt')).length).toBe(5);
    expect(await fsp.readFile(file, 'utf8')).toBe('v2\n');
  });

  it('rejects symlinked targets / parents and paths that escaped the root on restore', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const outside = await makeTemp('rev-out-');
    const store = createRevisionStore({ userDataPath: userData });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    await writeProjectFile(outside, 'victim.txt', 'outside\n');
    await fsp.symlink(outside, join(root, 'linked'), linkType);

    // Reading, snapshotting and restoring through a symlinked folder are all rejected.
    expect(await store.snapshot(root, 'linked/victim.txt', 'agent')).toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    expect(await store.list(root, 'linked/victim.txt')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.read(root, 'linked/victim.txt', 'id')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.diff(root, 'linked/victim.txt', 'a', 'b')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await store.restore(root, 'linked/victim.txt', 'id')).toEqual({ ok: false, code: 'INVALID_PATH' });
    expect(await fsp.readFile(join(outside, 'victim.txt'), 'utf8')).toBe('outside\n');

    // A folder that was safe at snapshot time but is later swapped for a link outside the root.
    await writeProjectFile(root, 'sub/a.txt', 'safe\n');
    const saved = expectOk(await store.snapshot(root, 'sub/a.txt', 'agent'));
    await fsp.rm(join(root, 'sub'), { recursive: true, force: true });
    await fsp.symlink(outside, join(root, 'sub'), linkType);
    await writeProjectFile(outside, 'a.txt', 'outside\n');

    expect(await store.restore(root, 'sub/a.txt', saved.entry.id)).toEqual({
      ok: false,
      code: 'INVALID_PATH',
    });
    expect(await fsp.readFile(join(outside, 'a.txt'), 'utf8')).toBe('outside\n');
    expect(await store.list(root, 'sub/a.txt')).toEqual({ ok: false, code: 'INVALID_PATH' });

    // A file symlink as the target itself, when the OS allows creating one.
    let fileLink = true;
    try {
      await fsp.symlink(join(outside, 'victim.txt'), join(root, 'direct.txt'), 'file');
    } catch {
      fileLink = false;
    }
    if (fileLink) {
      expect(await store.snapshot(root, 'direct.txt', 'agent')).toEqual({
        ok: false,
        code: 'INVALID_PATH',
      });
      expect(await store.restore(root, 'direct.txt', 'id')).toEqual({ ok: false, code: 'INVALID_PATH' });
      expect(await fsp.readFile(join(outside, 'victim.txt'), 'utf8')).toBe('outside\n');
    }
  });

  it('does not touch the target file when the requested revision is missing or corrupt', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    await writeProjectFile(root, 'a.txt', 'v1\n');
    const saved = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    await writeProjectFile(root, 'a.txt', 'current\n');

    expect(await store.restore(root, 'a.txt', 'nope')).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(await fsp.readFile(join(root, 'a.txt'), 'utf8')).toBe('current\n');
    expect(expectOk(await store.list(root, 'a.txt')).length).toBe(1);

    const dir = await revisionDir(userData, root, 'a.txt');
    await fsp.writeFile(join(dir, saved.entry.sha256), 'tampered\n');
    expect(await store.restore(root, 'a.txt', saved.entry.id)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await fsp.readFile(join(root, 'a.txt'), 'utf8')).toBe('current\n');
    expect(expectOk(await store.list(root, 'a.txt')).length).toBe(1);
  });
});

describe('revision store: atomic writes', () => {
  it('writes blobs and meta through temp files + rename, including the restore overwrite', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const spy = makeRenameSpy();
    const store = createRevisionStore({ userDataPath: userData, fs: spy.fs });
    const file = await writeProjectFile(root, 'a.txt', 'first\n');

    const saved = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    const dir = await revisionDir(userData, root, 'a.txt');
    const blobPath = join(dir, saved.entry.sha256);
    const metaPath = join(dir, META_FILE_NAME);

    const blobRename = spy.renames.find((entry) => entry.to === blobPath);
    expect(blobRename).toBeDefined();
    expect(blobRename!.from).not.toBe(blobPath);
    expect(dirname(blobRename!.from)).toBe(dir);
    expect(basename(blobRename!.from)).toMatch(/\.tmp-/);

    const metaRename = spy.renames.find((entry) => entry.to === metaPath);
    expect(metaRename).toBeDefined();
    expect(metaRename!.from).not.toBe(metaPath);
    expect(dirname(metaRename!.from)).toBe(dir);
    expect(basename(metaRename!.from)).toMatch(/\.tmp-/);

    expect((await fsp.readdir(dir)).sort()).toEqual([META_FILE_NAME, saved.entry.sha256].sort());

    // Restore writes the project file through a temp file in the same folder.
    spy.renames.length = 0;
    expectOk(await store.restore(root, 'a.txt', saved.entry.id));
    expect(spy.renames).toHaveLength(1);
    expect(spy.renames[0].to).toBe(file);
    expect(spy.renames[0].from).not.toBe(file);
    expect(dirname(spy.renames[0].from)).toBe(root);
    expect(basename(spy.renames[0].from)).toMatch(/\.tmp-/);
    expect(await fsp.readdir(root)).toEqual(['a.txt']);
    expect(await fsp.readFile(file, 'utf8')).toBe('first\n');
  });
});

describe('revision store: diff', () => {
  it('diffs two docx revisions line by line', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    const file = await writeProjectFile(root, 'plan.docx', makeDocx(['第一段', '第二段']));
    const a = expectOk(await store.snapshot(root, 'plan.docx', 'agent'));
    await writeProjectFile(root, 'plan.docx', makeDocx(['第一段', '第二段 改', '第三段']));
    const b = expectOk(await store.snapshot(root, 'plan.docx', 'agent'));

    expect(expectOk(await store.diff(root, 'plan.docx', a.entry.id, b.entry.id))).toEqual([
      { type: 'same', text: '第一段', section: { line: 1 } },
      { type: 'del', text: '第二段', section: { line: 1 } },
      { type: 'add', text: '第二段 改', section: { line: 1 } },
      { type: 'add', text: '第三段', section: { line: 1 } },
    ]);
    expect(expectOk(await store.diff(root, 'plan.docx', a.entry.id, a.entry.id))).toEqual([
      { type: 'same', text: '第一段', section: { line: 1 } },
      { type: 'same', text: '第二段', section: { line: 1 } },
    ]);
    expect(await fsp.readFile(file)).toEqual(makeDocx(['第一段', '第二段 改', '第三段']));
  });

  it('diffs xlsx revisions worksheet by worksheet', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    const file = join(root, 'book.xlsx');
    const v1 = makeXlsx([
      { name: '预算', rows: [['预算', '128'], ['备注', 'x']] },
      { name: 'Summary', rows: [['42']] },
    ]);
    const v2 = makeXlsx([
      { name: '预算', rows: [['预算', '256'], ['备注', 'x']] },
      { name: 'Summary', rows: [['42'], ['新增', '1']] },
    ]);
    const v3 = makeXlsx([
      { name: '预算', rows: [['预算', '256'], ['备注', 'x']] },
      { name: 'Summary', rows: [['42'], ['新增', '1']] },
      { name: 'New', rows: [['n']] },
    ]);
    await fsp.writeFile(file, v1);
    const a = expectOk(await store.snapshot(root, 'book.xlsx', 'agent'));
    await fsp.writeFile(file, v2);
    const b = expectOk(await store.snapshot(root, 'book.xlsx', 'agent'));
    await fsp.writeFile(file, v3);
    const c = expectOk(await store.snapshot(root, 'book.xlsx', 'agent'));

    // Sheet 1 changed, sheet 2 grew: the unchanged '42' row of sheet 2 stays 'same',
    // proving the two worksheets are compared as separate groups.
    expect(expectOk(await store.diff(root, 'book.xlsx', a.entry.id, b.entry.id))).toEqual([
      { type: 'del', text: '预算,128', section: { sheet: '预算' } },
      { type: 'add', text: '预算,256', section: { sheet: '预算' } },
      { type: 'same', text: '备注,x', section: { sheet: '预算' } },
      { type: 'same', text: '42', section: { sheet: 'Summary' } },
      { type: 'add', text: '新增,1', section: { sheet: 'Summary' } },
    ]);

    // A worksheet only in the newer workbook is a pure addition; the reverse is a deletion.
    expect(expectOk(await store.diff(root, 'book.xlsx', b.entry.id, c.entry.id))).toEqual([
      { type: 'same', text: '预算,256', section: { sheet: '预算' } },
      { type: 'same', text: '备注,x', section: { sheet: '预算' } },
      { type: 'same', text: '42', section: { sheet: 'Summary' } },
      { type: 'same', text: '新增,1', section: { sheet: 'Summary' } },
      { type: 'add', text: 'n', section: { sheet: 'New' } },
    ]);
    expect(expectOk(await store.diff(root, 'book.xlsx', c.entry.id, b.entry.id))).toEqual([
      { type: 'same', text: '预算,256', section: { sheet: '预算' } },
      { type: 'same', text: '备注,x', section: { sheet: '预算' } },
      { type: 'same', text: '42', section: { sheet: 'Summary' } },
      { type: 'same', text: '新增,1', section: { sheet: 'Summary' } },
      { type: 'del', text: 'n', section: { sheet: 'New' } },
    ]);
  });

  it('diffs pptx revisions slide by slide', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    const file = join(root, 'deck.pptx');
    await fsp.writeFile(file, makePptx([['开场'], ['议程', '旧']]));
    const a = expectOk(await store.snapshot(root, 'deck.pptx', 'agent'));
    await fsp.writeFile(file, makePptx([['开场 改'], ['议程', '新']]));
    const b = expectOk(await store.snapshot(root, 'deck.pptx', 'agent'));

    expect(expectOk(await store.diff(root, 'deck.pptx', a.entry.id, b.entry.id))).toEqual([
      { type: 'del', text: '开场', section: { slide: 1 } },
      { type: 'add', text: '开场 改', section: { slide: 1 } },
      { type: 'same', text: '议程', section: { slide: 2 } },
      { type: 'del', text: '旧', section: { slide: 2 } },
      { type: 'add', text: '新', section: { slide: 2 } },
    ]);
  });

  it('diffs plain text files directly', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    const file = join(root, 'notes.md');
    await fsp.writeFile(file, '# 标题\n第一行\n第二行\n');
    const a = expectOk(await store.snapshot(root, 'notes.md', 'agent'));
    await fsp.writeFile(file, '# 标题\n第一行改\n第二行\n第三行\n');
    const b = expectOk(await store.snapshot(root, 'notes.md', 'agent'));

    const textDiff = expectOk(await store.diff(root, 'notes.md', a.entry.id, b.entry.id));
    expect(textDiff).toEqual([
      { type: 'same', text: '# 标题' },
      { type: 'del', text: '第一行' },
      { type: 'add', text: '第一行改' },
      { type: 'same', text: '第二行' },
      { type: 'add', text: '第三行' },
    ]);
    // Plain text files are compared directly: their lines carry no section.
    expect(textDiff.every((line) => !('section' in line))).toBe(true);
    expect(expectOk(await store.diff(root, 'notes.md', b.entry.id, b.entry.id))).toEqual([
      { type: 'same', text: '# 标题' },
      { type: 'same', text: '第一行改' },
      { type: 'same', text: '第二行' },
      { type: 'same', text: '第三行' },
    ]);
  });

  it('returns UNSUPPORTED for other file types and CORRUPT for unreadable Office content', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });

    const bin = join(root, 'data.bin');
    await fsp.writeFile(bin, Buffer.from([0, 1, 2, 3]));
    const b1 = expectOk(await store.snapshot(root, 'data.bin', 'agent'));
    await fsp.writeFile(bin, Buffer.from([4, 5, 6, 7]));
    const b2 = expectOk(await store.snapshot(root, 'data.bin', 'agent'));
    expect(await store.diff(root, 'data.bin', b1.entry.id, b2.entry.id)).toEqual({
      ok: false,
      code: 'UNSUPPORTED',
    });

    const pdf = join(root, 'paper.pdf');
    await fsp.writeFile(pdf, '%PDF-1.4');
    const p1 = expectOk(await store.snapshot(root, 'paper.pdf', 'agent'));
    await fsp.writeFile(pdf, '%PDF-1.7');
    const p2 = expectOk(await store.snapshot(root, 'paper.pdf', 'agent'));
    expect(await store.diff(root, 'paper.pdf', p1.entry.id, p2.entry.id)).toEqual({
      ok: false,
      code: 'UNSUPPORTED',
    });

    const broken = join(root, 'broken.docx');
    await fsp.writeFile(broken, 'not a zip at all');
    const d1 = expectOk(await store.snapshot(root, 'broken.docx', 'agent'));
    await fsp.writeFile(broken, 'still not a zip');
    const d2 = expectOk(await store.snapshot(root, 'broken.docx', 'agent'));
    expect(await store.diff(root, 'broken.docx', d1.entry.id, d2.entry.id)).toEqual({
      ok: false,
      code: 'CORRUPT',
    });
  });

  it('handles large diffs quickly: returns the diff or TOO_LARGE within a second', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });

    // 10k + 10k lines, all different: total is at the 20k line limit but the LCS table is capped.
    const file = join(root, 'big.txt');
    const linesA = Array.from({ length: 10_000 }, (_, i) => `old-${i}-${'x'.repeat(40)}`);
    const linesB = Array.from({ length: 10_000 }, (_, i) => `new-${i}-${'y'.repeat(40)}`);
    await fsp.writeFile(file, `${linesA.join('\n')}\n`);
    const a = expectOk(await store.snapshot(root, 'big.txt', 'agent'));
    await fsp.writeFile(file, `${linesB.join('\n')}\n`);
    const b = expectOk(await store.snapshot(root, 'big.txt', 'agent'));
    let start = performance.now();
    const allDifferent = await store.diff(root, 'big.txt', a.entry.id, b.entry.id);
    let elapsed = performance.now() - start;
    expect(allDifferent).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(elapsed).toBeLessThan(1000);

    // 20k lines total with a single changed line still produces a real diff quickly.
    const file2 = join(root, 'big2.txt');
    const sameA = Array.from({ length: 10_000 }, (_, i) => `line-${i}`);
    const sameB = sameA.slice();
    sameB[5000] = 'line-5000 changed';
    await fsp.writeFile(file2, `${sameA.join('\n')}\n`);
    const c = expectOk(await store.snapshot(root, 'big2.txt', 'agent'));
    await fsp.writeFile(file2, `${sameB.join('\n')}\n`);
    const d = expectOk(await store.snapshot(root, 'big2.txt', 'agent'));
    start = performance.now();
    const singleChange = await store.diff(root, 'big2.txt', c.entry.id, d.entry.id);
    elapsed = performance.now() - start;
    expect(singleChange.ok).toBe(true);
    expect(elapsed).toBeLessThan(1000);
    if (singleChange.ok) {
      expect(singleChange.data).toHaveLength(10_001);
      expect(singleChange.data[5000]).toEqual({ type: 'del', text: 'line-5000' });
      expect(singleChange.data[5001]).toEqual({ type: 'add', text: 'line-5000 changed' });
      const counts = { same: 0, add: 0, del: 0 };
      for (const line of singleChange.data) counts[line.type]++;
      expect(counts).toEqual({ same: 9999, add: 1, del: 1 });
    }

    // More than 20k lines in total is refused up front.
    const file3 = join(root, 'big3.txt');
    const huge = Array.from({ length: 10_001 }, (_, i) => `h-${i}`);
    await fsp.writeFile(file3, `${huge.join('\n')}\n`);
    const e = expectOk(await store.snapshot(root, 'big3.txt', 'agent'));
    await fsp.writeFile(file3, `${huge.map((line) => `${line}!`).join('\n')}\n`);
    const f = expectOk(await store.snapshot(root, 'big3.txt', 'agent'));
    start = performance.now();
    const tooMany = await store.diff(root, 'big3.txt', e.entry.id, f.entry.id);
    elapsed = performance.now() - start;
    expect(tooMany).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(elapsed).toBeLessThan(1000);
  });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface SlowFsOptions {
  /** When set, Buffer reads of this exact path return `contents` in order (one per read). */
  target?: string;
  contents?: readonly string[];
  /** Rotating event-loop turns each fs call stalls for, to force interleaving. */
  schedule?: readonly number[];
  /** Buffer reads of `gate.path` call `gate.onRead()` and then wait for `gate.until`. */
  gate?: { path: string; onRead: () => void; until: Promise<void> };
}

/** Real fs wrapper with artificial per-call delay, scripted target reads and an optional gate. */
function makeSlowFs(options: SlowFsOptions = {}): { fs: RevisionFs; targetReads: () => number } {
  const base = fsp as unknown as RevisionFs;
  // Each schedule entry is a number of event-loop turns (setImmediate yields) an fs call
  // stalls for. Yields let other in-flight operations interleave while staying cheap on
  // Windows, where every real setTimeout(1) costs ~15 ms of timer granularity.
  const schedule = options.schedule ?? [1, 4, 2, 5, 1];
  let tick = 0;
  let reads = 0;
  const wait = (): Promise<void> => {
    let turns = schedule[tick % schedule.length];
    tick++;
    if (turns <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const step = (): void => {
        turns--;
        if (turns <= 0) resolve();
        else setImmediate(step);
      };
      setImmediate(step);
    });
  };
  const wrapped = {
    lstat: async (path: string) => {
      await wait();
      return base.lstat(path);
    },
    realpath: async (path: string) => {
      await wait();
      return base.realpath(path);
    },
    readdir: async (path: string, readdirOptions: { withFileTypes: true }) => {
      await wait();
      return base.readdir(path, readdirOptions);
    },
    readFile: (async (path: string, encoding?: BufferEncoding) => {
      if (options.gate && path === options.gate.path && encoding === undefined) {
        options.gate.onRead();
        await options.gate.until;
      }
      await wait();
      if (
        options.target !== undefined &&
        options.contents !== undefined &&
        path === options.target &&
        encoding === undefined
      ) {
        const content = options.contents[Math.min(reads, options.contents.length - 1)];
        reads++;
        return Buffer.from(content, 'utf8');
      }
      return encoding === undefined ? base.readFile(path) : base.readFile(path, encoding);
    }) as RevisionFs['readFile'],
    writeFile: async (path: string, data: string | Buffer, writeOptions?: { mode?: number; flag?: string }) => {
      await wait();
      return base.writeFile(path, data, writeOptions);
    },
    mkdir: async (path: string, mkdirOptions?: { recursive?: boolean; mode?: number }) => {
      await wait();
      return base.mkdir(path, mkdirOptions);
    },
    rename: async (oldPath: string, newPath: string) => {
      await wait();
      return base.rename(oldPath, newPath);
    },
    rm: async (path: string, rmOptions?: { force?: boolean; recursive?: boolean }) => {
      await wait();
      return base.rm(path, rmOptions);
    },
  } as unknown as RevisionFs;
  return { fs: wrapped, targetReads: () => reads };
}

describe('revision store: per-file queue', () => {
  it('serialises 20 concurrent snapshots of the same file without losing entries or blobs', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    await writeProjectFile(root, 'a.txt', 'seed\n');
    const target = join(await fsp.realpath(root), 'a.txt');
    const contents = Array.from({ length: 20 }, (_, i) => `content-${String(i).padStart(2, '0')}\n`);
    // Every Buffer read of the project file returns a different content, as if an
    // external writer kept editing it; the delayed fs interleaves calls if unserialised.
    const slow = makeSlowFs({ target, contents });
    const queue = createRevisionQueue();
    let tick = 0;
    const store = createRevisionStore({
      userDataPath: userData,
      fs: slow.fs,
      clock: { now: () => ++tick },
      queue,
    });

    const results = await Promise.all(contents.map((_, i) => store.snapshot(root, 'a.txt', 'agent', `snap-${i}`)));
    await sleep(5); // let the queue's cleanup microtasks run

    expect(queue.size()).toBe(0);
    expect(slow.targetReads()).toBe(20);
    const data = results.map((result) => expectOk(result));
    expect(data.every((item) => item.created)).toBe(true);
    expect(new Set(data.map((item) => item.entry.sha256))).toEqual(new Set(contents.map((content) => sha256(content))));

    // Exactly 20 entries in meta (oldest -> newest), no lost update, times strictly in queue order.
    const dir = await revisionDir(userData, root, 'a.txt');
    const meta = JSON.parse(await fsp.readFile(join(dir, META_FILE_NAME), 'utf8'));
    expect(meta.version).toBe(1);
    expect(meta.entries).toHaveLength(20);
    expect(new Set(meta.entries.map((entry: RevisionMeta) => entry.id)).size).toBe(20);
    expect(meta.entries.map((entry: RevisionMeta) => entry.time)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1)
    );

    // Every revision reads back its exact content: nothing was deleted as an orphan
    // or left half-written while another snapshot was in flight.
    const listed = expectOk(await store.list(root, 'a.txt'));
    expect(listed).toHaveLength(20);
    for (const content of contents) {
      const entry = listed.find((item) => item.sha256 === sha256(content));
      expect(entry).toBeDefined();
      const read = await store.read(root, 'a.txt', entry!.id);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(Buffer.isBuffer(read.data)).toBe(true);
        expect(read.data.toString('utf8')).toBe(content);
      }
    }

    // No temp files left behind and the blob folder matches the meta references exactly.
    const expectedBlobs = listed.map((entry) => entry.sha256).sort();
    expect(await blobNames(dir)).toEqual(expectedBlobs);
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  }, 20_000);

  it('applies the retention policy correctly under concurrent snapshots', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    await writeProjectFile(root, 'a.txt', 'seed\n');
    const target = join(await fsp.realpath(root), 'a.txt');
    const contents = Array.from({ length: 20 }, (_, i) => `burst-${i}\n`);
    const slow = makeSlowFs({ target, contents });
    const queue = createRevisionQueue();
    let tick = 0;
    const store = createRevisionStore({
      userDataPath: userData,
      fs: slow.fs,
      clock: { now: () => ++tick },
      queue,
      maxPerFile: 5,
    });

    const results = await Promise.all(contents.map(() => store.snapshot(root, 'a.txt', 'agent')));
    await sleep(5);
    expect(queue.size()).toBe(0);
    const saved = results.map((result) => expectOk(result).entry);
    expect(new Set(saved.map((entry) => entry.sha256)).size).toBe(20);

    // Retention keeps the original (first) entry plus the four newest ones, newest first.
    const listed = expectOk(await store.list(root, 'a.txt'));
    const byTime = saved.slice().sort((a, b) => a.time - b.time);
    expect(listed.map((entry) => entry.id)).toEqual([
      byTime[19].id,
      byTime[18].id,
      byTime[17].id,
      byTime[16].id,
      byTime[0].id,
    ]);

    const dir = await revisionDir(userData, root, 'a.txt');
    expect(await blobNames(dir)).toEqual(listed.map((entry) => entry.sha256).sort());
    for (const entry of listed) {
      expect(expectOk(await store.read(root, 'a.txt', entry.id)).toString('utf8')).toBe(
        contents.find((content) => sha256(content) === entry.sha256)
      );
    }
    // The 15 pruned revisions are gone from meta as well as from the blob folder.
    for (const entry of byTime.slice(1, 16)) {
      expect(await store.read(root, 'a.txt', entry.id)).toEqual({ ok: false, code: 'NOT_FOUND' });
    }
    expect((await fsp.readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  }, 20_000);

  it('keeps restore and a simultaneous snapshot consistent (restore is one queued unit)', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const store = createRevisionStore({ userDataPath: userData });
    const file = await writeProjectFile(root, 'a.txt', 'v1\n');
    const v1 = expectOk(await store.snapshot(root, 'a.txt', 'agent'));
    await writeProjectFile(root, 'a.txt', 'current\n');

    // The delayed fs would let restore's three steps interleave with the snapshot if unqueued.
    const slow = makeSlowFs({ schedule: [1, 5, 2, 3, 1] });
    const queue = createRevisionQueue();
    const slowStore = createRevisionStore({ userDataPath: userData, fs: slow.fs, queue });

    const [restoreResult, snapshotResult] = await Promise.all([
      slowStore.restore(root, 'a.txt', v1.entry.id),
      slowStore.snapshot(root, 'a.txt', 'agent'),
    ]);
    await sleep(5);
    expect(queue.size()).toBe(0);
    const restored = expectOk(restoreResult);
    expect(expectOk(snapshotResult).entry.id.length).toBeGreaterThan(0);

    expect(restored.before.sha256).toBe(sha256('current\n'));
    expect(restored.restored.sha256).toBe(sha256('v1\n'));
    expect(await fsp.readFile(file, 'utf8')).toBe('v1\n');

    // Whether the snapshot ran before or after the restore, the log reads:
    // [restored v1 ('restore'), the 'current' snapshot, the original v1].
    // Nothing slipped in between restore's before-snapshot, overwrite and after-snapshot.
    const listed = expectOk(await slowStore.list(root, 'a.txt'));
    expect(listed).toHaveLength(3);
    expect(listed[0].id).toBe(restored.restored.id);
    expect(listed[1].id).toBe(restored.before.id);
    expect(listed[2].id).toBe(v1.entry.id);
    expect(listed[1].sha256).toBe(sha256('current\n'));
    for (let i = 1; i < listed.length; i++) {
      expect(listed[i].sha256).not.toBe(listed[i - 1].sha256);
    }
    for (const entry of listed) {
      expect((await slowStore.read(root, 'a.txt', entry.id)).ok).toBe(true);
    }
    // The newest log entry always matches the file left on disk.
    expect(listed[0].sha256).toBe(sha256(await fsp.readFile(file)));
  }, 20_000);

  it('lets operations on different files run in parallel (one file never waits for another)', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    await writeProjectFile(root, 'a.txt', 'aaa\n');
    await writeProjectFile(root, 'b.txt', 'bbb\n');
    const fileA = join(await fsp.realpath(root), 'a.txt');

    let releaseA!: () => void;
    const gateUntil = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markStarted!: () => void;
    const aReadStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const slow = makeSlowFs({
      schedule: [0],
      gate: { path: fileA, onRead: () => markStarted(), until: gateUntil },
    });
    const queue = createRevisionQueue();
    const store = createRevisionStore({ userDataPath: userData, fs: slow.fs, queue });

    const aPromise = store.snapshot(root, 'a.txt', 'agent');
    await aReadStarted; // A is now blocked inside its queued task, holding A's queue slot

    const bPromise = store.snapshot(root, 'b.txt', 'agent');
    const bResult = await Promise.race([bPromise, sleep(2000).then(() => 'timeout' as const)]);
    if (bResult === 'timeout') throw new Error('b.txt snapshot waited for a.txt');
    expect(expectOk(bResult).created).toBe(true);

    let aFinished = false;
    void aPromise.then(() => {
      aFinished = true;
    });
    await sleep(20);
    expect(aFinished).toBe(false);
    // B's key was cleaned up after it finished; only A's key is still queued.
    expect(queue.size()).toBe(1);
    expect(expectOk(await store.list(root, 'b.txt'))).toHaveLength(1);

    releaseA();
    const aData = expectOk(await aPromise);
    expect(aData.created).toBe(true);
    await sleep(5);
    expect(queue.size()).toBe(0);
    expect(expectOk(await store.list(root, 'a.txt'))).toHaveLength(1);
    expect(expectOk(await store.list(root, 'b.txt'))).toHaveLength(1);
  }, 20_000);
});
