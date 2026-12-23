/**
 * S192 (#124): IPC for the per-partner tool delivery switches.
 *
 *   toolDelivery:state       ()                         → ToolDeliveryResult
 *   toolDelivery:setPartner  (partnerId, patchObject)   → ToolDeliveryResult
 *
 * Both handlers check the sender with `senderIs` and the exact argument count / shape
 * (partner id must be `claude` or `codex`, patch is a non-empty boolean-only object).
 * Settings live in the main-process store (`toolDeliverySettings.ts`).
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from './ipcGuard';
import {
  createToolDeliverySettingsStore,
  type ToolDeliverySettingsStore,
} from './toolDeliverySettings';
import type { ToolDeliveryErrorCode, ToolDeliveryResult } from '../shared/toolDelivery/types';

export const TOOL_DELIVERY_CHANNELS = {
  state: 'toolDelivery:state',
  setPartner: 'toolDelivery:setPartner',
} as const;

export interface ToolDeliveryIpcOptions {
  userDataPath?: string;
  store?: ToolDeliverySettingsStore;
  /** Optional launch override for the default store. */
  env?: Readonly<Record<string, string | undefined>>;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

export interface ToolDeliveryIpcController {
  dispose(): void;
}

function fail(code: ToolDeliveryErrorCode): ToolDeliveryResult {
  return { ok: false, code };
}

export function registerToolDeliveryIpc(
  getMainWindow: () => BrowserWindow | null,
  options: ToolDeliveryIpcOptions = {}
): ToolDeliveryIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store =
    options.store ?? createToolDeliverySettingsStore({ userDataPath, env: options.env, isPackaged: app.isPackaged });

  registrar.handle(TOOL_DELIVERY_CHANNELS.state, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return { ok: true as const, data: await store.state() };
  });

  registrar.handle(TOOL_DELIVERY_CHANNELS.setPartner, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    return store.patch(args[0], args[1]);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(TOOL_DELIVERY_CHANNELS.state);
      registrar.removeHandler(TOOL_DELIVERY_CHANNELS.setPartner);
    },
  };
}
