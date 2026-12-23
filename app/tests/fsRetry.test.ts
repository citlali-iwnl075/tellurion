// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_RENAME_ATTEMPTS,
  RENAME_RETRY_BASE_DELAY_MS,
  RENAME_RETRY_CODES,
  isRetryableRenameError,
  renameWithRetry,
  type RenameFs,
} from '../src/main/fsRetry';
import { createKnowledgeIndex } from '../src/main/knowledge/index';
import { createRevisionStore } from '../src/main/revisions/store';
import type { KnowledgeFs } from '../src/shared/knowledge/types';
import type { RevisionFs } from '../src/shared/revisions/types';

const created: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await fsp
      .rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      .catch((): undefined => undefined);
  }
});

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: simulated rename failure`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function sha256(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Recursively list file paths (relative, forward slashes) under `dir`. */
async function allFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    const entries = await fsp.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(current, entry.name), relative);
      else out.push(relative);
    }
  }
  await walk(dir, '');
  return out.sort();
}

/** Real fs with a hook in front of rename; records every rename call. */
function wrapRename(rename: (from: string, to: string, call: number) => Promise<void>): {
  fs: RevisionFs;
  renames: Array<[string, string]>;
} {
  const real = fsp as unknown as RevisionFs;
  const renames: Array<[string, string]> = [];
  const fs: RevisionFs = {
    lstat: (path) => real.lstat(path),
    realpath: (path) => real.realpath(path),
    readdir: (path, options) => real.readdir(path, options),
    readFile: ((path: string, encoding?: BufferEncoding) =>
      encoding ? real.readFile(path, encoding) : real.readFile(path)) as RevisionFs['readFile'],
    writeFile: (path, data, options) => real.writeFile(path, data, options),
    mkdir: (path, options) => real.mkdir(path, options),
    rename: async (from, to) => {
      renames.push([from, to]);
      await rename(from, to, renames.length);
    },
    rm: (path, options) => real.rm(path, options),
  };
  return { fs, renames };
}

describe('renameWithRetry', () => {
  it('retries EPERM with a growing delay and succeeds', async () => {
    const failures = [errno('EPERM'), errno('EPERM'), errno('EPERM')];
    let calls = 0;
    const sleeps: number[] = [];
    const fs: RenameFs = {
      rename: async () => {
        calls++;
        const failure = failures[calls - 1];
        if (failure) throw failure;
      },
    };

    await renameWithRetry(fs, 'from', 'to', {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(calls).toBe(4);
    expect(sleeps).toEqual([10, 20, 30]);
  });

  it('retries EBUSY and EACCES too', async () => {
    const failures = [errno('EBUSY'), errno('EACCES'), errno('EPERM')];
    let calls = 0;
    const sleeps: number[] = [];
    const fs: RenameFs = {
      rename: async () => {
        calls++;
        const failure = failures[calls - 1];
        if (failure) throw failure;
      },
    };

    await renameWithRetry(fs, 'from', 'to', {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(calls).toBe(4);
    expect(sleeps).toEqual([10, 20, 30]);
  });

  it('gives up after 10 attempts with a total wait of 450 ms (at most ~1 s)', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fs: RenameFs = {
      rename: async () => {
        calls++;
        throw errno('EPERM');
      },
    };

    await expect(
      renameWithRetry(fs, 'from', 'to', {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      })
    ).rejects.toMatchObject({ code: 'EPERM' });

    expect(MAX_RENAME_ATTEMPTS).toBe(10);
    expect(RENAME_RETRY_BASE_DELAY_MS).toBe(10);
    expect(calls).toBe(10);
    expect(sleeps).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(450);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(1000);
  });

  it('does not retry ENOENT, EXDEV or other non-transient codes', async () => {
    for (const code of ['ENOENT', 'EXDEV', 'EISDIR', 'EINVAL']) {
      let calls = 0;
      let slept = 0;
      const fs: RenameFs = {
        rename: async () => {
          calls++;
          throw errno(code);
        },
      };

      await expect(
        renameWithRetry(fs, 'from', 'to', {
          sleep: async () => {
            slept++;
          },
        })
      ).rejects.toMatchObject({ code });

      expect(calls).toBe(1);
      expect(slept).toBe(0);
    }
  });

  it('does not retry errors without an errno code', async () => {
    let calls = 0;
    let slept = 0;
    const fs: RenameFs = {
      rename: async () => {
        calls++;
        throw new Error('boom');
      },
    };

    await expect(
      renameWithRetry(fs, 'from', 'to', {
        sleep: async () => {
          slept++;
        },
      })
    ).rejects.toThrow('boom');
    expect(calls).toBe(1);
    expect(slept).toBe(0);
  });

  it('recognises only EPERM, EBUSY and EACCES as transient', () => {
    expect([...RENAME_RETRY_CODES].sort()).toEqual(['EACCES', 'EBUSY', 'EPERM']);
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      expect(isRetryableRenameError(errno(code))).toBe(true);
    }
    for (const value of [errno('ENOENT'), new Error('no code'), null, undefined, 'EPERM', { code: 1 }]) {
      expect(isRetryableRenameError(value)).toBe(false);
    }
  });

  it('defaults to a real timer delay when no sleep is injected', async () => {
    let calls = 0;
    const fs: RenameFs = {
      rename: async () => {
        calls++;
        if (calls === 1) throw errno('EPERM');
      },
    };
    const started = Date.now();
    await renameWithRetry(fs, 'from', 'to');
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5);
  });
});

describe('revision store rename retries', () => {
  it('survives 3 EPERM renames on snapshot and on restore, leaving only final files', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const file = join(root, 'a.txt');
    await fsp.writeFile(file, 'v1\n', 'utf8');
    const realFile = await fsp.realpath(file);

    let transientFailures = 3;
    let overwriteFailures = 0;
    const { fs, renames } = wrapRename(async (from, to) => {
      if (transientFailures > 0) {
        transientFailures--;
        throw errno('EPERM');
      }
      if (to === realFile && overwriteFailures > 0) {
        overwriteFailures--;
        throw errno('EBUSY');
      }
      await fsp.rename(from, to);
    });
    const store = createRevisionStore({ userDataPath: userData, fs });

    const v1 = await store.snapshot(root, 'a.txt', 'agent');
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    expect(v1.data.created).toBe(true);
    expect(transientFailures).toBe(0);
    expect(renames).toHaveLength(5); // blob: 3 EPERM + success, then meta.json: success

    // Only meta.json and the content blob remain; no temp files anywhere.
    const files = await allFiles(userData);
    expect(files.filter((name) => name.includes('.tmp-'))).toEqual([]);
    expect(files.filter((name) => name.endsWith('meta.json'))).toHaveLength(1);
    expect(files.filter((name) => name.endsWith(v1.data.entry.sha256))).toHaveLength(1);
    const listedOnce = await store.list(root, 'a.txt');
    expect(listedOnce.ok).toBe(true);
    if (listedOnce.ok) {
      expect(listedOnce.data).toHaveLength(1);
      const read = await store.read(root, 'a.txt', listedOnce.data[0].id);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.data.toString('utf8')).toBe('v1\n');
    }

    // Restore goes through overwriteTarget, whose rename also gets EPERM/EBUSY retries.
    await fsp.writeFile(file, 'v2\n', 'utf8');
    const v2 = await store.snapshot(root, 'a.txt', 'agent');
    expect(v2.ok).toBe(true);
    overwriteFailures = 3;
    const restored = await store.restore(root, 'a.txt', v1.data.entry.id);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.data.restored.sha256).toBe(sha256('v1\n'));
      expect(restored.data.before.sha256).toBe(sha256('v2\n'));
    }
    expect(renames.filter(([, to]) => to === realFile)).toHaveLength(4); // three EBUSY + success
    expect(await fsp.readFile(file, 'utf8')).toBe('v1\n');
    expect((await fsp.readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('returns STORAGE and removes the temp file when EPERM never clears', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    await fsp.writeFile(join(root, 'a.txt'), 'hello\n', 'utf8');
    const { fs, renames } = wrapRename(async () => {
      throw errno('EPERM');
    });
    const store = createRevisionStore({ userDataPath: userData, fs });

    const result = await store.snapshot(root, 'a.txt', 'agent');
    expect(result).toEqual({ ok: false, code: 'STORAGE' });
    expect(renames).toHaveLength(MAX_RENAME_ATTEMPTS);
    expect(await allFiles(userData)).toEqual([]);
    expect(await fsp.readFile(join(root, 'a.txt'), 'utf8')).toBe('hello\n');
  });

  it('returns STORAGE and cleans up when the restore overwrite keeps hitting EBUSY', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    const file = join(root, 'a.txt');
    await fsp.writeFile(file, 'v1\n', 'utf8');
    const realFile = await fsp.realpath(file);
    const seed = createRevisionStore({ userDataPath: userData });
    const v1 = await seed.snapshot(root, 'a.txt', 'agent');
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    await fsp.writeFile(file, 'current\n', 'utf8');
    expect((await seed.snapshot(root, 'a.txt', 'agent')).ok).toBe(true);

    const { fs, renames } = wrapRename(async (from, to) => {
      if (to === realFile) throw errno('EBUSY');
      await fsp.rename(from, to);
    });
    const faulty = createRevisionStore({ userDataPath: userData, fs });
    const result = await faulty.restore(root, 'a.txt', v1.data.entry.id);
    expect(result).toEqual({ ok: false, code: 'STORAGE' });
    expect(renames.filter(([, to]) => to === realFile)).toHaveLength(MAX_RENAME_ATTEMPTS);
    expect(await fsp.readFile(file, 'utf8')).toBe('current\n');
    expect((await fsp.readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
    const listed = await faulty.list(root, 'a.txt');
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.data).toHaveLength(2);
  });

  it('does not retry a non-transient rename error such as ENOENT', async () => {
    const root = await makeTemp('rev-root-');
    const userData = await makeTemp('rev-data-');
    await fsp.writeFile(join(root, 'a.txt'), 'hello\n', 'utf8');
    const { fs, renames } = wrapRename(async () => {
      throw errno('ENOENT');
    });
    const store = createRevisionStore({ userDataPath: userData, fs });

    const result = await store.snapshot(root, 'a.txt', 'agent');
    expect(result).toEqual({ ok: false, code: 'STORAGE' });
    expect(renames).toHaveLength(1);
    expect(await allFiles(userData)).toEqual([]);
  });
});

describe('knowledge index cache rename retries', () => {
  it('survives 3 EPERM renames and writes exactly one cache file', async () => {
    const root = await makeTemp('ki-root-');
    const userData = await makeTemp('ki-data-');
    await fsp.writeFile(join(root, 'a.md'), 'needle one', 'utf8');
    const cacheDir = join(userData, 'knowledge');
    let cacheCalls = 0;
    const { fs } = wrapRename(async (from, to) => {
      if (to.startsWith(cacheDir) && to.endsWith('.json')) {
        cacheCalls++;
        if (cacheCalls <= 3) throw errno('EPERM');
      }
      await fsp.rename(from, to);
    });
    const index = createKnowledgeIndex({ userDataPath: userData, fs: fs as unknown as KnowledgeFs });

    const result = await index.search([{ pe_id: 'p1', dir: root }], 'needle', 10);

    expect(result.hits).toHaveLength(1);
    expect(cacheCalls).toBe(4);
    const cacheFiles = (await fsp.readdir(cacheDir)).filter((name) => name.endsWith('.json'));
    expect(cacheFiles).toHaveLength(1);
    expect(await allFiles(userData)).toEqual([`knowledge/${cacheFiles[0]}`]);
  });

  it('gives up after 10 attempts on persistent EPERM, leaves no cache file or temp file', async () => {
    const root = await makeTemp('ki-root-');
    const userData = await makeTemp('ki-data-');
    await fsp.writeFile(join(root, 'a.md'), 'needle one', 'utf8');
    const cacheDir = join(userData, 'knowledge');
    let cacheCalls = 0;
    const { fs } = wrapRename(async (from, to) => {
      if (to.startsWith(cacheDir)) {
        cacheCalls++;
        throw errno('EPERM');
      }
      await fsp.rename(from, to);
    });
    const index = createKnowledgeIndex({ userDataPath: userData, fs: fs as unknown as KnowledgeFs });

    const result = await index.search([{ pe_id: 'p1', dir: root }], 'needle', 10);

    // The cache write failure is swallowed; the search itself still works.
    expect(result.hits).toHaveLength(1);
    expect(cacheCalls).toBe(MAX_RENAME_ATTEMPTS);
    expect(await allFiles(userData)).toEqual([]);
    expect((await fsp.readdir(cacheDir)).filter((name) => name.includes('.tmp'))).toEqual([]);
  });

  it('does not retry a non-transient cache rename error such as ENOENT', async () => {
    const root = await makeTemp('ki-root-');
    const userData = await makeTemp('ki-data-');
    await fsp.writeFile(join(root, 'a.md'), 'needle one', 'utf8');
    const cacheDir = join(userData, 'knowledge');
    let cacheCalls = 0;
    const { fs } = wrapRename(async (from, to) => {
      if (to.startsWith(cacheDir)) {
        cacheCalls++;
        throw errno('ENOENT');
      }
      await fsp.rename(from, to);
    });
    const index = createKnowledgeIndex({ userDataPath: userData, fs: fs as unknown as KnowledgeFs });

    const result = await index.search([{ pe_id: 'p1', dir: root }], 'needle', 10);

    expect(result.hits).toHaveLength(1);
    expect(cacheCalls).toBe(1);
    expect(await allFiles(userData)).toEqual([]);
  });
});
