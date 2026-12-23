// @vitest-environment node
/**
 * S344c: login window launcher (`app/src/main/accounts/loginLaunch.ts`).
 *
 * - Official subcommands: `claude auth login` and `codex login`.
 * - Only the account's own env key is injected (CLAUDE_CONFIG_DIR for claude, CODEX_HOME for codex);
 *   null env = system default, nothing injected.
 * - Windows plan: cmd.exe /d /k <command> <args...> as an argument array (no shell string building).
 * - launchLogin resolves ok after the child 'spawn' event and unrefs it; spawn errors map to UNAVAILABLE.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  LOGIN_COMMANDS,
  LOGIN_ENV_KEY,
  buildLoginPlan,
  launchLogin,
  pickLoginEnv,
  type LoginChild,
  type LoginLaunchDeps,
  type LoginSpawnOptions,
} from '../src/main/accounts/loginLaunch';

const CLAUDE_DIR = 'D:\\Tellurion\\accounts\\claude\\work';
const CODEX_DIR = 'D:\\Tellurion\\accounts\\codex\\work';
const COMSpec = 'C:\\Windows\\System32\\cmd.exe';
const BASE_ENV: NodeJS.ProcessEnv = { ComSpec: COMSpec, PATH: 'C:\\Windows\\System32' };

interface FakeChild {
  child: LoginChild;
  emit: (event: 'spawn' | 'error', ...args: unknown[]) => void;
  unref: ReturnType<typeof vi.fn>;
}

function makeFakeChild(): FakeChild {
  const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
  const unref = vi.fn();
  const child: LoginChild = {
    once(event, listener) {
      (handlers[event] ??= []).push(listener);
      return child;
    },
    unref,
  };
  return {
    child,
    unref,
    emit: (event, ...args) => {
      for (const listener of handlers[event] ?? []) listener(...args);
    },
  };
}

describe('S344c login commands', () => {
  it('uses the official subcommands verified from --help on this machine', () => {
    // `claude auth --help` → `claude auth login`; `codex login --help` → `codex login`.
    expect(LOGIN_COMMANDS.claude).toEqual({ command: 'claude', args: ['auth', 'login'] });
    expect(LOGIN_COMMANDS.codex).toEqual({ command: 'codex', args: ['login'] });
    expect(LOGIN_ENV_KEY).toEqual({ claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' });
  });
});

describe('S344c pickLoginEnv', () => {
  it('accepts the provider own env key with an absolute path', () => {
    expect(pickLoginEnv('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toEqual({
      ok: true,
      data: { CLAUDE_CONFIG_DIR: CLAUDE_DIR },
    });
    expect(pickLoginEnv('codex', { CODEX_HOME: CODEX_DIR })).toEqual({
      ok: true,
      data: { CODEX_HOME: CODEX_DIR },
    });
  });

  it('treats null, undefined and {} as 系统默认 (no injection)', () => {
    for (const env of [null, undefined, {}]) {
      expect(pickLoginEnv('claude', env)).toEqual({ ok: true, data: null });
      expect(pickLoginEnv('codex', env)).toEqual({ ok: true, data: null });
    }
  });

  it('rejects unknown providers', () => {
    expect(pickLoginEnv('gemini', null)).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    expect(pickLoginEnv(null, { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
  });

  it('rejects the other provider key, extra keys and non-object env', () => {
    const bad: unknown[] = [
      { CODEX_HOME: CODEX_DIR },
      { CLAUDE_CONFIG_DIR: CLAUDE_DIR, CODEX_HOME: CODEX_DIR },
      { CLAUDE_CONFIG_DIR: CLAUDE_DIR, PATH: 'C:\\evil' },
      'D:\\Tellurion\\accounts\\claude\\work',
      [CLAUDE_DIR],
      42,
    ];
    for (const env of bad) {
      expect(pickLoginEnv('claude', env), JSON.stringify(env)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(pickLoginEnv('codex', { CLAUDE_CONFIG_DIR: CLAUDE_DIR })).toEqual({ ok: false, code: 'INVALID' });
  });

  it('rejects relative, empty, over-long, newline or non-string values', () => {
    const bad: unknown[] = [
      { CLAUDE_CONFIG_DIR: 'relative\\dir' },
      { CLAUDE_CONFIG_DIR: '' },
      { CLAUDE_CONFIG_DIR: 42 },
      { CLAUDE_CONFIG_DIR: `D:\\${'a'.repeat(1100)}` },
      { CLAUDE_CONFIG_DIR: 'D:\\a\nb' },
      { CLAUDE_CONFIG_DIR: 'D:\\a\0b' },
    ];
    for (const env of bad) {
      expect(pickLoginEnv('claude', env), JSON.stringify(env)).toEqual({ ok: false, code: 'INVALID' });
    }
  });
});

describe('S344c buildLoginPlan', () => {
  it('builds cmd.exe /d /k claude auth login with CLAUDE_CONFIG_DIR on Windows', () => {
    const plan = buildLoginPlan('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }, {
      platform: 'win32',
      baseEnv: BASE_ENV,
    });
    expect(plan).toEqual({
      ok: true,
      data: {
        command: COMSpec,
        args: ['/d', '/k', 'claude', 'auth', 'login'],
        env: { ComSpec: COMSpec, PATH: 'C:\\Windows\\System32', CLAUDE_CONFIG_DIR: CLAUDE_DIR },
      },
    });
  });

  it('builds cmd.exe /d /k codex login with CODEX_HOME on Windows', () => {
    const plan = buildLoginPlan('codex', { CODEX_HOME: CODEX_DIR }, {
      platform: 'win32',
      baseEnv: BASE_ENV,
    });
    expect(plan).toEqual({
      ok: true,
      data: {
        command: COMSpec,
        args: ['/d', '/k', 'codex', 'login'],
        env: { ComSpec: COMSpec, PATH: 'C:\\Windows\\System32', CODEX_HOME: CODEX_DIR },
      },
    });
  });

  it('系统默认 (env null) injects no account env at all', () => {
    const plan = buildLoginPlan('claude', null, { platform: 'win32', baseEnv: BASE_ENV });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.data.args).toEqual(['/d', '/k', 'claude', 'auth', 'login']);
      expect('CLAUDE_CONFIG_DIR' in plan.data.env).toBe(false);
      expect('CODEX_HOME' in plan.data.env).toBe(false);
    }
  });

  it('uses the injected comspec first, then baseEnv.ComSpec, then cmd.exe', () => {
    const withComspec = buildLoginPlan('claude', null, {
      platform: 'win32',
      comspec: 'D:\\Custom\\cmd.exe',
      baseEnv: BASE_ENV,
    });
    expect(withComspec.ok && withComspec.data.command).toBe('D:\\Custom\\cmd.exe');

    const fromEnv = buildLoginPlan('claude', null, { platform: 'win32', baseEnv: BASE_ENV });
    expect(fromEnv.ok && fromEnv.data.command).toBe(COMSpec);

    const fallback = buildLoginPlan('claude', null, { platform: 'win32', baseEnv: {} });
    expect(fallback.ok && fallback.data.command).toBe('cmd.exe');
  });

  it('does not mutate the injected baseEnv', () => {
    const baseEnv: NodeJS.ProcessEnv = { ...BASE_ENV };
    buildLoginPlan('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }, { platform: 'win32', baseEnv });
    expect(baseEnv).toEqual(BASE_ENV);
  });

  it('reports UNAVAILABLE on non-Windows and passes through provider/env errors', () => {
    expect(buildLoginPlan('claude', null, { platform: 'linux' })).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(buildLoginPlan('claude', null, { platform: 'darwin' })).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(buildLoginPlan('gemini', null, { platform: 'win32' })).toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    expect(buildLoginPlan('claude', { CODEX_HOME: CODEX_DIR }, { platform: 'win32' })).toEqual({
      ok: false,
      code: 'INVALID',
    });
  });
});

describe('S344c launchLogin', () => {
  function setup(child: FakeChild = makeFakeChild()) {
    const calls: Array<{ command: string; args: string[]; options: LoginSpawnOptions }> = [];
    const spawn = vi.fn((command: string, args: string[], options: LoginSpawnOptions) => {
      calls.push({ command, args, options });
      return child.child;
    });
    const deps: LoginLaunchDeps = { platform: 'win32', baseEnv: BASE_ENV, spawn };
    return { child, calls, spawn, deps };
  }

  it('spawns a detached, visible, ignored-stdio command window and resolves ok on spawn', async () => {
    const { child, calls, deps } = setup();
    const pending = launchLogin('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }, deps);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe(COMSpec);
    expect(calls[0].args).toEqual(['/d', '/k', 'claude', 'auth', 'login']);
    expect(calls[0].options).toEqual({
      env: { ComSpec: COMSpec, PATH: 'C:\\Windows\\System32', CLAUDE_CONFIG_DIR: CLAUDE_DIR },
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      shell: false,
    });
    child.emit('spawn');
    await expect(pending).resolves.toEqual({ ok: true, data: null });
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('spawns codex login for the codex provider', async () => {
    const { child, calls, deps } = setup();
    const pending = launchLogin('codex', { CODEX_HOME: CODEX_DIR }, deps);
    expect(calls[0].args).toEqual(['/d', '/k', 'codex', 'login']);
    expect(calls[0].options.env.CODEX_HOME).toBe(CODEX_DIR);
    expect(calls[0].options.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    child.emit('spawn');
    await expect(pending).resolves.toEqual({ ok: true, data: null });
  });

  it('系统默认 (env null) launches without any account env', async () => {
    const { child, calls, deps } = setup();
    const pending = launchLogin('claude', null, deps);
    expect('CLAUDE_CONFIG_DIR' in calls[0].options.env).toBe(false);
    expect('CODEX_HOME' in calls[0].options.env).toBe(false);
    child.emit('spawn');
    await expect(pending).resolves.toEqual({ ok: true, data: null });
  });

  it('maps a child error event to UNAVAILABLE and does not unref', async () => {
    const { child, deps } = setup();
    const pending = launchLogin('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }, deps);
    child.emit('error', new Error('ENOENT'));
    await expect(pending).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(child.unref).not.toHaveBeenCalled();
  });

  it('maps a synchronous spawn throw to UNAVAILABLE', async () => {
    const deps: LoginLaunchDeps = {
      platform: 'win32',
      baseEnv: BASE_ENV,
      spawn: () => {
        throw new Error('spawn EACCES');
      },
    };
    await expect(launchLogin('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }, deps)).resolves.toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
  });

  it('settles only once even if spawn is followed by an error', async () => {
    const { child, deps } = setup();
    const pending = launchLogin('claude', { CLAUDE_CONFIG_DIR: CLAUDE_DIR }, deps);
    child.emit('spawn');
    child.emit('error', new Error('late'));
    await expect(pending).resolves.toEqual({ ok: true, data: null });
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('rejects bad provider / bad env / non-Windows before spawning', async () => {
    const { spawn, deps } = setup();
    await expect(launchLogin('gemini', null, deps)).resolves.toEqual({ ok: false, code: 'UNKNOWN_PROVIDER' });
    await expect(launchLogin('claude', { CODEX_HOME: CODEX_DIR }, deps)).resolves.toEqual({
      ok: false,
      code: 'INVALID',
    });
    await expect(
      launchLogin('claude', null, { platform: 'linux', baseEnv: BASE_ENV, spawn }),
    ).resolves.toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(spawn).not.toHaveBeenCalled();
  });
});
