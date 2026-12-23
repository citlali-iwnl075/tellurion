/**
 * S221: IPC for the "带上我自己的 Claude 设置" switch.
 *
 *   claudeUserSettings:get  ()        → ClaudeUserSettingsResult  `{ ok: true, data: { enabled } }`
 *   claudeUserSettings:set  (enabled) → ClaudeUserSettingsResult  (boolean only)
 *
 * Both handlers check the sender with `senderIs` and the exact argument count.
 * Settings live in the main-process store (`claudeUserSettings.ts`); `providers.claudeUserSettings`
 * re-reads them on every Claude CLI run.
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from './ipcGuard';
import { createClaudeUserSettingsStore, type ClaudeUserSettingsStore } from './claudeUserSettings';
import type { ClaudeUserSettingsErrorCode, ClaudeUserSettingsResult } from '../shared/claudeSettings/types';

export const CLAUDE_USER_SETTINGS_CHANNELS = {
  get: 'claudeUserSettings:get',
  set: 'claudeUserSettings:set',
} as const;

export interface ClaudeUserSettingsIpcOptions {
  userDataPath?: string;
  store?: ClaudeUserSettingsStore;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

export interface ClaudeUserSettingsIpcController {
  dispose(): void;
}

function fail(code: ClaudeUserSettingsErrorCode): ClaudeUserSettingsResult {
  return { ok: false, code };
}

export function registerClaudeUserSettingsIpc(
  getMainWindow: () => BrowserWindow | null,
  options: ClaudeUserSettingsIpcOptions = {}
): ClaudeUserSettingsIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = options.store ?? createClaudeUserSettingsStore({ userDataPath });

  registrar.handle(CLAUDE_USER_SETTINGS_CHANNELS.get, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.state();
  });

  registrar.handle(CLAUDE_USER_SETTINGS_CHANNELS.set, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    return store.set(args[0]);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(CLAUDE_USER_SETTINGS_CHANNELS.get);
      registrar.removeHandler(CLAUDE_USER_SETTINGS_CHANNELS.set);
    },
  };
}
