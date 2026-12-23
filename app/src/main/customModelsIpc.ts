/**
 * S198 (#135): IPC for the per-partner custom model id lists.
 *
 *   customModels:get        ()                  → CustomModelsResult
 *   customModels:setPartner (partnerId, ids[])  → CustomModelsResult
 *
 * Both handlers check the sender with `senderIs` and the exact argument count / shape
 * (partner id must be one of the four built-in partners, ids must be an array of safe model
 * slugs, at most 20 per partner). The store lives in the main process (`customModelsStore.ts`).
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from './ipcGuard';
import { createCustomModelsStore, type CustomModelsStore } from './customModelsStore';
import type { CustomModels, CustomModelsResult } from '../shared/customModels/types';

export const CUSTOM_MODELS_CHANNELS = {
  get: 'customModels:get',
  setPartner: 'customModels:setPartner',
} as const;

export interface CustomModelsIpcOptions {
  userDataPath?: string;
  store?: CustomModelsStore;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

export interface CustomModelsIpcController {
  dispose(): void;
}

function fail(code: Extract<CustomModelsResult<CustomModels>, { ok: false }>['code']): CustomModelsResult<CustomModels> {
  return { ok: false, code };
}

export function registerCustomModelsIpc(
  getMainWindow: () => BrowserWindow | null,
  options: CustomModelsIpcOptions = {}
): CustomModelsIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = options.store ?? createCustomModelsStore({ userDataPath });

  registrar.handle(CUSTOM_MODELS_CHANNELS.get, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.get();
  });

  registrar.handle(CUSTOM_MODELS_CHANNELS.setPartner, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 2) return fail('INVALID');
    return store.setPartner(args[0], args[1]);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(CUSTOM_MODELS_CHANNELS.get);
      registrar.removeHandler(CUSTOM_MODELS_CHANNELS.setPartner);
    },
  };
}
