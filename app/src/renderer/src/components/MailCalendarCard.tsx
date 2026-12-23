// S424 (#115): lets partners read the user's mail and calendar. Off until switched on; while it is
// off nothing connects. The password and the calendar address go to the main process and stay there.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { mailCalendarBridge } from '@/lib/mailCalendar';
import { imapHostFor, type MailCalendarBridge, type MailCalendarPart, type MailCalendarView } from '../../../shared/mailCalendar/types';

function problem(code: string, part: MailCalendarPart | null): MessageKey {
  if (code === 'UNAVAILABLE') return 'mailCal.error.encryption';
  if (code === 'CORRUPT') return 'mailCal.error.corrupt';
  if (code === 'AUTH_FAILED') return 'mailCal.error.auth';
  if (code === 'STORAGE' || part === null) return 'mailCal.error.failed';
  if (code === 'INVALID') return part === 'mail' ? 'mailCal.error.mailInput' : 'mailCal.error.calendar';
  if (part === 'mail') return 'mailCal.error.mail';
  return ['INVALID_URL', 'BLOCKED_ADDRESS', 'REDIRECT_BLOCKED', 'STATUS', 'NOT_CALENDAR', 'TOO_LARGE'].includes(code)
    ? 'mailCal.error.calendar' : 'mailCal.error.offline';
}

export function MailCalendarCard() {
  const bridge = mailCalendarBridge();
  return bridge ? <MailCalendar bridge={bridge} /> : null;
}

type Note = { part: MailCalendarPart | null; code: string | null };

function MailCalendar({ bridge }: { bridge: MailCalendarBridge }) {
  const { t } = useI18n();
  const ids = { title: useId(), user: useId(), password: useId(), host: useId(), url: useId() };
  const [status, setStatus] = useState<MailCalendarView | null>(null);
  const [mail, setMail] = useState({ user: '', password: '', host: '' });
  const [hostTouched, setHostTouched] = useState(false);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const r = await bridge.status().catch(() => ({ ok: false as const, code: 'STORAGE' }));
    if (!alive.current) return;
    if (r.ok) setStatus(r.data);
    else {
      setStatus(null);
      setNote({ part: null, code: r.code });
    }
  }, [bridge]);
  useEffect(() => void reload(), [reload]);

  const run = async (name: string, part: MailCalendarPart | null, action: () => Promise<{ ok: boolean; code?: string }>) => {
    setBusy(name);
    setNote(null);
    const r = await action().catch(() => ({ ok: false, code: 'STORAGE' }));
    if (!alive.current) return false;
    if (!r.ok) setNote({ part, code: r.code ?? 'STORAGE' });
    else if (name.startsWith('check')) setNote({ part, code: null });
    await reload();
    if (alive.current) setBusy(null);
    return r.ok;
  };

  const message = (part: MailCalendarPart | null) =>
    note?.part !== part ? null : note.code === null
      ? <p className="kb-note mc-note" role="status">{t('mailCal.connected')}</p>
      : <p className="composer-error vg-error mc-note" role="alert">{t(problem(note.code, part))}</p>;

  if (!status) {
    return (
      <section className="card skills-card vg-card" aria-labelledby={ids.title}>
        <h2 className="s-card-title" id={ids.title}>{t('mailCal.title')}</h2>
        {message(null)}
        {note?.code === 'CORRUPT' ? (
          <button type="button" className="btn sm" disabled={busy !== null} onClick={() => void run('reset', null, () => bridge.reset())}>
            {t('mailCal.reset')}
          </button>
        ) : null}
      </section>
    );
  }

  const locked = busy !== null || status.encryption === 'unavailable';
  const ready = status.hasMail || status.hasCalendar;
  const saved = (part: MailCalendarPart) => (
    <div className="vg-key">
      <span className="pill ok">{t('mailCal.saved')}</span>
      {status.enabled ? (
        <button type="button" className="btn sm" disabled={busy !== null} onClick={() => void run(`check-${part}`, part, () => bridge.check(part))}>
          {t('mailCal.check')}
        </button>
      ) : null}
      <button
        type="button"
        className="btn ghost sm"
        aria-label={t(part === 'mail' ? 'mailCal.removeMail' : 'mailCal.removeCalendar')}
        disabled={busy !== null}
        onClick={() => void run('remove', part, () => bridge.remove(part))}
      >
        {t('mailCal.remove')}
      </button>
      {busy === `check-${part}` ? <span className="kb-note" role="status">{t('mailCal.checking')}</span> : null}
      {message(part)}
    </div>
  );

  return (
    <section className="card skills-card vg-card" aria-labelledby={ids.title}>
      <div className="s-card-head">
        <h2 className="s-card-title" id={ids.title}>{t('mailCal.title')}</h2>
        <button
          type="button"
          role="switch"
          aria-checked={status.enabled}
          aria-label={t('mailCal.enable')}
          className={`dc-switch${status.enabled ? ' on' : ''}`}
          disabled={busy !== null || (!status.enabled && (locked || !ready))}
          onClick={() => void run('switch', null, () => bridge.setEnabled(!status.enabled))}
        >
          <span />
        </button>
      </div>
      <p className="skills-hint">{t('mailCal.hint')}</p>
      {status.encryption === 'unavailable' ? <p className="composer-error vg-error">{t('mailCal.error.encryption')}</p> : null}
      {message(null)}

      <div className="vg-grid">
        <span className={status.hasMail ? 'vg-label' : 'vg-label tg-top'}>{t('mailCal.mail')}</span>
        {status.hasMail ? saved('mail') : (
          <form
            className="mc-form"
            onSubmit={(e) => {
              e.preventDefault();
              const account = { user: mail.user.trim(), password: mail.password, host: mail.host.trim() };
              void run('save', 'mail', () => bridge.setMail(account)).then((ok) => {
                if (!ok || !alive.current) return;
                setMail({ user: '', password: '', host: '' });
                setHostTouched(false);
              });
            }}
          >
            <label htmlFor={ids.user}>{t('mailCal.address')}</label>
            <input
              id={ids.user} className="modal-input vg-input" type="email" autoComplete="off" spellCheck={false}
              maxLength={320} value={mail.user} disabled={locked}
              onChange={(e) => {
                const user = e.target.value;
                setMail((m) => ({ ...m, user, host: hostTouched ? m.host : imapHostFor(user) }));
              }}
            />
            <label htmlFor={ids.password}>{t('mailCal.password')}</label>
            <input
              id={ids.password} className="modal-input vg-input" type="password" autoComplete="off"
              maxLength={1024} value={mail.password} disabled={locked}
              onChange={(e) => setMail((m) => ({ ...m, password: e.target.value }))}
            />
            <label htmlFor={ids.host}>{t('mailCal.host')}</label>
            <input
              id={ids.host} className="modal-input vg-input" autoComplete="off" spellCheck={false} placeholder="imap.example.com"
              maxLength={253} value={mail.host} disabled={locked}
              onChange={(e) => {
                setHostTouched(e.target.value !== '');
                setMail((m) => ({ ...m, host: e.target.value }));
              }}
            />
            <button type="submit" className="btn sm" disabled={locked || !mail.user.includes('@') || !mail.password || !mail.host.trim()}>
              {t('mailCal.saveMail')}
            </button>
            <p className="kb-note mc-note">{t('mailCal.passwordHelp')}</p>
            {message('mail')}
          </form>
        )}

        <label className={status.hasCalendar ? 'vg-label' : 'vg-label tg-top'} htmlFor={status.hasCalendar ? undefined : ids.url}>{t('mailCal.calendar')}</label>
        {status.hasCalendar ? saved('calendar') : (
          <form
            className="vg-key"
            onSubmit={(e) => {
              e.preventDefault();
              void run('save', 'calendar', () => bridge.setCalendar(url)).then((ok) => ok && alive.current && setUrl(''));
            }}
          >
            <input
              id={ids.url} className="modal-input vg-input" type="password" autoComplete="off" spellCheck={false}
              placeholder="https://…/basic.ics" maxLength={4096} value={url} disabled={locked} onChange={(e) => setUrl(e.target.value)}
            />
            <button type="submit" className="btn sm" disabled={locked || !/^(https|webcals?):\/\//i.test(url.trim())}>{t('mailCal.saveCalendar')}</button>
            <p className="kb-note mc-note">{t('mailCal.calendarHelp')}</p>
            {message('calendar')}
          </form>
        )}
      </div>
    </section>
  );
}
