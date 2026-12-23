/**
 * S402: main-process store for per-partner daily quota limits and daily start points.
 *
 * File: `<userData>/daily-quota.json`
 *   { version: 2,
 *     limits: { [partnerId]: 1..100 },
 *     starts: { [partnerId]: { accounts: { [accountKey]: DailyQuotaAccountStart },
 *                              active: { accountKey, since } | null } } }
 *
 * Same conventions as dutySettings.ts: tolerant reading, atomic writing (temp file in the
 * same directory + renameWithRetry), queued read-modify-write (Promise FIFO, re-reads the
 * file for every operation).
 *
 * Reading rules (S402 review #5):
 *   - file missing (ENOENT) → treated as empty settings;
 *   - content is corrupt (not JSON, not an object, unknown version) → treated as empty
 *     and, before the next write, the original file is renamed to
 *     `daily-quota.json.corrupt-<ms>` as a backup;
 *   - any other read error (EACCES / EBUSY / EPERM / EMFILE …) → `{ ok: false, code:
 *     'STORAGE' }` and nothing is written (so e.g. a transiently locked file can never
 *     wipe other partners' limits).
 *   - version 1 files (flat `starts[partnerId] = DailyQuotaStart`) are still readable and
 *     are migrated to version 2 on the next write.
 */
import { randomUUID } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import { join } from 'node:path';
import {
  evaluateDailyQuota,
  isValidDailyLimit,
  type DailyQuotaAccountStart,
  type DailyQuotaPartnerState,
  type DailyQuotaReading,
  type DailyQuotaResult,
  type DailyQuotaView,
  type WeeklyQuotaReading,
} from '../../shared/quota/dailyQuota';
import { errnoCode, renameWithRetry } from '../fsRetry';

export const DAILY_QUOTA_FILE = 'daily-quota.json';
export const DAILY_QUOTA_FILE_VERSION = 2;

const FILE_VERSION_OLD = 1;
const MAX_PARTNERS = 64;
const MAX_ACCOUNTS_PER_PARTNER = 16;
const MAX_READINGS = 256;
const PARTNER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ACCOUNT_KEY_MAX = 128;

export interface DailyQuotaFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>;
  rm(path: string, options?: { force?: boolean }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

export interface DailyQuotaStoreOptions {
  userDataPath: string;
  fs?: DailyQuotaFs;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Current account identity per partner (e.g. `{ claude: activeId, codex: activeId }`).
   * Missing partners / providers without accounts use `'system'`.
   */
  accountKeys?:
    | (() => Promise<Record<string, string>> | Record<string, string>)
    | Record<string, string>;
}

export type DailyQuotaListener = (result: DailyQuotaResult) => void;

export interface DailyQuotaStore {
  /** Absolute path of the settings file. */
  readonly file: string;
  read(): Promise<DailyQuotaResult>;
  observe(readings: readonly DailyQuotaReading[] | null | undefined): Promise<DailyQuotaResult>;
  setLimit(partnerId: string, limit: number | null): Promise<DailyQuotaResult>;
  /**
   * S402 step 2: hear every finished operation (read / observe / setLimit). The listener
   * receives the result directly, so it never has to call back into the store (no loop).
   * Returns an unsubscribe function.
   */
  subscribe(listener: DailyQuotaListener): () => void;
}

interface StoredFile {
  version: typeof DAILY_QUOTA_FILE_VERSION;
  limits: Record<string, number>;
  starts: Record<string, DailyQuotaPartnerState>;
}

type LoadOutcome =
  | { status: 'ok'; file: StoredFile }
  | { status: 'missing'; file: StoredFile }
  | { status: 'corrupt'; file: StoredFile }
  | { status: 'error' };

export function isValidPartnerId(value: unknown): value is string {
  return typeof value === 'string' && PARTNER_ID_PATTERN.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function emptyFile(): StoredFile {
  return { version: DAILY_QUOTA_FILE_VERSION, limits: {}, starts: {} };
}

export function isMissingFileError(err: unknown): boolean {
  return errnoCode(err) === 'ENOENT';
}

function isNullishOrFinite(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function sanitizeAccountStart(raw: unknown): DailyQuotaAccountStart | null {
  if (!isRecord(raw)) return null;
  const { day, accountKey, baseline, carry, lastUsed, lastObservedAt, lastResetsAt, baseAt, fromMidnight } = raw;
  if (typeof day !== 'string' || !DAY_KEY_PATTERN.test(day)) return null;
  if (typeof accountKey !== 'string' || accountKey.length === 0 || accountKey.length > ACCOUNT_KEY_MAX) return null;
  if (!isFiniteNumber(baseline) || !isFiniteNumber(carry) || !isFiniteNumber(lastUsed)) return null;
  if (!isFiniteNumber(lastObservedAt) || !isFiniteNumber(baseAt)) return null;
  if (baseline < 0 || carry < 0 || lastUsed < 0) return null;
  if (!isNullishOrFinite(lastResetsAt)) return null;
  if (typeof fromMidnight !== 'boolean') return null;
  return {
    day,
    accountKey,
    baseline,
    carry,
    lastUsed,
    lastObservedAt,
    lastResetsAt: lastResetsAt as number | null,
    baseAt,
    fromMidnight,
  };
}

function sanitizePartnerState(raw: unknown): DailyQuotaPartnerState | null {
  if (!isRecord(raw)) return null;
  const rawAccounts = isRecord(raw.accounts) ? raw.accounts : {};
  const accounts: Record<string, DailyQuotaAccountStart> = {};
  let count = 0;
  for (const [key, value] of Object.entries(rawAccounts)) {
    if (count >= MAX_ACCOUNTS_PER_PARTNER) break;
    const start = sanitizeAccountStart(value);
    if (start && start.accountKey === key) {
      accounts[key] = start;
      count += 1;
    }
  }
  let active: DailyQuotaPartnerState['active'] = null;
  const rawActive = raw.active;
  if (
    isRecord(rawActive) &&
    typeof rawActive.accountKey === 'string' &&
    rawActive.accountKey.length > 0 &&
    rawActive.accountKey.length <= ACCOUNT_KEY_MAX &&
    isFiniteNumber(rawActive.since) &&
    rawActive.since >= 0
  ) {
    active = { accountKey: rawActive.accountKey, since: rawActive.since };
  }
  // Keep the state when all today's account starts are gone but the active account
  // tracking is still valid: right after midnight the starts are pruned while the
  // recorded switch time must survive, otherwise old-account readings would be accepted.
  if (count === 0 && active === null) return null;
  return { accounts, active };
}

/** Version 1 stored a flat account start per partner; wrap it into the per-account state. */
function migrateV1Start(raw: unknown): DailyQuotaPartnerState | null {
  const start = sanitizeAccountStart(raw);
  if (!start) return null;
  return {
    accounts: { [start.accountKey]: start },
    active: { accountKey: start.accountKey, since: 0 },
  };
}

/** validate + sanitize parsed JSON; null = corrupt (wrong top-level shape / unknown version). */
function sanitizeFile(parsed: unknown): StoredFile | null {
  if (!isRecord(parsed)) return null;
  const version = parsed.version;
  if (version !== FILE_VERSION_OLD && version !== DAILY_QUOTA_FILE_VERSION) return null;

  const limits: Record<string, number> = {};
  let partnerCount = 0;
  if (isRecord(parsed.limits)) {
    for (const [id, value] of Object.entries(parsed.limits)) {
      if (partnerCount >= MAX_PARTNERS) break;
      if (!isValidPartnerId(id) || !isValidDailyLimit(value)) continue;
      limits[id] = value;
      partnerCount += 1;
    }
  }

  const starts: Record<string, DailyQuotaPartnerState> = {};
  let startCount = 0;
  if (isRecord(parsed.starts)) {
    for (const [id, value] of Object.entries(parsed.starts)) {
      if (startCount >= MAX_PARTNERS) break;
      if (!isValidPartnerId(id)) continue;
      const state = version === FILE_VERSION_OLD ? migrateV1Start(value) : sanitizePartnerState(value);
      if (!state) continue;
      starts[id] = state;
      startCount += 1;
    }
  }
  return { version: DAILY_QUOTA_FILE_VERSION, limits, starts };
}

function sameAccountStart(
  a: DailyQuotaAccountStart | undefined,
  b: DailyQuotaAccountStart | undefined
): boolean {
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

function samePartnerState(
  a: DailyQuotaPartnerState | null | undefined,
  b: DailyQuotaPartnerState | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a.accounts);
  const bKeys = Object.keys(b.accounts);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b.accounts, key)) return false;
    if (!sameAccountStart(a.accounts[key], b.accounts[key])) return false;
  }
  const aActive = a.active;
  const bActive = b.active;
  if (aActive === bActive) return true;
  if (!aActive || !bActive) return false;
  return aActive.accountKey === bActive.accountKey && aActive.since === bActive.since;
}

function sanitizeObservations(readings: unknown): DailyQuotaReading[] | null {
  if (!Array.isArray(readings) || readings.length > MAX_READINGS) return null;
  const out: DailyQuotaReading[] = [];
  for (const raw of readings) {
    if (!isRecord(raw)) return null;
    if (!isValidPartnerId(raw.partnerId)) return null;
    if (!isNullishOrFinite(raw.usedPercent)) return null;
    if (raw.usedPercent !== null && (raw.usedPercent as number) < 0) return null;
    if (!isNullishOrFinite(raw.observedAt)) return null;
    if (!isNullishOrFinite(raw.resetsAt)) return null;
    out.push({
      partnerId: raw.partnerId,
      usedPercent: raw.usedPercent as number | null,
      observedAt: raw.observedAt as number | null,
      resetsAt: raw.resetsAt as number | null,
    });
  }
  return out;
}

export function createDailyQuotaStore(options: DailyQuotaStoreOptions): DailyQuotaStore {
  const fs: DailyQuotaFs = options.fs ?? (nodeFs as unknown as DailyQuotaFs);
  const now = options.now ?? (() => Date.now());
  const userDataPath = options.userDataPath;
  const file = join(userDataPath, DAILY_QUOTA_FILE);
  let queue: Promise<void> = Promise.resolve();

  async function load(): Promise<LoadOutcome> {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if (isMissingFileError(err)) return { status: 'missing', file: emptyFile() };
      return { status: 'error' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'corrupt', file: emptyFile() };
    }
    const sanitized = sanitizeFile(parsed);
    if (!sanitized) return { status: 'corrupt', file: emptyFile() };
    return { status: 'ok', file: sanitized };
  }

  async function resolveAccountKeys(): Promise<Record<string, string>> {
    const source = options.accountKeys;
    if (!source) return {};
    try {
      const raw = typeof source === 'function' ? await source() : source;
      if (!isRecord(raw)) return {};
      const out: Record<string, string> = {};
      for (const [id, value] of Object.entries(raw)) {
        if (!isValidPartnerId(id)) continue;
        if (typeof value !== 'string' || value.length === 0 || value.length > ACCOUNT_KEY_MAX) continue;
        out[id] = value;
      }
      return out;
    } catch {
      return {};
    }
  }

  function accountKeyOf(keys: Record<string, string>, partnerId: string): string {
    const value = keys[partnerId];
    return typeof value === 'string' && value.length > 0 ? value : 'system';
  }

  async function write(next: StoredFile, backupCorrupt: boolean): Promise<boolean> {
    try {
      await fs.mkdir(userDataPath, { recursive: true });
      if (backupCorrupt) {
        // content was unreadable: keep the original file as evidence before replacing it
        const backup = `${file}.corrupt-${now()}`;
        try {
          await renameWithRetry(fs, file, backup, { sleep: options.sleep });
        } catch (err) {
          if (!isMissingFileError(err)) return false;
        }
      }
      const tmp = `${file}.tmp-${randomUUID()}`;
      await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
      try {
        await renameWithRetry(fs, tmp, file, { sleep: options.sleep });
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  interface Composed {
    file: StoredFile;
    views: Record<string, DailyQuotaView>;
    changed: boolean;
  }

  /**
   * Run the pure calculation for every known partner. When `observations` is null the
   * fallback reading is the current active account's own today start only — never another
   * account's numbers.
   */
  function compose(
    current: StoredFile,
    time: number,
    accountKeys: Record<string, string>,
    observations: readonly DailyQuotaReading[] | null
  ): Composed {
    const obsByPartner = new Map<string, DailyQuotaReading>();
    if (observations) {
      for (const reading of observations) {
        const existing = obsByPartner.get(reading.partnerId);
        if (
          !existing ||
          (isFiniteNumber(reading.observedAt) && (!isFiniteNumber(existing.observedAt) || reading.observedAt >= existing.observedAt))
        ) {
          obsByPartner.set(reading.partnerId, reading);
        }
      }
    }

    const partnerIds: string[] = [];
    const add = (id: string): void => {
      if (!partnerIds.includes(id)) partnerIds.push(id);
    };
    for (const id of Object.keys(current.limits)) add(id);
    for (const id of Object.keys(current.starts)) add(id);
    for (const id of obsByPartner.keys()) add(id);

    const starts: Record<string, DailyQuotaPartnerState> = {};
    const views: Record<string, DailyQuotaView> = {};
    let changed = false;

    for (const partnerId of partnerIds) {
      const state = current.starts[partnerId] ?? null;
      const accountKey = accountKeyOf(accountKeys, partnerId);
      const obs = obsByPartner.get(partnerId);
      let reading: WeeklyQuotaReading | null = null;
      if (obs) {
        reading = { usedPercent: obs.usedPercent, observedAt: obs.observedAt, resetsAt: obs.resetsAt };
      } else if (state) {
        const activeKey = state.active?.accountKey ?? accountKey;
        // only this account's own start — never another account's numbers. A start from
        // yesterday may still carry a fresh 23:58 reading (used as today's 00:00 start);
        // older ones fail the staleness check inside evaluateDailyQuota.
        const own = activeKey === accountKey ? state.accounts[accountKey] : undefined;
        if (own) {
          reading = { usedPercent: own.lastUsed, observedAt: own.lastObservedAt, resetsAt: own.lastResetsAt };
        }
      }
      const evaluated = evaluateDailyQuota({
        now: time,
        limit: current.limits[partnerId] ?? null,
        accountKey,
        reading,
        state,
      });
      if (evaluated.state) starts[partnerId] = evaluated.state;
      if (!samePartnerState(state, evaluated.state)) changed = true;
      if (evaluated.view) views[partnerId] = evaluated.view;
    }

    if (Object.keys(starts).length !== Object.keys(current.starts).length) changed = true;

    return {
      file: { version: DAILY_QUOTA_FILE_VERSION, limits: { ...current.limits }, starts },
      views,
      changed,
    };
  }

  function snapshotOf(file: StoredFile, views: Record<string, DailyQuotaView>): DailyQuotaResult {
    return { ok: true, data: { limits: { ...file.limits }, starts: file.starts, views } };
  }

  async function readUnlocked(): Promise<DailyQuotaResult> {
    const loaded = await load();
    if (loaded.status === 'error') return { ok: false, code: 'STORAGE' };
    const time = now();
    const accountKeys = await resolveAccountKeys();
    const composed = compose(loaded.file, time, accountKeys, null);
    if (composed.changed) {
      const wrote = await write(composed.file, loaded.status === 'corrupt');
      if (!wrote) return { ok: false, code: 'STORAGE' };
    }
    return snapshotOf(composed.file, composed.views);
  }

  async function observeUnlocked(readings: readonly DailyQuotaReading[] | null | undefined): Promise<DailyQuotaResult> {
    const valid = sanitizeObservations(readings);
    if (!valid) return { ok: false, code: 'INVALID' };
    const loaded = await load();
    if (loaded.status === 'error') return { ok: false, code: 'STORAGE' };
    const time = now();
    const accountKeys = await resolveAccountKeys();
    const composed = compose(loaded.file, time, accountKeys, valid);
    if (composed.changed) {
      const wrote = await write(composed.file, loaded.status === 'corrupt');
      if (!wrote) return { ok: false, code: 'STORAGE' };
    }
    return snapshotOf(composed.file, composed.views);
  }

  async function setLimitUnlocked(partnerId: string, limit: number | null): Promise<DailyQuotaResult> {
    if (!isValidPartnerId(partnerId)) return { ok: false, code: 'INVALID' };
    if (limit !== null && !isValidDailyLimit(limit)) return { ok: false, code: 'INVALID' };
    const loaded = await load();
    if (loaded.status === 'error') return { ok: false, code: 'STORAGE' };
    const time = now();
    const accountKeys = await resolveAccountKeys();
    const limits: Record<string, number> = { ...loaded.file.limits };
    if (limit === null) delete limits[partnerId];
    else limits[partnerId] = limit;
    const composed = compose(
      { version: DAILY_QUOTA_FILE_VERSION, limits, starts: loaded.file.starts },
      time,
      accountKeys,
      null
    );
    const wrote = await write(composed.file, loaded.status === 'corrupt');
    if (!wrote) return { ok: false, code: 'STORAGE' };
    return snapshotOf(composed.file, composed.views);
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  const listeners = new Set<DailyQuotaListener>();

  function notify(result: DailyQuotaResult): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener(result);
      } catch {
        // A broken listener must never fail the store operation.
      }
    }
  }

  function run<T extends DailyQuotaResult>(task: () => Promise<T>): Promise<T> {
    return enqueue(task).then((result) => {
      notify(result);
      return result;
    });
  }

  return {
    file,
    read: () => run(readUnlocked),
    observe: (readings) => run(() => observeUnlocked(readings)),
    setLimit: (partnerId, limit) => run(() => setLimitUnlocked(partnerId, limit)),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
