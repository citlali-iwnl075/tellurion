// DeepSeek bills by Beijing-time window: peak 09:00–12:00 and 14:00–18:00, off-peak otherwise.
// Kept data-driven so a new price sheet only changes the ranges, not the code.

export interface PeakRule {
  /** Offset of the billing timezone from UTC in minutes (Asia/Shanghai = +480, no DST). */
  utcOffsetMinutes: number;
  /** Peak ranges as [startMinute, endMinute) within the billing day. */
  ranges: Array<[number, number]>;
  weekdaysOnly?: boolean;
}

export const DEEPSEEK_RULE: PeakRule = {
  utcOffsetMinutes: 8 * 60,
  ranges: [
    [9 * 60, 12 * 60],
    [14 * 60, 18 * 60],
  ],
  // Same as data/prices/deepseek.json (weekdays_only): weekends are off-peak all day.
  weekdaysOnly: true,
};

export interface WindowState {
  peak: boolean;
  /** Minutes until the window flips. */
  minutesToSwitch: number;
}

const DAY = 24 * 60;

function isPeakAt(minuteOfDay: number, weekday: number, rule: PeakRule): boolean {
  if (rule.weekdaysOnly && (weekday === 0 || weekday === 6)) return false;
  return rule.ranges.some(([a, b]) => minuteOfDay >= a && minuteOfDay < b);
}

export function deepseekWindow(now: Date, rule: PeakRule = DEEPSEEK_RULE): WindowState {
  const local = new Date(now.getTime() + rule.utcOffsetMinutes * 60_000);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const weekday = local.getUTCDay();
  const peak = isPeakAt(minute, weekday, rule);
  // Walk forward minute by minute (at most a week) until the state flips.
  for (let step = 1; step <= 7 * DAY; step++) {
    const m = (minute + step) % DAY;
    const wd = (weekday + Math.floor((minute + step) / DAY)) % 7;
    if (isPeakAt(m, wd, rule) !== peak) return { peak, minutesToSwitch: step };
  }
  return { peak, minutesToSwitch: Infinity };
}
