/**
 * S344d: 多账号 IPC（`accounts:*`）。
 *
 *   accounts:read      ()                         → AccountsIpcResult<AccountsSettings>
 *   accounts:add       (provider, { id, label })  → AccountsIpcResult<AccountsSettings>
 *   accounts:remove    (provider, id)             → AccountsIpcResult<AccountsSettings>
 *   accounts:setLabel  (provider, id, label)      → AccountsIpcResult<AccountsSettings>
 *   accounts:setActive (provider, id | null)      → AccountsIpcResult<AccountsSettings>
 *   accounts:login     (provider, id)             → AccountsIpcResult<null>
 *   accounts:limits    ()                         → AccountsIpcResult<AccountLimit[]>
 *
 * S404: 额度用完后服务会让该伙伴等到重置。换了账号，那段等待就不再适用，所以 setActive / remove
 * 真的改变了当前账号时，解除换之前读到的那一次等待（新账号之后的失败不受影响）。
 *
 * 写法照 aboutMeIpc.ts：每个 handler 先用 `senderIs` 验寄件者，再检查参数个数；provider、id、
 * label、input 的格式规则由 store（accounts.json 唯一写入口）再验一次。
 * add 成功后建 `<root>\<provider>\<id>` 资料夹（assertAccountDir create:true，失败就把刚写的
 * 条目收回去）；新增 Claude 账号时顺手把 `~/.claude/settings.json` 的非机密键合并进新账号的
 * settings.json（claudeUserSettings 开关没开或来源档不存在时 mergeClaudeSettings 会直接跳过）。
 * login 只开该账号的官方登录窗口（见 loginLaunch.ts），不读输出、不碰凭证。
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { createClaudeUserSettingsStore, type ClaudeUserSettingsStore } from '../claudeUserSettings';
import {
  isAccountProvider,
  isValidAccountId,
  type AccountLimit,
  type AccountProvider,
  type AccountsIpcErrorCode,
  type AccountsIpcResult,
  type AccountsSettings,
} from '../../shared/accounts/types';
import {
  accountDir,
  accountEnv,
  assertAccountDir,
  defaultAccountsDirFs,
  type AccountEnv,
  type AccountsDirFs,
} from './paths';
import { launchLogin, type LoginLaunchDeps } from './loginLaunch';
import { mergeClaudeSettings, type MergeSettingsFs } from './mergeSettings';
import { sharedAccountsStore } from './sharedStore';
import type { AccountsStore } from './store';
import type { LocalClient } from '../../../../protocol/local.mjs';

export const ACCOUNTS_CHANNELS = {
  read: 'accounts:read',
  add: 'accounts:add',
  remove: 'accounts:remove',
  setLabel: 'accounts:setLabel',
  setActive: 'accounts:setActive',
  login: 'accounts:login',
  limits: 'accounts:limits',
} as const;

export type AccountsIpcChannel = (typeof ACCOUNTS_CHANNELS)[keyof typeof ACCOUNTS_CHANNELS];

export interface AccountsIpcOptions {
  /** Electron userData folder; defaults to `app.getPath('userData')`. */
  userDataPath?: string;
  /** Override the shared store (tests). Defaults to the process-wide `sharedAccountsStore(userDataPath)`. */
  store?: AccountsStore;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  /** fs used for creating/checking the account directory on add. */
  dirFs?: AccountsDirFs;
  /** fs used for the Claude settings.json merge on add. */
  mergeFs?: MergeSettingsFs;
  /** Home folder that contains `.claude/settings.json` (injectable for tests). */
  homeDir?: string;
  /** 「带上我自己的 Claude 设置」开关；defaults to `<userData>/claude-user-settings.json`. */
  claudeUserSettings?: Pick<ClaudeUserSettingsStore, 'get'>;
  /** Injectable sleep passed to the Claude settings merge. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected spawn/platform/baseEnv for `login` (tests). */
  loginDeps?: LoginLaunchDeps;
  /** S404: the running local service, or null while it is down. */
  service?: () => Pick<LocalClient, 'request'> | null;
}

interface Hold { partnerId: string; until: number; version: number }

export interface AccountsIpcController {
  dispose(): void;
}

function fail(code: AccountsIpcErrorCode): AccountsIpcResult<never> {
  return { ok: false, code };
}

export function registerAccountsIpc(
  getMainWindow: () => BrowserWindow | null,
  options: AccountsIpcOptions = {}
): AccountsIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = options.store ?? sharedAccountsStore(userDataPath);
  const dirFs = options.dirFs ?? defaultAccountsDirFs;
  const homeDir = options.homeDir ?? homedir();
  const claudeUserSettings = options.claudeUserSettings ?? createClaudeUserSettingsStore({ userDataPath });

  /** Accounts that ran out while in use, until their reset. Kept in memory: only used to not offer them. */
  const usedUp: Record<AccountProvider, Map<string | null, number>> = { claude: new Map(), codex: new Map() };

  async function holds(): Promise<Hold[]> {
    try {
      return (await options.service?.()?.request('/v1/internal/partner-limits')) ?? [];
    } catch {
      return [];
    }
  }

  /** Runs a change and, when it moved the provider to another account, ends the old account's wait. */
  async function switching(
    provider: unknown,
    change: () => Promise<AccountsIpcResult<AccountsSettings>>,
  ): Promise<AccountsIpcResult<AccountsSettings>> {
    if (!isAccountProvider(provider)) return change();
    const before = await store.read();
    // Read first: a failure on the new account must never be released by this.
    const hold = (await holds()).find((h) => h.partnerId === provider);
    const result = await change();
    if (!before.ok || !result.ok || !hold) return result;
    const old = before.data.providers[provider].activeId;
    if (old === result.data.providers[provider].activeId) return result;
    usedUp[provider].set(old, hold.until);
    try {
      await options.service?.()?.request('/v1/internal/partner-limits/release', 'POST', {
        partnerId: provider, until: hold.until, version: hold.version,
      });
    } catch { /* the account did change; the message still goes out at the old reset time */ }
    return result;
  }

  registrar.handle(ACCOUNTS_CHANNELS.limits, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    const settings = await store.read();
    if (!settings.ok) return settings;
    const now = Date.now();
    const data: AccountLimit[] = [];
    for (const hold of await holds()) {
      const provider = hold.partnerId;
      if (!isAccountProvider(provider)) continue;
      const { activeId, accounts } = settings.data.providers[provider];
      const choices = [{ id: null, label: '' }, ...accounts.map(({ id, label }) => ({ id, label }))]
        .filter(({ id }) => id !== activeId && (usedUp[provider].get(id) ?? 0) <= now);
      if (choices.length) data.push({ provider, until: hold.until, key: `${provider}:${hold.version}:${hold.until}`, options: choices });
    }
    return { ok: true, data };
  });

  registrar.handle(ACCOUNTS_CHANNELS.read, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.read();
  });

  registrar.handle(ACCOUNTS_CHANNELS.add, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    const [provider, input] = args;
    const added = await store.add(provider, input);
    if (!added.ok) return added;
    if (!isAccountProvider(provider)) return added; // store already validated; keeps TS happy
    const id = (input as { id: string }).id;
    const dirResult = await assertAccountDir(dirFs, added.data.root, provider, id, { create: true });
    if (!dirResult.ok) {
      // 建资料夹失败：把刚写进 accounts.json 的条目收回去，避免清单指向不存在的资料夹（尽力而为）。
      try {
        await store.remove(provider, id);
      } catch {
        /* rollback is best-effort */
      }
      return dirResult;
    }
    if (provider === 'claude') {
      try {
        const enabled = await claudeUserSettings.get();
        await mergeClaudeSettings({
          userSettingsPath: join(homeDir, '.claude', 'settings.json'),
          accountDir: dirResult.data,
          enabled,
          fs: options.mergeFs,
          sleep: options.sleep,
        });
      } catch {
        /* 合并失败不挡新增账号：账号与资料夹已经建好 */
      }
    }
    return added;
  });

  registrar.handle(ACCOUNTS_CHANNELS.remove, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    return switching(args[0], () => store.remove(args[0], args[1]));
  });

  registrar.handle(ACCOUNTS_CHANNELS.setLabel, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 3) return fail('INVALID');
    return store.setLabel(args[0], args[1], args[2]);
  });

  registrar.handle(ACCOUNTS_CHANNELS.setActive, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    return switching(args[0], () => store.setActive(args[0], args[1]));
  });

  registrar.handle(ACCOUNTS_CHANNELS.login, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    const [provider, id] = args;
    if (!isAccountProvider(provider)) return fail('UNKNOWN_PROVIDER');
    if (typeof id !== 'string' || !isValidAccountId(id)) return fail('INVALID');
    const settings = await store.read();
    if (!settings.ok) return settings;
    const accounts = settings.data.providers[provider].accounts;
    if (!accounts.some((entry) => entry.id === id)) return fail('UNKNOWN_ACCOUNT');
    let env: AccountEnv;
    try {
      env = accountEnv(provider, accountDir(settings.data.root, provider, id));
    } catch {
      return fail('INVALID');
    }
    return launchLogin(provider, env, options.loginDeps);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(ACCOUNTS_CHANNELS.read);
      registrar.removeHandler(ACCOUNTS_CHANNELS.add);
      registrar.removeHandler(ACCOUNTS_CHANNELS.remove);
      registrar.removeHandler(ACCOUNTS_CHANNELS.setLabel);
      registrar.removeHandler(ACCOUNTS_CHANNELS.setActive);
      registrar.removeHandler(ACCOUNTS_CHANNELS.login);
      registrar.removeHandler(ACCOUNTS_CHANNELS.limits);
    },
  };
}
