// S419 (#159): Electron side of the Telegram entry: fixed channels for the main window, and the
// hooks the service stream, the pulse and the notifications call.
import { app, ipcMain, net, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { Event } from '../../../../protocol/index';
import { notifyLocaleFromSystem } from '../../shared/notify/settings';
import type { TelegramEntryResult } from '../../shared/telegram';
import { senderIs } from '../ipcGuard';
import { currentUiLocale } from '../notify/runNotify';
import { createTelegramClient } from './client';
import { createTelegramEntry, type TelegramEntry, type TelegramEntryOptions, type TelegramRelay } from './entry';
import { createTelegramStore } from './store';
import { telegramTexts } from './texts';

export const TELEGRAM_CHANNELS = {
  status: 'telegram:status',
  patch: 'telegram:patch',
  setToken: 'telegram:setToken',
  removeToken: 'telegram:removeToken',
  beginPairing: 'telegram:beginPairing',
  cancelPairing: 'telegram:cancelPairing',
  unpair: 'telegram:unpair',
} as const;

let active: TelegramEntry | null = null;

const encryptionAvailable = () => {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
};

export function registerTelegramIpc(
  getMain: () => BrowserWindow | null,
  hooks: Pick<TelegramEntryOptions, 'request' | 'send' | 'pulse'>,
): void {
  destroyTelegramIpc();
  const userDataPath = app.getPath('userData');
  const entry = createTelegramEntry({
    userDataPath,
    store: createTelegramStore({ userDataPath, safeStorage }),
    encryption: encryptionAvailable,
    // Electron's own fetch follows the system proxy, which Telegram needs in many places.
    createClient: (token) => createTelegramClient({ token, fetch: ((url: string, init?: RequestInit) => net.fetch(url, init)) as typeof fetch }),
    texts: () => telegramTexts(currentUiLocale() ?? notifyLocaleFromSystem(app.getLocale())),
    ...hooks,
  });
  active = entry;

  const handle = (channel: string, count: number, run: (args: unknown[]) => unknown) =>
    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<unknown> => {
      if (!senderIs(event, getMain())) return { ok: false, code: 'FORBIDDEN' } satisfies TelegramEntryResult<never>;
      if (args.length !== count) return { ok: false, code: 'INVALID' } satisfies TelegramEntryResult<never>;
      try {
        return await run(args);
      } catch {
        return { ok: false, code: 'STORAGE' } satisfies TelegramEntryResult<never>;
      }
    });
  handle(TELEGRAM_CHANNELS.status, 0, () => entry.status());
  handle(TELEGRAM_CHANNELS.patch, 1, ([value]) => entry.patch(value));
  handle(TELEGRAM_CHANNELS.setToken, 1, ([value]) => entry.setToken(value));
  handle(TELEGRAM_CHANNELS.removeToken, 0, () => entry.removeToken());
  handle(TELEGRAM_CHANNELS.beginPairing, 0, () => entry.beginPairing());
  handle(TELEGRAM_CHANNELS.cancelPairing, 0, () => entry.cancelPairing());
  handle(TELEGRAM_CHANNELS.unpair, 0, () => entry.unpair());
  void entry.start().catch(() => undefined);
}

export const telegramOnEvent = (event: Event): void => active?.onEvent(event);
export const telegramRelaying = (): boolean => active?.relaying() === true;
export const telegramRelay = (toast: TelegramRelay): void => active?.relay(toast);
export const telegramOnWaiting = (count: number, away: boolean): void => active?.onWaiting(count, away);

export function destroyTelegramIpc(): void {
  const old = active;
  active = null;
  if (!old) return;
  for (const channel of Object.values(TELEGRAM_CHANNELS)) ipcMain.removeHandler(channel);
  void old.stop().catch(() => undefined);
}
