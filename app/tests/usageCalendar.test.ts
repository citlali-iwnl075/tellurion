import { describe, expect, it } from 'vitest';
import {
  addDays,
  dayBreakdown,
  mondayOf,
  rangeTotals,
  stepBounds,
  weekDays,
  yearMonths,
} from '@/lib/usageCalendar';
import type { UsageRecord } from '@/lib/usage';

function rec(
  day: string,
  partnerId: string,
  input: number,
  output = 0,
  cacheRead = 0,
  projectId: string | null = null,
  valueUsd = 0,
): UsageRecord {
  return { day, partnerId, projectId, input, output, cacheRead, valueUsd };
}

describe('S139 usage calendar date helpers', () => {
  it('addDays crosses month and year borders, including leap years', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
    expect(addDays('2024-03-01', -1)).toBe('2024-02-29');
    expect(addDays('2026-12-18', 7)).toBe('2026-12-25');
    expect(addDays('2026-12-18', 0)).toBe('2026-12-18');
  });

  it('mondayOf always lands on the Monday of that week (Monday-first)', () => {
    // 2026-12-14 is a Monday, 2026-12-20 a Sunday.
    expect(mondayOf('2026-12-14')).toBe('2026-12-14');
    expect(mondayOf('2026-12-18')).toBe('2026-12-14');
    expect(mondayOf('2026-12-20')).toBe('2026-12-14');
    expect(mondayOf('2026-12-21')).toBe('2026-12-21');
  });

  it('weekDays returns 7 Monday-first days and can cross a year border', () => {
    expect(weekDays('2026-12-18')).toEqual([
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
      '2026-12-19',
      '2026-12-20',
    ]);
    // 2026-01-01 is a Thursday: the week starts in the previous year.
    expect(weekDays('2026-01-01')).toEqual([
      '2025-12-29',
      '2025-12-30',
      '2025-12-31',
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
    ]);
    expect(weekDays('2026-12-20')).toEqual(weekDays('2026-12-14'));
  });

  it('yearMonths lists the 12 months of a year', () => {
    const months = yearMonths(2026);
    expect(months).toHaveLength(12);
    expect(months[0]).toBe('2026-01');
    expect(months[11]).toBe('2026-12');
    expect(yearMonths(2025)[5]).toBe('2025-06');
  });
});

describe('S139 rangeTotals', () => {
  const records = [
    rec('2026-12-14', 'claude', 1_000_000, 200_000, 500_000, 'physics', 1.5),
    rec('2026-12-15', 'claude', 100, 50, 0, 'physics', 0.25),
    rec('2026-12-15', 'codex', 2_000_000, 0, 0, null, 2),
    rec('2026-12-21', 'codex', 9_000_000, 0, 0, null, 9),
  ];

  it('sums only the days inside [from, to], inclusive on both ends', () => {
    const week = rangeTotals(records, '2026-12-14', '2026-12-20');
    expect(week.input).toBe(1_000_100 + 2_000_000);
    expect(week.output).toBe(200_050);
    expect(week.cacheRead).toBe(500_000);
    expect(week.tokens).toBe(1_000_100 + 200_050 + 500_000 + 2_000_000);
    expect(week.valueUsd).toBeCloseTo(3.75, 6);
    expect(week.byPartner).toEqual({ claude: 1_000_100 + 200_050 + 500_000, codex: 2_000_000 });
  });

  it('single-day ranges equal that day only', () => {
    const day = rangeTotals(records, '2026-12-15', '2026-12-15');
    expect(day.tokens).toBe(150 + 2_000_000);
    expect(day.byPartner).toEqual({ claude: 150, codex: 2_000_000 });
    expect(rangeTotals(records, '2026-12-11', '2026-12-13').tokens).toBe(0);
    expect(rangeTotals(records, '2026-12-11', '2026-12-13').byPartner).toEqual({});
  });
});

describe('S139 dayBreakdown', () => {
  const records = [
    rec('2026-12-18', 'claude', 2_000_000, 100, 50, 'physics', 1),
    rec('2026-12-18', 'claude', 400_000, 0, 0, 'site', 0.25),
    rec('2026-12-18', 'codex', 1_000_000, 0, 0, null, 0.5),
    rec('2026-12-18', 'codex', 300_000, 0, 0, 'physics', 0.125),
    rec('2026-12-17', 'claude', 7_000_000, 0, 0, 'site', 7),
  ];

  it('splits one day by partner and by project (busiest first, unmapped last)', () => {
    const b = dayBreakdown(records, '2026-12-18');
    expect(b.tokens).toBe(2_000_150 + 400_000 + 1_000_000 + 300_000);
    expect(b.input).toBe(2_000_000 + 400_000 + 1_000_000 + 300_000);
    expect(b.output).toBe(100);
    expect(b.cacheRead).toBe(50);
    expect(b.valueUsd).toBeCloseTo(1.875, 6);
    expect(b.byPartner).toEqual({ claude: 2_400_150, codex: 1_300_000 });
    expect(b.byProject).toEqual([
      { projectId: 'physics', tokens: 2_000_150 + 300_000, valueUsd: 1.125 },
      { projectId: 'site', tokens: 400_000, valueUsd: 0.25 },
      { projectId: null, tokens: 1_000_000, valueUsd: 0.5 },
    ]);
  });

  it('a day without records is all zeros and has no projects', () => {
    const b = dayBreakdown(records, '2026-12-01');
    expect(b.tokens).toBe(0);
    expect(b.input).toBe(0);
    expect(b.output).toBe(0);
    expect(b.cacheRead).toBe(0);
    expect(b.valueUsd).toBe(0);
    expect(b.byPartner).toEqual({});
    expect(b.byProject).toEqual([]);
  });
});

describe('S139 stepBounds', () => {
  const earliest = '2026-12-09';
  const today = '2026-12-18';

  it('day step stays inside [earliest, today]', () => {
    expect(stepBounds('day', '2026-12-10', earliest, today)).toEqual({ prev: true, next: true });
    expect(stepBounds('day', earliest, earliest, today)).toEqual({ prev: false, next: true });
    expect(stepBounds('day', today, earliest, today)).toEqual({ prev: true, next: false });
    expect(stepBounds('day', '2026-12-09', '2026-12-09', '2026-12-09')).toEqual({ prev: false, next: false });
  });

  it('week step is enabled only when a whole day of that week is still in range', () => {
    // 2026-12-18 is in the week 12-14..12-20; the previous week (12-07..12-13) has days before earliest.
    expect(stepBounds('week', '2026-12-18', '2026-12-09', today)).toEqual({ prev: true, next: false });
    // earliest is 12-14 (a Monday): the week before it is entirely out of range.
    expect(stepBounds('week', '2026-12-18', '2026-12-14', today)).toEqual({ prev: false, next: false });
    // A week in the middle: both sides allowed (week 12-07..12-13 with earliest 12-01).
    expect(stepBounds('week', '2026-12-09', '2026-12-01', today)).toEqual({ prev: true, next: true });
    // The week holding today cannot move forward.
    expect(stepBounds('week', today, earliest, today).next).toBe(false);
  });

  it('year step stays inside the years of earliest and today', () => {
    expect(stepBounds('year', '2026', '2025-03-01', today)).toEqual({ prev: true, next: false });
    expect(stepBounds('year', '2025', '2025-03-01', today)).toEqual({ prev: false, next: true });
    expect(stepBounds('year', '2024', '2025-03-01', today)).toEqual({ prev: false, next: true });
    expect(stepBounds('year', '2026', '2026-01-01', '2026-12-18')).toEqual({ prev: false, next: false });
  });
});
