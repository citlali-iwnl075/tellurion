import { useId, useState } from 'react';
import type { PartnerAccess } from '../../../../../protocol/index';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import type { Partner } from '@/mock/data';
import { useAllPartners, usePartnerCatalog, setPartnerAccess } from '@/lib/customPartners';
import { usePartners } from '@/lib/partnerSettings';
import { serviceBridge } from '@/lib/service';
import { openSettingsSection } from '@/lib/settingsNav';
import { PartnerBadge } from './Partner';

function useAccessChange() {
  const catalog = usePartnerCatalog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const save = async (id: string, state: PartnerAccess, expectedSeq = catalog?.seq) => {
    if (busy || expectedSeq == null) return;
    setError(null);
    setBusy(true);
    try {
      const r = await setPartnerAccess(id, state, expectedSeq);
      if (!r.ok) setError(r.code === 'PARTNER_BUSY' ? 'partnerAccess.busy' : r.status === 409 ? 'partnerAccess.stale' : 'partnerAccess.failed');
    } finally {
      setBusy(false);
    }
  };
  return { catalog, busy, error, setError, save };
}

export function EmptyPartners({ onOpen }: { onOpen?: () => void }) {
  const { t } = useI18n();
  return (
    <div className="pa-empty">
      <span>{t('partnerAccess.empty')}</span>
      <button type="button" className="btn sm" onClick={() => { onOpen?.(); openSettingsSection('partners'); }}>
        {t('partnerAccess.manage')}
      </button>
    </div>
  );
}

/** Availability is independent of the user's credentials and the global dispatch switch. */
export function PartnerActions({ partner, paused = false }: { partner: Partner; paused?: boolean }) {
  const { t } = useI18n();
  const { catalog, busy, error, setError, save } = useAccessChange();
  const [confirmAt, setConfirmAt] = useState<number | null>(null);
  const { id, nickname: name } = partner;
  if (!serviceBridge()?.setPartnerAccess || !catalog ||
      !(catalog.items.some(p => p.id === id) || catalog.inactive?.some(row => row.partner.id === id))) return null;
  return (
    <div className="pa-actions" role="group" aria-label={t('partnerAccess.label', { name })}>
      {confirmAt === null ? (
        <>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => void save(id, paused ? 'active' : 'paused')}>
            {t(paused ? 'partnerAccess.enable' : 'partnerAccess.pause')}
          </button>
          <button type="button" className="btn sm pa-remove" disabled={busy} onClick={() => { setError(null); setConfirmAt(catalog.seq); }}>
            {t('partnerAccess.remove')}
          </button>
        </>
      ) : (
        <div className="pa-confirm" role="alertdialog" aria-label={t('partnerAccess.remove')}>
          <p>{t('partnerAccess.confirm', { name })}</p>
          <button type="button" className="btn sm" disabled={busy} autoFocus onClick={() => setConfirmAt(null)}>{t('common.cancel')}</button>
          <button type="button" className="btn danger-soft sm" disabled={busy} onClick={() => {
            void save(id, 'removed', confirmAt).finally(() => setConfirmAt(null));
          }}>{t('partnerAccess.confirmButton')}</button>
        </div>
      )}
      {error && <span className="composer-error" role="alert">{t(error)}</span>}
    </div>
  );
}

export function InactivePartners() {
  const { t } = useI18n();
  const { catalog, busy, error, save } = useAccessChange();
  const profiles = usePartners(useAllPartners(true));
  const inactive = catalog?.inactive ?? [];
  if (!serviceBridge()?.setPartnerAccess || !inactive.length) return null;
  return (
    <details className="pa-inactive">
      <summary>{t('partnerAccess.inactive', { count: inactive.length })}</summary>
      {inactive.map(({ partner, state }) => {
        const p = profiles.find(item => item.id === partner.id);
        if (!p) return null;
        return (
          <div className="pa-row" key={p.id}>
            <PartnerBadge partner={p} />
            <div className="pa-info">
              <strong>{p.nickname}</strong>
              <div>{p.product} · {t(state === 'paused' ? 'partnerAccess.paused' : 'partnerAccess.removed')}</div>
            </div>
            {state === 'paused' ? <PartnerActions partner={p} paused /> : (
              <button type="button" className="btn sm" disabled={busy} onClick={() => void save(p.id, 'active')}>
                {t('partnerAccess.restore')}
              </button>
            )}
          </div>
        );
      })}
      {error && <span className="composer-error" role="alert">{t(error)}</span>}
    </details>
  );
}

/** Step 2 shows all choices even when the active roster is empty. Each choice saves immediately. */
export function PartnerChoices({ onSaving }: { onSaving?: (busy: boolean) => void }) {
  const { t } = useI18n();
  const { catalog, busy, error, save } = useAccessChange();
  const profiles = usePartners(useAllPartners(true));
  const hintId = useId();
  if (!serviceBridge()?.setPartnerAccess || !catalog) return null;
  return (
    <fieldset className="pa-choices" disabled={busy} aria-describedby={hintId}>
      <legend>{t('partnerAccess.choose')}</legend>
      <p id={hintId}>{t('partnerAccess.chooseHint')}</p>
      <div className="pa-options">
        {profiles.map(p => (
          <label key={p.id}>
            <input type="checkbox" checked={catalog.items.some(item => item.id === p.id)}
              onChange={e => {
                onSaving?.(true);
                void save(p.id, e.target.checked ? 'active' : 'paused').finally(() => onSaving?.(false));
              }} />
            <PartnerBadge partner={p} />
            <span>{p.nickname}<small>{p.product}</small></span>
          </label>
        ))}
      </div>
      {error && <span className="composer-error" role="alert">{t(error)}</span>}
    </fieldset>
  );
}
