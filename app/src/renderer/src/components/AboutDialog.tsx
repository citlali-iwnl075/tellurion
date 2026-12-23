import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import notices from '../../../../../THIRD_PARTY_NOTICES.md?raw';

// The phone build runs vite without electron.vite.config.ts, so the define may be missing there.
const appVersion = () => (typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '');

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const version = appVersion();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal about-dialog" role="dialog" aria-modal="true" aria-labelledby="about-title">
        <h2 className="modal-title" id="about-title">
          {t('about.title')}
        </h2>
        <div className="about-tagline">{t('about.tagline')}</div>
        {version ? <div className="about-version">{t('about.version', { version })}</div> : null}
        <div className="modal-label">{t('about.notices')}</div>
        <pre className="about-notices" tabIndex={0}>
          {notices}
        </pre>
        <div className="modal-actions">
          <button type="button" className="btn sm" onClick={onClose}>
            {t('about.close')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
