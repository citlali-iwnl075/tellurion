import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';
import { devicesBridge, type PhoneIdentityStatus } from '@/lib/devices';

/** S438 (#80): how long phones can keep trusting this computer, and the way out when that ends. */
export function PhoneIdentity({ refreshKey, linked, onChanged }: { refreshKey: unknown; linked: boolean; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<PhoneIdentityStatus | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'phoneIdentity.changed' | 'phoneIdentity.failed' | 'phoneIdentity.linkOff' | null>(null);
  const seq = useRef(0);
  const read = async () => {
    const mine = ++seq.current;
    const r = await devicesBridge()?.phoneIdentity?.().catch(() => null);
    if (mine === seq.current && r?.ok) setStatus(r.data);
  };
  useEffect(() => { void read(); return () => { ++seq.current; }; }, [refreshKey]);
  // Renewal, rebuilding and starting the listener all report here; the link next door reads itself again too.
  const changed = useRef(onChanged);
  changed.current = onChanged;
  useEffect(() => devicesBridge()?.onPhoneIdentity?.(() => { void read(); changed.current(); }), []);
  if (!status || status.state === 'missing') return null;

  const date = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'numeric', day: 'numeric' }).format(status.expiresAt);
  const broken = status.state === 'expired' || status.state === 'clock_error';
  const line = status.state === 'clock_error' ? t('phoneIdentity.clock')
    : status.state === 'expired' ? t('phoneIdentity.expired', { date })
    : status.state === 'renewing' ? t('phoneIdentity.renewing', { date })
    : t('phoneIdentity.valid', { date });
  const rebuild = async () => {
    const wasLinked = linked;
    setBusy(true);
    setError(null);
    const r = await devicesBridge()?.rebuildPhoneIdentity?.(status.pin).catch(() => null);
    setBusy(false);
    setAsking(false);
    if (r?.ok) {
      ++seq.current;
      setStatus(r.data.identity);
      if (wasLinked && !r.data.listener.enabled) setError('phoneIdentity.linkOff');
    } else {
      setError(r && r.code === 'REVISION_CONFLICT' ? 'phoneIdentity.changed' : 'phoneIdentity.failed');
      // The link may have been closed, or the credential replaced, before it went wrong.
      void read();
    }
    onChanged();
  };
  return (
    <div className="phone-identity" data-state={status.state}>
      <p role={broken ? 'alert' : undefined}>{line}</p>
      {status.rePairRequired && !broken ? <p>{t('phoneIdentity.rePair')}</p> : null}
      {status.state === 'clock_error' || !devicesBridge()?.rebuildPhoneIdentity ? null : asking ? (
        <div className="board-confirm" role="group" aria-label={t('phoneIdentity.ask')}
          onKeyDown={(e) => { if (e.key === 'Escape' && !busy) { e.stopPropagation(); setAsking(false); } }}>
          <p>{t('phoneIdentity.ask')}<span>{t('phoneIdentity.askDetail')}</span></p>
          <div className="board-form-row">
            <button type="button" className="btn danger sm" disabled={busy} onClick={() => void rebuild()}>{t('phoneIdentity.rebuild')}</button>
            <button type="button" className="btn ghost sm" autoFocus disabled={busy} onClick={() => setAsking(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      ) : (
        <button type="button" className={`btn sm${broken ? ' primary' : ' ghost'}`} onClick={() => { setError(null); setAsking(true); }}>{t('phoneIdentity.rebuild')}</button>
      )}
      {error ? <p role="alert" className="composer-error">{t(error)}</p> : null}
    </div>
  );
}
