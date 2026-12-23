// @vitest-environment node
// S424 (#115): what partners can read, the per-run tools, and the settings channels.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

vi.mock('electron', () => ({ ipcMain: {}, safeStorage: {}, app: { getPath: () => 'C:\\unused-user-data' } }));

import { calendarUrl, registerMailCalendarIpc } from '../../src/main/mailCalendar/ipc';
import { createMailToolsDelivery } from '../../src/main/mailCalendar/mcpLaunch';
import { createMailReader, MAIL_TEXT_MAX } from '../../src/main/mailCalendar/reader';
import { createMailCalendarStore, type MailCalendarStore } from '../../src/main/mailCalendar/store';
import type { ImapClient } from '../../src/main/mailCalendar/imap';
import type { IcsFetcher } from '../../src/main/mailCalendar/icsFetch';
import { parseMailAction } from '../../src/shared/mailCalendar/tool';
import { imapHostFor } from '../../src/shared/mailCalendar/types';
import { BROKER_ENV, TOKEN_ENV } from '../../src/shared/appTools/tool';

const crypto = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s).map((b) => b ^ 0x5a) as Buffer,
  decryptString: (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a)).toString(),
};
const ACCOUNT = { host: 'imap.example.com', user: 'a@example.com', password: 'app-secret' };
const URL_ = 'https://calendar.example.com/private-abc/basic.ics';
const raw = (n: number, body = `Body ${n}`) =>
  Buffer.from(`From: P${n} <p${n}@example.com>\r\nSubject: Mail ${n}\r\nDate: Tue, 22 Dec 2026 10:00:00 +0800\r\n\r\n${body}\r\n`);
const two = (n: number) => String(n).padStart(2, '0');
const localStamp = (d: Date) =>
  `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}T${two(d.getUTCHours())}${two(d.getUTCMinutes())}00Z`;
const event = (title: string, start: string, end: string) =>
  `BEGIN:VEVENT\r\nUID:${title}\r\nSUMMARY:${title}\r\nDTSTART${start}\r\nDTEND${end}\r\nEND:VEVENT\r\n`;
const timed = (title: string, start: Date, end: Date) => event(title, `:${localStamp(start)}`, `:${localStamp(end)}`);
const day = (title: string, a: string, b: string) => event(title, `;VALUE=DATE:${a}`, `;VALUE=DATE:${b}`);
const ics = (...events: string[]) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${events.join('')}END:VCALENDAR\r\n`;

let dir = '';
let store: MailCalendarStore;
let listMessages: ReturnType<typeof vi.fn<ImapClient['listMessages']>>;
let fetchIcs: ReturnType<typeof vi.fn<IcsFetcher['fetchIcs']>>;
const reader = () =>
  createMailReader({ store, imap: () => ({ listMessages }), ics: { fetchIcs }, now: () => new Date(2026, 11, 22, 15) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tellurion-mail-tools-'));
  store = createMailCalendarStore({ userDataPath: dir, safeStorage: crypto });
  listMessages = vi.fn<ImapClient['listMessages']>(async () => ({ ok: true, data: [{ uid: 7, raw: raw(7) }, { uid: 9, raw: raw(9) }] }));
  fetchIcs = vi.fn<IcsFetcher['fetchIcs']>(async () => ({ ok: true, data: { text: ics() } }));
});
afterEach(() => rm(dir, { recursive: true, force: true }));
const connect = async (enabled = true) => {
  await store.setMailAccount(ACCOUNT);
  await store.setCalendarUrl(URL_);
  await store.setEnabled(enabled);
};

describe('reader', () => {
  it('never connects while the switch is off', async () => {
    await connect(false);
    expect(await reader().mail(5)).toEqual({ ok: false, code: 'DISABLED' });
    expect(await reader().events(undefined, 7)).toEqual({ ok: false, code: 'DISABLED' });
    expect(await reader().check('mail')).toEqual({ ok: false, code: 'DISABLED' });
    expect(await reader().check('calendar')).toEqual({ ok: false, code: 'DISABLED' });
    expect(listMessages).not.toHaveBeenCalled();
    expect(fetchIcs).not.toHaveBeenCalled();
  });

  it('lists the newest first and cuts long texts', async () => {
    await connect();
    listMessages.mockResolvedValue({ ok: true, data: [{ uid: 1, raw: raw(1) }, { uid: 2, raw: raw(2, 'x'.repeat(MAIL_TEXT_MAX + 5)) }] });
    const got = await reader().mail(2);
    expect(listMessages).toHaveBeenCalledWith({ limit: 2 });
    if (!got.ok) throw Error(got.code);
    expect(got.data.map((m) => [m.id, m.subject, m.truncated])).toEqual([[2, 'Mail 2', true], [1, 'Mail 1', false]]);
    expect(got.data[0].text).toHaveLength(MAIL_TEXT_MAX);
  });

  it('drops what was read when the switch goes off or the account changes meanwhile', async () => {
    await connect();
    listMessages.mockImplementationOnce(async () => {
      await store.setEnabled(false);
      return { ok: true, data: [{ uid: 1, raw: raw(1) }] };
    });
    expect(await reader().mail(1)).toEqual({ ok: false, code: 'DISABLED' });
    await store.setEnabled(true);
    listMessages.mockImplementationOnce(async () => {
      await store.setMailAccount({ ...ACCOUNT, user: 'b@example.com' });
      return { ok: true, data: [{ uid: 1, raw: raw(1) }] };
    });
    expect(await reader().mail(1)).toEqual({ ok: false, code: 'CHANGED' });
  });

  it('passes the reason on when a server refuses or the address is no calendar', async () => {
    await connect();
    listMessages.mockResolvedValue({ ok: false, code: 'AUTH_FAILED' });
    expect(await reader().check('mail')).toEqual({ ok: false, code: 'AUTH_FAILED' });
    fetchIcs.mockResolvedValue({ ok: true, data: { text: '<html>sign in</html>' } });
    expect(await reader().check('calendar')).toEqual({ ok: false, code: 'NOT_CALENDAR' });
  });

  it('keeps exactly the asked days, all-day events by date', async () => {
    await connect();
    const at = (d: number, h: number) => new Date(2026, 11, d, h);
    fetchIcs.mockResolvedValue({ ok: true, data: { text: ics(
      timed('before', at(21, 9), at(21, 10)), timed('over midnight', at(21, 23), at(22, 1)), timed('today', at(22, 9), at(22, 10)),
      timed('after', at(23, 0), at(23, 1)),
      day('yesterday off', '20261221', '20261222'), day('off', '20261222', '20261223'),
      day('trip', '20261220', '20261224'), day('tomorrow off', '20261223', '20261224'),
    ) } });
    const got = await reader().events(undefined, 1);
    if (!got.ok) throw Error(got.code);
    expect(got.data.from).toBe('2026-12-22');
    expect(got.data.events.map((e) => e.title).sort()).toEqual(['off', 'over midnight', 'today', 'trip']);
    const find = (title: string) => got.data.events.find((e) => e.title === title)!;
    expect(find('trip')).toMatchObject({ allDay: true, start: '2026-12-20', end: '2026-12-23' });
    expect(find('off')).toMatchObject({ start: '2026-12-22', end: '2026-12-22' });
    expect(find('today').start).toMatch(/^2026-12-22T09:00[+-]\d{2}:\d{2}$/);
    expect(new Date(find('today').start).getTime()).toBe(at(22, 9).getTime());
  });
});

describe('tools of one run', () => {
  const run = { cwd: process.cwd(), runId: 'run-1', channelId: 'ch-1', partnerId: 'claude' };
  const delivery = () =>
    createMailToolsDelivery({ execPath: 'x.exe', isPackaged: false, resourcesPath: 'r', appPath: 'a', store, reader: reader() });

  it('are offered only while the switch is on and something is connected', async () => {
    const d = delivery();
    expect(await d.launch(run)).toBeNull();
    await store.setEnabled(true);
    expect(await d.launch(run)).toBeNull();
    await connect(false);
    expect(await d.launch(run)).toBeNull();
    await store.setEnabled(true);
    const got = await d.launch(run);
    expect(got).not.toBeNull();
    expect(JSON.stringify(got!.config)).not.toMatch(/app-secret|private-abc|example\.com/);
    d.dispose();
  });

  it('read a listed message once, and nothing after the switch goes off', async () => {
    await connect();
    const d = delivery();
    const { config, dispose } = (await d.launch(run))!;
    const env = config.env as Record<string, string>;
    const call = async (name: string, args: object = {}) => {
      const res = await fetch(env[BROKER_ENV] + '/call', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env[TOKEN_ENV] },
        body: JSON.stringify({ cwd: run.cwd, name, arguments: args }),
      });
      return res.json();
    };
    expect(await call('read_mail', { id: 9 })).toEqual({ ok: false, code: 'NOT_FOUND' });
    const list = await call('list_mail');
    expect(list.data.messages.map((m: { id: number; preview: string }) => [m.id, m.preview])).toEqual([[9, 'Body 9'], [7, 'Body 7']]);
    expect(list.data.messages[0]).not.toHaveProperty('text');
    expect((await call('read_mail', { id: 9 })).data).toMatchObject({ id: 9, subject: 'Mail 9', truncated: false });
    expect(listMessages).toHaveBeenCalledTimes(1);
    expect((await call('list_events')).data.events).toEqual([]);
    expect(await call('send_mail', { to: 'x' })).toEqual({ ok: false, code: 'INVALID' });

    await store.setEnabled(false);
    expect(await call('read_mail', { id: 9 })).toEqual({ ok: false, code: 'DISABLED' });
    expect(await call('list_mail')).toEqual({ ok: false, code: 'DISABLED' });
    await store.setEnabled(true);
    // What was listed before is gone, not merely hidden.
    expect(await call('read_mail', { id: 9 })).toEqual({ ok: false, code: 'NOT_FOUND' });
    dispose();
    await expect(call('list_mail')).rejects.toThrow();
    d.dispose();
  });

  it('accept only the listed arguments', () => {
    expect(parseMailAction('list_mail', {})).toEqual({ name: 'list_mail', limit: 10 });
    expect(parseMailAction('list_events', { from: '2026-02-28', days: 31 })).toEqual({ name: 'list_events', from: '2026-02-28', days: 31 });
    for (const [name, args] of [
      ['list_mail', { limit: 21 }], ['list_mail', { limit: 1.5 }], ['list_mail', { folder: 'Sent' }], ['read_mail', {}], ['read_mail', { id: '9' }],
      ['list_events', { from: '2026-02-30' }], ['list_events', { from: 'today' }], ['list_events', { days: 32 }], ['delete_mail', { id: 1 }], ['list_mail', null],
    ] as const) expect(parseMailAction(name, args)).toBeNull();
  });
});

describe('settings channels', () => {
  type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
  const win = {} as BrowserWindow;
  let handlers: Map<string, Handler>;
  let check: ReturnType<typeof vi.fn<(part: 'mail' | 'calendar') => Promise<{ ok: true; data: null }>>>;
  let controller: { dispose(): void };
  const call = (name: string, ...args: unknown[]) => handlers.get('mailCalendar:' + name)!(win, ...args);
  const file = () => join(dir, 'mailCalendar', 'state.json');
  beforeEach(() => {
    handlers = new Map();
    check = vi.fn(async () => ({ ok: true as const, data: null }));
    controller = registerMailCalendarIpc(() => win, {
      userDataPath: dir, safeStorage: crypto, reader: { check },
      ipcMain: { handle: (c: string, f: Handler) => void handlers.set(c, f), removeHandler: (c: string) => void handlers.delete(c) } as never,
      senderIs: (event) => (event as unknown) === win,
    });
  });

  it('start switched off and never give a secret back', async () => {
    expect(await call('status')).toEqual({ ok: true, data: { enabled: false, hasMail: false, hasCalendar: false, encryption: 'available' } });
    expect(await call('setMail', ACCOUNT)).toMatchObject({ ok: true });
    expect(await call('setCalendar', ' webcal://calendar.example.com/private-abc/basic.ics ')).toMatchObject({ ok: true });
    const status = await call('status');
    expect(status).toEqual({ ok: true, data: { enabled: false, hasMail: true, hasCalendar: true, encryption: 'available' } });
    expect(await readFile(file(), 'utf8')).not.toMatch(/app-secret|private-abc/);
    await call('setEnabled', true);
    expect(await store.getCalendarUrl()).toEqual({ ok: true, data: URL_ });
  });

  it('switch off when the last part is removed', async () => {
    await connect();
    await call('remove', 'mail');
    expect(await call('status')).toMatchObject({ data: { enabled: true, hasMail: false } });
    await call('remove', 'calendar');
    expect(await call('status')).toMatchObject({ data: { enabled: false, hasCalendar: false } });
  });

  it('reset only an unreadable file', async () => {
    await connect();
    expect(await call('reset')).toEqual({ ok: false, code: 'INVALID' });
    await writeFile(file(), '{broken');
    expect(await call('status')).toEqual({ ok: false, code: 'CORRUPT' });
    expect(await call('reset')).toEqual({ ok: true, data: null });
    expect(await call('status')).toMatchObject({ data: { enabled: false, hasMail: false } });
  });

  it('refuse other windows and wrong arguments', async () => {
    for (const [name, args] of [['status', []], ['setEnabled', [true]], ['setMail', [ACCOUNT]], ['setCalendar', [URL_]], ['remove', ['mail']], ['check', ['mail']], ['reset', []]] as const) {
      expect(await handlers.get('mailCalendar:' + name)!({}, ...args)).toEqual({ ok: false, code: 'FORBIDDEN' });
      expect(await call(name, ...args, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    }
    for (const [name, arg] of [['setEnabled', 'yes'], ['setMail', { host: 'x' }], ['setCalendar', 'http://a.example/x.ics'], ['setCalendar', null], ['remove', 'all'], ['check', 'all']] as const) {
      expect(await call(name, arg)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(check).not.toHaveBeenCalled();
    controller.dispose();
    expect(handlers.size).toBe(0);
  });

  it('know the usual servers and webcal links', () => {
    expect(['a@Gmail.com', 'a@qq.com ', 'a@me.com', 'a@work.example', 'a', ''].map(imapHostFor)).toEqual(['imap.gmail.com', 'imap.qq.com', 'imap.mail.me.com', '', '', '']);
    expect(calendarUrl('WEBCAL://x.example/a')).toBe('https://x.example/a');
  });
});
