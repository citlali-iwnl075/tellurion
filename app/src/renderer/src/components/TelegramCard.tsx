// S419 (#159): Telegram as a second way in while away from the computer. Off until switched on;
// the bot token goes to the main process (encrypted there) and only a masked form comes back.

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { serviceBridge } from '@/lib/service';
import { telegramBridge, type TelegramEntryBridge } from '@/lib/telegram';
import type { TelegramEntryStatus } from '../../../shared/telegram';

const PROBLEMS = {
  INVALID: 'telegram.error.token',
  UNAUTHORIZED: 'telegram.error.token',
  CONFLICT: 'telegram.error.conflict',
  OFFLINE: 'telegram.error.offline',
  UNAVAILABLE: 'telegram.error.encryption',
  CORRUPT: 'telegram.error.corrupt',
} satisfies Record<string, MessageKey>;
const problem = (code: string | undefined): MessageKey => PROBLEMS[code as keyof typeof PROBLEMS] ?? 'telegram.error.failed';

export function TelegramCard() {
  const bridge = telegramBridge();
  return bridge ? <Telegram bridge={bridge} /> : null;
}

function Telegram({ bridge }: { bridge: TelegramEntryBridge }) {
  const { t } = useI18n();
  const ids = { title: useId(), token: useId(), team: useId() };
  const [status, setStatus] = useState<TelegramEntryStatus | null>(null);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async () => {
    const r = await bridge.status().catch(() => null);
    if (!alive.current) return;
    if (r?.ok) setStatus(r.data);
    else setError(r?.code ?? 'STORAGE');
  }, [bridge]);

  useEffect(() => {
    void reload();
    void serviceBridge()?.channels().then((r) => {
      if (alive.current && r.ok) setTeams(r.data.items.filter((c) => c.kind === 'team' && !c.archived).map(({ id, name }) => ({ id, name })));
    }).catch(() => undefined);
  }, [reload]);

  // The other end is a phone: follow a pairing closely, and a live connection now and then.
  const pace = !status?.enabled ? 0 : status.code ? 1_500 : 10_000;
  useEffect(() => {
    if (!pace) return;
    const id = setInterval(() => void reload(), pace);
    return () => clearInterval(id);
  }, [pace, reload]);

  const run = async (action: () => Promise<{ ok: boolean; code?: string }>) => {
    setBusy(true);
    setError(null);
    const r = await action().catch(() => ({ ok: false, code: 'STORAGE' }));
    if (!alive.current) return false;
    if (!r.ok) setError(r.code ?? 'STORAGE');
    await reload();
    if (alive.current) setBusy(false);
    return r.ok;
  };

  if (!status) {
    return (
      <section className="card skills-card vg-card" aria-labelledby={ids.title}>
        <h2 className="s-card-title" id={ids.title}>{t('telegram.title')}</h2>
        {error ? <p className="composer-error vg-error" role="alert">{t(problem(error))}</p> : null}
      </section>
    );
  }

  const locked = busy || status.encryption === 'unavailable';
  const live = status.enabled && status.state !== 'off';
  const bot = status.bot ? `@${status.bot}` : t('telegram.bot');

  return (
    <section className="card skills-card vg-card" aria-labelledby={ids.title}>
      <div className="s-card-head">
        <h2 className="s-card-title" id={ids.title}>{t('telegram.title')}</h2>
        <button
          type="button"
          role="switch"
          aria-checked={status.enabled}
          aria-label={t('telegram.enable')}
          className={`dc-switch${status.enabled ? ' on' : ''}`}
          disabled={busy || (!status.enabled && (locked || !status.token.set))}
          onClick={() => void run(() => bridge.patch({ enabled: !status.enabled }))}
        >
          <span />
        </button>
      </div>
      <p className="skills-hint">{t('telegram.hint')}</p>
      {status.encryption === 'unavailable' ? <p className="composer-error vg-error">{t('telegram.error.encryption')}</p> : null}
      {error ? <p className="composer-error vg-error" role="alert">{t(problem(error))}</p> : null}
      {!error && status.reason === 'CORRUPT' ? <p className="composer-error vg-error">{t('telegram.error.corrupt')}</p> : null}
      {live && status.state === 'retrying' ? <p className="kb-note" role="status">{t('telegram.retrying')}</p> : null}
      {live && status.state === 'stopped' && status.reason !== 'CORRUPT' ? (
        <div className="vg-key">
          <p className="composer-error vg-error" role="status">{t(problem(status.reason))}</p>
          <button type="button" className="btn ghost sm" disabled={locked} onClick={() => void run(() => bridge.patch({ enabled: true }))}>
            {t('telegram.reconnect')}
          </button>
        </div>
      ) : null}

      <div className="vg-grid">
        <label className={status.token.set ? 'vg-label' : 'vg-label tg-top'} htmlFor={ids.token}>{t('telegram.token')}</label>
        {status.token.set ? (
          <div className="vg-key">
            <span className="pill ok">{bot}</span>
            <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void run(() => bridge.removeToken())}>
              {t('telegram.removeToken')}
            </button>
          </div>
        ) : (
          <form
            className="vg-key"
            onSubmit={(e) => {
              e.preventDefault();
              void run(() => bridge.setToken(draft)).then((ok) => ok && alive.current && setDraft(''));
            }}
          >
            <input
              id={ids.token}
              className="modal-input vg-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={draft}
              maxLength={256}
              placeholder="123456789:AA…"
              disabled={locked}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button type="submit" className="btn sm" disabled={locked || !draft.includes(':')}>{t('telegram.saveToken')}</button>
            <p className="kb-note tg-note">{t('telegram.tokenHelp')}</p>
          </form>
        )}

        {live ? (
          <>
            <span className={status.code && !status.paired ? 'vg-label tg-top' : 'vg-label'}>{t('telegram.account')}</span>
            {status.paired ? (
              <div className="vg-key">
                <span className="pill ok">{status.paired}</span>
                <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void run(() => bridge.unpair())}>
                  {t('telegram.unpair')}
                </button>
              </div>
            ) : status.code ? (
              <div className="tg-code" role="status">
                <strong>{status.code.code.replace(/(\d{4})(\d{4})/, '$1 $2')}</strong>
                <p className="kb-note">{t('telegram.codeHelp', { bot })}</p>
                <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void run(() => bridge.cancelPairing())}>
                  {t('telegram.cancel')}
                </button>
              </div>
            ) : (
              <div className="vg-key">
                <button type="button" className="btn sm" disabled={locked || status.state === 'stopped'} onClick={() => void run(() => bridge.beginPairing())}>
                  {t('telegram.pair')}
                </button>
              </div>
            )}

            <label className="vg-label" htmlFor={ids.team}>{t('telegram.team')}</label>
            <select
              id={ids.team}
              className="ps-model"
              value={teams.some((c) => c.id === status.channelId) ? status.channelId! : ''}
              disabled={busy}
              onChange={(e) => void run(() => bridge.patch({ channelId: e.target.value }))}
            >
              {teams.some((c) => c.id === status.channelId) ? null : <option value="" disabled>{t('telegram.chooseTeam')}</option>}
              {teams.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </>
        ) : null}
      </div>
    </section>
  );
}
