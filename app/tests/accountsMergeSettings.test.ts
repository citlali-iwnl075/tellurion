// @vitest-environment node
/**
 * S344c: mergeClaudeSettings (plan batch-3 rules, pure logic, not wired).
 *
 * - disabled switch (enabled:false) → SKIPPED without reading or writing anything.
 * - user (~/.claude/settings.json) missing → NO_USER_SETTINGS; corrupt on either side → CORRUPT,
 *   nothing overwritten, no backup, no temp files.
 * - non-secret top-level keys from the user file are copied into <accountDir>/settings.json;
 *   account values win; plain objects (env, permissions, …) merge by key with account values winning.
 * - secret-looking keys (apiKeyHelper, *token*, *secret*, *password*, …) never move, at any level.
 * - the previous account settings.json is backed up verbatim to settings.json.bak before the rename;
 *   no backup when the account file did not exist yet.
 * - temp + renameWithRetry atomic write; write/rename failures → STORAGE, temp cleaned, old file intact.
 */
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import {
  isSecretSettingsKey,
  mergeClaudeSettings,
  type MergeSettingsFs,
} from '../src/main/accounts/mergeSettings';

const USER_FILE = join('C:\\Users\\tester\\.claude', 'settings.json');
const ACCOUNT_DIR = 'D:\\Tellurion\\accounts\\claude\\work';
const ACCOUNT_FILE = join(ACCOUNT_DIR, 'settings.json');
const BACKUP_FILE = join(ACCOUNT_DIR, 'settings.json.bak');
const CREDENTIALS_FILE = join(ACCOUNT_DIR, '.credentials.json');

function codeError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

interface FakeOptions {
  readErrors?: Record<string, string>;
  writeErrors?: Record<string, string>;
  mkdirErrors?: Record<string, string>;
  /** Rename error code per attempt (in order); when exhausted, renames succeed. */
  renamePlan?: string[];
  renameAlways?: string;
  /** Every writeFile fails with this code (temp path is random). */
  writeAlways?: string;
}

function makeFs(initialFiles: Record<string, string> = {}, options: FakeOptions = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const calls = {
    read: [] as string[],
    write: [] as Array<{ path: string; data: string; mode?: number }>,
    rename: [] as Array<[string, string]>,
    rm: [] as string[],
    mkdir: [] as string[],
  };
  const sleeps: number[] = [];
  let renameAttempts = 0;

  const fs: MergeSettingsFs = {
    async readFile(path) {
      calls.read.push(path);
      if (options.readErrors?.[path]) throw codeError(options.readErrors[path]);
      const value = files.get(path);
      if (value === undefined) throw codeError('ENOENT');
      return value;
    },
    async writeFile(path, data, writeOptions) {
      calls.write.push({ path, data, mode: writeOptions.mode });
      if (options.writeAlways) throw codeError(options.writeAlways);
      if (options.writeErrors?.[path]) throw codeError(options.writeErrors[path]);
      files.set(path, data);
    },
    async rename(from, to) {
      calls.rename.push([from, to]);
      const planned = options.renamePlan?.[renameAttempts];
      renameAttempts += 1;
      const code = options.renameAlways ?? planned;
      if (code) throw codeError(code);
      const value = files.get(from);
      if (value === undefined) throw codeError('ENOENT');
      files.delete(from);
      files.set(to, value);
    },
    async mkdir(path) {
      calls.mkdir.push(path);
      if (options.mkdirErrors?.[path]) throw codeError(options.mkdirErrors[path]);
      return path;
    },
    async rm(path) {
      calls.rm.push(path);
      if (!files.has(path)) throw codeError('ENOENT');
      files.delete(path);
    },
  };

  return { fs, files, calls, sleeps };
}

function run(
  fake: ReturnType<typeof makeFs>,
  overrides: Partial<Parameters<typeof mergeClaudeSettings>[0]> = {},
) {
  return mergeClaudeSettings({
    userSettingsPath: USER_FILE,
    accountDir: ACCOUNT_DIR,
    enabled: true,
    fs: fake.fs,
    sleep: async (ms) => {
      fake.sleeps.push(ms);
    },
    ...overrides,
  });
}

const USER_SETTINGS = {
  model: 'opus',
  includeCoAuthoredBy: true,
  disableAllHooks: false,
  permissions: { allow: ['Bash(git diff:*)'], deny: [] },
  hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'notify.ps1' }] }] },
  env: {
    CLAUDE_CODE_USE_BEDROCK: '1',
    ANTHROPIC_BASE_URL: 'https://gateway.example',
    ANTHROPIC_API_KEY: 'sk-user-secret',
    ANTHROPIC_AUTH_TOKEN: 'tok-user-secret',
    GITHUB_TOKEN: 'ghp_user_secret',
    MY_SECRET: 'shh',
    DB_PASSWORD: 'pw',
    AWS_CREDENTIAL_FILE: 'C:\\creds.json',
  },
  apiKeyHelper: 'C:\\Users\\tester\\key.bat',
  someToken: 'x',
  password: 'y',
  statusLine: { type: 'command', command: 'statusline.ps1' },
};

const TMP_PREFIX = join(ACCOUNT_DIR, '.settings-');

describe('S344c isSecretSettingsKey', () => {
  it('flags credential-looking names and leaves ordinary settings alone', () => {
    for (const key of [
      'apiKeyHelper',
      'ANTHROPIC_API_KEY',
      'api_key',
      'ANTHROPIC_AUTH_TOKEN',
      'GITHUB_TOKEN',
      'MY_SECRET',
      'DB_PASSWORD',
      'passwd',
      'AWS_CREDENTIAL_FILE',
      'Authorization',
      'auth_header',
      'cookie',
      'session_key',
    ]) {
      expect(isSecretSettingsKey(key), key).toBe(true);
    }
    for (const key of [
      'model',
      'env',
      'permissions',
      'hooks',
      'includeCoAuthoredBy',
      'disableAllHooks',
      'statusLine',
      'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK',
      'cleanupPeriodDays',
    ]) {
      expect(isSecretSettingsKey(key), key).toBe(false);
    }
  });
});

describe('S344c mergeClaudeSettings — guards', () => {
  it('enabled:false → SKIPPED without touching the filesystem at all', async () => {
    const fake = makeFs({ [USER_FILE]: '{broken', [ACCOUNT_FILE]: '{broken' });
    const result = await run(fake, { enabled: false });
    expect(result).toEqual({ ok: true, data: { status: 'SKIPPED', addedKeys: [], mergedKeys: [] } });
    expect(fake.calls.read).toEqual([]);
    expect(fake.calls.write).toEqual([]);
    expect(fake.calls.mkdir).toEqual([]);
    expect(fake.files.get(USER_FILE)).toBe('{broken');
    expect(fake.files.get(ACCOUNT_FILE)).toBe('{broken');
  });

  it('rejects malformed options with INVALID', async () => {
    const fake = makeFs();
    expect(await mergeClaudeSettings(undefined as never)).toEqual({ ok: false, code: 'INVALID' });
    expect(await run(fake, { userSettingsPath: '' })).toEqual({ ok: false, code: 'INVALID' });
    expect(await run(fake, { userSettingsPath: '   ' })).toEqual({ ok: false, code: 'INVALID' });
    expect(await run(fake, { accountDir: '' })).toEqual({ ok: false, code: 'INVALID' });
    expect(await run(fake, { enabled: 'yes' as never })).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls.read).toEqual([]);
  });

  it('user settings missing → NO_USER_SETTINGS and no account file is created', async () => {
    const fake = makeFs();
    expect(await run(fake)).toEqual({ ok: true, data: { status: 'NO_USER_SETTINGS', addedKeys: [], mergedKeys: [] } });
    expect(fake.files.size).toBe(0);
    expect(fake.calls.write).toEqual([]);
    expect(fake.calls.mkdir).toEqual([]);
  });

  it('corrupt user settings JSON → CORRUPT, account file untouched, nothing written', async () => {
    for (const bad of ['{not json', '', '[]', 'null', '"text"', '42']) {
      const accountRaw = JSON.stringify({ model: 'sonnet' });
      const fake = makeFs({ [USER_FILE]: bad, [ACCOUNT_FILE]: accountRaw });
      expect(await run(fake), bad).toEqual({ ok: false, code: 'CORRUPT' });
      expect(fake.files.get(USER_FILE)).toBe(bad);
      expect(fake.files.get(ACCOUNT_FILE)).toBe(accountRaw);
      expect(fake.calls.write).toEqual([]);
      expect(fake.calls.rename).toEqual([]);
    }
  });

  it('corrupt account settings JSON → CORRUPT, never overwritten, no backup or temp left', async () => {
    for (const bad of ['{not json', '[]', 'null', '42']) {
      const fake = makeFs({ [USER_FILE]: JSON.stringify(USER_SETTINGS), [ACCOUNT_FILE]: bad });
      expect(await run(fake), bad).toEqual({ ok: false, code: 'CORRUPT' });
      expect(fake.files.get(ACCOUNT_FILE)).toBe(bad);
      expect(fake.files.has(BACKUP_FILE)).toBe(false);
      expect(fake.calls.write).toEqual([]);
      expect(fake.calls.rename).toEqual([]);
    }
  });

  it('read errors other than ENOENT map to STORAGE', async () => {
    const userErr = makeFs({}, { readErrors: { [USER_FILE]: 'EACCES' } });
    expect(await run(userErr)).toEqual({ ok: false, code: 'STORAGE' });

    const accountErr = makeFs(
      { [USER_FILE]: JSON.stringify(USER_SETTINGS) },
      { readErrors: { [ACCOUNT_FILE]: 'EACCES' } },
    );
    expect(await run(accountErr)).toEqual({ ok: false, code: 'STORAGE' });
  });
});

describe('S344c mergeClaudeSettings — merge rules', () => {
  it('creates the account settings.json from non-secret user top-level keys (no backup, no secrets)', async () => {
    const fake = makeFs({ [USER_FILE]: JSON.stringify(USER_SETTINGS) });
    const result = await run(fake);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('MERGED');
    expect([...result.data.addedKeys].sort()).toEqual(
      ['disableAllHooks', 'env', 'hooks', 'includeCoAuthoredBy', 'model', 'permissions', 'statusLine'].sort(),
    );
    expect(result.data.mergedKeys).toEqual([]);

    const written = JSON.parse(fake.files.get(ACCOUNT_FILE) as string) as Record<string, unknown>;
    expect(written.model).toBe('opus');
    expect(written.includeCoAuthoredBy).toBe(true);
    expect(written.disableAllHooks).toBe(false);
    expect(written.permissions).toEqual(USER_SETTINGS.permissions);
    expect(written.hooks).toEqual(USER_SETTINGS.hooks);
    expect(written.statusLine).toEqual(USER_SETTINGS.statusLine);
    expect(written.env).toEqual({
      CLAUDE_CODE_USE_BEDROCK: '1',
      ANTHROPIC_BASE_URL: 'https://gateway.example',
    });
    for (const secret of ['apiKeyHelper', 'someToken', 'password']) {
      expect(secret in written, secret).toBe(false);
    }
    const env = written.env as Record<string, unknown>;
    for (const secret of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GITHUB_TOKEN', 'MY_SECRET', 'DB_PASSWORD', 'AWS_CREDENTIAL_FILE']) {
      expect(secret in env, secret).toBe(false);
    }
    expect(fake.files.get(ACCOUNT_FILE)).toBe(`${JSON.stringify(written, null, 2)}\n`);

    // Account file did not exist → no backup.
    expect(fake.files.has(BACKUP_FILE)).toBe(false);
    // Atomic write: temp in the account dir with mode 0o600, renamed onto settings.json, temp cleaned.
    expect(fake.calls.mkdir).toEqual([ACCOUNT_DIR]);
    expect(fake.calls.write).toHaveLength(1);
    expect(fake.calls.write[0].path.startsWith(TMP_PREFIX)).toBe(true);
    expect(fake.calls.write[0].path.endsWith('.tmp')).toBe(true);
    expect(fake.calls.write[0].mode).toBe(0o600);
    expect(fake.calls.rename).toEqual([[fake.calls.write[0].path, ACCOUNT_FILE]]);
    expect(fake.sleeps).toEqual([]);
  });

  it('the account value wins, nested plain objects fill missing keys only, backup keeps the original verbatim', async () => {
    const original = {
      model: 'sonnet',
      includeCoAuthoredBy: null,
      env: { FOO: 'account', BAR: '2', ANTHROPIC_API_KEY: 'sk-account' },
      custom: 'mine',
    };
    const originalRaw = `${JSON.stringify(original)}\n`;
    const user = {
      model: 'opus',
      includeCoAuthoredBy: true,
      custom: 'theirs',
      theme: 'dark',
      env: { FOO: 'user', BAZ: '3', ANTHROPIC_API_KEY: 'sk-user' },
    };
    const fake = makeFs({ [USER_FILE]: JSON.stringify(user), [ACCOUNT_FILE]: originalRaw });
    const result = await run(fake);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ status: 'MERGED', addedKeys: ['theme'], mergedKeys: ['env'] });

    const written = JSON.parse(fake.files.get(ACCOUNT_FILE) as string) as Record<string, unknown>;
    expect(written).toEqual({
      model: 'sonnet',
      includeCoAuthoredBy: null,
      env: { FOO: 'account', BAR: '2', ANTHROPIC_API_KEY: 'sk-account', BAZ: '3' },
      custom: 'mine',
      theme: 'dark',
    });
    // Backup holds the previous account file byte-for-byte.
    expect(fake.files.get(BACKUP_FILE)).toBe(originalRaw);
    // Temp + backup written before the rename; order: tmp → bak → rename.
    const writePaths = fake.calls.write.map((w) => w.path);
    expect(writePaths).toHaveLength(2);
    expect(writePaths[0].startsWith(TMP_PREFIX)).toBe(true);
    expect(writePaths[1]).toBe(BACKUP_FILE);
    expect(fake.calls.rename).toEqual([[writePaths[0], ACCOUNT_FILE]]);
    expect(fake.files.has(writePaths[0])).toBe(false);
  });

  it('a secret nested key is never copied even when the account has none', async () => {
    const fake = makeFs({
      [USER_FILE]: JSON.stringify({ env: { KEEP: '1', ANTHROPIC_API_KEY: 'sk', AUTH_TOKEN: 't' } }),
      [ACCOUNT_FILE]: JSON.stringify({ env: { OWN: 'x' } }),
    });
    const result = await run(fake);
    expect(result.ok && result.data.status).toBe('MERGED');
    const written = JSON.parse(fake.files.get(ACCOUNT_FILE) as string) as { env: Record<string, string> };
    expect(written.env).toEqual({ OWN: 'x', KEEP: '1' });
  });

  it('account is already a superset → UNCHANGED; no write, no backup, no rename', async () => {
    const account = {
      model: 'sonnet',
      env: { FOO: 'a', BAR: 'b' },
      theme: 'light',
    };
    const accountRaw = JSON.stringify(account);
    const fake = makeFs({
      [USER_FILE]: JSON.stringify({ model: 'opus', env: { FOO: 'user' }, apiKeyHelper: 'x' }),
      [ACCOUNT_FILE]: accountRaw,
    });
    expect(await run(fake)).toEqual({ ok: true, data: { status: 'UNCHANGED', addedKeys: [], mergedKeys: [] } });
    expect(fake.files.get(ACCOUNT_FILE)).toBe(accountRaw);
    expect(fake.files.has(BACKUP_FILE)).toBe(false);
    expect(fake.calls.write).toEqual([]);
    expect(fake.calls.rename).toEqual([]);
    expect(fake.calls.mkdir).toEqual([]);
  });

  it('user settings containing only secret keys → UNCHANGED', async () => {
    const accountRaw = JSON.stringify({ model: 'sonnet' });
    const fake = makeFs({
      [USER_FILE]: JSON.stringify({ apiKeyHelper: 'x', env: { ANTHROPIC_API_KEY: 'sk' } }),
      [ACCOUNT_FILE]: accountRaw,
    });
    // env is non-secret at the top level, but it has no non-secret nested key to add → no change.
    expect(await run(fake)).toEqual({ ok: true, data: { status: 'UNCHANGED', addedKeys: [], mergedKeys: [] } });
    expect(fake.files.get(ACCOUNT_FILE)).toBe(accountRaw);
    expect(fake.calls.write).toEqual([]);
  });

  it('only touches settings.json (and its .bak / temp): .credentials.json is left alone', async () => {
    const credsRaw = '{"claudeAiOauth":{"accessToken":"secret"}}';
    const fake = makeFs({
      [USER_FILE]: JSON.stringify({ model: 'opus', env: { A: '1' } }),
      [ACCOUNT_FILE]: JSON.stringify({ model: 'sonnet' }),
      [CREDENTIALS_FILE]: credsRaw,
    });
    const result = await run(fake);
    expect(result.ok && result.data.status).toBe('MERGED');
    expect(fake.files.get(CREDENTIALS_FILE)).toBe(credsRaw);
    expect(fake.calls.write.every((w) => w.path === BACKUP_FILE || w.path.startsWith(TMP_PREFIX))).toBe(true);
    expect(fake.calls.rename).toHaveLength(1);
    expect(fake.calls.rename[0][1]).toBe(ACCOUNT_FILE);
    expect(fake.calls.rename[0][0].startsWith(TMP_PREFIX)).toBe(true);
  });
});

describe('S344c mergeClaudeSettings — storage failures', () => {
  it('retries transient rename errors (EPERM) and succeeds', async () => {
    const fake = makeFs(
      { [USER_FILE]: JSON.stringify({ model: 'opus' }), [ACCOUNT_FILE]: JSON.stringify({ theme: 'dark' }) },
      { renamePlan: ['EPERM', 'EPERM'] },
    );
    const result = await run(fake);
    expect(result.ok && result.data.status).toBe('MERGED');
    expect(fake.calls.rename).toHaveLength(3);
    expect(fake.sleeps).toEqual([10, 20]);
    const written = JSON.parse(fake.files.get(ACCOUNT_FILE) as string) as Record<string, unknown>;
    expect(written).toEqual({ theme: 'dark', model: 'opus' });
    // no temp files left behind
    expect([...fake.files.keys()].filter((k) => k.startsWith(TMP_PREFIX))).toEqual([]);
  });

  it('persistent rename failure → STORAGE, old account file intact, temp cleaned', async () => {
    const originalRaw = JSON.stringify({ theme: 'dark' });
    const fake = makeFs(
      { [USER_FILE]: JSON.stringify({ model: 'opus' }), [ACCOUNT_FILE]: originalRaw },
      { renameAlways: 'EPERM' },
    );
    expect(await run(fake)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fake.calls.rename).toHaveLength(10);
    expect(fake.sleeps).toEqual([10, 20, 30, 40, 50, 60, 70, 80, 90]);
    expect(fake.files.get(ACCOUNT_FILE)).toBe(originalRaw);
    const tmpWrites = fake.calls.write.filter((w) => w.path.startsWith(TMP_PREFIX)).map((w) => w.path);
    expect(fake.calls.rm).toEqual(tmpWrites);
    expect([...fake.files.keys()].filter((k) => k.startsWith(TMP_PREFIX))).toEqual([]);
  });

  it('non-transient rename error (ENOENT) is not retried → STORAGE with temp cleaned', async () => {
    const fake = makeFs(
      { [USER_FILE]: JSON.stringify({ model: 'opus' }), [ACCOUNT_FILE]: JSON.stringify({}) },
      { renameAlways: 'ENOENT' },
    );
    expect(await run(fake)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fake.calls.rename).toHaveLength(1);
    expect(fake.sleeps).toEqual([]);
    expect(fake.calls.rm).toHaveLength(1);
  });

  it('write failure → STORAGE, no rename, temp cleaned', async () => {
    const fake = makeFs({ [USER_FILE]: JSON.stringify({ model: 'opus' }) }, { writeAlways: 'ENOSPC' });
    expect(await run(fake)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fake.calls.rename).toEqual([]);
    expect(fake.files.has(ACCOUNT_FILE)).toBe(false);
    expect(fake.calls.rm).toEqual([fake.calls.write[0].path]);
  });

  it('mkdir failure → STORAGE and nothing is written', async () => {
    const fake = makeFs({ [USER_FILE]: JSON.stringify({ model: 'opus' }) }, { mkdirErrors: { [ACCOUNT_DIR]: 'EACCES' } });
    expect(await run(fake)).toEqual({ ok: false, code: 'STORAGE' });
    expect(fake.calls.write).toEqual([]);
    expect(fake.calls.rename).toEqual([]);
    expect(fake.calls.rm).toEqual([]);
    expect(fake.files.has(ACCOUNT_FILE)).toBe(false);
  });
});
