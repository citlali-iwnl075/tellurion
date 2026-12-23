/**
 * S402: per-partner daily quota limit — pure calculation, no electron / fs / react.
 *
 * A partner may have a daily limit: at most N % (whole number 1..100) of its weekly
 * quota per local calendar day. Default is no limit.
 *
 *   today used = current weekly used% − today's start point
 *
 * The start point is the weekly used% at local 00:00. When the first fresh reading of
 * the day arrives after 00:00 (and not within the first minute), that reading becomes
 * the start point and the view carries `since: 'HH:MM'` ("从 HH:MM 起算").
 *
 * Special cases handled here:
 *   - weekly quota reset mid-day: either the reading's `resetsAt` moved later by at
 *     least {@link QUOTA_RESET_SHIFT_MS}, or (without such a shift) the number dropped
 *     by more than {@link QUOTA_RESET_DROP_POINTS} points. The part used before the
 *     reset is carried over and added to the part used after it. Small jitter
 *     (40 → 41 → 40 with the same resetsAt) is NOT a reset: `lastUsed` keeps the larger
 *     value and only the observation time moves forward;
 *   - a reading whose `observedAt` is older than the last one seen is ignored entirely
 *     (late deliveries never look like a reset);
 *   - the reading is stale or missing: status `unknown`, `used: null` (never 0, never
 *     "plenty left");
 *   - accounts: start points are kept per partner AND per account. The first time the
 *     account key changes, the switch time is recorded; the new account only accepts
 *     readings observed at or after that time (before that: unknown), and never takes
 *     another account's start point as its baseline. Switching A → B → A on the same
 *     day resumes A's usage from where it was;
 *   - status: `normal`, `near` (at most {@link DAILY_NEAR_MARGIN} points left) or
 *     `reached` (used >= limit).
 *
 * Time is always passed in (`now`); callers use the machine's local time zone.
 */
import { QUOTA_STALE_AFTER_MS, quotaVisible } from '../quotaAge';

export const DAILY_LIMIT_MIN = 1;
export const DAILY_LIMIT_MAX = 100;
/** "接近上限" when the remaining room is at most this many percentage points. */
export const DAILY_NEAR_MARGIN = 2;
/** The weekly (7-day) quota window in the service's quota rows. */
export const WEEKLY_WINDOW_MINUTES = 10080;
/** A weekly reading older than this is expired → unknown. */
export const WEEKLY_READING_MAX_AGE_MS = QUOTA_STALE_AFTER_MS;
/** A first fresh reading of the day within this window after 00:00 still counts as 00:00. */
export const MIDNIGHT_START_GRACE_MS = 60_000;
/** `resetsAt` moving later by at least this much = a new weekly window (even if the number didn't drop). */
export const QUOTA_RESET_SHIFT_MS = 60 * 60 * 1000;
/** Without a `resetsAt` shift, only a drop larger than this many points counts as a weekly reset. */
export const QUOTA_RESET_DROP_POINTS = 5;

export type DailyQuotaStatus = 'normal' | 'near' | 'reached' | 'unknown';

export type DailyQuotaErrorCode = 'INVALID' | 'CORRUPT' | 'STORAGE' | 'FORBIDDEN';

/** Minimal shape of a weekly quota row (protocol `QuotaRow` is assignable). */
export interface WeeklyQuotaRow {
  partnerId: string;
  windowMinutes: number;
  usedPercent?: number | null;
  observedAt?: number | null;
  resetsAt?: number | null;
}

/** The weekly reading used by {@link evaluateDailyQuota}. */
export interface WeeklyQuotaReading {
  usedPercent: number | null;
  observedAt: number | null;
  resetsAt: number | null;
}

/** Reading sent from the renderer to the main process (`observe`). */
export interface DailyQuotaReading {
  partnerId: string;
  usedPercent: number | null;
  observedAt: number | null;
  resetsAt: number | null;
}

/** Persisted start point / counters for one partner + one account. */
export interface DailyQuotaAccountStart {
  /** Local day key `YYYY-MM-DD` this start belongs to. */
  day: string;
  /** Account identity (active account id for claude/codex, `'system'` otherwise). */
  accountKey: string;
  /** Weekly used% at the start of the day, or 0 right after a mid-day weekly reset. */
  baseline: number;
  /** Used% accumulated before mid-day weekly resets today. */
  carry: number;
  /** Last valid weekly used% seen (keeps the larger value on small jitter). */
  lastUsed: number;
  /** `observedAt` of that last valid reading. */
  lastObservedAt: number;
  /** `resetsAt` of that last valid reading (null when the source had none). */
  lastResetsAt: number | null;
  /** When the start point was taken (00:00 or the first reading's `observedAt`). */
  baseAt: number;
  /** True = counted from 00:00; false = first read after 00:00 ("从 HH:MM 起算"). */
  fromMidnight: boolean;
}

/** Backwards-compatible name for the per-account start point. */
export type DailyQuotaStart = DailyQuotaAccountStart;

/**
 * Per-partner quota state: one start point per account (same day only; previous days are
 * pruned) plus which account was last active and since when (the switch time, 0 = never
 * switched).
 */
export interface DailyQuotaPartnerState {
  accounts: Record<string, DailyQuotaAccountStart>;
  active: { accountKey: string; since: number } | null;
}

export interface DailyQuotaView {
  status: DailyQuotaStatus;
  /** Today's used percentage of the weekly quota; null when unknown. */
  used: number | null;
  /** The configured limit (1..100). */
  limit: number;
  /** `limit − used`; null when unknown. */
  remaining: number | null;
  /** `'HH:MM'` when counting started at the first read after 00:00; null otherwise. */
  since: string | null;
  /** Local day key `YYYY-MM-DD` of this view. */
  day: string;
}

export interface DailyQuotaInput {
  now: number;
  /** Configured limit; invalid / null → no limit (view null). */
  limit: number | null | undefined;
  /** Current account identity for this partner. */
  accountKey: string;
  reading: WeeklyQuotaReading | null;
  state: DailyQuotaPartnerState | null;
}

export interface DailyQuotaEvaluation {
  state: DailyQuotaPartnerState | null;
  view: DailyQuotaView | null;
}

export interface DailyQuotaSnapshot {
  /** partnerId → limit percent (1..100); missing = no limit. */
  limits: Record<string, number>;
  /** partnerId → per-account starts + active account tracking. */
  starts: Record<string, DailyQuotaPartnerState>;
  /** partnerId → view; only partners with a valid limit have an entry. */
  views: Record<string, DailyQuotaView>;
}

export type DailyQuotaResult =
  | { ok: true; data: DailyQuotaSnapshot }
  | { ok: false; code: DailyQuotaErrorCode };

/** Preload bridge (`window.tellurion.dailyQuota`). */
export interface DailyQuotaBridge {
  read(): Promise<DailyQuotaResult>;
  observe(readings: DailyQuotaReading[]): Promise<DailyQuotaResult>;
  setLimit(partnerId: string, limit: number | null): Promise<DailyQuotaResult>;
}

/** True when `value` is a whole number in 1..100. */
export function isValidDailyLimit(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= DAILY_LIMIT_MIN &&
    value <= DAILY_LIMIT_MAX
  );
}

/**
 * Parse the settings input text:
 *   '' → null (off / no limit);
 *   '1'..'100' (trimmed, digits only) → that number;
 *   anything else → undefined (invalid, do not save).
 */
export function parseDailyLimitInput(text: unknown): number | null | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return isValidDailyLimit(value) ? value : undefined;
}

export function localDayKey(now: number): string {
  const d = new Date(now);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/** Local 00:00 of the day `now` falls in. */
export function localMidnight(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Local 00:00 of the day after the one `now` falls in (UTC ms). */
export function nextLocalMidnight(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/** A partner that reached today's limit; automatic dispatch skips it until `until` (UTC ms). */
export interface DailyQuotaHold {
  partnerId: string;
  until: number;
}

/**
 * S402 step 2: the hold list sent to the service.
 *   `POST /v1/internal/partner-daily-holds` body `{ holds: DailyQuotaHold[] }`
 *
 * Only partners whose status is `reached` are listed (never `near`, `unknown` or `normal`),
 * and only when the view belongs to `now`'s local day — a view left over from yesterday stops
 * holding once midnight passes. `until` is the next local 00:00. Sorted by partnerId so the
 * payload is stable; an empty array releases everyone.
 */
export function dailyQuotaHolds(
  views: Record<string, DailyQuotaView> | null | undefined,
  now: number
): DailyQuotaHold[] {
  if (!views) return [];
  const day = localDayKey(now);
  const until = nextLocalMidnight(now);
  const holds: DailyQuotaHold[] = [];
  for (const partnerId of Object.keys(views).sort()) {
    const view = views[partnerId];
    if (!view || view.status !== 'reached') continue;
    if (view.day !== day) continue;
    holds.push({ partnerId, until });
  }
  return holds;
}

export function localHm(at: number): string {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Latest weekly (10080-minute) reading for `partnerId`, or null when there is none. */
export function weeklyReadingOf(
  rows: readonly WeeklyQuotaRow[] | null | undefined,
  partnerId: string
): WeeklyQuotaReading | null {
  if (!rows || rows.length === 0) return null;
  let best: WeeklyQuotaRow | null = null;
  for (const row of rows) {
    if (!row || row.partnerId !== partnerId) continue;
    if (row.windowMinutes !== WEEKLY_WINDOW_MINUTES) continue;
    if (best === null) {
      best = row;
      continue;
    }
    const bestAt = typeof best.observedAt === 'number' && Number.isFinite(best.observedAt) ? best.observedAt : -Infinity;
    const rowAt = typeof row.observedAt === 'number' && Number.isFinite(row.observedAt) ? row.observedAt : -Infinity;
    if (rowAt >= bestAt) best = row;
  }
  if (!best) return null;
  return {
    usedPercent: typeof best.usedPercent === 'number' && Number.isFinite(best.usedPercent) ? best.usedPercent : null,
    observedAt: typeof best.observedAt === 'number' && Number.isFinite(best.observedAt) ? best.observedAt : null,
    resetsAt: typeof best.resetsAt === 'number' && Number.isFinite(best.resetsAt) ? best.resetsAt : null,
  };
}

/** One weekly reading per partner from a quota-row list (latest `observedAt` wins). */
export function weeklyReadingsOf(
  rows: readonly WeeklyQuotaRow[] | null | undefined
): DailyQuotaReading[] {
  if (!rows || rows.length === 0) return [];
  const partners: string[] = [];
  for (const row of rows) {
    if (row && row.windowMinutes === WEEKLY_WINDOW_MINUTES && !partners.includes(row.partnerId)) {
      partners.push(row.partnerId);
    }
  }
  const result: DailyQuotaReading[] = [];
  for (const partnerId of partners) {
    const reading = weeklyReadingOf(rows, partnerId);
    if (!reading) continue;
    result.push({ partnerId, ...reading });
  }
  return result;
}

interface ValidReading {
  used: number;
  observedAt: number;
  resetsAt: number | null;
}

/** Null when the reading is missing, invalid, stale or belongs to a quota window that already reset. */
function validReadingOf(reading: WeeklyQuotaReading | null | undefined, now: number): ValidReading | null {
  if (!reading) return null;
  const used = reading.usedPercent;
  const observedAt = reading.observedAt;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  if (typeof observedAt !== 'number' || !Number.isFinite(observedAt)) return null;
  if (!quotaVisible(observedAt, now)) return null;
  if (now - observedAt > WEEKLY_READING_MAX_AGE_MS) return null;
  const resetsAt = reading.resetsAt;
  const hasResets = typeof resetsAt === 'number' && Number.isFinite(resetsAt);
  if (hasResets && (resetsAt as number) <= now) return null;
  return { used, observedAt, resetsAt: hasResets ? (resetsAt as number) : null };
}

function startUsable(start: DailyQuotaAccountStart | null | undefined, day: string, now: number): boolean {
  if (!start) return false;
  if (start.day !== day) return false;
  if (!quotaVisible(start.lastObservedAt, now)) return false;
  if (now - start.lastObservedAt > WEEKLY_READING_MAX_AGE_MS) return false;
  if (start.lastResetsAt !== null && start.lastResetsAt <= now) return false;
  return true;
}

function usedFrom(start: DailyQuotaAccountStart): number {
  return round1(Math.max(0, start.carry + start.lastUsed - start.baseline));
}

function makeView(
  limit: number,
  used: number | null,
  start: DailyQuotaAccountStart | null,
  day: string
): DailyQuotaView {
  if (used === null || !start) {
    return { status: 'unknown', used: null, limit, remaining: null, since: null, day };
  }
  const remaining = round1(limit - used);
  const status: DailyQuotaStatus = used >= limit ? 'reached' : remaining <= DAILY_NEAR_MARGIN ? 'near' : 'normal';
  return {
    status,
    used,
    limit,
    remaining,
    since: start.fromMidnight ? null : localHm(start.baseAt),
    day,
  };
}

function sameAccountStart(a: DailyQuotaAccountStart | undefined, b: DailyQuotaAccountStart | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.day === b.day &&
    a.accountKey === b.accountKey &&
    a.baseline === b.baseline &&
    a.carry === b.carry &&
    a.lastUsed === b.lastUsed &&
    a.lastObservedAt === b.lastObservedAt &&
    a.lastResetsAt === b.lastResetsAt &&
    a.baseAt === b.baseAt &&
    a.fromMidnight === b.fromMidnight
  );
}

/**
 * Apply a newer reading (observedAt >= lastObservedAt) to an account's start.
 *   reset = resetsAt moved later by >= 1 hour, OR the number dropped by more than 5 points;
 *   otherwise: lastUsed keeps the larger value, only the observation time moves forward.
 */
function advanceAccountStart(prev: DailyQuotaAccountStart, reading: ValidReading): DailyQuotaAccountStart {
  const prevResets = prev.lastResetsAt;
  const nextResets = reading.resetsAt;
  const windowShift =
    prevResets !== null &&
    nextResets !== null &&
    nextResets - prevResets >= QUOTA_RESET_SHIFT_MS;
  const drop = prev.lastUsed - reading.used;
  const sharpDrop = drop > QUOTA_RESET_DROP_POINTS;

  if (windowShift || sharpDrop) {
    return {
      ...prev,
      carry: round1(prev.carry + Math.max(0, prev.lastUsed - prev.baseline)),
      baseline: 0,
      lastUsed: reading.used,
      lastObservedAt: reading.observedAt,
      lastResetsAt: nextResets,
    };
  }
  return {
    ...prev,
    lastUsed: Math.max(prev.lastUsed, reading.used),
    lastObservedAt: reading.observedAt,
    // keep the old window marker unless there was none, so small resetsAt jitter never adds up
    lastResetsAt: prevResets === null ? nextResets : prevResets,
  };
}

/**
 * Pure state transition + view for one partner at time `now`.
 * Callers persist `result.state` (main store) and render `result.view` (null = no limit).
 */
export function evaluateDailyQuota(input: DailyQuotaInput): DailyQuotaEvaluation {
  const now = input.now;
  const limit = isValidDailyLimit(input.limit) ? input.limit : null;
  const day = localDayKey(now);
  const midnight = localMidnight(now);
  const accountKey = input.accountKey;
  const inputState = input.state;

  // 1) keep only today's account starts (yesterday's entries are dropped, never accumulate)
  const keptAccounts: Record<string, DailyQuotaAccountStart> = {};
  let pruned = false;
  let hadAccounts = false;
  if (inputState && inputState.accounts) {
    for (const [key, start] of Object.entries(inputState.accounts)) {
      hadAccounts = true;
      if (start && start.day === day) keptAccounts[key] = start;
      else pruned = true;
    }
  }

  // 2) account tracking: record the switch time the first time the account key changes
  const prevActive = inputState?.active ?? null;
  let nextActive: { accountKey: string; since: number };
  if (!prevActive) {
    nextActive = { accountKey, since: 0 };
  } else if (prevActive.accountKey !== accountKey) {
    nextActive = { accountKey, since: now };
  } else {
    nextActive = prevActive;
  }
  const accountSince = nextActive.since;

  // 3) a reading from before this account became active belongs to another session → ignore
  const incoming = validReadingOf(input.reading, now);
  const reading =
    incoming && (accountSince <= 0 || incoming.observedAt >= accountSince) ? incoming : null;

  // 4) advance (or create) this account's start for today
  let accounts: Record<string, DailyQuotaAccountStart> = keptAccounts;
  let accountsChanged = false;
  if (reading) {
    const prev = keptAccounts[accountKey];
    if (prev) {
      // late/older reading: ignore completely (no reset, no lastUsed / lastObservedAt change)
      if (reading.observedAt >= prev.lastObservedAt) {
        const next = advanceAccountStart(prev, reading);
        if (!sameAccountStart(prev, next)) {
          accounts = { ...keptAccounts, [accountKey]: next };
          accountsChanged = true;
        }
      }
    } else {
      const fromMidnight = reading.observedAt < midnight + MIDNIGHT_START_GRACE_MS;
      accounts = {
        ...keptAccounts,
        [accountKey]: {
          day,
          accountKey,
          baseline: reading.used,
          carry: 0,
          lastUsed: reading.used,
          lastObservedAt: reading.observedAt,
          lastResetsAt: reading.resetsAt,
          baseAt: fromMidnight ? midnight : reading.observedAt,
          fromMidnight,
        },
      };
      accountsChanged = true;
    }
  }

  // 5) compose the next state; reuse the input object when nothing changed
  let nextState: DailyQuotaPartnerState | null;
  if (inputState === null || inputState === undefined) {
    nextState = reading
      ? { accounts, active: nextActive }
      : null;
  } else {
    const unchanged =
      !pruned &&
      !accountsChanged &&
      prevActive !== null &&
      prevActive.accountKey === nextActive.accountKey &&
      prevActive.since === nextActive.since &&
      (hadAccounts || Object.keys(accounts).length === 0);
    nextState = unchanged ? inputState : { accounts, active: nextActive };
  }

  // 6) view for the current account only; never fall back to another account's start
  let view: DailyQuotaView | null = null;
  if (limit !== null) {
    const current = nextState?.accounts[accountKey] ?? null;
    const usable = startUsable(current, day, now) ? current : null;
    view = makeView(limit, usable ? usedFrom(usable as DailyQuotaAccountStart) : null, usable, day);
  }
  return { state: nextState, view };
}
