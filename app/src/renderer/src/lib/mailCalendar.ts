// S424 (#115): mail and calendar as the settings card reaches them.
import { host } from '@/lib/host';
import type { MailCalendarBridge, MailCalendarView } from '../../../shared/mailCalendar/types';

let override: MailCalendarBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setMailCalendarBridge(b: MailCalendarBridge | null) {
  override = b;
}
export function mailCalendarBridge(): MailCalendarBridge | null {
  return override ?? host()?.mailCalendar ?? null;
}

export function createDemoMailCalendar(initial: Partial<MailCalendarView> = {}): MailCalendarBridge {
  let s: MailCalendarView = { enabled: false, hasMail: false, hasCalendar: false, encryption: 'available', ...initial };
  const set = async (next: Partial<MailCalendarView>) => {
    s = { ...s, ...next };
    if (!s.hasMail && !s.hasCalendar) s.enabled = false;
    return { ok: true as const, data: null };
  };
  return {
    status: async () => ({ ok: true, data: { ...s } }),
    setEnabled: (enabled) => set({ enabled }),
    setMail: () => set({ hasMail: true }),
    setCalendar: () => set({ hasCalendar: true }),
    remove: (part) => set(part === 'mail' ? { hasMail: false } : { hasCalendar: false }),
    check: async () => (s.enabled ? { ok: true, data: null } : { ok: false, code: 'DISABLED' }),
    reset: () => set({ enabled: false, hasMail: false, hasCalendar: false }),
  };
}
