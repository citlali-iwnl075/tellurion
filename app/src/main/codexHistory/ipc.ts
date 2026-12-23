/**
 * S424: IPC for the "Codex history" choice in the partners card.
 *
 *   codexHistory:get ()     → CodexHistoryResult
 *   codexHistory:set (mode) → CodexHistoryResult
 *
 * Both check the sender and the exact argument count. The partner is always the built-in
 * Codex one, so the page never picks an id. The service re-reads the same file on every run.
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import type { CodexHistoryErrorCode, CodexHistoryResult } from '../../shared/codexHistory/types';
import { createCodexHistorySettingsStore, type CodexHistorySettingsStore } from './settings';

export const CODEX_HISTORY_CHANNELS = { get: 'codexHistory:get', set: 'codexHistory:set' } as const;
export const CODEX_HISTORY_PARTNER_ID = 'codex';

export interface CodexHistoryIpcOptions {
  userDataPath?: string;
  store?: Pick<CodexHistorySettingsStore, 'get' | 'set'>;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

const fail = (code: CodexHistoryErrorCode): CodexHistoryResult => ({ ok: false, code });

export function registerCodexHistoryIpc(
  getMainWindow: () => BrowserWindow | null,
  options: CodexHistoryIpcOptions = {}
): { dispose(): void } {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const store =
    options.store ?? createCodexHistorySettingsStore({ userDataPath: options.userDataPath ?? app.getPath('userData') });

  registrar.handle(CODEX_HISTORY_CHANNELS.get, async (event, ...args): Promise<CodexHistoryResult> => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return { ok: true, mode: await store.get(CODEX_HISTORY_PARTNER_ID) };
  });

  registrar.handle(CODEX_HISTORY_CHANNELS.set, async (event, ...args): Promise<CodexHistoryResult> => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    return store.set(CODEX_HISTORY_PARTNER_ID, args[0]);
  });

  return {
    dispose() {
      registrar.removeHandler(CODEX_HISTORY_CHANNELS.get);
      registrar.removeHandler(CODEX_HISTORY_CHANNELS.set);
    },
  };
}
