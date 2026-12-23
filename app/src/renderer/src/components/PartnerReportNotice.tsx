/**
 * S468: the assistant's own reports, shown while the main window is in front (main sends a system
 * notification otherwise). For the user only: never written to a chat, never wakes a partner.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PartnerReport } from '../../../shared/notify/partnerHealth';
import { useI18n } from '@/i18n';
import { partnerHealthBridge } from '@/lib/partnerHealth';
import { openSettingsSection } from '@/lib/settingsNav';
import { openTeam } from '@/lib/teams';
import '@/styles/partnerHealth.css';

export const GOOD_NEWS_MS = 8000;
const MAX_WAITING = 5;

export function PartnerReportNotice() {
  const { t } = useI18n();
  const bridge = partnerHealthBridge();
  const [reports, setReports] = useState<PartnerReport[]>([]);
  const [held, setHeld] = useState(false);
  const seen = useRef(new Set<string>());
  useEffect(() => bridge?.onReport(report => {
    if (seen.current.has(report.id)) return;
    seen.current.add(report.id);
    setReports(all => [...all, report].slice(-MAX_WAITING));
  }), [bridge]);

  const report = reports[0];
  const id = report?.id;
  const close = useCallback(() => {
    setHeld(false);
    setReports(all => all.filter(r => r.id !== id));
  }, [id]);
  const trouble = report?.items.some(i => i.kind === 'worse' || i.kind === 'stuck') ?? false;
  // Good news leaves by itself; trouble waits for the user.
  useEffect(() => {
    if (!id || trouble || held) return;
    const timer = setTimeout(close, GOOD_NEWS_MS);
    return () => clearTimeout(timer);
  }, [id, trouble, held, close]);

  if (!report) return null;
  const channels = new Set(report.items.flatMap(i => (i.channelId ? [i.channelId] : [])));
  const channel = channels.size === 1 ? [...channels][0] : undefined;
  const connection = report.items.some(i => i.kind === 'worse');
  return (
    <aside className="rb-wrap" aria-label={t('health.report.label')}>
      <div
        className="rb-card rb-session health-report"
        data-trouble={trouble}
        onPointerEnter={() => setHeld(true)}
        onPointerLeave={() => setHeld(false)}
        onFocus={() => setHeld(true)}
        onBlur={() => setHeld(false)}
      >
        <span className="rb-title" role="status">{report.text}</span>
        {connection ? (
          <button type="button" className="btn sm" onClick={() => { close(); openSettingsSection('partners'); }}>{t('health.report.settings')}</button>
        ) : channel ? (
          <button type="button" className="btn sm" onClick={() => { close(); openTeam(channel); }}>{t('health.report.open')}</button>
        ) : null}
        <button type="button" className="btn sm" onClick={close}>{t('voice.outcome.close')}</button>
      </div>
    </aside>
  );
}
