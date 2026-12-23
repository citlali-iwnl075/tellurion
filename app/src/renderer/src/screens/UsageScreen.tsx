import { useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { useAllPartners } from '@/lib/customPartners';
import { SAMPLE_API_EXTRAS } from '@/mock/usage';
import { usePartners } from '@/lib/partnerSettings';
import { CURRENCIES, dayKey, daysOfMonth, summarize, tokensOf, type Currency } from '@/lib/usage';
import { useLedger } from '@/lib/usageData';
import { useLocalUsage } from '@/lib/localUsage';
import { localUsageRecords, otherPartner, type UsageSource } from '@/lib/localUsageMerge';
import { moneyFormatters, type UsageView } from './usage/shared';
import { OverviewTab } from './usage/OverviewTab';
import { CalendarTab, useCalendarSelection } from './usage/CalendarTab';
import { DailyTab, ProjectsTab } from './usage/TablesTab';

type Tab = 'overview' | 'calendar' | 'projects' | 'daily';
const TABS: Tab[] = ['overview', 'calendar', 'projects', 'daily'];
const SOURCES: UsageSource[] = ['all', 'app', 'cli'];
const CURRENCY_KEY = 'tellurion.currency';

/** Default currency from the system region, not the UI language (a zh-CN UI can still be in Taiwan). */
export function defaultCurrency(lang: string): Currency {
  if (/-(TW|HK|MO)\b/i.test(lang)) return 'TWD';
  if (/-CN\b/i.test(lang) || /^zh$/i.test(lang)) return 'CNY';
  if (/^ja\b/i.test(lang) || /-JP\b/i.test(lang)) return 'JPY';
  return 'USD';
}

function useCurrency(): [Currency, (c: Currency) => void] {
  const [currency, setState] = useState<Currency>(() => {
    const saved = localStorage.getItem(CURRENCY_KEY);
    return saved && (CURRENCIES as string[]).includes(saved) ? (saved as Currency) : defaultCurrency(navigator.language);
  });
  return [
    currency,
    (c) => {
      localStorage.setItem(CURRENCY_KEY, c);
      setState(c);
    },
  ];
}

export function UsageScreen() {
  const { t, locale } = useI18n();
  const now = useMemo(() => new Date(), []);
  const today = dayKey(now);
  // Real usage from the service; the browser preview (no service) keeps the sample ledger.
  const ledger = useLedger(now);
  const { records: allRecords, subscriptions, fx } = ledger;
  const allPartners = usePartners(useAllPartners(true));
  const local = useLocalUsage();

  const [tab, setTab] = useState<Tab>(() => {
    const q = new URLSearchParams(location.search).get('tab');
    return q && (TABS as string[]).includes(q) ? (q as Tab) : 'overview';
  });
  const [currency, setCurrency] = useCurrency();
  const [month, setMonth] = useState<{ y: number; m: number; picked?: string }>({ y: now.getFullYear(), m: now.getMonth() });
  const [filter, setFilter] = useState<string | null>(null);
  const [source, setSource] = useState<UsageSource>('all');

  // S153: local CLI usage from the desktop bridge. When it cannot be read (failed) or
  // there is no bridge (browser preview), only the service numbers are shown.
  const localAvailable = local.live && !local.failed;
  const activeSource: UsageSource = localAvailable ? source : 'app';
  const localData = localAvailable ? local.data : null;
  const localMerge = useMemo(() => localUsageRecords(localData, allPartners, fx), [localData, allPartners, fx]);
  const partnersAll = useMemo(
    () => (localMerge.hasOther ? [...allPartners, otherPartner(t('usage.other'))] : allPartners),
    [allPartners, localMerge.hasOther, t],
  );
  const localScanning = localAvailable && local.data?.scanning === true;

  const isCurrentMonth = month.y === now.getFullYear() && month.m === now.getMonth();
  const earliest = useMemo(
    () => [...allRecords, ...localMerge.records].reduce((min, r) => (r.day < min ? r.day : min), today),
    [allRecords, localMerge.records, today],
  );
  const monthDays = daysOfMonth(month.y, month.m);
  const canGoBack = monthDays[0]! > earliest;
  const shiftMonth = (delta: number) =>
    setMonth(({ y, m }) => {
      const d = new Date(y, m + delta, 1);
      return { y: d.getFullYear(), m: d.getMonth() };
    });

  // Select the month and the exact day atomically, including when stepping across Dec/Jan.
  const pickDay = (day: string) => setMonth({ y: Number(day.slice(0, 4)), m: Number(day.slice(5, 7)) - 1, picked: day });

  const partners = filter ? partnersAll.filter((p) => p.id === filter) : partnersAll;
  const ids = new Set(partners.map((p) => p.id));
  const prefix = monthDays[0]!.slice(0, 7);
  const combined =
    activeSource === 'app' ? allRecords : activeSource === 'cli' ? localMerge.records : [...allRecords, ...localMerge.records];
  // S139: the calendar's week/year views need every date, not only the selected month.
  const everyShown = combined.filter((r) => ids.has(r.partnerId));
  const records = everyShown.filter(r => r.day.startsWith(prefix));
  const apiIds = new Set(partnersAll.filter((p) => p.connection === 'api').map((p) => p.id));
  const summary = summarize(
    records,
    subscriptions,
    partners.map((p) => p.id),
    apiIds,
    currency,
    fx,
    { records: everyShown, today, back: (now.getFullYear() - month.y) * 12 + now.getMonth() - month.m },
  );
  // Tokens that have a price: a partner with tokens but none of them priced shows tokens only.
  const pricedTokens: Record<string, number> = {};
  for (const p of summary.partners) {
    const own = p.cycle ? everyShown.filter((r) => r.day >= p.cycle!.from && r.day <= p.cycle!.to) : records;
    for (const r of own) if (r.partnerId === p.partnerId && r.valueUsd > 0) pricedTokens[r.partnerId] = (pricedTokens[r.partnerId] ?? 0) + tokensOf(r);
  }
  // Video generation etc. are not partners: only shown for the current month with no partner filter.
  const extrasUsd = !ledger.live && !filter && isCurrentMonth ? SAMPLE_API_EXTRAS.reduce((s, e) => s + e.spendUsd, 0) : 0;

  const view: UsageView = {
    records,
    partners,
    summary,
    currency,
    fx: fx,
    today,
    monthDays,
    ...moneyFormatters(currency, fx, locale),
    openProjects: () => setTab('projects'),
    subscriptions,
    defaults: ledger.defaults,
    pricedTokens,
    allRecords: everyShown,
    earliest,
    openMonth: (y, m) => setMonth({ y, m }),
  };
  const calendar = useCalendarSelection(view, tab === 'calendar', month.picked, pickDay);
  const useRange = tab === 'calendar' && calendar.period !== 'month';
  const shown = (r: { day: string; partnerId: string }) => ids.has(r.partnerId) && (useRange
    ? r.day >= calendar.from && r.day <= calendar.to
    : r.day.startsWith(prefix));
  // The price notes follow the source switch: service rows only count when the service side is shown.
  const unpriced =
    (activeSource !== 'cli' ? ledger.unpricedRows.filter(shown).length : 0) +
    (activeSource !== 'app' ? localMerge.unpricedRows.filter(shown).length : 0);
  const estimated =
    (activeSource !== 'cli' ? ledger.estimatedRows.filter(shown).length : 0) +
    (activeSource !== 'app' ? localMerge.estimatedRows.filter(shown).length : 0);
  const monthLabel = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(new Date(month.y, month.m, 1));

  return (
    <div className="page-wrap usage-page">
      <div className="page-head">
        <h1 className="page-title">{t('usage.title')}</h1>
        <div className="usage-controls">
          <div className="seg-group" role="radiogroup" aria-label={t('usage.currency')}>
            {CURRENCIES.map((c) => (
              <button
                type="button"
                key={c}
                role="radio"
                aria-checked={currency === c}
                className={`seg${currency === c ? ' active' : ''}`}
                onClick={() => setCurrency(c)}
              >
                {t(`usage.currency.${c}` as MessageKey)}
              </button>
            ))}
          </div>
          {useRange ? (
            <span className="month-label num">{calendar.label}</span>
          ) : (
            <div className="month-nav">
              <button type="button" className="icon-btn sm" onClick={() => shiftMonth(-1)} disabled={!canGoBack} aria-label={t('usage.prevMonth')}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <path d="M15 18l-6-6 6-6" />
                </svg>
              </button>
              <span className="month-label num">{monthLabel}</span>
              <button type="button" className="icon-btn sm" onClick={() => shiftMonth(1)} disabled={isCurrentMonth} aria-label={t('usage.nextMonth')}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                  <path d="M9 18l6-6-6-6" />
                </svg>
              </button>
            </div>
          )}
        </div>
      </div>

      {localAvailable ? (
        <div className="usage-source">
          <div className="seg-group" role="radiogroup" aria-label={t('usage.source')}>
            {SOURCES.map((s) => (
              <button
                type="button"
                key={s}
                role="radio"
                aria-checked={activeSource === s}
                className={`seg${activeSource === s ? ' active' : ''}`}
                onClick={() => setSource(s)}
              >
                {t(`usage.source.${s}` as MessageKey)}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="usage-bar">
        <div className="usage-tabs" role="tablist" aria-label={t('usage.tabs')}>
          {TABS.map((id) => (
            <button
              type="button"
              key={id}
              role="tab"
              aria-selected={tab === id}
              className={`usage-tab${tab === id ? ' active' : ''}`}
              onClick={() => {
                if (id !== 'calendar') calendar.switchPeriod('month');
                setTab(id);
              }}
            >
              {t(`usage.tab.${id}` as MessageKey)}
            </button>
          ))}
        </div>
        <div className="usage-filter" role="radiogroup" aria-label={t('usage.filter')}>
          <button type="button" role="radio" aria-checked={filter === null} className={`target-chip${filter === null ? ' active' : ''}`} onClick={() => setFilter(null)}>
            {t('usage.all')}
          </button>
          {partnersAll.map((p) => (
            <button
              type="button"
              key={p.id}
              role="radio"
              aria-checked={filter === p.id}
              className={`target-chip${filter === p.id ? ' active' : ''}`}
              onClick={() => setFilter(filter === p.id ? null : p.id)}
            >
              <span className="sdot" style={{ background: p.color }} /> {p.nickname}
            </button>
          ))}
        </div>
      </div>

      {ledger.failed ? <div className="usage-empty usage-note" role="alert">{t('usage.loadFailed')}</div> : null}
      {localScanning ? (
        <div className="usage-empty usage-note usage-local-scan" role="status">
          {t('usage.localScanning')}
        </div>
      ) : null}
      {unpriced > 0 || estimated > 0 ? (
        <div className="usage-notes">
          {unpriced > 0 ? <div className="usage-empty usage-note">{t('usage.unpriced', { count: unpriced })}</div> : null}
          {estimated > 0 ? <div className="usage-empty usage-note">{t('usage.estimated', { count: estimated })}</div> : null}
        </div>
      ) : null}
      <div role="tabpanel" className="usage-panel-stack">
        {tab === 'overview' ? <OverviewTab view={view} extrasUsd={extrasUsd} /> : null}
        {tab === 'calendar' ? <CalendarTab calendar={calendar} view={view} /> : null}
        {tab === 'projects' ? <ProjectsTab view={view} /> : null}
        {tab === 'daily' ? <DailyTab view={view} /> : null}
      </div>
    </div>
  );
}
