import { useI18n } from '@/i18n';
import { PartnerBadge } from '@/components/Partner';
import { dailyTotals, formatTokens, type UsageRecord } from '@/lib/usage';
import { useProjectGroups, useProjectGroupTitle, type UsageView } from './shared';

export function ProjectsTab({ view }: { view: UsageView }) {
  const { t } = useI18n();
  const groupTitle = useProjectGroupTitle(view.partners);
  const rows = useProjectGroups(view.records);
  const total = Math.max(1, rows.reduce((s, r) => s + r.tokens, 0));
  if (rows.length === 0) return <div className="card usage-panel usage-empty">{t('usage.empty')}</div>;
  return (
    <div className="card usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr>
            <th>{t('usage.col.project')}</th>
            <th>{t('usage.col.partners')}</th>
            <th className="r">{t('usage.tokens')}</th>
            <th className="share-col">{t('usage.col.share')}</th>
            <th className="r">{t('usage.col.value')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={r.kind === 'unassigned' ? 'muted' : undefined}>
              <td title={r.kind === 'folder' && r.folder ? r.folder : r.kind === 'unassigned' ? t('usage.unmappedHelp') : undefined}>
                {groupTitle(r)}
              </td>
              <td>
                <span className="badge-row">
                  {view.partners
                    .filter((p) => r.partnerIds.includes(p.id))
                    .map((p) => (
                      <PartnerBadge key={p.id} partner={p} />
                    ))}
                </span>
              </td>
              <td className="r num">{formatTokens(r.tokens)}</td>
              <td className="share-col">
                <span className="share-cell">
                  <span className="bar-track">
                    <span className="bar-fill" style={{ display: 'block', width: `${(r.tokens / total) * 100}%`, background: 'var(--brand)' }} />
                  </span>
                  <span className="num">{Math.round((r.tokens / total) * 100)}%</span>
                </span>
              </td>
              <td className="r num">{view.moneyFromUsd(r.valueUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function sums(records: UsageRecord[]) {
  return records.reduce(
    (s, r) => ({ input: s.input + r.input, output: s.output + r.output, cacheRead: s.cacheRead + r.cacheRead, valueUsd: s.valueUsd + r.valueUsd }),
    { input: 0, output: 0, cacheRead: 0, valueUsd: 0 },
  );
}

export function DailyTab({ view }: { view: UsageView }) {
  const { t, locale } = useI18n();
  const days = view.monthDays.filter((d) => d <= view.today).reverse();
  const totals = dailyTotals(view.records, days);
  const fmt = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', weekday: 'short' });
  const all = sums(view.records);
  const cell = (n: number) => (n > 0 ? formatTokens(n) : '—');
  if (days.length === 0) return <div className="card usage-panel usage-empty">{t('usage.empty')}</div>;
  return (
    <div className="card usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr>
            <th>{t('usage.col.date')}</th>
            <th className="r">{t('usage.col.input')}</th>
            <th className="r">{t('usage.col.output')}</th>
            <th className="r">{t('usage.col.cache')}</th>
            <th className="r">{t('usage.col.total')}</th>
            <th className="r">{t('usage.col.value')}</th>
          </tr>
        </thead>
        <tbody>
          <tr className="total-row">
            <td>{t('usage.total')}</td>
            <td className="r num">{cell(all.input)}</td>
            <td className="r num">{cell(all.output)}</td>
            <td className="r num">{cell(all.cacheRead)}</td>
            <td className="r num">{cell(all.input + all.output + all.cacheRead)}</td>
            <td className="r num">{view.moneyFromUsd(all.valueUsd)}</td>
          </tr>
          {totals.map((d) => {
            const s = sums(view.records.filter((r) => r.day === d.day));
            return (
              <tr key={d.day} className={d.tokens === 0 ? 'muted' : undefined}>
                <td>{fmt.format(new Date(`${d.day}T00:00:00`))}</td>
                <td className="r num">{cell(s.input)}</td>
                <td className="r num">{cell(s.output)}</td>
                <td className="r num">{cell(s.cacheRead)}</td>
                <td className="r num">{cell(d.tokens)}</td>
                <td className="r num">{d.tokens > 0 ? view.moneyFromUsd(d.valueUsd) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
