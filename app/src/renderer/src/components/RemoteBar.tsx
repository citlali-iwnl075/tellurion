import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { mmss } from '@/lib/devices';
import { allowRemote, controlAsked, denyRemote, stopRemote, takeBackControl, useRemote, type RemoteRequest } from '@/lib/remote';

function useTick(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

function RequestCard({ r, now }: { r: RemoteRequest; now: number }) {
  const { t } = useI18n();
  const left = Math.max(0, Math.ceil((r.expiresAt - now) / 1000));
  const title = t(r.kind === 'view' ? 'remote.askView' : 'remote.askControl', { name: r.deviceName });
  return (
    <div className={`rb-card rb-ask${r.kind === 'control' ? ' control' : ''}`} role="alertdialog" aria-label={title}>
      <div className="rb-row">
        <strong className="rb-title">
          {r.kind === 'control' ? (
            // Mouse: this one hands over input, not just the picture.
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <rect x="6" y="3" width="12" height="18" rx="6" />
              <path d="M12 7v4" />
            </svg>
          ) : null}
          {title}
        </strong>
        <span className="rb-left num">{mmss(left)}</span>
      </div>
      {r.kind === 'control' ? <p className="rb-note">{t('remote.controlNote')}</p> : null}
      <div className="rb-actions">
        <button type="button" className="btn primary sm" disabled={left === 0} onClick={() => allowRemote(r.id)}>
          {t(r.kind === 'view' ? 'remote.allowView' : 'remote.allowControl')}
        </button>
        <button type="button" className="btn danger-soft sm" onClick={() => denyRemote(r.id)}>
          {t('remote.deny')}
        </button>
      </div>
    </div>
  );
}

/**
 * Who is watching or controlling this computer, always in view, with a stop button; and what a
 * device is asking for. In the packaged app this becomes main's always-on-top strip.
 */
export function RemoteBar() {
  const { t } = useI18n();
  const { requests, session } = useRemote();
  const now = useTick(requests.length > 0 || session !== null);
  const control = session?.control ?? false;
  // Esc also cancels a control request still waiting (the picture stays).
  const canTakeBack = control || controlAsked({ requests, session });

  // Esc takes control back at once (the strip may not have focus; the key is enough).
  useEffect(() => {
    if (!canTakeBack) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') takeBackControl();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [canTakeBack]);

  const shown = requests.filter((r) => r.expiresAt > now);
  if (!session && shown.length === 0) return null;
  return (
    <div className="rb-wrap">
      {session ? (
        <div className={`rb-card rb-session${control ? ' control' : ''}`} role="status">
          <span className="rb-dot" aria-hidden="true" />
          <span className="rb-title">{t(control ? 'remote.controlling' : 'remote.viewing', { name: session.deviceName })}</span>
          <span className="rb-left num" aria-label={t('remote.elapsed', { time: mmss(Math.max(0, Math.floor((now - session.startedAt) / 1000))) })}>
            {mmss(Math.max(0, Math.floor((now - session.startedAt) / 1000)))}
          </span>
          {control ? (
            <button type="button" className="btn sm" onClick={takeBackControl}>
              {t('remote.takeBack')}
            </button>
          ) : null}
          <button type="button" className="btn danger sm" onClick={stopRemote}>
            {t('remote.stop')}
          </button>
        </div>
      ) : null}
      {shown.map((r) => (
        <RequestCard key={r.id} r={r} now={now} />
      ))}
    </div>
  );
}
