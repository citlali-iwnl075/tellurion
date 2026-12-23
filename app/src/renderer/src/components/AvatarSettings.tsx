import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { PARTNERS } from '@/mock/data';
import { usePartnerCatalog } from '@/lib/customPartners';
import { usePartners } from '@/lib/partnerSettings';
import { AVATAR_REPO_URL, avatarBridge, useAvatarFaces, type AvatarCredit, type AvatarForm, type AvatarState, type AvatarStyle } from '@/lib/avatars';
import { PartnerBadge } from './Partner';

/** The whole picture as published, with the artist credit underneath. */
function PictureViewer({ partnerId, name, onClose }: { partnerId: string; name: string; onClose: () => void }) {
  const { t } = useI18n();
  const [pic, setPic] = useState<{ url: string; credit: AvatarCredit } | null | undefined>(undefined);
  useEffect(() => {
    void avatarBridge()?.full(partnerId).then(setPic);
  }, [partnerId]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (pic === null) return null;
  return (
    <div className="avatar-viewer" role="dialog" aria-modal="true" aria-label={name} onClick={onClose}>
      <figure className="avatar-viewer-card" onClick={(e) => e.stopPropagation()}>
        {pic ? <img src={pic.url} alt={name} /> : <div className="avatar-viewer-loading" />}
        {pic ? (
          <figcaption>
            <span>
              {t('avatars.credit', { creators: pic.credit.creators.join('、') || '—' })}
              {pic.credit.licence ? ` · ${pic.credit.licence}` : ''}
            </span>
            <a href={pic.credit.workUrl} target="_blank" rel="noreferrer">
              {t('avatars.original')}
            </a>
          </figcaption>
        ) : null}
        <button type="button" className="btn sm" onClick={onClose}>
          {t('common.close')}
        </button>
      </figure>
    </div>
  );
}

/**
 * Settings → 外观: brand marks or the community AI娘 pictures.
 * Pictures are fetched only when the user presses download, and stay on this computer.
 */
export function AvatarSettingsCard() {
  const { t } = useI18n();
  const catalog = usePartnerCatalog();
  const partners = usePartners(PARTNERS).filter(p => !catalog?.inactive?.some(row => row.partner.id === p.id));
  const faces = useAvatarFaces();
  const bridge = avatarBridge();
  const [state, setState] = useState<AvatarState | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [viewing, setViewing] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    void bridge.state().then(setState);
    return bridge.onChanged(() => void bridge.state().then(setState));
  }, [bridge]);

  const have = new Set(state?.credits.map((c) => c.partnerId));
  const downloaded = have.size > 0;
  const nameOf = (id: string) => partners.find((p) => p.id === id)?.nickname ?? id;

  const setPrefs = async (prefs: { style?: AvatarStyle; form?: AvatarForm }) => {
    const next = await bridge?.setPrefs(prefs);
    if (next) setState(next);
  };
  const download = async () => {
    if (!bridge) return;
    setBusy(true);
    try {
      const r = await bridge.download();
      if (r) {
        setState(r.state);
        setFailed(r.failed);
      }
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    const next = await bridge?.remove();
    if (next) {
      setState(next);
      setFailed([]);
    }
  };

  const style = state?.prefs.style ?? 'brand';
  const form = state?.prefs.form ?? 'chibi';

  return (
    <section className="card avatar-settings" aria-labelledby="avatar-settings-title">
      <h3 id="avatar-settings-title" className="s-card-title">
        {t('avatars.title')}
      </h3>

      <div className="seg-group" role="radiogroup" aria-label={t('avatars.title')}>
        {(['brand', 'character'] as const).map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={style === s}
            className={`seg${style === s ? ' active' : ''}`}
            disabled={!bridge || (s === 'character' && !downloaded)}
            onClick={() => void setPrefs({ style: s })}
          >
            {t(`avatars.style.${s}` as MessageKey)}
          </button>
        ))}
      </div>

      {downloaded ? (
        <div className="avatar-settings-row">
          <span className="ps-label">{t('avatars.form')}</span>
          <div className="seg-group" role="radiogroup" aria-label={t('avatars.form')}>
            {(['chibi', 'adult'] as const).map((f) => (
              <button
                key={f}
                type="button"
                role="radio"
                aria-checked={form === f}
                className={`seg${form === f ? ' active' : ''}`}
                onClick={() => void setPrefs({ form: f })}
              >
                {t(`avatars.form.${f}` as MessageKey)}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <ul className="avatar-faces">
        {partners.map((p) => (
          <li key={p.id}>
            {faces[p.id] && have.has(p.id) ? (
              <button type="button" className="avatar-face-btn" onClick={() => setViewing(p.id)} aria-label={t('avatars.view', { name: p.nickname })}>
                <PartnerBadge partner={p} size="md" />
              </button>
            ) : (
              <PartnerBadge partner={p} size="md" />
            )}
            <span>{p.nickname}</span>
          </li>
        ))}
      </ul>

      <p className="avatar-settings-note">
        {t('avatars.sourceNote')}{' '}
        <a href={AVATAR_REPO_URL} target="_blank" rel="noreferrer">
          {t('avatars.sourceLink')}
        </a>
      </p>

      {failed.length > 0 ? (
        <p className="avatar-settings-error" role="status">
          {t('avatars.failed', { names: failed.map(nameOf).join('、') })}
        </p>
      ) : null}
      {!bridge ? <p className="avatar-settings-note">{t('avatars.desktopOnly')}</p> : null}

      <div className="avatar-settings-actions">
        <button type="button" className="btn sm primary" disabled={!bridge || busy} onClick={() => void download()}>
          {downloaded ? t('avatars.redownload') : t('avatars.download')}
        </button>
        {busy ? <span className="avatar-settings-status">{t('avatars.downloading')}</span> : null}
        {downloaded && !busy ? (
          <button type="button" className="btn sm ghost" onClick={() => void remove()}>
            {t('avatars.remove')}
          </button>
        ) : null}
      </div>

      {viewing ? <PictureViewer partnerId={viewing} name={nameOf(viewing)} onClose={() => setViewing(null)} /> : null}
    </section>
  );
}
