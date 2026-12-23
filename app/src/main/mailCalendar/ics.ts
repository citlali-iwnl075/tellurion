/**
 * Small, defensive iCalendar reader used for read-only calendar subscriptions.
 *
 * Supported: line unfolding, all-day events, TZID wall times (converted with
 * Intl), RRULE FREQ DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL and
 * BYDAY (plain weekdays, or ordinals for MONTHLY), EXDATE and RECURRENCE-ID
 * overrides. Expansion is limited to the requested range and at most 500
 * occurrences. Rules containing anything else are never guessed: the event is
 * returned once with `recurrenceUnsupported: true`.
 */
import { decodeCharsetBytes } from './charset';

export const MAX_OCCURRENCES = 500;
export const SUPPORTED_FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const;
// All events share one budget, including rules with no visible occurrences.
const MAX_PERIOD_ITERATIONS = 20_000;
const MAX_LINES = 50_000;
const MAX_PARSE_MS = 150;
const DAY_MS = 86_400_000;

export interface CalendarOccurrence {
  uid: string;
  summary: string;
  location: string;
  description: string;
  /** Epoch milliseconds (UTC instant). */
  start: number;
  end: number;
  allDay: boolean;
  /** True when the RRULE used features this reader does not understand. */
  recurrenceUnsupported: boolean;
  /** For an overridden instance: the original start instant it replaces. */
  recurrenceId: number | null;
}

export interface CalendarQueryOptions {
  /** Inclusive range start, epoch ms. */
  start: number;
  /** Exclusive range end, epoch ms. */
  end: number;
}

export interface CalendarQueryResult {
  occurrences: CalendarOccurrence[];
  /** True when the 500-occurrence cap cut the result short. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// timezone helpers (Intl only)

const timeZoneCache = new Map<string, string>();

function tryTimeZone(candidate: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Turn an arbitrary TZID (IANA, Microsoft-style, Tzfile path...) into a usable zone. */
export function resolveTimeZone(tzid: string | null | undefined): string {
  if (!tzid) return 'UTC';
  const raw = tzid.trim().replace(/^"|"$/g, '');
  if (!raw || raw.length > 256) return 'UTC';
  if (timeZoneCache.size >= 256) timeZoneCache.clear();
  const cached = timeZoneCache.get(raw);
  if (cached) return cached;
  const upper = raw.toUpperCase();
  if (upper === 'UTC' || upper === 'GMT' || upper === 'Z' || upper === 'ETC/UTC' || upper === 'ETC/GMT') {
    timeZoneCache.set(raw, 'UTC');
    return 'UTC';
  }
  const candidates: string[] = [raw];
  if (raw.startsWith('/')) {
    const cleaned = raw.replace(/^\/+/, '');
    candidates.push(cleaned);
    const parts = cleaned.split('/');
    if (parts.length >= 2) candidates.push(parts.slice(-2).join('/'));
    const tzfile = cleaned.indexOf('Tzfile/');
    if (tzfile >= 0) candidates.push(cleaned.slice(tzfile + 'Tzfile/'.length));
  }
  // Windows-ish zone names sometimes carry a trailing "(UTC+08:00)" or similar.
  const withoutParen = raw.replace(/\s*\([^)]*\)\s*$/, '');
  if (withoutParen && withoutParen !== raw) candidates.push(withoutParen);
  for (const candidate of candidates) {
    if (candidate && tryTimeZone(candidate)) {
      timeZoneCache.set(raw, candidate);
      return candidate;
    }
  }
  timeZoneCache.set(raw, 'UTC');
  return 'UTC';
}

interface Wall {
  y: number;
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function tzOffsetMs(utcMs: number, timeZone: string): number {
  const dtf = formatters.get(timeZone) ?? new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const map: Record<string, number> = {};
  if (formatters.size >= 64) formatters.clear();
  formatters.set(timeZone, dtf);
  for (const part of dtf.formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(map.year, map.month - 1, map.day, map.hour, map.minute, map.second);
  return asUtc - utcMs;
}

/** Convert wall-clock components in `timeZone` to a UTC instant (ms). */
export function zonedTimeToUtc(wall: Wall, timeZone: string | null): number {
  const naive = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s);
  if (!timeZone || timeZone === 'UTC') return naive;
  try {
    const guess = naive - tzOffsetMs(naive, timeZone);
    const second = naive - tzOffsetMs(guess, timeZone);
    return second;
  } catch {
    return naive;
  }
}

function dayNumber(y: number, mo: number, d: number): number {
  return Math.floor(Date.UTC(y, mo - 1, d) / DAY_MS);
}

function civilFromDayNumber(n: number): { y: number; mo: number; d: number } {
  const date = new Date(n * DAY_MS);
  return { y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

/** 0 = Monday ... 6 = Sunday. */
function weekdayOfDayNumber(n: number): number {
  const jsDay = new Date(n * DAY_MS).getUTCDay();
  return (jsDay + 6) % 7;
}

function daysInMonth(y: number, mo: number): number {
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

// ---------------------------------------------------------------------------
// content line parsing

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

function splitQuoted(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === delimiter && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function parseContentLine(line: string): Prop | null {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const left = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const segments = splitQuoted(left, ';');
  const name = segments[0].trim().toUpperCase();
  if (!name) return null;
  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const key = seg.slice(0, eq).trim().toUpperCase();
    let val = seg.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) val = val.slice(1, -1);
    params[key] = val;
  }
  return { name, params, value };
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_whole, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch));
}

function unfoldLines(text: string): string[] {
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/, MAX_LINES + 1);
  if (rawLines.length > MAX_LINES) throw Error('CALENDAR_LIMIT');
  const lines: string[] = [];
  for (const raw of rawLines) {
    if (raw.length > 32768 || (lines.at(-1)?.length ?? 0) > 32768) throw Error('CALENDAR_LIMIT');
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length > 0) {
      lines[lines.length - 1] += raw.slice(1);
    } else {
      lines.push(raw);
    }
  }
  return lines;
}

interface RawEvent {
  uid: string;
  summary: string;
  location: string;
  description: string;
  dtstart: DateValue | null;
  dtend: DateValue | null;
  durationMs: number | null;
  rrule: string | null;
  exdates: DateValue[];
  recurrenceId: DateValue | null;
  hasRecurrenceId: boolean;
}

interface DateValue {
  instant: number;
  allDay: boolean;
  local: Wall;
  timeZone: string | null; // null = UTC/floating
}

function parseDateValue(value: string, tzid: string | null): DateValue | null {
  const v = value.trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
    return {
      instant: Date.UTC(y, mo - 1, d),
      allDay: true,
      local: { y, mo, d, h: 0, mi: 0, s: 0 },
      timeZone: null,
    };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(v);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const h = Number(m[4]);
    const mi = Number(m[5]);
    const s = Number(m[6]);
    if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
    if (h > 23 || mi > 59 || s > 60) return null;
    const local: Wall = { y, mo, d, h, mi, s: Math.min(s, 59) };
    const isUtc = m[7].toUpperCase() === 'Z';
    const zone = isUtc ? null : tzid ? resolveTimeZone(tzid) : null;
    return {
      instant: zonedTimeToUtc(local, zone),
      allDay: false,
      local,
      timeZone: zone,
    };
  }
  return null;
}

function parseDuration(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim().toUpperCase());
  if (!m) return null;
  if (!m[2] && !m[3] && !m[4] && !m[5] && !m[6]) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = Number(m[2] ?? 0);
  const days = Number(m[3] ?? 0);
  const hours = Number(m[4] ?? 0);
  const minutes = Number(m[5] ?? 0);
  const seconds = Number(m[6] ?? 0);
  return sign * (((weeks * 7 + days) * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
}

// ---------------------------------------------------------------------------
// event extraction

interface ComponentFrame {
  name: string;
  props: Prop[];
}

function extractEvents(text: string, deadline: number): RawEvent[] {
  const lines = unfoldLines(text);
  const stack: ComponentFrame[] = [];
  const events: RawEvent[] = [];

  for (const line of lines) {
    if (!line) continue;
    if (performance.now() > deadline || stack.length > 32 || events.length >= 4096) throw Error('CALENDAR_LIMIT');
    const upper = line.toUpperCase();
    if (upper.startsWith('BEGIN:')) {
      const name = line.slice(6).trim().toUpperCase();
      stack.push({ name, props: [] });
      continue;
    }
    if (upper.startsWith('END:')) {
      const name = line.slice(4).trim().toUpperCase();
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === name) {
          const frame = stack[i];
          stack.length = i;
          if (name === 'VEVENT') {
            const ev = buildEvent(frame.props);
            if (ev) events.push(ev);
          }
          break;
        }
      }
      continue;
    }
    const top = stack[stack.length - 1];
    if (!top || top.name !== 'VEVENT') continue; // ignore VTIMEZONE, VALARM, ...
    const prop = parseContentLine(line);
    if (prop && top.props.length >= 512) throw Error('CALENDAR_LIMIT');
    if (prop) top.props.push(prop);
  }
  return events;
}

function buildEvent(props: Prop[]): RawEvent | null {
  const find = (name: string) => props.find((p) => p.name === name) ?? null;
  const all = (name: string) => props.filter((p) => p.name === name);

  const dtstartProp = find('DTSTART');
  const dtstart = dtstartProp ? parseDateValue(dtstartProp.value, dtstartProp.params['TZID'] ?? null) : null;

  const dtendProp = find('DTEND');
  const dtend = dtendProp ? parseDateValue(dtendProp.value, dtendProp.params['TZID'] ?? null) : null;

  const durationProp = find('DURATION');
  const durationMs = durationProp ? parseDuration(durationProp.value) : null;

  const exdates: DateValue[] = [];
  for (const ex of all('EXDATE')) {
    const tz = ex.params['TZID'] ?? null;
    for (const piece of ex.value.split(',')) {
      if (exdates.length >= 512) throw Error('CALENDAR_LIMIT');
      const parsed = parseDateValue(piece, tz);
      if (parsed) exdates.push(parsed);
    }
  }

  const recurrenceProp = find('RECURRENCE-ID');
  const recurrenceId = recurrenceProp
    ? parseDateValue(recurrenceProp.value, recurrenceProp.params['TZID'] ?? null)
    : null;

  const rruleProp = find('RRULE');
  return {
    uid: unescapeText(find('UID')?.value ?? ''),
    summary: unescapeText(find('SUMMARY')?.value ?? ''),
    location: unescapeText(find('LOCATION')?.value ?? ''),
    description: unescapeText(find('DESCRIPTION')?.value ?? ''),
    dtstart,
    dtend,
    durationMs,
    rrule: rruleProp ? rruleProp.value : null,
    exdates,
    recurrenceId,
    hasRecurrenceId: recurrenceProp !== null,
  };
}

// ---------------------------------------------------------------------------
// RRULE parsing

interface ByDayToken {
  weekday: number; // 0 = MO ... 6 = SU
  ordinal: number | null;
}

interface RecurrenceRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count: number | null;
  until: number | null;
  byDay: ByDayToken[] | null;
}

const WEEKDAY_INDEX: Record<string, number> = { MO: 0, TU: 1, WE: 2, TH: 3, FR: 4, SA: 5, SU: 6 };

function parseRule(
  rruleText: string,
  start: DateValue
): { ok: true; rule: RecurrenceRule } | { ok: false; reason: string } {
  if (rruleText.length > 2048 || rruleText.split(',', 65).length > 64) return { ok:false, reason:'LIMIT' };
  const parts = rruleText
    .trim()
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const map = new Map<string, string>();
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { ok: false, reason: 'BAD_PART' };
    const key = part.slice(0, eq).trim().toUpperCase();
    const value = part.slice(eq + 1).trim().toUpperCase();
    if (map.has(key)) return { ok: false, reason: 'DUPLICATE' };
    map.set(key, value);
  }
  const allowedKeys = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'WKST']);
  for (const key of map.keys()) {
    if (!allowedKeys.has(key)) return { ok: false, reason: 'UNSUPPORTED_KEY' };
  }
  const freqRaw = map.get('FREQ');
  if (!freqRaw || !(SUPPORTED_FREQUENCIES as readonly string[]).includes(freqRaw)) {
    return { ok: false, reason: 'UNSUPPORTED_FREQ' };
  }
  const freq = freqRaw as RecurrenceRule['freq'];

  let interval = 1;
  if (map.has('INTERVAL')) {
    const raw = map.get('INTERVAL') ?? '';
    if (!/^\d+$/.test(raw) || Number(raw) < 1) return { ok: false, reason: 'BAD_INTERVAL' };
    interval = Number(raw);
  }

  const hasCount = map.has('COUNT');
  const hasUntil = map.has('UNTIL');
  if (hasCount && hasUntil) return { ok: false, reason: 'COUNT_AND_UNTIL' };
  let count: number | null = null;
  if (hasCount) {
    const raw = map.get('COUNT') ?? '';
    if (!/^\d+$/.test(raw) || Number(raw) < 1) return { ok: false, reason: 'BAD_COUNT' };
    count = Number(raw);
  }
  let until: number | null = null;
  if (hasUntil) {
    const raw = map.get('UNTIL') ?? '';
    const isDateOnly = /^\d{8}$/.test(raw);
    const parsed = parseDateValue(raw, start.timeZone);
    if (!parsed) return { ok: false, reason: 'BAD_UNTIL' };
    until = isDateOnly ? parsed.instant + DAY_MS - 1 : parsed.instant;
  }

  if (map.has('WKST') && map.get('WKST') !== 'MO') {
    // Our weekly expansion assumes a Monday week start; other week starts change
    // which days belong to an interval, so refuse to guess.
    return { ok: false, reason: 'UNSUPPORTED_WKST' };
  }

  let byDay: ByDayToken[] | null = null;
  if (map.has('BYDAY')) {
    const raw = map.get('BYDAY') ?? '';
    const tokens: ByDayToken[] = [];
    if (raw.length === 0) return { ok: false, reason: 'BAD_BYDAY' };
    for (const token of raw.split(',')) {
      const m = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/.exec(token.trim());
      if (!m) return { ok: false, reason: 'BAD_BYDAY' };
      let ordinal: number | null = null;
      if (m[1] !== undefined) {
        ordinal = Number(m[1]);
        if (!Number.isInteger(ordinal) || ordinal === 0) return { ok: false, reason: 'BAD_BYDAY_ORDINAL' };
      }
      tokens.push({ weekday: WEEKDAY_INDEX[m[2]], ordinal });
    }
    if (tokens.length === 0) return { ok: false, reason: 'BAD_BYDAY' };
    if (freq === 'DAILY' || freq === 'WEEKLY') {
      if (tokens.some((t) => t.ordinal !== null)) return { ok: false, reason: 'UNSUPPORTED_ORDINAL' };
    } else if (freq === 'YEARLY') {
      // BYDAY inside YEARLY can mean "all Mondays of the year" or "nth weekday
      // of the year"; we do not guess this.
      return { ok: false, reason: 'UNSUPPORTED_YEARLY_BYDAY' };
    }
    byDay = tokens;
  }

  return { ok: true, rule: { freq, interval, count, until, byDay } };
}

// ---------------------------------------------------------------------------
// occurrence expansion

interface OverrideInstance {
  event: RawEvent;
  start: number;
  end: number;
  allDay: boolean;
  key: string;
}

function eventDuration(ev: RawEvent): number {
  if (ev.dtstart && ev.dtend) {
    const d = ev.dtend.instant - ev.dtstart.instant;
    return d > 0 ? d : 0;
  }
  if (ev.durationMs !== null && ev.durationMs > 0) return ev.durationMs;
  return ev.dtstart?.allDay ? DAY_MS : 0;
}

function nthWeekdayOfMonth(y: number, mo: number, weekday: number, ordinal: number): number | null {
  const total = daysInMonth(y, mo);
  const firstWeekday = weekdayOfDayNumber(dayNumber(y, mo, 1));
  const offset = (weekday - firstWeekday + 7) % 7;
  let day: number;
  if (ordinal > 0) {
    day = 1 + offset + (ordinal - 1) * 7;
  } else {
    const lastWeekday = weekdayOfDayNumber(dayNumber(y, mo, total));
    const back = (lastWeekday - weekday + 7) % 7;
    day = total - back + (ordinal + 1) * 7;
  }
  return day >= 1 && day <= total ? day : null;
}

function instantForDate(start: DateValue, y: number, mo: number, d: number): number {
  if (start.allDay) return Date.UTC(y, mo - 1, d);
  return zonedTimeToUtc({ y, mo, d, h: start.local.h, mi: start.local.mi, s: start.local.s }, start.timeZone);
}

/** Wall dates (as day numbers) produced by one period of the rule, ascending. */
function periodDays(rule: RecurrenceRule, start: DateValue, k: number): number[] {
  const startDay = dayNumber(start.local.y, start.local.mo, start.local.d);
  switch (rule.freq) {
    case 'DAILY': {
      const n = startDay + k * rule.interval;
      if (rule.byDay && !rule.byDay.some((t) => t.weekday === weekdayOfDayNumber(n))) return [];
      return [n];
    }
    case 'WEEKLY': {
      const startWeekday = weekdayOfDayNumber(startDay);
      const weekStart = startDay - startWeekday;
      const base = weekStart + k * rule.interval * 7;
      const weekdays = rule.byDay
        ? Array.from(new Set(rule.byDay.map((t) => t.weekday))).sort((a, b) => a - b)
        : [startWeekday];
      const days: number[] = [];
      for (const wd of weekdays) {
        const n = base + wd;
        if (n >= startDay) days.push(n);
      }
      return days;
    }
    case 'MONTHLY': {
      const monthIndex = start.local.y * 12 + (start.local.mo - 1) + k * rule.interval;
      const y = Math.floor(monthIndex / 12);
      const mo = (monthIndex % 12) + 1;
      const total = daysInMonth(y, mo);
      const daySet = new Set<number>();
      if (!rule.byDay) {
        if (start.local.d <= total) daySet.add(start.local.d);
      } else {
        for (const token of rule.byDay) {
          if (token.ordinal === null) {
            for (let d = 1; d <= total; d++) {
              if (weekdayOfDayNumber(dayNumber(y, mo, d)) === token.weekday) daySet.add(d);
            }
          } else {
            const d = nthWeekdayOfMonth(y, mo, token.weekday, token.ordinal);
            if (d !== null) daySet.add(d);
          }
        }
      }
      return Array.from(daySet)
        .sort((a, b) => a - b)
        .map((d) => dayNumber(y, mo, d));
    }
    case 'YEARLY': {
      const y = start.local.y + k * rule.interval;
      const mo = start.local.mo;
      const d = start.local.d;
      if (mo === 2 && d === 29 && !isLeapYear(y)) return [];
      if (d > daysInMonth(y, mo)) return [];
      return [dayNumber(y, mo, d)];
    }
  }
}

function initialPeriod(rule: RecurrenceRule, start: DateValue, range: CalendarQueryOptions): number {
  if (rule.count !== null || range.start <= start.instant) return 0;
  const startDay = dayNumber(start.local.y, start.local.mo, start.local.d);
  const rangeDay = Math.floor(range.start / DAY_MS);
  const diffDays = rangeDay - startDay;
  if (diffDays <= 0) return 0;
  switch (rule.freq) {
    case 'DAILY':
      return Math.max(0, Math.floor(diffDays / rule.interval) - 2);
    case 'WEEKLY':
      return Math.max(0, Math.floor(diffDays / 7 / rule.interval) - 2);
    case 'MONTHLY':
      // Every month has at least 28 days, so diffDays/31 never overshoots.
      return Math.max(0, Math.floor(diffDays / 31 / rule.interval) - 1);
    case 'YEARLY':
      // Every year has at most 366 days, so diffDays/366 never overshoots.
      return Math.max(0, Math.floor(diffDays / 366 / rule.interval) - 1);
  }
}

/** First day number that a period can possibly produce (used for stop checks). */
function periodStartDay(rule: RecurrenceRule, start: DateValue, k: number): number {
  const startDay = dayNumber(start.local.y, start.local.mo, start.local.d);
  switch (rule.freq) {
    case 'DAILY':
      return startDay + k * rule.interval;
    case 'WEEKLY':
      return startDay - weekdayOfDayNumber(startDay) + k * rule.interval * 7;
    case 'MONTHLY': {
      const monthIndex = start.local.y * 12 + (start.local.mo - 1) + k * rule.interval;
      const y = Math.floor(monthIndex / 12);
      const mo = (monthIndex % 12) + 1;
      return dayNumber(y, mo, 1);
    }
    case 'YEARLY':
      return dayNumber(start.local.y + k * rule.interval, 1, 1);
  }
}

interface Emitter {
  remaining: number;
  deadline: number;
  readonly occurrences: CalendarOccurrence[];
  truncated: boolean;
  readonly max: number;
  readonly range: CalendarQueryOptions;
}

function overlaps(emitter: Emitter, start: number, end: number): boolean {
  if (start >= emitter.range.end) return false;
  if (end > emitter.range.start) return true;
  return end <= start && start >= emitter.range.start;
}

function pushOccurrence(emitter: Emitter, occurrence: CalendarOccurrence): void {
  if (emitter.truncated) return;
  if (emitter.occurrences.length >= emitter.max) {
    emitter.truncated = true;
    return;
  }
  emitter.occurrences.push(occurrence);
}

function expandMaster(
  ev: RawEvent,
  emitter: Emitter,
  overrides: Map<string, OverrideInstance>,
  usedOverrides: Set<string>
): void {
  const start = ev.dtstart;
  if (!start) return;
  const duration = eventDuration(ev);
  const exdateSet = new Set(ev.exdates.map((d) => (d.allDay ? d.instant : d.instant)));

  const emitInstance = (instant: number, unsupported: boolean): void => {
    if (exdateSet.has(instant)) return;
    const key = `${ev.uid}\u0000${instant}`;
    const override = overrides.get(key);
    if (override) {
      usedOverrides.add(key);
      const ovDuration = override.end - override.start;
      if (overlaps(emitter, override.start, override.end)) {
        pushOccurrence(emitter, {
          uid: ev.uid,
          summary: override.event.summary,
          location: override.event.location,
          description: override.event.description,
          start: override.start,
          end: override.start + ovDuration,
          allDay: override.allDay,
          recurrenceUnsupported: false,
          recurrenceId: instant,
        });
      }
      return;
    }
    const end = instant + duration;
    if (!overlaps(emitter, instant, end)) return;
    pushOccurrence(emitter, {
      uid: ev.uid,
      summary: ev.summary,
      location: ev.location,
      description: ev.description,
      start: instant,
      end,
      allDay: start.allDay,
      recurrenceUnsupported: unsupported,
      recurrenceId: null,
    });
  };

  if (!ev.rrule) {
    emitInstance(start.instant, false);
    return;
  }

  const parsed = parseRule(ev.rrule, start);
  if (!parsed.ok) {
    // Never guess an unsupported rule: show only the base occurrence, flagged.
    emitInstance(start.instant, true);
    return;
  }
  const rule = parsed.rule;

  // DTSTART is always occurrence #1.
  emitInstance(start.instant, false);
  if (emitter.truncated) return;
  if (rule.count !== null && rule.count <= 1) return;
  if (rule.until !== null && start.instant > rule.until) return;

  let occurrenceIndex = 1;
  const firstK = initialPeriod(rule, start, emitter.range);
  const periodPastRange = (k: number): boolean => {
    const probeDay = periodStartDay(rule, start, k);
    const civil = civilFromDayNumber(probeDay);
    return instantForDate(start, civil.y, civil.mo, civil.d) > emitter.range.end;
  };
  for (let step = 0; step < MAX_PERIOD_ITERATIONS; step++) {
    if (emitter.truncated) return;
    if (--emitter.remaining < 0 || performance.now() > emitter.deadline) { emitter.truncated = true; return; }
    const k = firstK + step;
    if (k > firstK && periodPastRange(k)) return;
    const days = periodDays(rule, start, k);
    if (days.length === 0) continue;
    let stop = false;
    for (const n of days) {
      const civil = civilFromDayNumber(n);
      const instant = instantForDate(start, civil.y, civil.mo, civil.d);
      if (instant <= start.instant) continue; // DTSTART already counted
      if (rule.until !== null && instant > rule.until) {
        stop = true;
        break;
      }
      occurrenceIndex += 1;
      if (rule.count !== null && occurrenceIndex > rule.count) {
        stop = true;
        break;
      }
      if (instant > emitter.range.end) {
        stop = true;
        break;
      }
      emitInstance(instant, false);
      if (emitter.truncated) return;
    }
    if (stop) return;
  }
}

export function queryCalendar(icsText: string, range: CalendarQueryOptions): CalendarQueryResult {
  const empty: CalendarQueryResult = { occurrences: [], truncated: false };
  if (typeof icsText !== 'string' || icsText.length === 0) return empty;
  if (!Number.isFinite(range?.start) || !Number.isFinite(range?.end) || range.end <= range.start) return empty;

  if (icsText.length > 5 * 1024 * 1024) return { occurrences: [], truncated: true };
  try {
    return queryBounded(icsText, range, performance.now() + MAX_PARSE_MS);
  } catch {
    return { occurrences: [], truncated: true };
  }
}

function queryBounded(icsText: string, range: CalendarQueryOptions, deadline: number): CalendarQueryResult {
  const events = extractEvents(icsText, deadline);
  const emitter: Emitter = {
    occurrences: [],
    truncated: false,
    remaining: MAX_PERIOD_ITERATIONS, deadline,
    max: MAX_OCCURRENCES,
    range: { start: range.start, end: range.end },
  };

  const overrides = new Map<string, OverrideInstance>();
  const masters: RawEvent[] = [];
  for (const ev of events) {
    if (ev.hasRecurrenceId) {
      if (!ev.dtstart || !ev.recurrenceId) continue;
      const duration = eventDuration(ev);
      const startInstant = ev.dtstart.instant;
      const key = `${ev.uid}\u0000${ev.recurrenceId.instant}`;
      overrides.set(key, {
        event: ev,
        start: startInstant,
        end: startInstant + duration,
        allDay: ev.dtstart.allDay,
        key,
      });
    } else {
      masters.push(ev);
    }
  }

  const usedOverrides = new Set<string>();
  for (const ev of masters) {
    if (emitter.truncated) break;
    if (performance.now() > deadline) { emitter.truncated = true; break; }
    expandMaster(ev, emitter, overrides, usedOverrides);
  }

  // Overrides whose master instance was never produced (e.g. outside the master
  // series, or the master was excluded) are still real calendar entries.
  for (const override of overrides.values()) {
    if (usedOverrides.has(override.key)) continue;
    if (emitter.truncated) break;
    if (!overlaps(emitter, override.start, override.end)) continue;
    pushOccurrence(emitter, {
      uid: override.event.uid,
      summary: override.event.summary,
      location: override.event.location,
      description: override.event.description,
      start: override.start,
      end: override.end,
      allDay: override.allDay,
      recurrenceUnsupported: false,
      recurrenceId: override.event.recurrenceId?.instant ?? null,
    });
  }

  emitter.occurrences.sort((a, b) => a.start - b.start || a.uid.localeCompare(b.uid));
  let occurrences = emitter.occurrences;
  let truncated = emitter.truncated;
  if (occurrences.length > MAX_OCCURRENCES) {
    occurrences = occurrences.slice(0, MAX_OCCURRENCES);
    truncated = true;
  }
  return { occurrences, truncated };
}

/** Decode a downloaded .ics payload (UTF-8 with replacement; BOM stripped). */
export function decodeIcsBytes(bytes: Uint8Array): string {
  return decodeCharsetBytes(bytes, 'utf-8').replace(/^\uFEFF/, '');
}
