// S279: date display and one-time S189 settings import only. Rust owns the clock.
import type { BriefHistory, DailyBrief } from '../../../../../protocol/brief';
import type { ServiceBridge } from './service';

export const BRIEF_STORAGE_KEY = 'tellurion.dailyBrief.v1';
export const BRIEF_DEFAULT_TIME = '09:00';
export const DAILY_BRIEF_UPDATED = 'tellurion:daily-brief-updated';
type Legacy = BriefHistory & { channelId: string; time: string; enabled: boolean };

const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);

export interface BriefTime {
  hour: number;
  minute: number;
}

/** Strict `HH:MM` in 00:00..23:59, or null. */
export function parseBriefTime(time: string): BriefTime | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(typeof time === 'string' ? time.trim() : '');
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

/** Local calendar day key `YYYY-MM-DD`. */
export function dateKeyOf(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** Local timestamp of `HH:MM` on local day `YYYY-MM-DD`, or null when either is invalid. */
export function briefTimeOn(dateKey: string, time: string): number | null {
  const p = parseBriefTime(time);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!p || !m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const d = new Date(year, month, day, p.hour, p.minute, 0, 0);
  const t = d.getTime();
  if (!Number.isFinite(t)) return null;
  if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() !== day) return null;
  return t;
}

/** Next timestamp the brief is expected to run (for the UI hint), or null when disabled/invalid. */
export function briefNextAt(brief: DailyBrief, now: number): number | null {
  if (!brief.enabled) return null;
  const p = parseBriefTime(brief.time);
  if (!p) return null;
  const key = dateKeyOf(now);
  const today = briefTimeOn(key, brief.time);
  if (today === null) return null;
  const doneToday = brief.lastDate !== null && brief.lastDate >= key;
  if (!doneToday) return now >= today ? now : today;
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, p.hour, p.minute, 0, 0).getTime();
}

function isOutcome(v: unknown): v is NonNullable<BriefHistory['lastOutcome']> {
  return v === 'ok' || v === 'empty' || v === 'failed';
}

/** Validates persisted / untrusted entries; duplicates by channel and bad rows are dropped. */
export function normalizeBriefs(raw: unknown): Legacy[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Legacy[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const channelId = typeof r.channelId === 'string' ? r.channelId.trim() : '';
    if (!channelId || seen.has(channelId)) continue;
    const time = typeof r.time === 'string' ? r.time.trim() : '';
    if (parseBriefTime(time) === null) continue;
    seen.add(channelId);
    out.push({
      channelId,
      time,
      enabled: r.enabled !== false,
      lastDate: typeof r.lastDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.lastDate) ? r.lastDate : null,
      lastOutcome: isOutcome(r.lastOutcome) ? r.lastOutcome : null,
      lastAt: typeof r.lastAt === 'number' && Number.isFinite(r.lastAt) ? r.lastAt : null,
    });
  }
  return out;
}

// Keep the old key intact as a backup. A lost acknowledgement retries only
// inserts. Rust ignores imports for existing and explicitly removed entries.
export async function importBriefs(bridge: ServiceBridge, storage: Storage): Promise<void> {
  const mark = BRIEF_STORAGE_KEY + '.imported';
  if (!bridge.saveBrief || storage.getItem(mark)) return;
  const raw = storage.getItem(BRIEF_STORAGE_KEY);
  if (!raw) return;
  const rows = normalizeBriefs(JSON.parse(raw));
  let done = true;
  for (const {channelId,time,enabled,lastDate,lastOutcome,lastAt} of rows) {
    const result = await bridge.saveBrief({
      channelId,time,enabled,revision:null,template:'',remove:false,legacy:{lastDate,lastOutcome,lastAt},
    });
    if (!result.ok && result.status !== 404) done = false;
  }
  if (done && raw === storage.getItem(BRIEF_STORAGE_KEY)) storage.setItem(mark,'1');
  window.dispatchEvent(new Event(DAILY_BRIEF_UPDATED));
}
