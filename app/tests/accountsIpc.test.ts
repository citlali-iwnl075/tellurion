// @vitest-environment node
/**
 * S344d: accounts:* IPC (main/accounts/accountsIpc.ts).
 * Covers: senderIs + argument-count checks on all six channels, read/add/remove/setLabel/setActive
 * happy paths and error pass-through, add creating <root>\<provider>\<id> + rolling back when the
 * folder cannot be created, Claude settings.json merge on add, login resolving the account's own
 * env into the official login command, and dispose removing every handler.
 */
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '' },
  ipcMain: { handle: () => undefined, removeHandler: () => undefined },
}));

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: { sender?: unknown } | null | undefined, win: { webContents?: unknown } | null | undefined) =>
    !!win && !!event && event.sender === win.webContents,
}));

import { ACCOUNTS_CHANNELS, registerAccountsIpc } from '../src/main/accounts/accountsIpc';
import { createAccountsStore, type AccountsStore } from '../src/main/accounts/store';
import { accountDir } from '../src/main/accounts/paths';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

function makeFakeIpc() {
  const handlers = new Map<string, Handler>();
  return {
    handlers,
    ipc: {
      handle: (channel: string, fn: Handler) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
  };
}

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

const WIN = { webContents: { id: 1 } };
const EVENT = { sender: WIN.webContents };
const INTRUDER = { sender: { id: 99 } };

interface Harness {
  root: string;
  store: AccountsStore;
  handlers: Map<string, Handler>;
  home: string;
  controller: { dispose(): void };
  getMainWindow: () => typeof WIN | null;
  ipc: ReturnType<typeof makeFakeIpc>['ipc'];
}

async function makeHarness(over: Partial<Parameters<typeof registerAccountsIpc>[1]> = {}): Promise<Harness> {
  const dir = await makeTemp('tellurion-accounts-ipc-');
  const root = join(dir, 'accounts');
  const home = join(dir, 'home');
  await fsp.mkdir(home, { recursive: true });
  const store = createAccountsStore({ userDataPath: dir, defaultRoot: root });
  const { handlers, ipc } = makeFakeIpc();
  const win = WIN;
  const getMainWindow = () => win as never;
  const controller = registerAccountsIpc(getMainWindow, {
    userDataPath: dir,
    store,
    ipcMain: ipc as never,
    homeDir: home,
    claudeUserSettings: { get: async () => false },
    ...over,
  });
  return { root, store, handlers, home, controller, getMainWindow, ipc };
}

function invoke(h: Harness, channel: string, ...args: unknown[]): Promise<unknown> {
  const fn = h.handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn(EVENT, ...args);
}

function invokeAs(h: Harness, channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
  const fn = h.handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn(event, ...args);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

describe('S344d accountsIpc — registration and guards', () => {
  it('registers exactly the seven accounts:* channels and dispose removes them all', async () => {
    const h = await makeHarness();
    expect([...h.handlers.keys()].sort()).toEqual(
      [
        'accounts:limits',
        'accounts:read',
        'accounts:add',
        'accounts:remove',
        'accounts:setLabel',
        'accounts:setActive',
        'accounts:login',
      ].sort(),
    );
    expect(Object.values(ACCOUNTS_CHANNELS)).toHaveLength(7);
    h.controller.dispose();
    expect(h.handlers.size).toBe(0);
    h.controller.dispose(); // idempotent
  });

  it('rejects calls from another sender with FORBIDDEN on every channel', async () => {
    const h = await makeHarness();
    const calls: Array<[string, unknown[]]> = [
      ['accounts:read', []],
      ['accounts:add', ['claude', { id: 'work', label: '工作' }]],
      ['accounts:remove', ['claude', 'work']],
      ['accounts:setLabel', ['claude', 'work', '新名字']],
      ['accounts:setActive', ['claude', 'work']],
      ['accounts:login', ['claude', 'work']],
    ];
    for (const [channel, args] of calls) {
      const result = await invokeAs(h, channel, INTRUDER, ...args);
      expect(result, channel).toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    // Nothing was written by the refused add.
    const read = await invoke(h, 'accounts:read');
    expect((read as { ok: true; data: { providers: { claude: { accounts: unknown[] } } } }).data.providers.claude.accounts).toEqual([]);
  });

  it('rejects a missing main window with FORBIDDEN', async () => {
    const h = await makeHarness();
    const dir = await makeTemp('tellurion-accounts-ipc-nowin-');
    const store = createAccountsStore({ userDataPath: dir, defaultRoot: join(dir, 'accounts') });
    const { handlers, ipc } = makeFakeIpc();
    registerAccountsIpc(() => null, { userDataPath: dir, store, ipcMain: ipc as never });
    const result = await handlers.get('accounts:read')!(EVENT);
    expect(result).toEqual({ ok: false, code: 'FORBIDDEN' });
    void h;
  });

  it('rejects wrong argument counts with INVALID on every channel', async () => {
    const h = await makeHarness();
    const bad: Array<[string, unknown[]]> = [
      ['accounts:read', ['extra']],
      ['accounts:add', ['claude']],
      ['accounts:add', ['claude', { id: 'work', label: '工作' }, 'extra']],
      ['accounts:remove', ['claude']],
      ['accounts:remove', ['claude', 'work', 'extra']],
      ['accounts:setLabel', ['claude', 'work']],
      ['accounts:setLabel', ['claude', 'work', 'x', 'extra']],
      ['accounts:setActive', ['claude']],
      ['accounts:setActive', ['claude', 'work', 'extra']],
      ['accounts:login', ['claude']],
      ['accounts:login', ['claude', 'work', 'extra']],
    ];
    for (const [channel, args] of bad) {
      const result = await invoke(h, channel, ...args);
      expect(result, `${channel} ${JSON.stringify(args)}`).toEqual({ ok: false, code: 'INVALID' });
    }
  });
});

describe('S344d accountsIpc — read / add / remove / setLabel / setActive', () => {
  it('read returns the default settings on a fresh userData folder', async () => {
    const h = await makeHarness();
    const result = (await invoke(h, 'accounts:read')) as { ok: true; data: Record<string, any> };
    expect(result.ok).toBe(true);
    expect(result.data.version).toBe(1);
    expect(result.data.root).toBe(h.root);
    expect(result.data.providers.claude).toEqual({ activeId: null, accounts: [] });
    expect(result.data.providers.codex).toEqual({ activeId: null, accounts: [] });
  });

  it('add stores the account, creates <root>\<provider>\<id> and returns the new settings', async () => {
    const h = await makeHarness();
    const result = (await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' })) as {
      ok: true;
      data: { providers: { claude: { accounts: Array<{ id: string; label: string }> } } };
    };
    expect(result.ok).toBe(true);
    expect(result.data.providers.claude.accounts).toEqual([
      expect.objectContaining({ id: 'work', label: '工作' }),
    ]);
    expect(await exists(accountDir(h.root, 'claude', 'work'))).toBe(true);
    expect(await exists(accountDir(h.root, 'codex', 'work'))).toBe(false);

    // Persisted: a fresh read sees the account.
    const again = (await invoke(h, 'accounts:read')) as {
      ok: true;
      data: { providers: { claude: { accounts: Array<{ id: string }> } } };
    };
    expect(again.data.providers.claude.accounts.map((a) => a.id)).toEqual(['work']);
  });

  it('add passes the store validation errors through (UNKNOWN_PROVIDER, INVALID)', async () => {
    const h = await makeHarness();
    expect(await invoke(h, 'accounts:add', 'gemini', { id: 'work', label: '工作' })).toEqual({
      ok: false,
      code: 'UNKNOWN_PROVIDER',
    });
    expect(await invoke(h, 'accounts:add', 'claude', { id: 'Bad_ID', label: '工作' })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await invoke(h, 'accounts:add', 'claude', { id: 'system', label: '工作' })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '   ' })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await invoke(h, 'accounts:add', 'claude', null)).toEqual({ ok: false, code: 'INVALID' });
    expect(await exists(accountDir(h.root, 'claude', 'work'))).toBe(false);
  });

  it('add rolls the account back when the account folder cannot be created', async () => {
    const dir = await makeTemp('tellurion-accounts-ipc-dirfail-');
    const root = join(dir, 'accounts');
    const store = createAccountsStore({ userDataPath: dir, defaultRoot: root });
    const failingFs = {
      lstat: (p: string) => fsp.lstat(p),
      mkdir: async () => {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      },
      realpath: (p: string) => fsp.realpath(p),
    };
    const { handlers, ipc } = makeFakeIpc();
    registerAccountsIpc(() => WIN as never, {
      userDataPath: dir,
      store,
      ipcMain: ipc as never,
      dirFs: failingFs,
      homeDir: join(dir, 'home'),
      claudeUserSettings: { get: async () => false },
    });
    const result = await handlers.get('accounts:add')!(EVENT, 'claude', { id: 'work', label: '工作' });
    expect(result).toEqual({ ok: false, code: 'STORAGE' });
    const after = (await handlers.get('accounts:read')!(EVENT)) as {
      ok: true;
      data: { providers: { claude: { accounts: Array<{ id: string }> } } };
    };
    expect(after.data.providers.claude.accounts).toEqual([]);
  });

  it('add merges ~/.claude/settings.json into a new Claude account when the switch is on', async () => {
    const dir = await makeTemp('tellurion-accounts-ipc-merge-');
    const root = join(dir, 'accounts');
    const home = join(dir, 'home');
    await fsp.mkdir(join(home, '.claude'), { recursive: true });
    await fsp.writeFile(
      join(home, '.claude', 'settings.json'),
      JSON.stringify({ theme: 'dark', apiKey: 'sk-secret', env: { KEEP: '1', ANTHROPIC_API_KEY: 'sk' } }),
      'utf8',
    );
    const store = createAccountsStore({ userDataPath: dir, defaultRoot: root });
    const { handlers, ipc } = makeFakeIpc();
    registerAccountsIpc(() => WIN as never, {
      userDataPath: dir,
      store,
      ipcMain: ipc as never,
      homeDir: home,
      claudeUserSettings: { get: async () => true },
      sleep: async () => undefined,
    });
    const result = await handlers.get('accounts:add')!(EVENT, 'claude', { id: 'work', label: '工作' });
    expect((result as { ok: boolean }).ok).toBe(true);
    const merged = JSON.parse(await fsp.readFile(join(root, 'claude', 'work', 'settings.json'), 'utf8'));
    expect(merged.theme).toBe('dark');
    expect(merged.apiKey).toBeUndefined();
    expect(merged.env).toEqual({ KEEP: '1' });
  });

  it('add does not merge settings when the switch is off, and never for Codex accounts', async () => {
    const h = await makeHarness({ claudeUserSettings: { get: async () => false } });
    await fsp.mkdir(join(h.home, '.claude'), { recursive: true });
    await fsp.writeFile(join(h.home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
    expect(((await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' })) as { ok: boolean }).ok).toBe(true);
    expect(await exists(join(accountDir(h.root, 'claude', 'work'), 'settings.json'))).toBe(false);

    const h2 = await makeHarness({ claudeUserSettings: { get: async () => true } });
    await fsp.mkdir(join(h2.home, '.claude'), { recursive: true });
    await fsp.writeFile(join(h2.home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8');
    expect(((await invoke(h2, 'accounts:add', 'codex', { id: 'gpt', label: 'GPT' })) as { ok: boolean }).ok).toBe(true);
    expect(await exists(join(accountDir(h2.root, 'codex', 'gpt'), 'settings.json'))).toBe(false);
  });

  it('remove deletes the entry from settings and reports unknown ids', async () => {
    const h = await makeHarness();
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    const removed = (await invoke(h, 'accounts:remove', 'claude', 'work')) as {
      ok: true;
      data: { providers: { claude: { accounts: unknown[] } } };
    };
    expect(removed.ok).toBe(true);
    expect(removed.data.providers.claude.accounts).toEqual([]);
    expect(await invoke(h, 'accounts:remove', 'claude', 'work')).toEqual({ ok: false, code: 'UNKNOWN_ACCOUNT' });
    expect(await invoke(h, 'accounts:remove', 'claude', 'Bad_ID')).toEqual({ ok: false, code: 'INVALID' });
  });

  it('setLabel renames an account and validates the label', async () => {
    const h = await makeHarness();
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    const renamed = (await invoke(h, 'accounts:setLabel', 'claude', 'work', ' 新工作 ')) as {
      ok: true;
      data: { providers: { claude: { accounts: Array<{ id: string; label: string }> } } };
    };
    expect(renamed.ok).toBe(true);
    expect(renamed.data.providers.claude.accounts[0].label).toBe('新工作');
    expect(await invoke(h, 'accounts:setLabel', 'claude', 'work', '   ')).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke(h, 'accounts:setLabel', 'claude', 'missing', 'x')).toEqual({
      ok: false,
      code: 'UNKNOWN_ACCOUNT',
    });
  });

  it('setActive selects an account, accepts null for 系统默认 and rejects unknown ids', async () => {
    const h = await makeHarness();
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    const active = (await invoke(h, 'accounts:setActive', 'claude', 'work')) as {
      ok: true;
      data: { providers: { claude: { activeId: string | null } } };
    };
    expect(active.ok).toBe(true);
    expect(active.data.providers.claude.activeId).toBe('work');

    const back = (await invoke(h, 'accounts:setActive', 'claude', null)) as {
      ok: true;
      data: { providers: { claude: { activeId: string | null } } };
    };
    expect(back.data.providers.claude.activeId).toBeNull();
    expect(await invoke(h, 'accounts:setActive', 'claude', 'missing')).toEqual({
      ok: false,
      code: 'UNKNOWN_ACCOUNT',
    });
    expect(await invoke(h, 'accounts:setActive', 'gemini', null)).toEqual({
      ok: false,
      code: 'UNKNOWN_PROVIDER',
    });
  });
});

describe('S344d accountsIpc — login', () => {
  function makeLoginDeps() {
    const spawns: Array<{ command: string; args: string[]; env: Record<string, string> }> = [];
    let fail = false;
    const deps = {
      platform: 'win32',
      comspec: 'cmd.exe',
      baseEnv: { Path: 'C:\\Windows' } as Record<string, string>,
      spawn: vi.fn((command: string, args: string[], options: { env?: Record<string, string> }) => {
        spawns.push({ command, args, env: options.env ?? {} });
        const listeners: Record<string, Array<() => void>> = {};
        const child = {
          once(event: string, cb: () => void) {
            (listeners[event] ??= []).push(cb);
          },
          unref() {
            /* nothing */
          },
        };
        queueMicrotask(() => {
          if (fail) for (const cb of listeners.error ?? []) cb();
          else for (const cb of listeners.spawn ?? []) cb();
        });
        return child as never;
      }),
    };
    return { deps, spawns, setFail: (value: boolean) => (fail = value) };
  }

  it('login opens the official command with that account own env (claude)', async () => {
    const login = makeLoginDeps();
    const h = await makeHarness({ loginDeps: login.deps as never });
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    const result = await invoke(h, 'accounts:login', 'claude', 'work');
    expect(result).toEqual({ ok: true, data: null });
    expect(login.spawns).toHaveLength(1);
    expect(login.spawns[0].command).toBe('cmd.exe');
    expect(login.spawns[0].args).toEqual(['/d', '/k', 'claude', 'auth', 'login']);
    expect(login.spawns[0].env.CLAUDE_CONFIG_DIR).toBe(accountDir(h.root, 'claude', 'work'));
    expect(login.spawns[0].env.CODEX_HOME).toBeUndefined();
  });

  it('login for a non-active account still uses that account folder, not the active one', async () => {
    const login = makeLoginDeps();
    const h = await makeHarness({ loginDeps: login.deps as never });
    await invoke(h, 'accounts:add', 'codex', { id: 'gpt', label: 'GPT' });
    await invoke(h, 'accounts:add', 'codex', { id: 'other', label: '另一个' });
    await invoke(h, 'accounts:setActive', 'codex', 'other');
    const result = await invoke(h, 'accounts:login', 'codex', 'gpt');
    expect(result).toEqual({ ok: true, data: null });
    expect(login.spawns[0].args).toEqual(['/d', '/k', 'codex', 'login']);
    expect(login.spawns[0].env.CODEX_HOME).toBe(accountDir(h.root, 'codex', 'gpt'));
    expect(login.spawns[0].env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('login rejects unknown provider, malformed id and unknown account before spawning', async () => {
    const login = makeLoginDeps();
    const h = await makeHarness({ loginDeps: login.deps as never });
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    expect(await invoke(h, 'accounts:login', 'gemini', 'work')).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    expect(await invoke(h, 'accounts:login', 'claude', 'Bad_ID')).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke(h, 'accounts:login', 'claude', 42)).toEqual({ ok: false, code: 'INVALID' });
    expect(await invoke(h, 'accounts:login', 'claude', 'missing')).toEqual({ ok: false, code: 'UNKNOWN_ACCOUNT' });
    expect(await invoke(h, 'accounts:login', 'codex', 'work')).toEqual({ ok: false, code: 'UNKNOWN_ACCOUNT' });
    expect(login.spawns).toHaveLength(0);
  });

  it('login surfaces UNAVAILABLE when the window cannot be spawned', async () => {
    const login = makeLoginDeps();
    login.setFail(true);
    const h = await makeHarness({ loginDeps: login.deps as never });
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    const result = await invoke(h, 'accounts:login', 'claude', 'work');
    expect(result).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });
});

describe('S404: running out of quota', () => {
  const UNTIL = Date.now() + 3_600_000;
  /** A service that holds partners until released, exactly as partner_limit.rs does. */
  function makeService(partners = ['claude']) {
    let held = partners.map((partnerId) => ({ partnerId, until: UNTIL, version: 3 }));
    const request = vi.fn(async (path: string, _method?: string, body?: any) => {
      if (path === '/v1/internal/partner-limits') return held;
      const before = held.length;
      held = held.filter((h) => !(h.partnerId === body.partnerId && h.until === body.until && h.version === body.version));
      return held.length < before;
    });
    return { request, hold: (partnerId: string) => { held.push({ partnerId, until: UNTIL, version: 1 }); }, held: () => held.map((h) => h.partnerId) };
  }
  const limits = async (h: Harness) => ((await invoke(h, 'accounts:limits')) as any).data;

  it('offers the other accounts, and nothing when there is no other account', async () => {
    const service = makeService(['claude', 'codex', 'gemini']);
    const h = await makeHarness({ service: () => service as never });
    expect(await limits(h)).toEqual([]);
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    expect(await limits(h)).toEqual([{ provider: 'claude', until: UNTIL, key: `claude:3:${UNTIL}`, options: [{ id: 'work', label: '工作' }] }]);
  });

  it('switching ends only that partner\'s wait and does not offer the used-up account again', async () => {
    const service = makeService(['claude', 'codex']);
    const h = await makeHarness({ service: () => service as never });
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    expect(await invoke(h, 'accounts:setActive', 'claude', 'work')).toMatchObject({ ok: true });
    expect(service.held()).toEqual(['codex']);
    service.hold('claude');
    expect(await limits(h)).toEqual([]);
  });

  it('choosing the same account, or a change that fails, keeps the wait', async () => {
    const service = makeService();
    const h = await makeHarness({ service: () => service as never });
    await invoke(h, 'accounts:setActive', 'claude', null);
    await invoke(h, 'accounts:setActive', 'claude', 'missing');
    expect(service.held()).toEqual(['claude']);
  });

  it('removing the account in use ends its wait too', async () => {
    const service = makeService([]);
    const h = await makeHarness({ service: () => service as never });
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    await invoke(h, 'accounts:setActive', 'claude', 'work');
    service.hold('claude');
    await invoke(h, 'accounts:remove', 'claude', 'work');
    expect(service.held()).toEqual([]);
  });

  it('still switches while the service is down', async () => {
    const h = await makeHarness({ service: () => ({ request: async () => { throw new Error('down'); } }) as never });
    await invoke(h, 'accounts:add', 'claude', { id: 'work', label: '工作' });
    expect(await invoke(h, 'accounts:setActive', 'claude', 'work')).toMatchObject({ ok: true, data: { providers: { claude: { activeId: 'work' } } } });
    expect(await limits(h)).toEqual([]);
  });
});
