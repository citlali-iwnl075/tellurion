import { projectTotals, tokensOf, type UsageRecord } from '@/lib/usage';

/** S139 (#68): day / week / month / year periods for the usage calendar. */
export type CalendarPeriod = 'day' | 'week' | 'month' | 'year';

export const CALENDAR_PERIODS: readonly CalendarPeriod[] = ['day', 'week', 'month', 'year'];

const DAY_MS = 86_400_000;
const at = (day: string) => new Date(`${day}T00:00:00Z`).getTime();
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Day key (YYYY-MM-DD) shifted by n days; UTC arithmetic so DST never moves the date. */
export function addDays(day: string, n: number): string {
  return fromMs(at(day) + n * DAY_MS);
}

/** Monday of the week that holds `day`. */
export function mondayOf(day: string): string {
  const wd = (new Date(at(day)).getUTCDay() + 6) % 7; // 0 = Monday … 6 = Sunday
  return addDays(day, -wd);
}

/** The Monday-first 7 days of the week that holds `day`. */
export function weekDays(day: string): string[] {
  const monday = mondayOf(day);
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/** The 12 month keys (YYYY-MM) of a year. */
export function yearMonths(year: number): string[] {
  return Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
}

export interface RangeTotal {
  input: number;
  output: number;
  cacheRead: number;
  tokens: number;
  valueUsd: number;
  /** Tokens per partner id. */
  byPartner: Record<string, number>;
}

/** Totals of the records whose day falls within [from, to] (inclusive, both YYYY-MM-DD). */
export function rangeTotals(records: UsageRecord[], from: string, to: string): RangeTotal {
  const total: RangeTotal = { input: 0, output: 0, cacheRead: 0, tokens: 0, valueUsd: 0, byPartner: {} };
  for (const r of records) {
    if (r.day < from || r.day > to) continue;
    total.input += r.input;
    total.output += r.output;
    total.cacheRead += r.cacheRead;
    total.tokens += tokensOf(r);
    total.valueUsd += r.valueUsd;
    total.byPartner[r.partnerId] = (total.byPartner[r.partnerId] ?? 0) + tokensOf(r);
  }
  return total;
}

export interface ProjectSlice {
  projectId: string | null;
  tokens: number;
  valueUsd: number;
}

export interface DayBreakdown extends RangeTotal {
  /** Busiest project first; rows without a project (null) come last (same order as projectTotals). */
  byProject: ProjectSlice[];
}

/** Everything one day shows: totals, split by partner and by project. */
export function dayBreakdown(records: UsageRecord[], day: string): DayBreakdown {
  const onDay = records.filter((r) => r.day === day);
  return {
    ...rangeTotals(onDay, day, day),
    byProject: projectTotals(onDay).map((p) => ({ projectId: p.projectId, tokens: p.tokens, valueUsd: p.valueUsd })),
  };
}

export interface StepBounds {
  prev: boolean;
  next: boolean;
}

/**
 * Whether the previous / next step of a period stays inside [earliest, today].
 * `anchor` is a day key for 'day' and 'week'; for 'year' pass the year as a 4-digit string.
 */
export function stepBounds(period: 'day' | 'week' | 'year', anchor: string, earliest: string, today: string): StepBounds {
  if (period === 'day') {
    return { prev: addDays(anchor, -1) >= earliest, next: addDays(anchor, 1) <= today };
  }
  if (period === 'week') {
    const monday = mondayOf(anchor);
    return { prev: addDays(monday, -1) >= earliest, next: addDays(monday, 7) <= today };
  }
  const year = Number(anchor.slice(0, 4));
  return { prev: year > Number(earliest.slice(0, 4)), next: year < Number(today.slice(0, 4)) };
}
