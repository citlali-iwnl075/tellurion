import { describe, expect, it } from 'vitest';
import {
  AUTO_DISABLED_PREFIX,
  DEFAULT_SCHEDULE,
  buildCron,
  clockText,
  cronBridgeErrorKey,
  cronErrorKey,
  cronState,
  formatCronWhen,
  newCronRequestId,
  pad2,
  parseCron,
  validateSchedule,
  type CronSchedule,
} from '@/lib/cronExpr';

describe('buildCron: common options to cron expression', () => {
  it('daily', () => {
    expect(buildCron({ kind: 'daily', hour: 9, minute: 0 })).toBe('0 9 * * *');
    expect(buildCron({ kind: 'daily', hour: 22, minute: 30 })).toBe('30 22 * * *');
  });

  it('weekdays', () => {
    expect(buildCron({ kind: 'weekdays', hour: 9, minute: 0 })).toBe('0 9 * * 1-5');
    expect(buildCron({ kind: 'weekdays', hour: 8, minute: 5 })).toBe('5 8 * * 1-5');
  });

  it('weekly sorts and dedupes the picked days', () => {
    expect(buildCron({ kind: 'weekly', days: [5, 1, 3], hour: 20, minute: 0 })).toBe('0 20 * * 1,3,5');
    expect(buildCron({ kind: 'weekly', days: [0], hour: 20, minute: 0 })).toBe('0 20 * * 0');
    expect(buildCron({ kind: 'weekly', days: [3, 3], hour: 7, minute: 15 })).toBe('15 7 * * 3');
  });

  it('every N hours', () => {
    expect(buildCron({ kind: 'everyHours', hours: 2, minute: 0 })).toBe('0 */2 * * *');
    expect(buildCron({ kind: 'everyHours', hours: 6, minute: 15 })).toBe('15 */6 * * *');
  });

  it('custom trims the typed expression', () => {
    expect(buildCron({ kind: 'custom', expr: '  0 9 * * 1,3  ' })).toBe('0 9 * * 1,3');
    expect(buildCron({ kind: 'custom', expr: '' })).toBe('');
  });
});

describe('parseCron: reverse parsing', () => {
  it('recognises the built expressions round-trip', () => {
    const cases: CronSchedule[] = [
      { kind: 'daily', hour: 9, minute: 0 },
      { kind: 'daily', hour: 0, minute: 59 },
      { kind: 'weekdays', hour: 8, minute: 30 },
      { kind: 'weekly', days: [1, 3, 5], hour: 20, minute: 0 },
      { kind: 'weekly', days: [0], hour: 22, minute: 45 },
      { kind: 'everyHours', hours: 2, minute: 0 },
      { kind: 'everyHours', hours: 23, minute: 5 },
      { kind: 'custom', expr: '0 9 1 * *' },
    ];
    for (const s of cases) {
      expect(parseCron(buildCron(s))).toEqual(s);
    }
  });

  it('tolerates loose spacing in common shapes', () => {
    expect(parseCron('  0   9  *  *  *  ')).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(parseCron('0 9 * * MON-FRI')).toEqual({ kind: 'weekdays', hour: 9, minute: 0 });
  });

  it('maps full-week ranges and 7 to daily / Sunday', () => {
    expect(parseCron('0 9 * * 1-7')).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(parseCron('0 9 * * 0-6')).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(parseCron('0 9 * * 0-7')).toEqual({ kind: 'daily', hour: 9, minute: 0 });
    expect(parseCron('0 9 * * 1,7')).toEqual({ kind: 'weekly', days: [0, 1], hour: 9, minute: 0 });
  });

  it('falls back to custom for anything else', () => {
    expect(parseCron('0 9 1 * *')).toEqual({ kind: 'custom', expr: '0 9 1 * *' });
    expect(parseCron('0 9 * 6 *')).toEqual({ kind: 'custom', expr: '0 9 * 6 *' });
    expect(parseCron('0 9 * * 1-3')).toEqual({ kind: 'custom', expr: '0 9 * * 1-3' });
    expect(parseCron('0 9 * * 8')).toEqual({ kind: 'custom', expr: '0 9 * * 8' });
    expect(parseCron('60 9 * * *')).toEqual({ kind: 'custom', expr: '60 9 * * *' });
    expect(parseCron('0 24 * * *')).toEqual({ kind: 'custom', expr: '0 24 * * *' });
    expect(parseCron('0 */24 * * *')).toEqual({ kind: 'custom', expr: '0 */24 * * *' });
    expect(parseCron('0 */0 * * *')).toEqual({ kind: 'custom', expr: '0 */0 * * *' });
    expect(parseCron('')).toEqual({ kind: 'custom', expr: '' });
    expect(parseCron('not cron')).toEqual({ kind: 'custom', expr: 'not cron' });
  });
});

describe('validateSchedule', () => {
  it('accepts the default and valid common schedules', () => {
    expect(validateSchedule(DEFAULT_SCHEDULE)).toBeNull();
    expect(validateSchedule({ kind: 'weekdays', hour: 23, minute: 59 })).toBeNull();
    expect(validateSchedule({ kind: 'weekly', days: [0, 6], hour: 0, minute: 0 })).toBeNull();
    expect(validateSchedule({ kind: 'everyHours', hours: 1, minute: 0 })).toBeNull();
    expect(validateSchedule({ kind: 'everyHours', hours: 23, minute: 30 })).toBeNull();
    expect(validateSchedule({ kind: 'custom', expr: '*/15 8-18 * * 1-5' })).toBeNull();
  });

  it('reports each kind of invalid schedule', () => {
    expect(validateSchedule({ kind: 'weekly', days: [], hour: 9, minute: 0 })).toBe('noDays');
    expect(validateSchedule({ kind: 'weekly', days: [7], hour: 9, minute: 0 })).toBe('noDays');
    expect(validateSchedule({ kind: 'everyHours', hours: 0, minute: 0 })).toBe('badHours');
    expect(validateSchedule({ kind: 'everyHours', hours: 24, minute: 0 })).toBe('badHours');
    expect(validateSchedule({ kind: 'everyHours', hours: 1.5, minute: 0 })).toBe('badHours');
    expect(validateSchedule({ kind: 'daily', hour: 24, minute: 0 })).toBe('badHour');
    expect(validateSchedule({ kind: 'daily', hour: 9, minute: 60 })).toBe('badMinute');
  });

  it('rejects custom text that is not a plain 5-field expression', () => {
    expect(validateSchedule({ kind: 'custom', expr: '' })).toBe('badCron');
    expect(validateSchedule({ kind: 'custom', expr: '0 9 * *' })).toBe('badCron');
    expect(validateSchedule({ kind: 'custom', expr: '0 9 * * * *' })).toBe('badCron');
    expect(validateSchedule({ kind: 'custom', expr: '0 9 * * ?' })).toBe('badCron');
    expect(validateSchedule({ kind: 'custom', expr: '0 9 * * *; rm' })).toBe('badCron');
  });
});

describe('display helpers', () => {
  it('pads numbers and renders clock text', () => {
    expect(pad2(0)).toBe('00');
    expect(pad2(9)).toBe('09');
    expect(pad2(12)).toBe('12');
    expect(clockText(9, 5)).toBe('09:05');
    expect(clockText(23, 59)).toBe('23:59');
  });

  it('formatCronWhen prints local M/D HH:MM, and the year only when it differs', () => {
    const now = new Date(2026, 11, 18, 10, 0).getTime();
    expect(formatCronWhen(new Date(2026, 11, 19, 9, 0).getTime(), now)).toBe('12/19 09:00');
    expect(formatCronWhen(new Date(2027, 0, 5, 7, 30).getTime(), now)).toBe('2027/1/5 07:30');
    expect(formatCronWhen(0, now)).toBe('');
    expect(formatCronWhen(Number.NaN, now)).toBe('');
  });
});

describe('cronState: plain-language last result', () => {
  const base = { enabled: true, lastStatus: null, lastError: '', lastRunAt: null } as const;

  it('never ran', () => {
    expect(cronState(base)).toEqual({ kind: 'never' });
  });

  it('ok / missed / error carry the last run time', () => {
    expect(cronState({ ...base, lastStatus: 'ok', lastRunAt: 1000 })).toEqual({ kind: 'ok', at: 1000 });
    expect(cronState({ ...base, lastStatus: 'missed', lastRunAt: 2000 })).toEqual({ kind: 'missed', at: 2000 });
    expect(cronState({ ...base, lastStatus: 'error', lastError: 'fire failed', lastRunAt: 3000 })).toEqual({
      kind: 'error',
      at: 3000,
      reason: 'fire failed',
    });
  });

  it('auto-disabled only when disabled with the 5-failure marker', () => {
    const raw = AUTO_DISABLED_PREFIX + 'no active recipients';
    expect(cronState({ enabled: false, lastStatus: 'error', lastError: raw, lastRunAt: 4000 })).toEqual({
      kind: 'autoDisabled',
      reason: 'no active recipients',
    });
    // Re-enabled but not yet run: show as a normal error (prefix stripped), not auto-disabled.
    expect(cronState({ enabled: true, lastStatus: 'error', lastError: raw, lastRunAt: 4000 })).toEqual({
      kind: 'error',
      at: 4000,
      reason: 'no active recipients',
    });
    // Manually disabled after an ordinary error is still "error", not auto-disabled.
    expect(cronState({ enabled: false, lastStatus: 'error', lastError: 'fire failed', lastRunAt: 4000 })).toEqual({
      kind: 'error',
      at: 4000,
      reason: 'fire failed',
    });
  });
});

describe('error key mapping', () => {
  it('maps known service last_error reasons', () => {
    expect(cronErrorKey('no active recipients')).toBe('cron.err.noRecipients');
    expect(cronErrorKey('channel no longer exists')).toBe('cron.err.channelGone');
    expect(cronErrorKey('channel has no partner')).toBe('cron.err.noPartner');
    expect(cronErrorKey('team channel has no team')).toBe('cron.err.noTeam');
    expect(cronErrorKey('fire failed')).toBe('cron.err.fireFailed');
    expect(cronErrorKey('  fire failed  ')).toBe('cron.err.fireFailed');
    expect(cronErrorKey('no active recipients (2)')).toBe('cron.err.noRecipients');
  });

  it('falls back to unknown / generic rather than leaking raw English', () => {
    expect(cronErrorKey('')).toBe('cron.err.unknown');
    expect(cronErrorKey(null)).toBe('cron.err.unknown');
    expect(cronErrorKey('something exploded')).toBe('cron.err.unknown');
  });

  it('maps bridge codes', () => {
    expect(cronBridgeErrorKey('INVALID')).toBe('cron.error.INVALID');
    expect(cronBridgeErrorKey('NOT_FOUND')).toBe('cron.error.NOT_FOUND');
    expect(cronBridgeErrorKey('REVISION_CONFLICT')).toBe('cron.error.REVISION_CONFLICT');
    expect(cronBridgeErrorKey('OFFLINE')).toBe('cron.error.OFFLINE');
    expect(cronBridgeErrorKey('REQUEST_ID_REUSED')).toBe('cron.error.generic');
    expect(cronBridgeErrorKey(undefined)).toBe('cron.error.generic');
  });
});

describe('newCronRequestId', () => {
  it('returns distinct non-empty ids', () => {
    const a = newCronRequestId();
    const b = newCronRequestId();
    expect(a.length).toBeGreaterThan(7);
    expect(a).not.toBe(b);
  });
});
