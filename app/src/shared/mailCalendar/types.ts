// S424 (#115): mail and calendar as the settings card sees them. The password and the calendar
// address only go in; nothing secret comes back.

export type MailCalendarPart = 'mail' | 'calendar';

export interface MailCalendarView {
  enabled: boolean;
  hasMail: boolean;
  hasCalendar: boolean;
  encryption: 'available' | 'unavailable';
}

export interface MailAccountInput {
  host: string;
  user: string;
  password: string;
}

export type MailCalendarResult<T> = { ok: true; data: T } | { ok: false; code: string };

export interface MailCalendarBridge {
  status(): Promise<MailCalendarResult<MailCalendarView>>;
  setEnabled(enabled: boolean): Promise<MailCalendarResult<unknown>>;
  setMail(account: MailAccountInput): Promise<MailCalendarResult<unknown>>;
  setCalendar(url: string): Promise<MailCalendarResult<unknown>>;
  remove(part: MailCalendarPart): Promise<MailCalendarResult<unknown>>;
  check(part: MailCalendarPart): Promise<MailCalendarResult<unknown>>;
  /** Throws the unreadable file away so both can be set up again. */
  reset(): Promise<MailCalendarResult<unknown>>;
}

const HOSTS: Record<string, string> = {
  'gmail.com': 'imap.gmail.com',
  'googlemail.com': 'imap.gmail.com',
  'icloud.com': 'imap.mail.me.com',
  'me.com': 'imap.mail.me.com',
  'mac.com': 'imap.mail.me.com',
  'yahoo.com': 'imap.mail.yahoo.com',
  'qq.com': 'imap.qq.com',
  'foxmail.com': 'imap.qq.com',
};

/** IMAP server for the common providers that still take an app password. */
export function imapHostFor(address: string): string {
  return HOSTS[address.trim().split('@').pop()!.toLowerCase()] ?? '';
}
