// S424 (#115): what partners and the settings check may read. Every read goes through the store's
// gate first, and is dropped when the switch went off (or the account changed) while it was running.
import { localDay } from '../../shared/mailCalendar/tool';
import { createIcsFetcher, type IcsFetcher } from './icsFetch';
import { queryCalendar } from './ics';
import { createImapClient, type ImapClient } from './imap';
import { parseMime } from './mime';
import type { MailAccount, MailCalendarResult, MailCalendarStore } from './store';

const DAY_MS = 86_400_000;
export const MAIL_TEXT_MAX = 20_000;
export const EVENTS_MAX = 100;

export type ReadResult<T> = { ok: true; data: T } | { ok: false; code: string };

export interface MailText {
  id: number;
  from: string;
  subject: string;
  date: string | null;
  text: string;
  truncated: boolean;
  attachments: string[];
}

export interface EventView {
  title: string;
  /** Local time with offset, or just the day for all-day events. */
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  description?: string;
  /** The repeat rule could not be followed: later dates may be missing. */
  repeatUnclear?: true;
}

export interface MailReaderOptions {
  store: MailCalendarStore;
  imap?: (account: MailAccount) => ImapClient;
  ics?: IcsFetcher;
  now?: () => Date;
}

const two = (n: number) => String(n).padStart(2, '0');
const dayText = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

function localTime(ms: number): string {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const abs = Math.abs(off);
  return `${dayText(d)}T${two(d.getHours())}:${two(d.getMinutes())}${off < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}

export function createMailReader(options: MailReaderOptions) {
  const { store } = options;
  const imap = options.imap ?? ((account: MailAccount) => createImapClient(account));
  const ics = options.ics ?? createIcsFetcher();
  const now = options.now ?? (() => new Date());

  /** The store has its own short list of codes; keep the reader's own one instead of flattening it. */
  async function gated<A, T>(
    read: (run: (secret: A) => Promise<MailCalendarResult<ReadResult<T>>>) => Promise<MailCalendarResult<ReadResult<T>>>,
    current: () => Promise<MailCalendarResult<A>>,
    run: (secret: A) => Promise<ReadResult<T>>,
  ): Promise<ReadResult<T>> {
    let used = '';
    const out = await read(async (secret) => {
      used = JSON.stringify(secret);
      return { ok: true, data: await run(secret) };
    });
    if (!out.ok) return out;
    const after = await current();
    if (!after.ok) return after;
    return JSON.stringify(after.data) === used ? out.data : { ok: false, code: 'CHANGED' };
  }

  function mail(limit: number): Promise<ReadResult<MailText[]>> {
    return gated<MailAccount, MailText[]>((run) => store.readMail(run), () => store.getMailAccount(), async (account) => {
      const got = await imap(account).listMessages({ limit });
      if (!got.ok) return got;
      return {
        ok: true,
        data: got.data.map(({ uid, raw }) => {
          const m = parseMime(raw);
          return {
            id: uid, from: m.from, subject: m.subject, date: m.date,
            text: m.text.slice(0, MAIL_TEXT_MAX), truncated: m.text.length > MAIL_TEXT_MAX,
            attachments: m.attachments.map((a) => a.filename),
          };
        }).reverse(),
      };
    });
  }

  function calendar(signal?: AbortSignal): Promise<ReadResult<string>> {
    return gated<string, string>((run) => store.readCalendar(run), () => store.getCalendarUrl(), async (url) => {
      const got = await ics.fetchIcs(url, { signal });
      if (!got.ok) return got;
      return /^\s*BEGIN:VCALENDAR/i.test(got.data.text) ? { ok: true, data: got.data.text } : { ok: false, code: 'NOT_CALENDAR' };
    });
  }

  async function events(from: string | undefined, days: number, signal?: AbortSignal) {
    const got = await calendar(signal);
    if (!got.ok) return got;
    const first = (from === undefined ? null : localDay(from)) ?? localDay(dayText(now()))!;
    const last = new Date(first.getFullYear(), first.getMonth(), first.getDate() + days);
    const [start, end] = [first.getTime(), last.getTime()];
    // All-day events carry their date as UTC midnight, so compare those by date, not by instant.
    const utcDay = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    const [dayStart, dayEnd] = [utcDay(first), utcDay(last)];
    const found = queryCalendar(got.data, { start: start - DAY_MS, end: end + DAY_MS });
    const inside = found.occurrences.filter((e) => {
      const [a, b] = e.allDay ? [dayStart, dayEnd] : [start, end];
      return e.start < b && (e.end > a || (e.end === e.start && e.start >= a));
    });
    const list = inside.slice(0, EVENTS_MAX).map((e): EventView => ({
      title: e.summary,
      // The last day of an all-day event is the day before its (exclusive) end.
      start: e.allDay ? new Date(e.start).toISOString().slice(0, 10) : localTime(e.start),
      end: e.allDay ? new Date(Math.max(e.start, e.end - DAY_MS)).toISOString().slice(0, 10) : localTime(e.end),
      allDay: e.allDay,
      ...(e.location ? { location: e.location.slice(0, 500) } : {}),
      ...(e.description ? { description: e.description.slice(0, 1000) } : {}),
      ...(e.recurrenceUnsupported ? { repeatUnclear: true as const } : {}),
    }));
    return { ok: true as const, data: { from: dayText(first), days, events: list, truncated: found.truncated || inside.length > EVENTS_MAX } };
  }

  return {
    mail,
    events,
    async check(part: 'mail' | 'calendar'): Promise<ReadResult<null>> {
      const got = part === 'mail' ? await mail(1) : await calendar();
      return got.ok ? { ok: true, data: null } : got;
    },
  };
}

export type MailReader = ReturnType<typeof createMailReader>;
