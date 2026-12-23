// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  decodeIcsBytes,
  MAX_OCCURRENCES,
  queryCalendar,
  resolveTimeZone,
  SUPPORTED_FREQUENCIES,
  zonedTimeToUtc,
  type CalendarOccurrence,
} from '../../src/main/mailCalendar/ics';

const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number => Date.UTC(y, mo - 1, d, h, mi, s);
const DAY = 86_400_000;

function calendar(...events: string[]): string {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//tellurion test//EN',
    'CALSCALE:GREGORIAN',
    ...events,
    'END:VCALENDAR',
  ].join('\r\n');
}

function vevent(lines: string[]): string {
  return ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
}

function starts(list: CalendarOccurrence[]): number[] {
  return list.map((o) => o.start);
}

describe('line unfolding and basic fields', () => {
  it('unfolds continuation lines and parses all-day events with escaped text', () => {
    const text = calendar(
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Taipei',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0800',
      'TZOFFSETTO:+0800',
      'END:STANDARD',
      'END:VTIMEZONE',
      vevent([
        'UID:fold-1',
        'DTSTART;VALUE=DATE:20260105',
        'SUMMARY:重',
        ' 要会议',
        'LOCATION:Room \\; A',
        'DESCRIPTION:line1\\nline2\\, comma\\\\slash',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT15M',
        'DESCRIPTION:alarm text should be ignored',
        'SUMMARY:alarm summary ignored',
        'END:VALARM',
      ])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 5), end: utc(2026, 1, 6) });
    expect(res.truncated).toBe(false);
    expect(res.occurrences).toHaveLength(1);
    const occ = res.occurrences[0];
    expect(occ.uid).toBe('fold-1');
    expect(occ.summary).toBe('重要会议');
    expect(occ.location).toBe('Room ; A');
    expect(occ.description).toBe('line1\nline2, comma\\slash');
    expect(occ.start).toBe(utc(2026, 1, 5));
    expect(occ.end).toBe(utc(2026, 1, 6));
    expect(occ.allDay).toBe(true);
    expect(occ.recurrenceUnsupported).toBe(false);
    expect(occ.recurrenceId).toBeNull();
  });

  it('handles DTEND, DURATION, zero-duration events and LF-only line endings', () => {
    const text = calendar(
      vevent(['UID:with-end', 'DTSTART:20260105T100000Z', 'DTEND:20260105T113000Z', 'SUMMARY:a']),
      vevent(['UID:with-duration', 'DTSTART:20260105T100000Z', 'DURATION:PT1H30M', 'SUMMARY:b']),
      vevent(['UID:zero', 'DTSTART:20260105T100000Z', 'SUMMARY:c'])
    ).replace(/\r\n/g, '\n');
    const res = queryCalendar(text, { start: utc(2026, 1, 5), end: utc(2026, 1, 6) });
    expect(res.occurrences).toHaveLength(3);
    const byId = new Map(res.occurrences.map((o) => [o.uid, o]));
    expect(byId.get('with-end')!.end - byId.get('with-end')!.start).toBe(90 * 60_000);
    expect(byId.get('with-duration')!.end - byId.get('with-duration')!.start).toBe(90 * 60_000);
    expect(byId.get('zero')!.end).toBe(byId.get('zero')!.start);
    expect(byId.get('zero')!.allDay).toBe(false);
  });

  it('includes a zero-duration event only when it falls inside the range', () => {
    const text = calendar(vevent(['UID:z', 'DTSTART:20260105T100000Z', 'SUMMARY:z']));
    expect(queryCalendar(text, { start: utc(2026, 1, 5, 10), end: utc(2026, 1, 5, 11) }).occurrences).toHaveLength(1);
    expect(queryCalendar(text, { start: utc(2026, 1, 5, 11), end: utc(2026, 1, 5, 12) }).occurrences).toHaveLength(0);
    expect(queryCalendar(text, { start: utc(2026, 1, 5, 9), end: utc(2026, 1, 5, 10) }).occurrences).toHaveLength(0);
  });

  it('returns nothing for invalid input', () => {
    expect(queryCalendar('', { start: 0, end: 1 })).toEqual({ occurrences: [], truncated: false });
    const text = calendar(vevent(['UID:x', 'DTSTART:20260105T100000Z']));
    expect(queryCalendar(text, { start: 10, end: 10 }).occurrences).toHaveLength(0);
    expect(queryCalendar(text, { start: 10, end: 5 }).occurrences).toHaveLength(0);
    expect(queryCalendar(text, { start: Number.NaN, end: 5 }).occurrences).toHaveLength(0);
    expect(queryCalendar(calendar(), { start: 0, end: DAY }).occurrences).toHaveLength(0);
  });
});

describe('time zones via Intl', () => {
  it('resolves common TZID formats and falls back to UTC for unknown names', () => {
    expect(resolveTimeZone('America/New_York')).toBe('America/New_York');
    expect(resolveTimeZone('Asia/Taipei')).toBe('Asia/Taipei');
    expect(resolveTimeZone('UTC')).toBe('UTC');
    expect(resolveTimeZone('GMT')).toBe('UTC');
    expect(resolveTimeZone('Z')).toBe('UTC');
    expect(resolveTimeZone('Etc/UTC')).toBe('UTC');
    expect(resolveTimeZone('/freeassociation.sourceforge.net/Tzfile/America/New_York')).toBe('America/New_York');
    expect(resolveTimeZone('Asia/Taipei (UTC+08:00)')).toBe('Asia/Taipei');
    expect(resolveTimeZone('Not/A_Zone')).toBe('UTC');
    expect(resolveTimeZone('')).toBe('UTC');
    expect(resolveTimeZone(null)).toBe('UTC');
    expect(resolveTimeZone(undefined)).toBe('UTC');
  });

  it('converts wall-clock times to UTC instants', () => {
    expect(zonedTimeToUtc({ y: 2026, mo: 7, d: 15, h: 9, mi: 0, s: 0 }, 'America/New_York')).toBe(utc(2026, 7, 15, 13));
    expect(zonedTimeToUtc({ y: 2026, mo: 1, d: 15, h: 9, mi: 0, s: 0 }, 'America/New_York')).toBe(utc(2026, 1, 15, 14));
    expect(zonedTimeToUtc({ y: 2026, mo: 7, d: 15, h: 9, mi: 0, s: 0 }, 'Asia/Taipei')).toBe(utc(2026, 7, 15, 1));
    expect(zonedTimeToUtc({ y: 2026, mo: 7, d: 15, h: 9, mi: 0, s: 0 }, 'UTC')).toBe(utc(2026, 7, 15, 9));
    expect(zonedTimeToUtc({ y: 2026, mo: 7, d: 15, h: 9, mi: 0, s: 0 }, null)).toBe(utc(2026, 7, 15, 9));
    // DST switch day in New York: 2026-03-08 01:59 EST then 03:00 EDT
    expect(zonedTimeToUtc({ y: 2026, mo: 3, d: 8, h: 1, mi: 30, s: 0 }, 'America/New_York')).toBe(utc(2026, 3, 8, 6, 30));
    expect(zonedTimeToUtc({ y: 2026, mo: 3, d: 8, h: 3, mi: 30, s: 0 }, 'America/New_York')).toBe(utc(2026, 3, 8, 7, 30));
  });

  it('uses TZID for DTSTART and DTEND, honours Z, and treats floating time as UTC', () => {
    const text = calendar(
      vevent([
        'UID:ny-summer',
        'DTSTART;TZID=America/New_York:20260715T090000',
        'DTEND;TZID=America/New_York:20260715T103000',
      ]),
      vevent(['UID:ny-winter', 'DTSTART;TZID="America/New_York":20260115T090000', 'DURATION:PT1H']),
      vevent(['UID:taipei', 'DTSTART;TZID=Asia/Taipei:20260715T090000', 'DURATION:PT30M']),
      vevent(['UID:zulu', 'DTSTART:20260715T090000Z', 'DURATION:PT30M']),
      vevent(['UID:floating', 'DTSTART:20260715T090000', 'DURATION:PT30M'])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2027, 1, 1) });
    const byId = new Map(res.occurrences.map((o) => [o.uid, o]));
    expect(byId.get('ny-summer')!.start).toBe(utc(2026, 7, 15, 13));
    expect(byId.get('ny-summer')!.end).toBe(utc(2026, 7, 15, 14, 30));
    expect(byId.get('ny-winter')!.start).toBe(utc(2026, 1, 15, 14));
    expect(byId.get('taipei')!.start).toBe(utc(2026, 7, 15, 1));
    expect(byId.get('zulu')!.start).toBe(utc(2026, 7, 15, 9));
    expect(byId.get('floating')!.start).toBe(utc(2026, 7, 15, 9));
  });

  it('keeps the TZID wall clock across DST when recurring', () => {
    // Daily at 09:00 New York from Mar 7 to Mar 9 2026: crosses DST on Mar 8.
    const text = calendar(
      vevent([
        'UID:dst',
        'DTSTART;TZID=America/New_York:20260307T090000',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;COUNT=3',
      ])
    );
    const res = queryCalendar(text, { start: utc(2026, 3, 1), end: utc(2026, 3, 15) });
    expect(starts(res.occurrences)).toEqual([utc(2026, 3, 7, 14), utc(2026, 3, 8, 13), utc(2026, 3, 9, 13)]);
  });
});

describe('RRULE expansion', () => {
  it('expands DAILY with INTERVAL and COUNT', () => {
    const text = calendar(
      vevent([
        'UID:daily',
        'DTSTART:20260105T100000Z',
        'DTEND:20260105T110000Z',
        'RRULE:FREQ=DAILY;INTERVAL=2;COUNT=4',
        'SUMMARY:Daily',
      ])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) });
    expect(starts(res.occurrences)).toEqual([
      utc(2026, 1, 5, 10),
      utc(2026, 1, 7, 10),
      utc(2026, 1, 9, 10),
      utc(2026, 1, 11, 10),
    ]);
    for (const o of res.occurrences) {
      expect(o.recurrenceUnsupported).toBe(false);
      expect(o.summary).toBe('Daily');
      expect(o.end - o.start).toBe(3_600_000);
      expect(o.recurrenceId).toBeNull();
    }
  });

  it('expands DAILY until UNTIL (date-time and date-only inclusive)', () => {
    const dt = calendar(
      vevent(['UID:u1', 'DTSTART:20260105T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;UNTIL=20260108T100000Z'])
    );
    expect(starts(queryCalendar(dt, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) }).occurrences)).toEqual([
      utc(2026, 1, 5, 10),
      utc(2026, 1, 6, 10),
      utc(2026, 1, 7, 10),
      utc(2026, 1, 8, 10),
    ]);
    const dOnly = calendar(
      vevent(['UID:u2', 'DTSTART:20260105T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;UNTIL=20260107'])
    );
    expect(starts(queryCalendar(dOnly, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) }).occurrences)).toEqual([
      utc(2026, 1, 5, 10),
      utc(2026, 1, 6, 10),
      utc(2026, 1, 7, 10),
    ]);
    const allDay = calendar(
      vevent(['UID:u3', 'DTSTART;VALUE=DATE:20260105', 'RRULE:FREQ=DAILY;UNTIL=20260107'])
    );
    const res = queryCalendar(allDay, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) });
    expect(starts(res.occurrences)).toEqual([utc(2026, 1, 5), utc(2026, 1, 6), utc(2026, 1, 7)]);
    expect(res.occurrences.every((o) => o.allDay && o.end - o.start === DAY)).toBe(true);
  });

  it('expands WEEKLY with BYDAY and INTERVAL (Monday week start)', () => {
    const text = calendar(
      vevent([
        'UID:weekly',
        'DTSTART:20260105T090000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5',
      ])
    );
    // 2026-01-05 is a Monday
    expect(starts(queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) }).occurrences)).toEqual([
      utc(2026, 1, 5, 9),
      utc(2026, 1, 7, 9),
      utc(2026, 1, 9, 9),
      utc(2026, 1, 12, 9),
      utc(2026, 1, 14, 9),
    ]);

    const biweekly = calendar(
      vevent([
        'UID:biweekly',
        'DTSTART:20260106T090000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH',
      ])
    );
    // Tuesday Jan 6 (DTSTART), Thu Jan 8; next period is the week of Jan 19: Tue 20, Thu 22
    expect(starts(queryCalendar(biweekly, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) }).occurrences)).toEqual([
      utc(2026, 1, 6, 9),
      utc(2026, 1, 8, 9),
      utc(2026, 1, 20, 9),
      utc(2026, 1, 22, 9),
    ]);

    const plain = calendar(
      vevent(['UID:plain-weekly', 'DTSTART:20260106T090000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY;INTERVAL=2;COUNT=3'])
    );
    expect(starts(queryCalendar(plain, { start: utc(2026, 1, 1), end: utc(2026, 3, 1) }).occurrences)).toEqual([
      utc(2026, 1, 6, 9),
      utc(2026, 1, 20, 9),
      utc(2026, 2, 3, 9),
    ]);
  });

  it('expands MONTHLY by day of month, skipping months without that day', () => {
    const text = calendar(
      vevent(['UID:monthly', 'DTSTART:20260115T080000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;COUNT=3'])
    );
    expect(starts(queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 6, 1) }).occurrences)).toEqual([
      utc(2026, 1, 15, 8),
      utc(2026, 2, 15, 8),
      utc(2026, 3, 15, 8),
    ]);

    const day31 = calendar(
      vevent(['UID:monthly-31', 'DTSTART:20260131T080000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;COUNT=3'])
    );
    expect(starts(queryCalendar(day31, { start: utc(2026, 1, 1), end: utc(2026, 8, 1) }).occurrences)).toEqual([
      utc(2026, 1, 31, 8),
      utc(2026, 3, 31, 8),
      utc(2026, 5, 31, 8),
    ]);
  });

  it('expands MONTHLY with BYDAY ordinals and plain weekdays', () => {
    // second Tuesday of each month; 2026-01-13 is the 2nd Tuesday of January
    const secondTue = calendar(
      vevent(['UID:2tu', 'DTSTART:20260113T080000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=3'])
    );
    expect(starts(queryCalendar(secondTue, { start: utc(2026, 1, 1), end: utc(2026, 4, 1) }).occurrences)).toEqual([
      utc(2026, 1, 13, 8),
      utc(2026, 2, 10, 8),
      utc(2026, 3, 10, 8),
    ]);

    // last Friday of each month; 2026-01-30 is the last Friday of January
    const lastFri = calendar(
      vevent(['UID:-1fr', 'DTSTART:20260130T080000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3'])
    );
    expect(starts(queryCalendar(lastFri, { start: utc(2026, 1, 1), end: utc(2026, 4, 1) }).occurrences)).toEqual([
      utc(2026, 1, 30, 8),
      utc(2026, 2, 27, 8),
      utc(2026, 3, 27, 8),
    ]);

    // every Monday of the month: Jan 5, 12, 19, 26, Feb 2, Feb 9
    const allMon = calendar(
      vevent(['UID:mo', 'DTSTART:20260105T080000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY;BYDAY=MO;COUNT=6'])
    );
    expect(starts(queryCalendar(allMon, { start: utc(2026, 1, 1), end: utc(2026, 3, 1) }).occurrences)).toEqual([
      utc(2026, 1, 5, 8),
      utc(2026, 1, 12, 8),
      utc(2026, 1, 19, 8),
      utc(2026, 1, 26, 8),
      utc(2026, 2, 2, 8),
      utc(2026, 2, 9, 8),
    ]);
  });

  it('expands YEARLY and skips Feb 29 in non-leap years', () => {
    const leap = calendar(
      vevent(['UID:feb29', 'DTSTART:20240229T120000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY'])
    );
    expect(starts(queryCalendar(leap, { start: utc(2024, 1, 1), end: utc(2033, 1, 1) }).occurrences)).toEqual([
      utc(2024, 2, 29, 12),
      utc(2028, 2, 29, 12),
      utc(2032, 2, 29, 12),
    ]);

    const everyOther = calendar(
      vevent(['UID:y2', 'DTSTART:20240301T120000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY;INTERVAL=2;COUNT=4'])
    );
    expect(starts(queryCalendar(everyOther, { start: utc(2024, 1, 1), end: utc(2035, 1, 1) }).occurrences)).toEqual([
      utc(2024, 3, 1, 12),
      utc(2026, 3, 1, 12),
      utc(2028, 3, 1, 12),
      utc(2030, 3, 1, 12),
    ]);
  });

  it('always counts DTSTART as the first occurrence, even before a BYDAY match', () => {
    const text = calendar(
      vevent([
        'UID:dtstart-first',
        'DTSTART:20260106T090000Z', // Tuesday
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3',
      ])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) });
    expect(starts(res.occurrences)).toEqual([utc(2026, 1, 6, 9), utc(2026, 1, 12, 9), utc(2026, 1, 19, 9)]);
  });

  it('excludes EXDATE instances, including comma lists and TZID values', () => {
    const text = calendar(
      vevent([
        'UID:ex',
        'DTSTART:20260105T100000Z',
        'DURATION:PT1H',
        'RRULE:FREQ=DAILY;COUNT=5',
        'EXDATE:20260107T100000Z,20260109T100000Z',
        'EXDATE;TZID=Asia/Taipei:20260106T180000',
      ])
    );
    // Taipei 18:00 = 10:00Z
    expect(starts(queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) }).occurrences)).toEqual([
      utc(2026, 1, 5, 10),
      utc(2026, 1, 8, 10),
    ]);
  });

  it('applies RECURRENCE-ID overrides in place of the original instance', () => {
    const text = calendar(
      vevent([
        'UID:standup',
        'DTSTART:20260105T100000Z',
        'DTEND:20260105T110000Z',
        'RRULE:FREQ=DAILY;COUNT=3',
        'SUMMARY:Standup',
      ]),
      vevent([
        'UID:standup',
        'RECURRENCE-ID:20260106T100000Z',
        'DTSTART:20260106T120000Z',
        'DTEND:20260106T130000Z',
        'SUMMARY:Standup moved',
        'LOCATION:Room 2',
      ])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 5), end: utc(2026, 1, 9) });
    expect(res.occurrences).toHaveLength(3);
    const [first, second, third] = res.occurrences;
    expect(first.start).toBe(utc(2026, 1, 5, 10));
    expect(first.summary).toBe('Standup');
    expect(first.recurrenceId).toBeNull();

    expect(second.start).toBe(utc(2026, 1, 6, 12));
    expect(second.end).toBe(utc(2026, 1, 6, 13));
    expect(second.summary).toBe('Standup moved');
    expect(second.location).toBe('Room 2');
    expect(second.recurrenceId).toBe(utc(2026, 1, 6, 10));
    expect(second.recurrenceUnsupported).toBe(false);

    expect(third.start).toBe(utc(2026, 1, 7, 10));
    expect(third.summary).toBe('Standup');
    // the original Jan 6 slot is not emitted twice
    expect(res.occurrences.filter((o) => o.start === utc(2026, 1, 6, 10))).toHaveLength(0);
  });

  it('emits an override whose original instance was never produced', () => {
    const text = calendar(
      vevent(['UID:solo', 'DTSTART:20260105T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=1', 'SUMMARY:base']),
      vevent([
        'UID:solo',
        'RECURRENCE-ID:20260110T100000Z',
        'DTSTART:20260110T150000Z',
        'DURATION:PT2H',
        'SUMMARY:orphan override',
      ])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) });
    expect(res.occurrences).toHaveLength(2);
    expect(res.occurrences[0].start).toBe(utc(2026, 1, 5, 10));
    expect(res.occurrences[1].start).toBe(utc(2026, 1, 10, 15));
    expect(res.occurrences[1].summary).toBe('orphan override');
    expect(res.occurrences[1].recurrenceId).toBe(utc(2026, 1, 10, 10));
  });

  it('only expands occurrences that overlap the requested range', () => {
    const text = calendar(
      vevent(['UID:inf', 'DTSTART:20000101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY'])
    );
    const res = queryCalendar(text, { start: utc(2030, 1, 10), end: utc(2030, 1, 12) });
    expect(starts(res.occurrences)).toEqual([utc(2030, 1, 10, 10), utc(2030, 1, 11, 10)]);
    expect(res.truncated).toBe(false);

    // an occurrence starting before the range but overlapping it is included
    const spanning = queryCalendar(text, { start: utc(2030, 1, 10, 10, 30), end: utc(2030, 1, 10, 11) });
    expect(starts(spanning.occurrences)).toEqual([utc(2030, 1, 10, 10)]);

    // range entirely before the series start
    const early = queryCalendar(
      calendar(vevent(['UID:late', 'DTSTART:20300101T100000Z', 'RRULE:FREQ=DAILY'])),
      { start: utc(2026, 1, 1), end: utc(2027, 1, 1) }
    );
    expect(early.occurrences).toHaveLength(0);
  });

  it('handles very old infinite rules and far-future ranges quickly', () => {
    const text = calendar(
      vevent(['UID:d', 'DTSTART:20000101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY']),
      vevent(['UID:w', 'DTSTART:20000103T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=WEEKLY;BYDAY=MO,FR']),
      vevent(['UID:m', 'DTSTART:20000115T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=MONTHLY']),
      vevent(['UID:y', 'DTSTART:20000101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=YEARLY'])
    );
    const started = Date.now();
    const res = queryCalendar(text, { start: utc(2090, 1, 1), end: utc(2090, 1, 20) });
    expect(Date.now() - started).toBeLessThan(800);
    const byId = new Map<string, number[]>();
    for (const o of res.occurrences) {
      const list = byId.get(o.uid) ?? [];
      list.push(o.start);
      byId.set(o.uid, list);
    }
    const d = byId.get('d') ?? [];
    expect(d).toHaveLength(19);
    expect(d[0]).toBe(utc(2090, 1, 1, 10));
    expect(d[18]).toBe(utc(2090, 1, 19, 10));
    expect(byId.get('y')).toEqual([utc(2090, 1, 1, 10)]);
    expect(byId.get('m')).toEqual([utc(2090, 1, 15, 10)]);
    // Jan 1 2090 is a Sunday: Mondays Jan 2, 9, 16 and Fridays Jan 6, 13
    expect(byId.get('w')).toEqual([
      utc(2090, 1, 2, 10),
      utc(2090, 1, 6, 10),
      utc(2090, 1, 9, 10),
      utc(2090, 1, 13, 10),
      utc(2090, 1, 16, 10),
    ]);
  });

  it('caps expansion at 500 occurrences and reports truncation', () => {
    expect(MAX_OCCURRENCES).toBe(500);
    expect(SUPPORTED_FREQUENCIES).toEqual(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
    const text = calendar(vevent(['UID:cap', 'DTSTART:20260101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY']));

    const capped = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2028, 1, 1) });
    expect(capped.occurrences).toHaveLength(500);
    expect(capped.truncated).toBe(true);
    expect(capped.occurrences[0].start).toBe(utc(2026, 1, 1, 10));
    expect(capped.occurrences[499].start).toBe(utc(2026, 1, 1, 10) + 499 * DAY);

    const exact = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2027, 1, 1) });
    expect(exact.occurrences).toHaveLength(365);
    expect(exact.truncated).toBe(false);

    const over = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2027, 1, 2) });
    expect(over.occurrences).toHaveLength(366);
    expect(over.truncated).toBe(false);
  });

  it('stops an infinite rule when COUNT runs out', () => {
    const text = calendar(
      vevent(['UID:count', 'DTSTART:20260101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=3'])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2027, 1, 1) });
    expect(res.occurrences).toHaveLength(3);
    expect(res.truncated).toBe(false);

    const countOne = queryCalendar(
      calendar(vevent(['UID:c1', 'DTSTART:20260101T100000Z', 'DURATION:PT1H', 'RRULE:FREQ=DAILY;COUNT=1'])),
      { start: utc(2026, 1, 1), end: utc(2027, 1, 1) }
    );
    expect(starts(countOne.occurrences)).toEqual([utc(2026, 1, 1, 10)]);
  });
});

describe('unsupported recurrence rules are never guessed', () => {
  const base = ['DTSTART:20260105T100000Z', 'DTEND:20260105T110000Z', 'SUMMARY:Base'];

  const unsupportedRules = [
    'FREQ=HOURLY',
    'FREQ=MINUTELY;COUNT=5',
    'FREQ=SECONDLY',
    'FREQ=YEARLY;BYDAY=1MO',
    'FREQ=WEEKLY;BYDAY=1MO',
    'FREQ=DAILY;BYDAY=2TU',
    'FREQ=DAILY;BYMONTH=1',
    'FREQ=DAILY;COUNT=2;UNTIL=20260110T000000Z',
    'FREQ=WEEKLY;WKST=SU',
    'FREQ=DAILY;INTERVAL=0',
    'FREQ=DAILY;COUNT=0',
    'FREQ=DAILY;BYDAY=XX',
    'FREQ=MONTHLY;BYDAY=0MO',
    'FREQ=DAILY;BYDAY=MO;BYDAY=TU',
    'COUNT=3',
    'FREQ',
    'FREQ=DAILY;UNTIL=not-a-date',
    'FREQ=DAILY;COUNT=abc',
  ];

  it.each(unsupportedRules)('returns only the base occurrence for %s', (rrule) => {
    const text = calendar(vevent(['UID:unsup', ...base, `RRULE:${rrule}`]));
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2027, 1, 1) });
    expect(res.occurrences).toHaveLength(1);
    expect(res.occurrences[0].start).toBe(utc(2026, 1, 5, 10));
    expect(res.occurrences[0].summary).toBe('Base');
    expect(res.occurrences[0].recurrenceUnsupported).toBe(true);
    expect(res.truncated).toBe(false);
  });

  it('marks a supported rule as supported', () => {
    const text = calendar(
      vevent(['UID:ok', ...base, 'RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=MO,WE;COUNT=2'])
    );
    const res = queryCalendar(text, { start: utc(2026, 1, 1), end: utc(2026, 2, 1) });
    expect(res.occurrences).toHaveLength(2);
    expect(res.occurrences.every((o) => o.recurrenceUnsupported === false)).toBe(true);
  });
});

describe('decodeIcsBytes', () => {
  it('decodes UTF-8 and strips a BOM', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BEGIN:VCALENDAR\r\nSUMMARY:会议\r\n', 'utf8')]);
    expect(decodeIcsBytes(bytes)).toBe('BEGIN:VCALENDAR\r\nSUMMARY:会议\r\n');
  });
});

it('S421 reports partial results for excessive file size, nesting and line counts',()=>{
  for (const text of ['x'.repeat(5*1024*1024+1),'BEGIN:A\n'.repeat(35),'\n'.repeat(50001)]) {
    expect(queryCalendar(text,{start:0,end:DAY})).toEqual({occurrences:[],truncated:true});
  }
});
