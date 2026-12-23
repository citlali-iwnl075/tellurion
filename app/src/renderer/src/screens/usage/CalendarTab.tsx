import { useState } from 'react';
import { useI18n } from '@/i18n';
import { PartnerBadge } from '@/components/Partner';
import { dailyTotals, formatTokens } from '@/lib/usage';
import {
  addDays,
  CALENDAR_PERIODS,
  dayBreakdown,
  rangeTotals,
  stepBounds,
  weekDays,
  yearMonths,
  type CalendarPeriod,
} from '@/lib/usageCalendar';
import { PartnerLegend, StackedBars, useProjectGroups, useProjectGroupTitle, type UsageView } from './shared';

/** Heat level 0–4 for a day's tokens relative to the busiest day of the month. */
export function heatLevel(tokens: number, max: number): number {
  if (tokens <= 0 || max <= 0) return 0;
  return Math.min(4, Math.ceil((tokens / max) * 4));
}

const PERIOD_KEY = {
  day: 'usage.cal.day',
  week: 'usage.cal.week',
  month: 'usage.cal.month',
  year: 'usage.cal.year',
} as const;

const PREV_KEY = { day: 'usage.cal.prevDay', week: 'usage.cal.prevWeek', year: 'usage.cal.prevYear' } as const;
const NEXT_KEY = { day: 'usage.cal.nextDay', week: 'usage.cal.nextWeek', year: 'usage.cal.nextYear' } as const;

/** S139 (#68): one day's detail — total, partners, input/output/cache split, and projects. */
function CalendarDetail({ view, day }: { view: UsageView; day: string | null }) {
  const { t, locale } = useI18n();
  const groupTitle = useProjectGroupTitle(view.partners);
  const dayFmt = new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'short' });
  // S267: the day's projects use the same folder / team-name / 未分项目 grouping as the Projects tab.
  const groups = useProjectGroups(day ? view.allRecords.filter((r) => r.day === day) : []);
  if (!day) return <div className="usage-empty">{t('usage.empty')}</div>;
  const b = dayBreakdown(view.allRecords, day);
  return (
    <>
      <div className="sec-title">{dayFmt.format(new Date(`${day}T00:00:00`))}</div>
      <div className="cal-detail-total">
        {b.tokens > 0
          ? t('usage.dayTotal', { tokens: formatTokens(b.tokens), value: view.moneyFromUsd(b.valueUsd) })
          : t('usage.noUsage')}
      </div>
      {view.partners
        .filter((p) => b.byPartner[p.id])
        .map((p) => (
          <div className="p-quota" key={p.id}>
            <div className="p-quota-row">
              <span className="cal-partner">
                <PartnerBadge partner={p} /> {p.nickname}
              </span>
              <span className="num">{formatTokens(b.byPartner[p.id]!)}</span>
            </div>
            <div className="bar-track">
              <div
                className="bar-fill"
                style={{ width: `${(b.byPartner[p.id]! / b.tokens) * 100}%`, background: p.color }}
              />
            </div>
          </div>
        ))}
      {b.tokens > 0 ? (
        <>
          <div className="cal-detail-split">
            <div className="cal-split-item">
              <span title={t('usage.col.input')}>{t('usage.col.input')}</span>
              <span className="num">{formatTokens(b.input)}</span>
            </div>
            <div className="cal-split-item">
              <span title={t('usage.col.output')}>{t('usage.col.output')}</span>
              <span className="num">{formatTokens(b.output)}</span>
            </div>
            <div className="cal-split-item">
              <span title={t('usage.col.cache')}>{t('usage.col.cache')}</span>
              <span className="num">{formatTokens(b.cacheRead)}</span>
            </div>
          </div>
          {groups.length > 0 ? (
            <div className="cal-projects">
              <div className="cal-projects-title">{t('usage.col.project')}</div>
              {groups.map((row) => (
                <div className="cal-proj-row" key={row.key}>
                  <span className="cal-proj-name">{groupTitle(row)}</span>
                  <span className="num">{formatTokens(row.tokens)}</span>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/** S139 (#68): a year's totals and partner split (the year grid is next to it). */
function YearDetail({ view, year }: { view: UsageView; year: number }) {
  const { t, locale } = useI18n();
  const yearFmt = new Intl.DateTimeFormat(locale, { year: 'numeric' });
  const total = rangeTotals(view.allRecords, `${year}-01-01`, `${year}-12-31`);
  return (
    <>
      <div className="sec-title">{yearFmt.format(new Date(year, 0, 1))}</div>
      <div className="cal-detail-total">
        {t('usage.cal.yearTotal', { tokens: formatTokens(total.tokens), value: view.moneyFromUsd(total.valueUsd) })}
      </div>
      {view.partners
        .filter((p) => total.byPartner[p.id])
        .map((p) => (
          <div className="p-quota" key={p.id}>
            <div className="p-quota-row">
              <span className="cal-partner">
                <PartnerBadge partner={p} /> {p.nickname}
              </span>
              <span className="num">{formatTokens(total.byPartner[p.id]!)}</span>
            </div>
            <div className="bar-track">
              <div
                className="bar-fill"
                style={{ width: `${(total.byPartner[p.id]! / total.tokens) * 100}%`, background: p.color }}
              />
            </div>
          </div>
        ))}
    </>
  );
}

/** One cursor drives the heading, price notes, drill-down and period switches. */
export function useCalendarSelection(view: UsageView, active: boolean, picked: string | undefined, setPicked: (day: string) => void) {
  const { t, locale } = useI18n();
  const [period, setPeriod] = useState<CalendarPeriod>('month');
  const days = active ? dailyTotals(view.records, view.monthDays) : [];
  const lastActive = [...days].reverse().find((d) => d.day <= view.today && d.tokens > 0)?.day;
  const selected = days.find((d) => d.day === (picked ?? lastActive)) ?? null;

  // S139: the week and day views share one anchor day; the year view keeps its own year.
  // The anchor starts from whatever day the month view shows and moves with the nav buttons.
  const seed = selected?.day ?? [...view.monthDays].reverse().find((d) => d <= view.today) ?? view.monthDays[0]!;
  const anchor = picked ?? seed;
  const week = weekDays(anchor);
  const [year, setYear] = useState(() => Number(anchor.slice(0, 4)));
  const bounds =
    period === 'year'
      ? stepBounds('year', `${year}`, view.earliest, view.today)
      : period === 'week'
        ? stepBounds('week', anchor, view.earliest, view.today)
        : period === 'day'
          ? stepBounds('day', anchor, view.earliest, view.today)
          : { prev: false, next: false };

  const switchPeriod = (next: CalendarPeriod) => {
    if (next === period) return;
    if (next === 'year') setYear(Number(anchor.slice(0, 4)));
    setPeriod(next);
  };
  const step = (dir: 1 | -1) => {
    if (period === 'year') setYear((y) => y + dir);
    else if (period === 'week') {
      // The next week can be the current, partial week. Never select a future weekday.
      const next = addDays(anchor, dir * 7);
      setPicked(next > view.today ? view.today : next);
    } else if (period === 'day') setPicked(addDays(anchor, dir));
  };
  const openMonth = (monthIndex: number) => {
    setPeriod('month');
    view.openMonth(year, monthIndex);
  };

  const from = period === 'year' ? `${year}-01-01` : period === 'week' ? week[0]! : anchor;
  const to = period === 'year' ? `${year}-12-31` : period === 'week' ? week[6]! : anchor;
  const fmt = new Intl.DateTimeFormat(locale, period === 'year'
    ? { year: 'numeric' } : { year: 'numeric', month: 'long', day: 'numeric' });
  const date = (day: string) => fmt.format(new Date(`${day}T00:00:00`));
  const label = period === 'week' ? t('usage.cal.weekRange', { from: date(from), to: date(to) }) : date(from);
  return { period, anchor, week, year, days, selected, bounds, from, to, label, switchPeriod, step, openMonth, setPicked };
}

export function CalendarTab({ view, calendar }: { view: UsageView; calendar: ReturnType<typeof useCalendarSelection> }) {
  const { t, locale } = useI18n();
  const { period, anchor, week, year, days, selected, bounds, switchPeriod, step, openMonth, setPicked } = calendar;
  const max = Math.max(0, ...days.map((d) => d.tokens));
  const weekRows = dailyTotals(view.allRecords, week);
  const weekMax = Math.max(0, ...weekRows.map((d) => d.tokens));
  const yearRows = period === 'year' ? yearMonths(year).map((m) => rangeTotals(view.allRecords, `${m}-01`, `${m}-31`)) : [];
  const yearMax = Math.max(0, ...yearRows.map((r) => r.tokens));

  // Monday-first grid: blank cells before the 1st.
  const first = new Date(`${view.monthDays[0]}T00:00:00`);
  const lead = (first.getDay() + 6) % 7;
  const weekdayFmt = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
  const weekdays = Array.from({ length: 7 }, (_, i) => weekdayFmt.format(new Date(2026, 0, 5 + i)));
  const dayFmt = new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'short' });
  const rangeDayFmt = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' });
  const monthFmt = new Intl.DateTimeFormat(locale, { month: 'short' });
  const yearMonthFmt = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' });
  const yearFmt = new Intl.DateTimeFormat(locale, { year: 'numeric' });
  const weekLabel = t('usage.cal.weekRange', {
    from: rangeDayFmt.format(new Date(`${week[0]}T00:00:00`)),
    to: rangeDayFmt.format(new Date(`${week[6]}T00:00:00`)),
  });

  return (
    <>
      <div className="cal-toolbar">
        <div className="seg-group cal-period" role="radiogroup" aria-label={t('usage.cal.period')}>
          {CALENDAR_PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={period === p}
              className={`seg${period === p ? ' active' : ''}`}
              onClick={() => switchPeriod(p)}
            >
              {t(PERIOD_KEY[p])}
            </button>
          ))}
        </div>
        <div className="cal-nav">
          {period !== 'month' ? (
            <>
              <button type="button" className="btn sm ghost" disabled={!bounds.prev} onClick={() => step(-1)}>
                {t(PREV_KEY[period])}
              </button>
              <button type="button" className="btn sm ghost" disabled={!bounds.next} onClick={() => step(1)}>
                {t(NEXT_KEY[period])}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {period === 'month' ? (
        <>
          <div className="usage-cal-layout">
            <div className="card usage-panel">
              <div className="cal-grid" role="grid">
                {weekdays.map((w, i) => (
                  <span key={i} className="cal-weekday" role="columnheader">
                    {w}
                  </span>
                ))}
                {Array.from({ length: lead }, (_, i) => (
                  <span key={`blank-${i}`} />
                ))}
                {days.map((d) => {
                  const future = d.day > view.today;
                  const level = heatLevel(d.tokens, max);
                  return (
                    <button
                      type="button"
                      key={d.day}
                      className={`cal-cell heat-${level}${selected?.day === d.day ? ' selected' : ''}${d.day === view.today ? ' today' : ''}`}
                      disabled={future}
                      onClick={() => setPicked(d.day)}
                      aria-pressed={selected?.day === d.day}
                      aria-label={t('usage.cal.cellLabel', { day: dayFmt.format(new Date(`${d.day}T00:00:00`)), tokens: formatTokens(d.tokens) })}
                    >
                      <span className="cal-day num">{Number(d.day.slice(8))}</span>
                      {d.tokens > 0 ? <span className="cal-tokens num">{formatTokens(d.tokens)}</span> : null}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="card usage-panel cal-detail">
              <CalendarDetail view={view} day={selected?.day ?? null} />
            </div>
          </div>

          <div className="card usage-panel">
            <div className="sec-row">
              <span className="sec-title">{t('usage.monthChart')}</span>
              <PartnerLegend partners={view.partners} />
            </div>
            <StackedBars
              days={days}
              partners={view.partners}
              height={150}
              label={(day, i) => (i === 0 || (i + 1) % 5 === 0 ? String(Number(day.slice(8))) : null)}
            />
          </div>
        </>
      ) : null}

      {period === 'week' ? (
        <>
          <div className="usage-cal-layout">
            <div className="card usage-panel cal-week-card">
              <div className="cal-range">{weekLabel}</div>
              <div className="cal-grid cal-week-grid" role="grid">
                {weekdays.map((w, i) => (
                  <span key={i} className="cal-weekday" role="columnheader">
                    {w}
                  </span>
                ))}
                {weekRows.map((d) => {
                  const future = d.day > view.today;
                  const level = heatLevel(d.tokens, weekMax);
                  const active = d.day === anchor;
                  return (
                    <button
                      type="button"
                      key={d.day}
                      className={`cal-cell cal-week-cell heat-${level}${active ? ' selected' : ''}${d.day === view.today ? ' today' : ''}`}
                      disabled={future}
                      onClick={() => setPicked(d.day)}
                      aria-pressed={active}
                      aria-label={t('usage.cal.cellLabel', { day: dayFmt.format(new Date(`${d.day}T00:00:00`)), tokens: formatTokens(d.tokens) })}
                    >
                      <span className="cal-day num">{Number(d.day.slice(8))}</span>
                      {d.tokens > 0 ? <span className="cal-tokens num">{formatTokens(d.tokens)}</span> : null}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="card usage-panel cal-detail">
              <CalendarDetail view={view} day={anchor} />
            </div>
          </div>

          <div className="card usage-panel">
            <div className="sec-row">
              <span className="sec-title">{weekLabel}</span>
              <PartnerLegend partners={view.partners} />
            </div>
            <StackedBars
              days={weekRows}
              partners={view.partners}
              height={150}
              label={(day) => weekdayFmt.format(new Date(`${day}T00:00:00`))}
            />
          </div>
        </>
      ) : null}

      {period === 'day' ? (
        <div className="card usage-panel cal-detail cal-detail-day">
          <CalendarDetail view={view} day={anchor} />
        </div>
      ) : null}

      {period === 'year' ? (
        <div className="usage-cal-layout">
          <div className="card usage-panel">
            <div className="cal-range">{yearFmt.format(new Date(year, 0, 1))}</div>
            <div className="cal-grid cal-year-grid" role="grid">
              {yearRows.map((row, i) => {
                const monthKey = yearMonths(year)[i]!;
                const monthDate = new Date(year, i, 1);
                const future = monthKey > view.today.slice(0, 7);
                const level = heatLevel(row.tokens, yearMax);
                const current = view.monthDays[0]?.slice(0, 7) === monthKey;
                return (
                  <button
                    type="button"
                    key={monthKey}
                    className={`cal-cell cal-year-cell heat-${level}${current ? ' selected' : ''}${monthKey === view.today.slice(0, 7) ? ' today' : ''}`}
                    disabled={future}
                    onClick={() => openMonth(i)}
                    aria-pressed={current}
                    aria-label={t('usage.cal.cellLabel', { day: yearMonthFmt.format(monthDate), tokens: formatTokens(row.tokens) })}
                  >
                    <span className="cal-day num">{monthFmt.format(monthDate)}</span>
                    {row.tokens > 0 ? <span className="cal-tokens num">{formatTokens(row.tokens)}</span> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="card usage-panel cal-detail">
            <YearDetail view={view} year={year} />
          </div>
        </div>
      ) : null}
    </>
  );
}
