// Pure cron helpers for the settings 「定时任务」 card (S108):
// common schedule options <-> 5-field cron expressions, display text helpers,
// and plain-language derivation of a job's last-result state.
// No React, no i18n: everything here is unit-testable on its own.

import type { CronJob } from '../../../../../protocol/index';
import { TOO_MANY_RECIPIENTS } from '../../../shared/recipientLimit';

// ---------------------------------------------------------------------------
// Schedule model
// ---------------------------------------------------------------------------

export type CronSchedule =
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekdays'; hour: number; minute: number }
  | { kind: 'weekly'; days: number[]; hour: number; minute: number }
  | { kind: 'everyHours'; hours: number; minute: number }
  | { kind: 'custom'; expr: string };

export type ScheduleError = 'badMinute' | 'badHour' | 'badHours' | 'noDays' | 'badCron';

/** Display order for the weekday picker: Monday first, Sunday last. */
export const WEEK_DAYS: readonly number[] = [1, 2, 3, 4, 5, 6, 0];

export const DEFAULT_SCHEDULE: CronSchedule = { kind: 'daily', hour: 9, minute: 0 };

export const HOURS_MIN = 1;
export const HOURS_MAX = 23;

export function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** `HH:MM` clock text for an hour/minute pair. */
export function clockText(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

/** Build the 5-field cron expression for a common schedule (custom: trimmed text as typed). */
export function buildCron(s: CronSchedule): string {
  switch (s.kind) {
    case 'daily':
      return `${s.minute} ${s.hour} * * *`;
    case 'weekdays':
      return `${s.minute} ${s.hour} * * 1-5`;
    case 'weekly': {
      const days = [...new Set(s.days)].sort((a, b) => a - b);
      return `${s.minute} ${s.hour} * * ${days.join(',')}`;
    }
    case 'everyHours':
      return `${s.minute} */${s.hours} * * *`;
    case 'custom':
      return s.expr.trim();
  }
}

/** Reverse of {@link buildCron}: recognise the common shapes, otherwise fall back to `custom`. */
export function parseCron(expr: string): CronSchedule {
  const text = expr.trim();
  const fields = text.split(/\s+/);
  const custom: CronSchedule = { kind: 'custom', expr: text };
  if (fields.length !== 5) return custom;
  const [mi, ho, dom, mon, dow] = fields;
  if (dom !== '*' || mon !== '*') return custom;
  if (!/^\d{1,2}$/.test(mi)) return custom;
  const minute = Number(mi);
  if (minute > 59) return custom;

  const stepMatch = /^\*\/(\d{1,2})$/.exec(ho);
  if (stepMatch) {
    const hours = Number(stepMatch[1]);
    if (hours >= HOURS_MIN && hours <= HOURS_MAX) return { kind: 'everyHours', hours, minute };
    return custom;
  }

  if (!/^\d{1,2}$/.test(ho)) return custom;
  const hour = Number(ho);
  if (hour > 23) return custom;

  if (dow === '*') return { kind: 'daily', hour, minute };
  if (dow === '1-5' || dow.toUpperCase() === 'MON-FRI') return { kind: 'weekdays', hour, minute };
  // Ranges that cover the whole week are simply "every day".
  if (dow === '1-7' || dow === '0-6' || dow === '0-7') return { kind: 'daily', hour, minute };

  const days = parseDayList(dow);
  if (!days) return custom;
  return { kind: 'weekly', days, hour, minute };
}

function parseDayList(dow: string): number[] | null {
  const out = new Set<number>();
  for (const part of dow.split(',')) {
    if (!/^[0-7]$/.test(part)) return null;
    const n = Number(part);
    out.add(n === 7 ? 0 : n);
  }
  if (out.size === 0) return null;
  return [...out].sort((a, b) => a - b);
}

/** Returns an error code when the schedule cannot be turned into a valid cron expression. */
export function validateSchedule(s: CronSchedule): ScheduleError | null {
  if (s.kind === 'custom') {
    const text = s.expr.trim();
    const fields = text.split(/\s+/);
    if (!text || fields.length !== 5) return 'badCron';
    if (fields.some((f) => !/^[0-9A-Za-z*/,\-]+$/.test(f))) return 'badCron';
    return null;
  }
  if (!Number.isInteger(s.minute) || s.minute < 0 || s.minute > 59) return 'badMinute';
  if (s.kind === 'everyHours') {
    if (!Number.isInteger(s.hours) || s.hours < HOURS_MIN || s.hours > HOURS_MAX) return 'badHours';
    return null;
  }
  if (!Number.isInteger(s.hour) || s.hour < 0 || s.hour > 23) return 'badHour';
  if (s.kind === 'weekly') {
    if (!Array.isArray(s.days) || s.days.length === 0) return 'noDays';
    if (s.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return 'noDays';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Time text
// ---------------------------------------------------------------------------

/** Local `M/D HH:MM` (or `YYYY/M/D HH:MM` when the year differs from `now`). */
export function formatCronWhen(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const n = new Date(now);
  const date =
    d.getFullYear() === n.getFullYear()
      ? `${d.getMonth() + 1}/${d.getDate()}`
      : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Last-result state
// ---------------------------------------------------------------------------

export const AUTO_DISABLED_PREFIX = 'auto-disabled after 5 consecutive failures: ';

export type CronState =
  | { kind: 'never' }
  | { kind: 'ok'; at: number | null }
  | { kind: 'missed'; at: number | null }
  | { kind: 'error'; at: number | null; reason: string }
  | { kind: 'autoDisabled'; reason: string };

export function cronState(
  job: Pick<CronJob, 'enabled' | 'lastStatus' | 'lastError' | 'lastRunAt'>,
): CronState {
  const raw = (job.lastError ?? '').trim();
  const auto = raw.startsWith(AUTO_DISABLED_PREFIX);
  const reason = auto ? raw.slice(AUTO_DISABLED_PREFIX.length).trim() : raw;
  const at = typeof job.lastRunAt === 'number' ? job.lastRunAt : null;
  if (job.lastStatus === 'error') {
    if (auto && !job.enabled) return { kind: 'autoDisabled', reason };
    return { kind: 'error', at, reason };
  }
  if (job.lastStatus === 'missed') return { kind: 'missed', at };
  if (job.lastStatus === 'ok') return { kind: 'ok', at };
  return { kind: 'never' };
}

/** Map a raw service `last_error` into a plain-language i18n key. */
export function cronErrorKey(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  const table: Array<[string, string]> = [
    ['no active recipients', 'cron.err.noRecipients'],
    ['channel no longer exists', 'cron.err.channelGone'],
    ['channel has no partner', 'cron.err.noPartner'],
    ['team channel has no team', 'cron.err.noTeam'],
    ['fire failed', 'cron.err.fireFailed'],
  ];
  for (const [needle, key] of table) {
    if (text === needle || text.startsWith(needle)) return key;
  }
  return 'cron.err.unknown';
}

/** Map a bridge error code to a plain-language i18n key. */
export function cronBridgeErrorKey(code: string | null | undefined): string {
  switch (code) {
    case 'INVALID':
      return 'cron.error.INVALID';
    case 'NOT_FOUND':
      return 'cron.error.NOT_FOUND';
    case 'REVISION_CONFLICT':
      return 'cron.error.REVISION_CONFLICT';
    case 'OFFLINE':
      return 'cron.error.OFFLINE';
    // S256: fixed code for more than 12 first-round recipients; reuse the shared hint text.
    case TOO_MANY_RECIPIENTS:
      return 'recipient.limit';
    default:
      return 'cron.error.generic';
  }
}

/** Better than `crypto.randomUUID` for jsdom tests: falls back when the runtime lacks it. */
export function newCronRequestId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
