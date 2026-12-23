import { useI18n } from '@/i18n';
import type { AwaySummary } from '@/lib/awaySummary';

export interface AwaySummaryCardProps {
  summary: AwaySummary;
  onViewSubmissions: () => void;
  onDismiss: () => void;
}

/** S157 (#44): small card above the team feed summarizing what happened while the user was away. */
export function AwaySummaryCard({ summary, onViewSubmissions, onDismiss }: AwaySummaryCardProps) {
  const { t } = useI18n();

  const messageLine =
    summary.speakers.length > 0
      ? `${summary.speakers
          .map((speaker) =>
            t('team.away.speaker', {
              name: speaker.name,
              count: speaker.plus ? `${speaker.count}+` : speaker.count,
            }),
          )
          .join(t('team.away.sep'))}${
          summary.extraSpeakers > 0 ? t('team.away.moreSpeakers', { count: summary.extraSpeakers }) : ''
        }`
      : '';

  return (
    <section className="away-card" aria-label={t('team.away.title')}>
      <div className="away-card-body">
        <p className="away-card-title">{t('team.away.title')}</p>
        {messageLine ? <p className="away-card-line away-card-messages">{messageLine}</p> : null}
        {summary.submissions > 0 ? (
          <p className="away-card-line away-card-submissions">{t('team.away.submissions', { count: summary.submissions })}</p>
        ) : null}
        {summary.asks > 0 ? (
          <p className="away-card-line away-card-asks">{t('team.away.asks', { count: summary.asks })}</p>
        ) : null}
      </div>
      <div className="away-card-actions">
        {summary.submissions > 0 ? (
          <button type="button" className="btn primary sm" onClick={onViewSubmissions}>
            {t('team.away.viewSubmissions')}
          </button>
        ) : null}
        <button type="button" className="btn sm" onClick={onDismiss}>
          {t('team.away.dismiss')}
        </button>
      </div>
    </section>
  );
}
