// S424 (#115): settings card channels. The password and the calendar address only go in.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { app, ipcMain, safeStorage, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { MailCalendarResult, MailCalendarView } from '../../shared/mailCalendar/types';
import { senderIs as guardSenderIs } from '../ipcGuard';
import { createMailReader, type MailReader } from './reader';
import { createMailCalendarStore, MAIL_CALENDAR_DIR, MAIL_CALENDAR_STATE_FILE, type MailAccount, type MailCalendarCrypto } from './store';

export const MAIL_CALENDAR_CHANNELS = {
  status: 'mailCalendar:status',
  setEnabled: 'mailCalendar:setEnabled',
  setMail: 'mailCalendar:setMail',
  setCalendar: 'mailCalendar:setCalendar',
  remove: 'mailCalendar:remove',
  check: 'mailCalendar:check',
  reset: 'mailCalendar:reset',
} as const;

export interface MailCalendarIpcOptions {
  userDataPath?: string;
  safeStorage?: MailCalendarCrypto;
  ipcMain?: Pick<typeof ipcMain, 'handle' | 'removeHandler'>;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  reader?: Pick<MailReader, 'check'>;
}

/** Calendar apps hand out webcal:// links; those are https underneath. */
export function calendarUrl(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/^webcals?:\/\//i, 'https://') : '';
}

export function registerMailCalendarIpc(getMain: () => BrowserWindow | null, options: MailCalendarIpcOptions = {}): { dispose(): void } {
  const registrar = options.ipcMain ?? ipcMain;
  const senderIs = options.senderIs ?? guardSenderIs;
  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const crypto = options.safeStorage ?? safeStorage;
  const store = createMailCalendarStore({ userDataPath, safeStorage: crypto });
  const reader = options.reader ?? createMailReader({ store });

  const encryption = (): MailCalendarView['encryption'] => {
    try {
      return crypto.isEncryptionAvailable() ? 'available' : 'unavailable';
    } catch {
      return 'unavailable';
    }
  };
  const handle = (channel: string, count: number, run: (arg: unknown) => Promise<MailCalendarResult<unknown>>) =>
    registrar.handle(channel, async (event, ...args): Promise<MailCalendarResult<unknown>> => {
      if (!senderIs(event, getMain())) return { ok: false, code: 'FORBIDDEN' };
      if (args.length !== count) return { ok: false, code: 'INVALID' };
      try {
        return await run(args[0]);
      } catch {
        return { ok: false, code: 'STORAGE' };
      }
    });

  handle(MAIL_CALENDAR_CHANNELS.status, 0, async () => {
    const got = await store.getStatus();
    return got.ok ? { ok: true, data: { ...got.data, encryption: encryption() } satisfies MailCalendarView } : got;
  });
  handle(MAIL_CALENDAR_CHANNELS.setEnabled, 1, (on) => store.setEnabled(on as boolean));
  handle(MAIL_CALENDAR_CHANNELS.setMail, 1, (account) => store.setMailAccount(account as MailAccount));
  handle(MAIL_CALENDAR_CHANNELS.setCalendar, 1, (url) => store.setCalendarUrl(calendarUrl(url)));
  handle(MAIL_CALENDAR_CHANNELS.remove, 1, async (part) => {
    if (part !== 'mail' && part !== 'calendar') return { ok: false, code: 'INVALID' };
    const done = await (part === 'mail' ? store.clearMailAccount() : store.clearCalendarUrl());
    if (!done.ok) return done;
    // Nothing left to read: do not leave the switch on for whatever is connected next.
    const left = await store.getStatus();
    return left.ok && left.data.enabled && !left.data.hasMail && !left.data.hasCalendar ? store.setEnabled(false) : done;
  });
  handle(MAIL_CALENDAR_CHANNELS.check, 1, async (part) =>
    part === 'mail' || part === 'calendar' ? reader.check(part) : { ok: false, code: 'INVALID' });
  handle(MAIL_CALENDAR_CHANNELS.reset, 0, async () => {
    // Only for a file nobody can read any more; a working set-up is removed part by part.
    const got = await store.getStatus();
    if (got.ok || got.code !== 'CORRUPT') return { ok: false, code: 'INVALID' };
    await rm(join(userDataPath, MAIL_CALENDAR_DIR, MAIL_CALENDAR_STATE_FILE), { force: true });
    return { ok: true, data: null };
  });

  return {
    dispose() {
      for (const channel of Object.values(MAIL_CALENDAR_CHANNELS)) registrar.removeHandler(channel);
    },
  };
}
