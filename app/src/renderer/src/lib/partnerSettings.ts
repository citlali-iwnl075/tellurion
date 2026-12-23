import { quotaVisible, QUOTA_STALE_AFTER_MS as STALE_AFTER } from '../../../shared/quotaAge';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { Effort, Partner, QuotaWindow } from '@/mock/data';
import type { QuotaRow } from '../../../../../protocol/index';
import { host, usePulse } from '@/lib/host';
import { useReadyPartners } from '@/lib/providerReady';
import { useCodexCatalog, withCodexCatalog } from '@/lib/codexCatalog';
import { useGeminiCatalog, withGeminiCatalog } from '@/lib/geminiCatalog';
import { useCustomModels, withCustomModels } from '@/lib/customModels';
import { effortsFor, fitEffort } from '@/lib/effortLevels';
import { useModelName } from '@/lib/modelNames';

// Two layers of partner settings:
// - defaults: nickname, default model and effort, set on the partner page;
// - per-team overrides: model and effort changed from a team's avatar card. Only that team
//   is affected (decision); the defaults stay as they are.
// Stored locally for now; batch 2 moves both layers into the local service.

export interface PartnerDefaults {
  nickname?: string;
  model?: string;
  effort?: Effort;
}
export interface PartnerOverride {
  model?: string;
  effort?: Effort;
}

const DEFAULTS_KEY = 'tellurion.partnerDefaults';
const OVERRIDES_KEY = 'tellurion.partnerOverrides';

type Store = {
  defaults: Record<string, PartnerDefaults>;
  overrides: Record<string, Record<string, PartnerOverride>>; // teamId -> partnerId -> override
};

function load(): Store {
  const parse = <T,>(key: string, fallback: T): T => {
    try {
      const raw = globalThis.localStorage?.getItem(key);
      return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
      return fallback;
    }
  };
  return { defaults: parse(DEFAULTS_KEY, {}), overrides: parse(OVERRIDES_KEY, {}) };
}

let store: Store = load();
const listeners = new Set<() => void>();

function commit(next: Store) {
  store = next;
  globalThis.localStorage?.setItem(DEFAULTS_KEY, JSON.stringify(next.defaults));
  globalThis.localStorage?.setItem(OVERRIDES_KEY, JSON.stringify(next.overrides));
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// Other windows (the desktop pet) write the same localStorage; reload when they do.
globalThis.addEventListener?.('storage', (e: StorageEvent) => {
  if (e.key !== DEFAULTS_KEY && e.key !== OVERRIDES_KEY && e.key !== null) return;
  store = load();
  listeners.forEach((fn) => fn());
});

// S361: installs that were already in use before the default nicknames became product names
// (Claude / Codex / Gemini / DeepSeek) keep the old default nicknames (小克 / 龙娘 / 哈基米 / 小鲸鱼)
// so their screens do not change. Fresh installs keep the product names. Runs once per profile.
const NICKNAME_MIGRATION_KEY = 'tellurion.nicknameMigration.v1';
const LEGACY_NICKNAMES: Record<string, string> = {
  claude: '小克',
  codex: '龙娘',
  gemini: '哈基米',
  deepseek: '小鲸鱼',
};

function defaultStorage(): Storage | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * S361 one-time migration, called on startup (main.tsx) by every window.
 * - Old install (profile already holds any other `tellurion.*` key, e.g. `tellurion.setupDone`
 *   or saved partner defaults): every partner without a nickname of its own gets the old
 *   default nickname. A nickname the user chose is never overwritten; other saved fields
 *   (model / effort) are kept.
 * - Fresh install (no `tellurion.*` keys yet): only the marker key is written.
 * The marker makes it run once. Defaults are re-read straight from storage right before the
 * synchronous read-modify-write, so the main window and the desktop-pet window (same
 * localStorage) neither run twice nor overwrite each other. Returns true when defaults changed.
 */
export function migrateLegacyNicknames(storage: Storage | undefined = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    if (storage.getItem(NICKNAME_MIGRATION_KEY) !== null) return false;
    let legacy = false;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && key.startsWith('tellurion.') && key !== NICKNAME_MIGRATION_KEY) {
        legacy = true;
        break;
      }
    }
    if (!legacy) {
      storage.setItem(NICKNAME_MIGRATION_KEY, '1');
      return false;
    }
    let current: Record<string, PartnerDefaults> = {};
    try {
      const raw = storage.getItem(DEFAULTS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        current = parsed as Record<string, PartnerDefaults>;
      }
    } catch {
      current = {};
    }
    const next: Record<string, PartnerDefaults> = { ...current };
    let changed = false;
    for (const [id, legacyName] of Object.entries(LEGACY_NICKNAMES)) {
      const existing = next[id];
      const own = typeof existing?.nickname === 'string' ? existing.nickname.trim() : '';
      if (own !== '') continue;
      next[id] = { ...(existing ?? {}), nickname: legacyName };
      changed = true;
    }
    if (changed) storage.setItem(DEFAULTS_KEY, JSON.stringify(next));
    storage.setItem(NICKNAME_MIGRATION_KEY, '1');
    if (changed) {
      store = { ...store, defaults: next };
      listeners.forEach((fn) => fn());
    }
    return changed;
  } catch {
    return false;
  }
}

/** For tests. */
export function resetPartnerSettings() {
  commit({ defaults: {}, overrides: {} });
}

export function setPartnerDefaults(partnerId: string, patch: PartnerDefaults) {
  commit({ ...store, defaults: { ...store.defaults, [partnerId]: { ...store.defaults[partnerId], ...patch } } });
}

export function setTeamOverride(teamId: string, partnerId: string, patch: PartnerOverride) {
  const team = store.overrides[teamId] ?? {};
  commit({
    ...store,
    overrides: { ...store.overrides, [teamId]: { ...team, [partnerId]: { ...team[partnerId], ...patch } } },
  });
}

/** Replace one team override exactly (used when the service tells us its current value). */
export function replaceTeamOverride(teamId: string, partnerId: string, value: PartnerOverride) {
  const team = { ...(store.overrides[teamId] ?? {}) };
  if (value.model === undefined && value.effort === undefined) delete team[partnerId];
  else team[partnerId] = value;
  commit({ ...store, overrides: { ...store.overrides, [teamId]: team } });
}

export function getTeamOverride(teamId: string, partnerId: string): PartnerOverride {
  return store.overrides[teamId]?.[partnerId] ?? {};
}

/** Resolve what a partner looks like: base data, then defaults, then (inside a team) overrides. */
export function resolvePartner(base: Partner, teamId?: string, s: Store = store): Partner {
  // Codex models come from the CLI's cache when main could read one (S145); Gemini families come
  // from `agy models` when main could list them (S308). Otherwise the hardcoded partner stays
  // untouched. Custom ids added in Settings (S198) are appended after the built-in ones, so the
  // "默认模型" dropdown shows them too.
  const shaped = withCustomModels(withGeminiCatalog(withCodexCatalog(base)));
  const d = s.defaults[shaped.id] ?? {};
  const o = teamId ? (s.overrides[teamId]?.[shaped.id] ?? {}) : {};
  // A model saved by an older build that the partner no longer offers falls back to the default.
  const wanted = o.model ?? d.model ?? shaped.model;
  const model = shaped.models.includes(wanted) ? wanted : shaped.model;
  // Each model has its own levels; a level the new model lacks drops to the nearest lower one.
  const efforts = effortsFor(shaped, model);
  return {
    ...shaped,
    nickname: d.nickname?.trim() || shaped.nickname,
    model,
    efforts,
    effort: fitEffort(o.effort ?? d.effort ?? shaped.effort, efforts),
  };
}

function partnerRows(partnerId: string, rows: QuotaRow[], now: number) {
  return rows.filter((q) => q.partnerId === partnerId && q.limitId === partnerId
    && quotaVisible(q.observedAt, now) && Number.isFinite(q.usedPercent) && q.usedPercent >= 0 && q.usedPercent <= 100
    && (q.resetsAt === null || q.resetsAt > now)).sort((a, b) => b.observedAt - a.observedAt);
}

/**
 * The partner's own window as the service observed it: 5 hours preferred, then 7 days; other
 * windows and other limit buckets are not merged in. A window past its reset shows nothing.
 */
export function quotaOf(partnerId: string, base: QuotaWindow, rows: QuotaRow[], now: number): QuotaWindow {
  const mine = partnerRows(partnerId, rows, now);
  const h5 = mine.find((q) => q.windowMinutes === 300);
  const week = mine.find((q) => q.windowMinutes === 10080);
  const row = [h5, week].find((q) => q && now - q.observedAt <= STALE_AFTER) ?? h5 ?? week;
  if (!row) return { ...base, usedPercent: null };
  const age = now - row.observedAt;
  return {
    kind: row.windowMinutes === 300 ? 'h5' : 'week',
    usedPercent: Math.round(Math.min(100, Math.max(0, row.usedPercent))),
    ...(age > STALE_AFTER ? { staleMinutes: Math.floor(age / 60_000) } : {}),
  };
}

/** Same visibility and reset checks as the bars. A poll alone is not an observation. */
export function quotaLastObserved(partnerId: string, rows: QuotaRow[], now: number): number | undefined {
  return partnerRows(partnerId, rows, now).find(q => q.windowMinutes === 300 || q.windowMinutes === 10080)?.observedAt;
}

export interface QuotaWindows {
  h5: QuotaWindow;
  week: QuotaWindow;
}

/**
 * Both quota windows of a partner (S244): the 5-hour row and the 7-day row, kept separate.
 * Same filters as quotaOf. Outside the desktop app (no rows at all) the sample window from the
 * base data is kept for its own kind, the other window stays unknown (shows「—」).
 */
export function quotaWindowsOf(partnerId: string, base: QuotaWindow, rows: QuotaRow[], now: number): QuotaWindows {
  const mine = partnerRows(partnerId, rows, now);
  const pick = (minutes: number, kind: 'h5' | 'week'): QuotaWindow => {
    const row = mine.find((q) => q.windowMinutes === minutes);
    if (!row) {
      if (rows.length === 0 && base.kind === kind) return { ...base };
      return { kind, usedPercent: null };
    }
    const age = now - row.observedAt;
    return {
      kind,
      usedPercent: Math.round(Math.min(100, Math.max(0, row.usedPercent))),
      ...(age > STALE_AFTER ? { staleMinutes: Math.floor(age / 60_000) } : {}),
      ...(row.resetsAt !== null ? { resetsAt: row.resetsAt } : {}),
    };
  };
  return { h5: pick(300, 'h5'), week: pick(10080, 'week') };
}

/** Re-render once a minute while there is something time-dependent to show. */
function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function usePartnerSnapshot() {
  const snapshot = useSyncExternalStore(subscribe, () => store);
  // Re-render when the Codex catalog arrives or changes (resolvePartner reads it).
  useCodexCatalog();
  // Same for the Gemini family list from `agy models` (S308).
  useGeminiCatalog();
  // Same for the user's custom model ids (S198): changing them in Settings must refresh the dropdown.
  useCustomModels();
  return snapshot;
}

/** Use the card's labels without subscribing the entire Settings page to activity or quotas. */
export function usePartnerSearchTerms(partners: Partner[]): string[] {
  const snapshot = usePartnerSnapshot();
  const modelName = useModelName();
  return partners.flatMap(base => {
    const p = resolvePartner(base, undefined, snapshot);
    return [p.product, base.nickname, p.nickname, modelName(p.model)];
  });
}

export function usePartners(partners: Partner[], teamId?: string): Partner[] {
  const snapshot = usePartnerSnapshot();
  const pulse = usePulse();
  const live = host() !== undefined;
  const ready = useReadyPartners();
  const now = useMinuteClock((pulse?.quota?.length ?? 0) > 0);
  return partners.map((p) => {
    const r = resolvePartner(p, teamId, snapshot);
    // Desktop app: who is working comes from main, who is offline from the connection settings;
    // quota comes only from observed rows (the sample numbers are for the browser preview).
    if (!live) return r;
    const status = pulse?.working.includes(r.id) ? 'working' : ready && !ready.has(r.id) ? 'offline' : 'idle';
    return { ...r, status, quota: quotaOf(r.id, r.quota, pulse?.quota ?? [], now) };
  });
}

/** Hook for writing team overrides to the local service; set by lib/teamOverrides to avoid an import cycle. */
let pushTeamOverride: ((teamId: string, partnerId: string, patch: PartnerOverride) => void) | null = null;
export function setTeamOverrideWriter(fn: typeof pushTeamOverride) {
  pushTeamOverride = fn;
}

export function usePartnerActions(teamId?: string) {
  const write = useCallback(
    (partnerId: string, patch: PartnerOverride) => {
      if (!teamId) return setPartnerDefaults(partnerId, patch);
      if (pushTeamOverride) pushTeamOverride(teamId, partnerId, patch);
      else setTeamOverride(teamId, partnerId, patch);
    },
    [teamId],
  );
  const setModel = useCallback((partnerId: string, model: string) => write(partnerId, { model }), [write]);
  const setEffort = useCallback((partnerId: string, effort: Effort) => write(partnerId, { effort }), [write]);
  return { setModel, setEffort };
}
