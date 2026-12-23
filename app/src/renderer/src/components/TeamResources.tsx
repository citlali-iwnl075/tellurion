// S348: 「系统资源」panel at the bottom of the team sidebar (under the quota box).
// Four mini bars (memory / CPU / GPU / VRAM) + one C: free-space line. Desktop
// only: without the preload bridge nothing is rendered (web view / phone).
// Anything the main process could not read shows「—」; over 85% turns warning.
import { useI18n } from '@/i18n';
import { useSystemResources } from '@/lib/systemResources';
import type { SystemResourcesSnapshot } from '../../../shared/systemResources/types';

/** Values above this percentage are shown in the warning colour. */
export const RESOURCE_WARN_PERCENT = 85;

type PercentKey = 'memoryPercent' | 'cpuPercent' | 'gpuPercent' | 'vramPercent';
type TKey = Parameters<ReturnType<typeof useI18n>['t']>[0];

const ROWS: ReadonlyArray<{ key: string; metric: PercentKey; labelKey: TKey }> = [
  { key: 'memory', metric: 'memoryPercent', labelKey: 'team.resources.memory' },
  { key: 'cpu', metric: 'cpuPercent', labelKey: 'team.resources.cpu' },
  { key: 'gpu', metric: 'gpuPercent', labelKey: 'team.resources.gpu' },
  { key: 'vram', metric: 'vramPercent', labelKey: 'team.resources.vram' },
];

function barWidth(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '0%';
  return `${Math.min(100, Math.max(0, value))}%`;
}

function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${Math.round(value)}%`;
}

function formatFreeGb(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)} GB`;
}

export function TeamResources() {
  const { t } = useI18n();
  const { available, snapshot } = useSystemResources();
  if (!available) return null;

  const pick = (key: PercentKey): number | null => (snapshot ? snapshot[key] : null);
  const diskFreeGb: number | null = snapshot ? snapshot.diskFreeGb : null;

  return (
    <section className="tl-resources" data-testid="team-resources" aria-label={t('team.resources.title')}>
      <h3>{t('team.resources.title')}</h3>
      <ul>
        {ROWS.map((row) => {
          const value = pick(row.metric);
          const high = value !== null && Number.isFinite(value) && value > RESOURCE_WARN_PERCENT;
          return (
            <li
              key={row.key}
              data-resource={row.key}
              data-high={high ? 'true' : 'false'}
              title={`${t(row.labelKey)} ${formatPercent(value)}`}
            >
              <span className="tl-res-name">{t(row.labelKey)}</span>
              <span className="tl-res-bar" aria-hidden="true">
                <i style={{ width: barWidth(value) }} />
              </span>
              <b className="tl-res-val">{formatPercent(value)}</b>
            </li>
          );
        })}
        <li
          data-resource="disk"
          title={`${t('team.resources.disk')} ${formatFreeGb(diskFreeGb)}`}
        >
          <span className="tl-res-name">{t('team.resources.disk')}</span>
          <b className="tl-res-val">{formatFreeGb(diskFreeGb)}</b>
        </li>
      </ul>
    </section>
  );
}

export default TeamResources;
export type { SystemResourcesSnapshot };
