// @vitest-environment node
// S344b: multi-account directory layout, env whitelist and directory safety checks.
import { describe, expect, it } from 'vitest';
import {
  ACCOUNTS_ENV_KEYS,
  accountDir,
  accountEnv,
  accountsRootDir,
  assertAccountDir,
  defaultAccountsRoot,
  hasDriveD,
  type AccountsDirFs,
} from '../../src/main/accounts/paths';

const ROOT = 'D:\\Tellurion\\accounts';
const CLAUDE_DIR = 'D:\\Tellurion\\accounts\\claude';
const WORK_DIR = 'D:\\Tellurion\\accounts\\claude\\work';

type EntryKind = 'dir' | 'file' | 'symlink';

interface FakeFsOptions {
  lstatErrors?: Record<string, string>;
  realpathMap?: Record<string, string>;
  realpathErrors?: Record<string, string>;
  mkdirErrors?: Record<string, string>;
  /** mkdir(recursive) records the call but creates nothing (broken fs simulation). */
  mkdirNoop?: boolean;
}

function codeError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function makeFakeFs(initial: Record<string, EntryKind>, options: FakeFsOptions = {}) {
  const entries = new Map<string, EntryKind>(Object.entries(initial));
  const mkdirCalls: string[] = [];
  const lstatCalls: string[] = [];

  const ensureDir = (path: string) => {
    entries.set(path, 'dir');
    const idx = path.lastIndexOf('\\');
    if (idx <= 0) return;
    const parent = path.slice(0, idx);
    if (parent && !entries.has(parent)) ensureDir(parent);
  };

  const fs: AccountsDirFs = {
    async lstat(path) {
      lstatCalls.push(path);
      if (options.lstatErrors?.[path]) throw codeError(options.lstatErrors[path]);
      const kind = entries.get(path);
      if (!kind) throw codeError('ENOENT');
      return { isSymbolicLink: () => kind === 'symlink', isDirectory: () => kind === 'dir' };
    },
    async mkdir(path) {
      mkdirCalls.push(path);
      if (options.mkdirErrors?.[path]) throw codeError(options.mkdirErrors[path]);
      if (!options.mkdirNoop) ensureDir(path);
      return undefined;
    },
    async realpath(path) {
      if (options.realpathErrors?.[path]) throw codeError(options.realpathErrors[path]);
      const mapped = options.realpathMap?.[path];
      if (mapped) return mapped;
      if (!entries.has(path)) throw codeError('ENOENT');
      return path;
    },
  };

  return { fs, entries, mkdirCalls, lstatCalls };
}

const FULL_TREE: Record<string, EntryKind> = {
  [ROOT]: 'dir',
  [CLAUDE_DIR]: 'dir',
  [WORK_DIR]: 'dir',
};

describe('S344b account paths', () => {
  it('whitelists exactly the two env keys (CLAUDE_CONFIG_DIR / CODEX_HOME)', () => {
    expect([...ACCOUNTS_ENV_KEYS].sort()).toEqual(['CLAUDE_CONFIG_DIR', 'CODEX_HOME']);
  });

  it('normalizes the accounts root and rejects invalid roots', () => {
    expect(accountsRootDir(ROOT)).toBe(ROOT);
    expect(accountsRootDir('d:/Tellurion/accounts/')).toBe(ROOT);
    expect(() => accountsRootDir('relative')).toThrow(RangeError);
    expect(() => accountsRootDir('D:\\')).toThrow(RangeError);
    expect(() => accountsRootDir('D:\\a\\..\\b')).toThrow(RangeError);
    expect(() => accountsRootDir('D:\\Tellurion\\accounts ')).toThrow(RangeError);
  });

  it('defaults the accounts root to D:\\Tellurion\\accounts when this computer has a D drive', () => {
    expect(defaultAccountsRoot('C:\\Users\\you\\AppData\\Roaming\\Tellurion', (p) => p === 'D:\\')).toBe(ROOT);
  });

  it('defaults the accounts root to <userData>\\accounts when this computer has no D drive', () => {
    expect(defaultAccountsRoot('C:\\Users\\you\\AppData\\Roaming\\Tellurion', () => false)).toBe(
      'C:\\Users\\you\\AppData\\Roaming\\Tellurion\\accounts'
    );
    expect(defaultAccountsRoot('c:/Users/you/AppData/Roaming/Tellurion/', () => false)).toBe(
      'C:\\Users\\you\\AppData\\Roaming\\Tellurion\\accounts'
    );
  });

  it('hasDriveD probes D:\\ and treats probe errors as no D drive', () => {
    expect(hasDriveD((p) => p === 'D:\\')).toBe(true);
    expect(hasDriveD(() => false)).toBe(false);
    expect(
      hasDriveD(() => {
        throw new Error('boom');
      })
    ).toBe(false);
  });

  it('builds <root>\\<provider>\\<id> and refuses to escape the root', () => {
    expect(accountDir(ROOT, 'claude', 'work')).toBe(WORK_DIR);
    expect(accountDir(ROOT, 'codex', 'work')).toBe('D:\\Tellurion\\accounts\\codex\\work');
    expect(accountDir('d:/Other/accounts/', 'codex', 'home-2')).toBe('D:\\Other\\accounts\\codex\\home-2');
    expect(accountDir('d:\\Tellurion\\accounts\\', 'claude', 'a')).toBe('D:\\Tellurion\\accounts\\claude\\a');

    expect(() => accountDir(ROOT, 'gemini' as never, 'work')).toThrow(TypeError);
    expect(() => accountDir(ROOT, 'claude', 'system')).toThrow(RangeError);
    expect(() => accountDir(ROOT, 'claude', 'Work')).toThrow(RangeError);
    expect(() => accountDir(ROOT, 'claude', '..')).toThrow(RangeError);
    expect(() => accountDir(ROOT, 'claude', 'a\\b')).toThrow(RangeError);
    expect(() => accountDir(ROOT, 'claude', '')).toThrow(RangeError);
    expect(() => accountDir('D:\\', 'claude', 'work')).toThrow(RangeError);
  });

  it('maps a concrete account dir to exactly one env var', () => {
    expect(accountEnv('claude', 'D:/Tellurion/accounts/claude/work')).toEqual({
      CLAUDE_CONFIG_DIR: WORK_DIR,
    });
    expect(accountEnv('codex', 'D:\\Tellurion\\accounts\\codex\\work')).toEqual({
      CODEX_HOME: 'D:\\Tellurion\\accounts\\codex\\work',
    });
    expect(Object.keys(accountEnv('claude', 'D:\\x\\y'))).toEqual(['CLAUDE_CONFIG_DIR']);
    expect(Object.keys(accountEnv('codex', 'D:\\x\\y'))).toEqual(['CODEX_HOME']);
    expect(() => accountEnv('gemini' as never, 'D:\\x\\y')).toThrow(TypeError);
    expect(() => accountEnv('claude', 'relative\\dir')).toThrow(RangeError);
    expect(() => accountEnv('claude', 'D:\\')).toThrow(RangeError);
  });

  it('rejects bad provider / id / root without touching the filesystem', async () => {
    const fake = makeFakeFs(FULL_TREE);
    expect(await assertAccountDir(fake.fs, ROOT, 'gemini' as never, 'work')).toEqual({ ok: false, code: 'INVALID' });
    expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'system')).toEqual({ ok: false, code: 'INVALID' });
    expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'Work')).toEqual({ ok: false, code: 'INVALID' });
    expect(await assertAccountDir(fake.fs, ROOT, 'claude', '..')).toEqual({ ok: false, code: 'INVALID' });
    expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'a/b')).toEqual({ ok: false, code: 'INVALID' });
    expect(await assertAccountDir(fake.fs, 'relative', 'claude', 'work')).toEqual({ ok: false, code: 'INVALID' });
    expect(await assertAccountDir(fake.fs, 'D:\\', 'claude', 'work')).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.lstatCalls).toEqual([]);
    expect(fake.mkdirCalls).toEqual([]);
  });

  it('passes when the full directory tree exists as real directories', async () => {
    const fake = makeFakeFs(FULL_TREE);
    expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'work')).toEqual({ ok: true, data: WORK_DIR });
    // root → provider → account, then the account dir is re-checked after the "exists" branch.
    expect(fake.lstatCalls).toEqual([ROOT, CLAUDE_DIR, WORK_DIR, WORK_DIR]);
    expect(fake.mkdirCalls).toEqual([]);
  });

  it('allows missing directories when create is not requested (and creates nothing)', async () => {
    const partialTrees: Array<Record<string, EntryKind>> = [
      {},
      { [ROOT]: 'dir' },
      { [ROOT]: 'dir', [CLAUDE_DIR]: 'dir' },
    ];
    for (const initial of partialTrees) {
      const fake = makeFakeFs(initial);
      expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'work')).toEqual({ ok: true, data: WORK_DIR });
      expect(fake.mkdirCalls).toEqual([]);
    }
  });

  it('creates missing directories with create:true and passes the containment check', async () => {
    const fresh = makeFakeFs({});
    expect(await assertAccountDir(fresh.fs, ROOT, 'claude', 'work', { create: true })).toEqual({
      ok: true,
      data: WORK_DIR,
    });
    expect(fresh.mkdirCalls).toEqual([ROOT, WORK_DIR]);
    expect(fresh.entries.get(CLAUDE_DIR)).toBe('dir');
    expect(fresh.entries.get(WORK_DIR)).toBe('dir');

    // Root and provider dir exist, only the account dir is missing.
    const partial = makeFakeFs({ [ROOT]: 'dir', [CLAUDE_DIR]: 'dir' });
    expect(await assertAccountDir(partial.fs, ROOT, 'claude', 'work', { create: true })).toEqual({
      ok: true,
      data: WORK_DIR,
    });
    expect(partial.mkdirCalls).toEqual([WORK_DIR]);
  });

  it('rejects a symlink or non-directory at any level (root / provider / account)', async () => {
    const cases: Array<Record<string, EntryKind>> = [
      { [ROOT]: 'symlink' },
      { [ROOT]: 'file' },
      { [ROOT]: 'dir', [CLAUDE_DIR]: 'symlink' },
      { [ROOT]: 'dir', [CLAUDE_DIR]: 'file' },
      { [ROOT]: 'dir', [CLAUDE_DIR]: 'dir', [WORK_DIR]: 'symlink' },
      { [ROOT]: 'dir', [CLAUDE_DIR]: 'dir', [WORK_DIR]: 'file' },
    ];
    for (const initial of cases) {
      for (const create of [false, true]) {
        const fake = makeFakeFs(initial);
        expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'work', { create }), JSON.stringify(initial)).toEqual({
          ok: false,
          code: 'INVALID',
        });
        expect(fake.mkdirCalls, JSON.stringify(initial)).toEqual([]);
      }
    }
  });

  it('rejects a resolved directory that escapes the resolved root', async () => {
    const escapes = [
      'E:\\Outside\\work',
      'D:\\Tellurion\\accounts2\\work',
      ROOT,
      'D:\\Tellurion',
    ];
    for (const target of escapes) {
      const fake = makeFakeFs(FULL_TREE, { realpathMap: { [WORK_DIR]: target } });
      expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'work'), target).toEqual({
        ok: false,
        code: 'INVALID',
      });
    }
  });

  it('accepts a canonical root whose resolved form differs from the given spelling', async () => {
    const realRoot = 'D:\\Tellurion\\real-accounts';
    const fake = makeFakeFs(FULL_TREE, {
      realpathMap: { [ROOT]: realRoot, [WORK_DIR]: `${realRoot}\\claude\\work` },
    });
    expect(await assertAccountDir(fake.fs, ROOT, 'claude', 'work')).toEqual({ ok: true, data: WORK_DIR });
  });

  it('maps unexpected fs failures to STORAGE', async () => {
    const lstatRoot = makeFakeFs(FULL_TREE, { lstatErrors: { [ROOT]: 'EACCES' } });
    expect(await assertAccountDir(lstatRoot.fs, ROOT, 'claude', 'work')).toEqual({ ok: false, code: 'STORAGE' });

    const lstatProvider = makeFakeFs(FULL_TREE, { lstatErrors: { [CLAUDE_DIR]: 'EACCES' } });
    expect(await assertAccountDir(lstatProvider.fs, ROOT, 'claude', 'work')).toEqual({ ok: false, code: 'STORAGE' });

    const lstatAccount = makeFakeFs(FULL_TREE, { lstatErrors: { [WORK_DIR]: 'EACCES' } });
    expect(await assertAccountDir(lstatAccount.fs, ROOT, 'claude', 'work')).toEqual({ ok: false, code: 'STORAGE' });

    const realRootError = makeFakeFs(FULL_TREE, { realpathErrors: { [ROOT]: 'EACCES' } });
    expect(await assertAccountDir(realRootError.fs, ROOT, 'claude', 'work')).toEqual({ ok: false, code: 'STORAGE' });

    const realDirError = makeFakeFs(FULL_TREE, { realpathErrors: { [WORK_DIR]: 'EACCES' } });
    expect(await assertAccountDir(realDirError.fs, ROOT, 'claude', 'work')).toEqual({ ok: false, code: 'STORAGE' });

    const mkdirRoot = makeFakeFs({}, { mkdirErrors: { [ROOT]: 'EACCES' } });
    expect(await assertAccountDir(mkdirRoot.fs, ROOT, 'claude', 'work', { create: true })).toEqual({
      ok: false,
      code: 'STORAGE',
    });

    const mkdirAccount = makeFakeFs({ [ROOT]: 'dir', [CLAUDE_DIR]: 'dir' }, { mkdirErrors: { [WORK_DIR]: 'ENOSPC' } });
    expect(await assertAccountDir(mkdirAccount.fs, ROOT, 'claude', 'work', { create: true })).toEqual({
      ok: false,
      code: 'STORAGE',
    });

    // mkdir silently did nothing: the account directory is still missing after "create".
    const noop = makeFakeFs({}, { mkdirNoop: true });
    expect(await assertAccountDir(noop.fs, ROOT, 'claude', 'work', { create: true })).toEqual({
      ok: false,
      code: 'STORAGE',
    });
  });
});
