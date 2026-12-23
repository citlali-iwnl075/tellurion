/**
 * S239: IPC for the "值班模型" (on-duty) master switch, `dutyEnabled`.
 *
 *   dutyEnabled:get  ()        → DutyEnabledResult  `{ ok: true, data: { enabled } }`
 *   dutyEnabled:set  (enabled) → DutyEnabledResult  (boolean only)
 *
 * Both handlers check the sender with `senderIs` and the exact argument count.
 * Settings live in the main-process store (`dutySettings.ts`); the service's duty watcher
 * re-reads them on every tick via `enabled: () => store.get()`.
 * No settings-page UI yet (S239 scope): the bridge is exposed, the screen is a later task.
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { createDutySettingsStore, type DutySettingsStore } from './dutySettings';
import type { DutyEnabledErrorCode, DutyEnabledResult } from '../../shared/duty/types';

export const DUTY_ENABLED_CHANNELS = {
  get: 'dutyEnabled:get',
  set: 'dutyEnabled:set',
} as const;

export interface DutySettingsIpcOptions {
  userDataPath?: string;
  store?: DutySettingsStore;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

export interface DutySettingsIpcController {
  dispose(): void;
}

function fail(code: DutyEnabledErrorCode): DutyEnabledResult {
  return { ok: false, code };
}

export function registerDutySettingsIpc(
  getMainWindow: () => BrowserWindow | null,
  options: DutySettingsIpcOptions = {}
): DutySettingsIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = options.store ?? createDutySettingsStore({ userDataPath });

  registrar.handle(DUTY_ENABLED_CHANNELS.get, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.state();
  });

  registrar.handle(DUTY_ENABLED_CHANNELS.set, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    return store.set(args[0]);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(DUTY_ENABLED_CHANNELS.get);
      registrar.removeHandler(DUTY_ENABLED_CHANNELS.set);
    },
  };
}
