import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { buildReportText, collectReportEnv, copyToClipboard, type ReportEnv } from '@/lib/reportProblem';

const MAX_WHAT = 2000;

type CopyStatus = 'idle' | 'copied' | 'failed';

export function ReportProblemDialog({
  onClose,
  env,
  copy = copyToClipboard,
}: {
  onClose: () => void;
  env?: ReportEnv;
  copy?: (text: string) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [what, setWhat] = useState('');
  const [status, setStatus] = useState<CopyStatus>('idle');
  const reportEnv = useMemo(() => env ?? collectReportEnv(locale), [env, locale]);
  const reportText = useMemo(() => buildReportText(what, reportEnv), [what, reportEnv]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const onCopy = async () => {
    try {
      await copy(reportText);
      setStatus('copied');
    } catch {
      setStatus('failed');
    }
  };

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal report-dialog" role="dialog" aria-modal="true" aria-labelledby="report-title">
        <h3 className="modal-title" id="report-title">
          {t('report.title')}
        </h3>
        <p className="report-intro">{t('report.intro')}</p>
        <label className="modal-label" htmlFor="report-what">
          {t('report.whatLabel')}
        </label>
        <textarea
          id="report-what"
          className="modal-input report-textarea"
          rows={4}
          maxLength={MAX_WHAT}
          autoFocus
          value={what}
          placeholder={t('report.whatPlaceholder')}
          onChange={(e) => {
            setWhat(e.target.value);
            if (status !== 'idle') setStatus('idle');
          }}
        />
        <div className="modal-label">{t('report.diagLabel')}</div>
        <pre className="report-preview" tabIndex={0}>
          {reportText}
        </pre>
        <p className="report-hint">{t('report.hint')}</p>
        <div className="modal-actions">
          <span className={'report-status' + (status === 'failed' ? ' err' : '')} role="status">
            {status === 'copied' ? t('report.copied') : status === 'failed' ? t('report.copyFailed') : ''}
          </span>
          <button type="button" className="btn sm" onClick={onClose}>
            {t('report.close')}
          </button>
          <button type="button" className="btn sm primary" onClick={onCopy} disabled={!what.trim()}>
            {t('report.copy')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
