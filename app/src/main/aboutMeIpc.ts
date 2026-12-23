/**
 * S323: IPC for「关于我」(the user's self-introduction).
 *
 *   aboutMe:get  ()     → AboutMeResult  `{ ok: true, data: { text } }`
 *   aboutMe:set  (text) → AboutMeResult  (string only, at most 1500 characters → else TOO_LONG)
 *
 * Both handlers check the sender with `senderIs` and the exact argument count.
 * Settings live in the main-process store (`aboutMe.ts`); `providers.aboutUser` re-reads them on
 * every partner run and attaches them as a「关于使用者」paragraph (blank = nothing attached).
 */
import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from './ipcGuard';
import { createAboutMeStore, type AboutMeStore } from './aboutMe';
import type { AboutMeErrorCode, AboutMeResult } from '../shared/aboutMe/types';

export const ABOUT_ME_CHANNELS = {
  get: 'aboutMe:get',
  set: 'aboutMe:set',
} as const;

export interface AboutMeIpcOptions {
  userDataPath?: string;
  store?: AboutMeStore;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
}

export interface AboutMeIpcController {
  dispose(): void;
}

function fail(code: AboutMeErrorCode): AboutMeResult {
  return { ok: false, code };
}

export function registerAboutMeIpc(
  getMainWindow: () => BrowserWindow | null,
  options: AboutMeIpcOptions = {}
): AboutMeIpcController {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const store = options.store ?? createAboutMeStore({ userDataPath });

  registrar.handle(ABOUT_ME_CHANNELS.get, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 0) return fail('INVALID');
    return store.state();
  });

  registrar.handle(ABOUT_ME_CHANNELS.set, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return fail('FORBIDDEN');
    if (args.length !== 1) return fail('INVALID');
    return store.set(args[0]);
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      registrar.removeHandler(ABOUT_ME_CHANNELS.get);
      registrar.removeHandler(ABOUT_ME_CHANNELS.set);
    },
  };
}
