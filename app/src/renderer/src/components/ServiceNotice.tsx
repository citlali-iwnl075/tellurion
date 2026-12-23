import { useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { serviceBridge, useServiceStatus } from '@/lib/service';

const REASON: Record<string, MessageKey> = {
  missing: 'serviceNotice.missing',
  incompatible_or_locked: 'serviceNotice.locked',
};

/** S435: the local service dropped. It comes back by itself; the button is for when that ran out of tries. */
export function ServiceNotice() {
  const { t } = useI18n();
  const status = useServiceStatus();
  const [busy, setBusy] = useState(false);
  if (!status || status.state === 'starting' || status.state === 'ready') return null;
  const retrying = status.state === 'reconnecting';
  const title = t(retrying ? 'serviceNotice.reconnecting' : 'serviceNotice.lost');
  const reconnect = serviceBridge()?.reconnect;
  const retry = async () => {
    setBusy(true);
    await reconnect?.().catch(() => false);
    setBusy(false);
  };
  return (
    <aside className="rb-wrap" aria-label={title}>
      <div className="rb-card rb-session service-notice" role={retrying ? 'status' : 'alert'} data-state={status.state}>
        <span className="service-notice-dot" aria-hidden="true" />
        <span className="service-notice-text">
          <strong>{title}</strong>
          <span>{t(retrying ? 'serviceNotice.queueKept' : REASON[status.reason] ?? 'serviceNotice.retryHint')}</span>
        </span>
        {!retrying && reconnect && status.reason !== 'missing' ? (
          <button type="button" className="btn primary sm" disabled={busy} onClick={() => void retry()}>
            {t('serviceNotice.retry')}
          </button>
        ) : null}
      </div>
    </aside>
  );
}
