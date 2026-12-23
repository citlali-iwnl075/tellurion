// @vitest-environment node
// S344b: multi-account settings store (accounts.json, FIFO queue, atomic writes, corrupt handling).
import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import {
  ACCOUNTS_VERSION,
  DEFAULT_ACCOUNTS_ROOT,
  defaultAccountsSettings,
  type AccountsSettings,
} from '../../src/shared/accounts/types';
import {
  accountsSettingsPath,
  createAccountsStore,
  type AccountsStoreFs,
} from '../../src/main/accounts/store';

const USER_DATA = 'C:\\Users\\tester\\AppData\\Roaming\\Tellurion';
const FILE = join(USER_DATA, 'accounts.json');
const NOW = 1797800000000;

const CLAUDE_WORK_ENV = { CLAUDE_CONFIG_DIR: 'D:\\Tellurion\\accounts\\claude\\work' };
const CODEX_WORK_ENV = { CODEX_HOME: 'D:\\Tellurion\\accounts\\codex\\work' };

function codeError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

interface FakeStoreFsOptions {
  readErrors?: Record<string, string>;
  writeErrors?: Record<string, string>;
  mkdirErrors?: Record<string, string>;
  rmErrors?: Record<string, string>;
  /** Rename error code per attempt (in order); when exhausted, renames succeed. */
  renamePlan?: string[];
  /** Rename always fails with this code. */
  renameAlways?: string;
  /** Every writeFile fails with this code (temp path is random). */
  writeAlways?: string;
}

function makeStoreFs(initialFiles: Record<string, string> = {}, options: FakeStoreFsOptions = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const calls = {
    read: [] as string[],
    write: [] as string[],
    writeModes: [] as Array<number | undefined>,
    rename: [] as Array<[string, string]>,
    rm: [] as string[],
    mkdir: [] as string[],
  };
  const sleeps: number[] = [];
  let renameAttempts = 0;

  const fs: AccountsStoreFs = {
    async readFile(path, encoding) {
      calls.read.push(path);
      if (options.readErrors?.[path]) throw codeError(options.readErrors[path]);
      const content = files.get(path);
      if (content === undefined) throw codeError('ENOENT');
      if (encoding !== 'utf8') throw codeError('EINVAL');
      return content;
    },
    async writeFile(path, data, writeOptions) {
      calls.write.push(path);
      calls.writeModes.push(writeOptions.mode);
      if (options.writeAlways) throw codeError(options.writeAlways);
      if (options.writeErrors?.[path]) throw codeError(options.writeErrors[path]);
      if (!writeOptions || writeOptions.encoding !== 'utf8') throw codeError('EINVAL');
      files.set(path, data);
    },
    async mkdir(path) {
      calls.mkdir.push(path);
      if (options.mkdirErrors?.[path]) throw codeError(options.mkdirErrors[path]);
      return path;
    },
    async rm(path) {
      calls.rm.push(path);
      if (options.rmErrors?.[path]) throw codeError(options.rmErrors[path]);
      files.delete(path);
    },
    async rename(from, to) {
      calls.rename.push([from, to]);
      const planned = options.renamePlan?.[renameAttempts];
      renameAttempts += 1;
      const code = options.renameAlways ?? planned;
      if (code) throw codeError(code);
      const content = files.get(from);
      if (content === undefined) throw codeError('ENOENT');
      files.delete(from);
      files.set(to, content);
    },
  };

  return { fs, files, calls, sleeps };
}

function setup(initialFiles: Record<string, string> = {}, fsOptions: FakeStoreFsOptions = {}) {
  const fake = makeStoreFs(initialFiles, fsOptions);
  const store = createAccountsStore({
    userDataPath: USER_DATA,
    fs: fake.fs,
    now: () => NOW,
    driveExists: () => true,
    sleep: async (ms) => {
      fake.sleeps.push(ms);
    },
  });
  return { ...fake, store };
}

function storedJson(overrides: Partial<AccountsSettings> = {}): string {
  return JSON.stringify({ ...defaultAccountsSettings(), ...overrides });
}

function tmpFiles(files: Map<string, string>): string[] {
  return [...files.keys()].filter((key) => key !== FILE);
}

describe('S344b accounts store', () => {
  it('computes <userData>/accounts.json and validates userDataPath', () => {
    expect(accountsSettingsPath(USER_DATA)).toBe(FILE);
    expect(() => createAccountsStore(undefined as never)).toThrow(TypeError);
    expect(() => createAccountsStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createAccountsStore({ userDataPath: '   ' })).toThrow(TypeError);
    expect(() => createAccountsStore({ userDataPath: 42 } as never)).toThrow(TypeError);
  });

  it('reads defaults when the file is missing, without writing anything', async () => {
    const { store, files, calls } = setup();
    expect(store.file).toBe(FILE);
    expect(await store.read()).toEqual({ ok: true, data: defaultAccountsSettings() });
    expect(await store.read()).toEqual({
      ok: true,
      data: {
        version: ACCOUNTS_VERSION,
        root: DEFAULT_ACCOUNTS_ROOT,
        autoSwitch: false,
        providers: {
          claude: { activeId: null, accounts: [] },
          codex: { activeId: null, accounts: [] },
        },
      },
    });
    expect(files.size).toBe(0);
    expect(calls.write).toEqual([]);
    expect(calls.mkdir).toEqual([]);
  });

  it('defaults to <userData>\\accounts for a missing file when this computer has no D drive', async () => {
    const fake = makeStoreFs();
    const store = createAccountsStore({
      userDataPath: USER_DATA,
      fs: fake.fs,
      now: () => NOW,
      driveExists: () => false,
      sleep: async () => {},
    });
    expect(await store.read()).toEqual({
      ok: true,
      data: defaultAccountsSettings(join(USER_DATA, 'accounts')),
    });
    expect(fake.files.size).toBe(0);
  });

  it('uses defaultRoot for a missing file (normalized; invalid falls back to the default)', async () => {
    const fake = makeStoreFs();
    const custom = createAccountsStore({
      userDataPath: USER_DATA,
      fs: fake.fs,
      defaultRoot: 'd:/Other/Accounts/',
    });
    const readCustom = await custom.read();
    expect(readCustom.ok && readCustom.data.root).toBe('D:\\Other\\Accounts');

    const bad = createAccountsStore({ userDataPath: USER_DATA, fs: fake.fs, defaultRoot: 'relative\\root' });
    const readBad = await bad.read();
    expect(readBad.ok && readBad.data.root).toBe(DEFAULT_ACCOUNTS_ROOT);
  });

  it('maps read failures: EACCES → STORAGE, bad JSON or bad structure → CORRUPT', async () => {
    const eacces = setup({}, { readErrors: { [FILE]: 'EACCES' } });
    expect(await eacces.store.read()).toEqual({ ok: false, code: 'STORAGE' });

    const cases = [
      '{not json',
      '',
      '[]',
      'null',
      storedJson({ version: 2 as never }),
      JSON.stringify({ ...defaultAccountsSettings(), extra: true }),
      JSON.stringify({ ...defaultAccountsSettings(), root: 'relative' }),
      JSON.stringify({ ...defaultAccountsSettings(), autoSwitch: 'false' }),
      JSON.stringify({ ...defaultAccountsSettings(), providers: { claude: { activeId: null, accounts: [] } } }),
      JSON.stringify({
        ...defaultAccountsSettings(),
        providers: { ...defaultAccountsSettings().providers, gemini: { activeId: null, accounts: [] } },
      }),
      JSON.stringify({
        ...defaultAccountsSettings(),
        providers: {
          ...defaultAccountsSettings().providers,
          claude: { activeId: null, accounts: 'nope' },
        },
      }),
    ];
    for (const raw of cases) {
      const { store, files, calls } = setup({ [FILE]: raw });
      expect(await store.read(), raw).toEqual({ ok: false, code: 'CORRUPT' });
      expect(files.get(FILE), raw).toBe(raw);
      expect(calls.write, raw).toEqual([]);
    }
  });

  it('drops invalid / duplicate entries and resets a dangling activeId to null on read', async () => {
    const raw = JSON.stringify({
      version: 1,
      root: 'D:\\Tellurion\\accounts',
      autoSwitch: false,
      providers: {
        claude: {
          activeId: 'ghost',
          accounts: [
            { id: 'work', label: '工作', createdAt: 1 },
            { id: 'work', label: '重复', createdAt: 2 },
            { id: 'system', label: '保留字', createdAt: 3 },
            { id: 'Bad', label: '大写', createdAt: 4 },
            { id: 'extra', label: '多余栏位', createdAt: 5, admin: true },
            { id: 'label-bad', label: '   ', createdAt: 6 },
            { id: 'time-bad', label: '时间', createdAt: -1 },
            'not-an-object',
          ],
        },
        codex: { activeId: null, accounts: [] },
      },
    });
    const { store } = setup({ [FILE]: raw });
    expect(await store.read()).toEqual({
      ok: true,
      data: {
        version: 1,
        root: 'D:\\Tellurion\\accounts',
        autoSwitch: false,
        providers: {
          claude: { activeId: null, accounts: [{ id: 'work', label: '工作', createdAt: 1 }] },
          codex: { activeId: null, accounts: [] },
        },
      },
    });
  });

  it('keeps a valid activeId on read', async () => {
    const raw = storedJson({
      providers: {
        claude: { activeId: 'work', accounts: [{ id: 'work', label: '工作', createdAt: 1 }] },
        codex: { activeId: null, accounts: [] },
      },
    });
    const { store } = setup({ [FILE]: raw });
    const read = await store.read();
    expect(read.ok && read.data.providers.claude.activeId).toBe('work');
  });

  it('add stores a trimmed label with createdAt and writes atomically (temp + rename, mode 0o600)', async () => {
    const { store, files, calls, sleeps } = setup();
    const result = await store.add('claude', { id: 'work', label: ' 工作 ' });
    const expected: AccountsSettings = {
      ...defaultAccountsSettings(),
      providers: {
        claude: { activeId: null, accounts: [{ id: 'work', label: '工作', createdAt: NOW }] },
        codex: { activeId: null, accounts: [] },
      },
    };
    expect(result).toEqual({ ok: true, data: expected });

    // Persisted file content = pretty JSON + trailing newline.
    expect(files.get(FILE)).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(tmpFiles(files)).toEqual([]);
    expect(calls.mkdir).toEqual([dirname(FILE)]);
    expect(calls.write).toHaveLength(1);
    expect(calls.write[0].startsWith(join(USER_DATA, '.accounts-'))).toBe(true);
    expect(calls.write[0].endsWith('.tmp')).toBe(true);
    expect(calls.writeModes).toEqual([0o600]);
    expect(calls.rename).toEqual([[calls.write[0], FILE]]);
    expect(sleeps).toEqual([]);

    // Read back from disk gives the same snapshot.
    expect(await store.read()).toEqual(result);

    // Adding to codex does not touch claude.
    const codexResult = await store.add('codex', { id: 'home', label: 'Home' });
    expect(codexResult.ok).toBe(true);
    if (codexResult.ok) {
      expect(codexResult.data.providers.codex.accounts).toEqual([{ id: 'home', label: 'Home', createdAt: NOW }]);
      expect(codexResult.data.providers.claude.accounts).toEqual([{ id: 'work', label: '工作', createdAt: NOW }]);
    }
  });

  it('add rejects unknown providers and invalid input without writing', async () => {
    const { store, files, calls } = setup();
    expect(await store.add('gemini', { id: 'work', label: '工作' })).toEqual({
      ok: false,
      code: 'UNKNOWN_PROVIDER',
    });
    expect(await store.add(null, { id: 'work', label: '工作' })).toEqual({
      ok: false,
      code: 'UNKNOWN_PROVIDER',
    });

    const badInputs: unknown[] = [
      undefined,
      null,
      'work',
      [],
      {},
      { id: 'work' },
      { label: '工作' },
      { id: 'work', label: '工作', extra: 1 },
      { id: 'system', label: '系统' },
      { id: 'Work', label: '工作' },
      { id: 'work space', label: '工作' },
      { id: '../escape', label: '工作' },
      { id: 'a'.repeat(33), label: '工作' },
      { id: 'work', label: '' },
      { id: 'work', label: '   ' },
      { id: 'work', label: 'x'.repeat(41) },
      { id: 'work', label: 'a\nb' },
      { id: 'work', label: 123 },
    ];
    for (const input of badInputs) {
      expect(await store.add('claude', input), JSON.stringify(input)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(files.size).toBe(0);
    expect(calls.write).toEqual([]);
  });

  it('add rejects a duplicate id (same provider) but allows the same id on the other provider', async () => {
    const { store } = setup();
    expect((await store.add('claude', { id: 'work', label: '工作' })).ok).toBe(true);
    expect(await store.add('claude', { id: 'work', label: '另一个' })).toEqual({ ok: false, code: 'INVALID' });
    expect((await store.add('codex', { id: 'work', label: '工作' })).ok).toBe(true);

    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.data.providers.claude.accounts).toHaveLength(1);
      expect(read.data.providers.claude.accounts[0].label).toBe('工作');
      expect(read.data.providers.codex.accounts).toHaveLength(1);
    }
  });

  it('remove: unknown → UNKNOWN_ACCOUNT; removing the active account falls back to null', async () => {
    const { store } = setup();
    await store.add('claude', { id: 'work', label: '工作' });
    await store.add('claude', { id: 'backup', label: '备用' });
    await store.setActive('claude', 'work');

    expect(await store.remove('gemini', 'work')).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    expect(await store.remove('claude', 7)).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.remove('claude', 'ghost')).toEqual({ ok: false, code: 'UNKNOWN_ACCOUNT' });

    // Removing a non-active account keeps the selection.
    const removed = await store.remove('claude', 'backup');
    expect(removed.ok && removed.data.providers.claude.activeId).toBe('work');
    expect(removed.ok && removed.data.providers.claude.accounts.map((a) => a.id)).toEqual(['work']);

    // Removing the active account → 系统默认 (null), never another account.
    const activeRemoved = await store.remove('claude', 'work');
    expect(activeRemoved.ok).toBe(true);
    if (activeRemoved.ok) {
      expect(activeRemoved.data.providers.claude).toEqual({ activeId: null, accounts: [] });
      expect(activeRemoved.data.providers.codex).toEqual({ activeId: null, accounts: [] });
    }
  });

  it('setLabel updates the trimmed label, keeps createdAt, and rejects unknown ids / bad labels', async () => {
    const { store } = setup();
    await store.add('codex', { id: 'work', label: '工作' });
    await store.setActive('codex', 'work');

    expect(await store.setLabel('gemini', 'work', 'x')).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    expect(await store.setLabel('codex', 7, 'x')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setLabel('codex', 'ghost', 'x')).toEqual({ ok: false, code: 'UNKNOWN_ACCOUNT' });
    expect(await store.setLabel('codex', 'work', '')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setLabel('codex', 'work', 'a\tb')).toEqual({ ok: false, code: 'INVALID' });

    const renamed = await store.setLabel('codex', 'work', ' 新名字 ');
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      expect(renamed.data.providers.codex).toEqual({
        activeId: 'work',
        accounts: [{ id: 'work', label: '新名字', createdAt: NOW }],
      });
    }
  });

  it('setActive selects an existing account or null (系统默认), and rejects unknown ids', async () => {
    const { store } = setup();
    await store.add('claude', { id: 'work', label: '工作' });

    expect(await store.setActive('gemini', 'work')).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    expect(await store.setActive('claude', '+work')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setActive('claude', 123)).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setActive('claude', 'ghost')).toEqual({ ok: false, code: 'UNKNOWN_ACCOUNT' });

    const selected = await store.setActive('claude', 'work');
    expect(selected.ok && selected.data.providers.claude.activeId).toBe('work');
    // Only the requested provider changes.
    expect(selected.ok && selected.data.providers.codex.activeId).toBe(null);

    const back = await store.setActive('claude', null);
    expect(back.ok && back.data.providers.claude.activeId).toBe(null);
    expect(back.ok && back.data.providers.claude.accounts).toHaveLength(1);
  });

  it('setAutoSwitch accepts only booleans and persists the value', async () => {
    const { store, files } = setup();
    expect(await store.setAutoSwitch('yes')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setAutoSwitch(1)).toEqual({ ok: false, code: 'INVALID' });
    expect(files.size).toBe(0);

    const on = await store.setAutoSwitch(true);
    expect(on.ok && on.data.autoSwitch).toBe(true);
    const read = await store.read();
    expect(read.ok && read.data.autoSwitch).toBe(true);

    const off = await store.setAutoSwitch(false);
    expect(off.ok && off.data.autoSwitch).toBe(false);
    expect(await store.read()).toEqual(off);
  });

  it('setRoot stores the normalized root and leaves accounts untouched', async () => {
    const { store } = setup();
    await store.add('claude', { id: 'work', label: '工作' });
    await store.setActive('claude', 'work');

    expect(await store.setRoot('relative')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setRoot('D:\\')).toEqual({ ok: false, code: 'INVALID' });
    expect(await store.setRoot(null)).toEqual({ ok: false, code: 'INVALID' });

    const moved = await store.setRoot('d:/Other/Accounts/');
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      expect(moved.data.root).toBe('D:\\Other\\Accounts');
      expect(moved.data.providers.claude).toEqual({
        activeId: 'work',
        accounts: [{ id: 'work', label: '工作', createdAt: NOW }],
      });
    }
  });

  it('activeEnv returns null for 系统默认 / empty list, one whitelisted key for a selected account', async () => {
    const { store } = setup();

    // Missing file → 系统默认.
    expect(await store.activeEnv('claude')).toEqual({ ok: true, data: null });
    expect(await store.activeEnv('codex')).toEqual({ ok: true, data: null });
    expect(await store.activeEnv('gemini')).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });

    await store.add('claude', { id: 'work', label: '工作' });
    await store.add('codex', { id: 'work', label: '工作' });
    // Added but not selected → still 系统默认.
    expect(await store.activeEnv('claude')).toEqual({ ok: true, data: null });

    await store.setActive('claude', 'work');
    await store.setActive('codex', 'work');
    const claudeEnv = await store.activeEnv('claude');
    expect(claudeEnv).toEqual({ ok: true, data: CLAUDE_WORK_ENV });
    if (claudeEnv.ok && claudeEnv.data) expect(Object.keys(claudeEnv.data)).toEqual(['CLAUDE_CONFIG_DIR']);
    const codexEnv = await store.activeEnv('codex');
    expect(codexEnv).toEqual({ ok: true, data: CODEX_WORK_ENV });
    if (codexEnv.ok && codexEnv.data) expect(Object.keys(codexEnv.data)).toEqual(['CODEX_HOME']);

    // Env follows the current root.
    await store.setRoot('D:\\Elsewhere\\accounts');
    expect(await store.activeEnv('claude')).toEqual({
      ok: true,
      data: { CLAUDE_CONFIG_DIR: 'D:\\Elsewhere\\accounts\\claude\\work' },
    });
    expect(await store.activeEnv('codex')).toEqual({
      ok: true,
      data: { CODEX_HOME: 'D:\\Elsewhere\\accounts\\codex\\work' },
    });

    // Back to 系统默认 → no env at all.
    await store.setActive('claude', null);
    expect(await store.activeEnv('claude')).toEqual({ ok: true, data: null });
  });

  it('activeEnv reports UNKNOWN_PROVIDER / CORRUPT like the other operations', async () => {
    const corrupt = setup({ [FILE]: '{broken' });
    expect(await corrupt.store.activeEnv('claude')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await corrupt.store.activeEnv('nope')).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
  });

  it('never overwrites a corrupt file: mutations return CORRUPT and leave bytes untouched', async () => {
    const raw = '{broken';
    const { store, files, calls } = setup({ [FILE]: raw });

    expect(await store.add('claude', { id: 'work', label: '工作' })).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.remove('claude', 'work')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.setLabel('claude', 'work', 'x')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.setActive('claude', null)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.setAutoSwitch(true)).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await store.setRoot('D:\\Other\\accounts')).toEqual({ ok: false, code: 'CORRUPT' });

    expect(files.get(FILE)).toBe(raw);
    expect(tmpFiles(files)).toEqual([]);
    expect(calls.write).toEqual([]);
    expect(calls.rename).toEqual([]);
    expect(calls.rm).toEqual([]);
  });

  it('queues concurrent mutations (FIFO) without losing any update', async () => {
    const { store } = setup();
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const results = await Promise.all(
      ids.map((id) => store.add('claude', { id, label: id.toUpperCase() }))
    );
    expect(results.every((result) => result.ok)).toBe(true);

    const read = await store.read();
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.data.providers.claude.accounts.map((a) => a.id)).toEqual(ids);
      expect(read.data.providers.claude.accounts.map((a) => a.label)).toEqual(ids.map((id) => id.toUpperCase()));
    }
  });

  it('queues a mutation followed immediately by setActive and activeEnv in order', async () => {
    const { store } = setup();
    const pAdd = store.add('claude', { id: 'work', label: '工作' });
    const pActive = store.setActive('claude', 'work');
    const pEnv = store.activeEnv('claude');
    const [add, active, env] = await Promise.all([pAdd, pActive, pEnv]);
    expect(add.ok).toBe(true);
    expect(active.ok).toBe(true);
    expect(env).toEqual({ ok: true, data: CLAUDE_WORK_ENV });
  });

  it('re-reads the file before every mutation (no stale cache; external edits survive)', async () => {
    const { store, files } = setup();
    await store.add('claude', { id: 'work', label: '工作' });
    await store.read();

    // Simulate an external edit of the file (e.g. another process or a manual fix).
    const onDisk = JSON.parse(files.get(FILE) as string) as AccountsSettings;
    onDisk.providers.codex.accounts.push({ id: 'external', label: '外部', createdAt: 1 });
    files.set(FILE, JSON.stringify(onDisk));

    const added = await store.add('claude', { id: 'second', label: '第二' });
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.data.providers.codex.accounts).toEqual([{ id: 'external', label: '外部', createdAt: 1 }]);
      expect(added.data.providers.claude.accounts.map((a) => a.id)).toEqual(['work', 'second']);
    }
    const reread = await store.read();
    expect(reread.ok && reread.data.providers.codex.accounts.map((a) => a.id)).toEqual(['external']);
  });

  it('retries transient rename failures (EPERM) with growing sleeps and succeeds', async () => {
    const { store, files, calls, sleeps } = setup({}, { renamePlan: ['EPERM', 'EPERM'] });
    const result = await store.add('claude', { id: 'work', label: '工作' });
    expect(result.ok).toBe(true);
    expect(calls.rename).toHaveLength(3);
    expect(calls.rename.every(([, to]) => to === FILE)).toBe(true);
    expect(sleeps).toEqual([10, 20]);
    expect(files.has(FILE)).toBe(true);
    expect(tmpFiles(files)).toEqual([]);
  });

  it('returns STORAGE and removes the temp file when rename keeps failing', async () => {
    const { store, files, calls, sleeps } = setup({}, { renameAlways: 'EPERM' });
    expect(await store.add('claude', { id: 'work', label: '工作' })).toEqual({ ok: false, code: 'STORAGE' });
    expect(calls.rename).toHaveLength(10);
    expect(sleeps).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(files.size).toBe(0);
    expect(tmpFiles(files)).toEqual([]);
    expect(calls.rm).toEqual([calls.write[0]]);
  });

  it('does not retry non-transient rename errors (ENOENT) and still cleans up temp', async () => {
    const { store, files, calls, sleeps } = setup({}, { renameAlways: 'ENOENT' });
    expect(await store.add('claude', { id: 'work', label: '工作' })).toEqual({ ok: false, code: 'STORAGE' });
    expect(calls.rename).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(files.size).toBe(0);
    expect(calls.rm).toEqual([calls.write[0]]);
  });

  it('returns STORAGE and removes the temp file when writing or mkdir fails', async () => {
    const writeFail = setup({}, { writeAlways: 'ENOSPC' });
    expect(await writeFail.store.add('claude', { id: 'work', label: '工作' })).toEqual({
      ok: false,
      code: 'STORAGE',
    });
    expect(writeFail.calls.rename).toEqual([]);
    expect(writeFail.calls.rm).toEqual([writeFail.calls.write[0]]);
    expect(writeFail.files.size).toBe(0);

    const mkdirFail = setup({}, { mkdirErrors: { [USER_DATA]: 'EACCES' } });
    expect(await mkdirFail.store.add('claude', { id: 'work', label: '工作' })).toEqual({
      ok: false,
      code: 'STORAGE',
    });
    expect(mkdirFail.calls.write).toEqual([]);
    // The cleanup rm is still attempted (force on a temp file that was never written).
    expect(mkdirFail.calls.rm).toHaveLength(1);
    expect(mkdirFail.calls.rm[0].startsWith(join(USER_DATA, '.accounts-'))).toBe(true);
    expect(mkdirFail.files.size).toBe(0);
  });

  it('keeps working after a transient failure: a later mutation succeeds on the same store', async () => {
    let failOnce = true;
    const base = makeStoreFs();
    const flaky: AccountsStoreFs = {
      ...base.fs,
      async rename(from, to) {
        if (failOnce) {
          failOnce = false;
          throw codeError('EACCES');
        }
        return base.fs.rename(from, to);
      },
    };
    const store = createAccountsStore({ userDataPath: USER_DATA, fs: flaky, now: () => NOW });
    // First rename attempt throws a transient EACCES, the retry goes through.
    const first = await store.add('claude', { id: 'work', label: '工作' });
    expect(first.ok).toBe(true);

    failOnce = true;
    const second = await store.add('claude', { id: 'backup', label: '备用' });
    expect(second.ok).toBe(true);
    const read = await store.read();
    expect(read.ok && read.data.providers.claude.accounts.map((a) => a.id)).toEqual(['work', 'backup']);
  });
});
