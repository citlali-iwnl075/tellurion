/**
 * S344c: 多账号「登录」——在新的终端窗口里叫出官方登录命令，并带上该账号的环境变量。
 *
 * 官方登录子命令（S344b 在本机只看说明、不登录查证过）：
 * - `claude --help` / `claude auth --help` 都有输出 → 官方子命令 `claude auth login`（另有 `claude auth logout/status`）。
 * - `codex --help` / `codex login --help` 都有输出 → 官方子命令 `codex login`（另有 `codex login status/logout`）。
 * 若将来某版帮助里没有这两个子命令，就退回交互式 `claude`，让用户在窗口里输入 `/login`（见 LOGIN_COMMANDS）。
 *
 * 只开窗口：不读子进程输出、不拉 token、不碰凭证文件；stdout/stderr 全部丢弃（stdio: 'ignore'）。
 * 窗口继承系统 default 的环境，再合入该账号那一个白名单键（CLAUDE_CONFIG_DIR 或 CODEX_HOME），
 * 让官方命令把登录结果写进该账号自己的目录（<root>\claude\<id> 或 <root>\codex\<id>）。
 * 系统默认账号（env = null）不注入任何键，沿用 ~/.claude、~/.codex。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { isAccountProvider, type AccountProvider, type AccountsResult } from '../../shared/accounts/types';

/** 官方登录子命令：claude → `claude auth login`；codex → `codex login`。 */
export const LOGIN_COMMANDS: Record<AccountProvider, { command: string; args: readonly string[] }> = {
  claude: { command: 'claude', args: ['auth', 'login'] },
  codex: { command: 'codex', args: ['login'] },
};

/** 每个 provider 唯一允许注入的环境变量键。 */
export const LOGIN_ENV_KEY: Record<AccountProvider, 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'> = {
  claude: 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
};

export interface LoginSpawnOptions {
  env: NodeJS.ProcessEnv;
  detached: true;
  stdio: 'ignore';
  windowsHide: false;
  shell: false;
}

/** spawn 回传物只需要这两个事件（方便测试注入假子进程）。 */
export interface LoginChild {
  once(event: 'spawn' | 'error', listener: (...args: unknown[]) => void): unknown;
  unref?: () => void;
}

export interface LoginLaunchDeps {
  platform?: NodeJS.Platform;
  comspec?: string;
  baseEnv?: NodeJS.ProcessEnv;
  spawn?: (command: string, args: string[], options: LoginSpawnOptions) => LoginChild;
}

export interface LoginPlan {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * 登录用 env 只收该 provider 自己那一个白名单键，值必须是绝对路径（非空字串、≤1024、无 NUL/换行）。
 * null / undefined / 空物件 = 系统默认（不注入）。多余键、别的 provider 的键、相对路径 → INVALID。
 */
export function pickLoginEnv(provider: unknown, env: unknown): AccountsResult<Record<string, string> | null> {
  if (!isAccountProvider(provider)) return { ok: false, code: 'UNKNOWN_PROVIDER' };
  if (env === null || env === undefined) return { ok: true, data: null };
  if (typeof env !== 'object' || Array.isArray(env)) return { ok: false, code: 'INVALID' };
  const record = env as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return { ok: true, data: null };
  const key = LOGIN_ENV_KEY[provider];
  if (keys.length !== 1 || keys[0] !== key) return { ok: false, code: 'INVALID' };
  const value = record[key];
  if (typeof value !== 'string' || !value || value.length > 1024 || /[\0\r\n]/.test(value)) {
    return { ok: false, code: 'INVALID' };
  }
  if (!isAbsolute(value)) return { ok: false, code: 'INVALID' };
  return { ok: true, data: { [key]: value } };
}

/**
 * 组出开窗口要用的命令与环境（不起进程，方便测）。
 * Windows：`cmd.exe /d /k claude auth login`（cmd /d 不跑 AutoRun；/k 让登录结束或报错后窗口留着给用户看）。
 * 直接传参数数组、不拼 shell 字串；每个 token 都是固定字面值，没有用户输入。
 * 其它平台还没接终端窗口，回 UNAVAILABLE。
 */
export function buildLoginPlan(
  provider: unknown,
  env: unknown,
  deps: LoginLaunchDeps = {},
): AccountsResult<LoginPlan> {
  if (!isAccountProvider(provider)) return { ok: false, code: 'UNKNOWN_PROVIDER' };
  const picked = pickLoginEnv(provider, env);
  if (!picked.ok) return picked;
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') return { ok: false, code: 'UNAVAILABLE' };
  const merged: NodeJS.ProcessEnv = { ...(deps.baseEnv ?? process.env) };
  if (picked.data) Object.assign(merged, picked.data);
  const login = LOGIN_COMMANDS[provider];
  const comspec = deps.comspec || merged.ComSpec || 'cmd.exe';
  return {
    ok: true,
    data: {
      command: comspec,
      args: ['/d', '/k', login.command, ...login.args],
      env: merged,
    },
  };
}

/**
 * 打开登录窗口。成功只表示窗口已起来（子进程 spawn 事件），不读输出、不读凭证。
 * 与同一账号 run 的互斥（BUSY）由之后接入的 IPC 决定，不在本档。
 */
export function launchLogin(
  provider: unknown,
  env: unknown,
  deps: LoginLaunchDeps = {},
): Promise<AccountsResult<null>> {
  if (!isAccountProvider(provider)) return Promise.resolve({ ok: false, code: 'UNKNOWN_PROVIDER' });
  const plan = buildLoginPlan(provider, env, deps);
  if (!plan.ok) return Promise.resolve(plan);
  const spawnFn =
    deps.spawn ??
    ((command: string, args: string[], options: LoginSpawnOptions) =>
      nodeSpawn(command, args, options) as unknown as LoginChild);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: AccountsResult<null>) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: LoginChild;
    try {
      child = spawnFn(plan.data.command, plan.data.args, {
        env: plan.data.env,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        shell: false,
      });
    } catch {
      finish({ ok: false, code: 'UNAVAILABLE' });
      return;
    }
    child.once('spawn', () => {
      try {
        child.unref?.();
      } catch {
        /* 子进程已脱离，unref 失败不影响窗口 */
      }
      finish({ ok: true, data: null });
    });
    child.once('error', () => finish({ ok: false, code: 'UNAVAILABLE' }));
  });
}
