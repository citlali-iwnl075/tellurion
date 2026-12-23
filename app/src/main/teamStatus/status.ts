import { quotaVisible, QUOTA_STALE_AFTER_MS } from '../../shared/quotaAge';
import type { ChannelList, DirectActivity, PartnerList, QuotaPage, QuotaRow } from '../../../../protocol/index';

/**
 * S187 (#29): read-only team status for the partner tool `team_system_status`.
 *
 * Everything here is a pure whitelist projection: only the fields listed in
 * TEAM_STATUS_* below ever leave this module. Partner keys / base URLs /
 * avatars, channel workspace paths, run steps and queue payloads are never
 * copied, so they cannot leak into the snapshot file or the tool result.
 */

export const TEAM_STATUS_SNAPSHOT_VERSION = 1 as const;
export const TEAM_STATUS_MAX_TEAMS = 50;
export const TEAM_STATUS_MAX_MEMBERS_PER_TEAM = 200;
export const TEAM_STATUS_MAX_QUOTA = 100;
export const TEAM_STATUS_MAX_NAME = 80;
/** Older snapshots are still returned, but flagged `stale` so the partner knows. */
export const TEAM_STATUS_STALE_SECONDS = 120;

export type TeamMemberState = 'busy' | 'idle';
export type QuotaWindow = '5h' | 'week' | 'other';

export interface TeamStatusMember {
  name: string;
  state: TeamMemberState;
  queued: number;
}

export interface TeamStatusTeam {
  name: string;
  members: TeamStatusMember[];
}

export interface TeamStatusQuota {
  name: string;
  window: QuotaWindow;
  windowMinutes: number;
  usedPercent: number;
  resetsAt: number | null;
  resetInMinutes: number | null;
}

export interface TeamStatusSnapshot {
  version: 1;
  generatedAt: number;
  teams: TeamStatusTeam[];
  quota: TeamStatusQuota[];
}

/** What the tool returns: the snapshot plus its age at call time. */
export interface TeamStatusView {
  version: 1;
  generatedAt: number;
  ageSeconds: number;
  stale: boolean;
  teams: TeamStatusTeam[];
  quota: TeamStatusQuota[];
}

/** Raw service responses needed to build a snapshot. Shapes come from protocol/index.ts. */
export interface TeamStatusInput {
  partners: PartnerList;
  channels: ChannelList;
  /** One lane list per channel, each from GET /v1/channels/{id}/activities. */
  activities: readonly (readonly DirectActivity[])[];
  quota: QuotaPage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Trim, drop control characters, collapse whitespace, cap length. */
export function clipTeamStatusName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const s = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > TEAM_STATUS_MAX_NAME ? s.slice(0, TEAM_STATUS_MAX_NAME).trim() : s;
}

function windowKind(windowMinutes: number): QuotaWindow {
  if (windowMinutes === 300) return '5h';
  if (windowMinutes === 10080) return 'week';
  return 'other';
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface PartnerNameLookup {
  nameById: Map<string, string>;
  indexById: Map<string, number>;
}

/** Only ids and display names are taken from /v1/partners (never baseUrl, avatar, model...). */
function partnerNames(partners: PartnerList): PartnerNameLookup {
  const nameById = new Map<string, string>();
  const indexById = new Map<string, number>();
  const items = isRecord(partners) && Array.isArray(partners.items) ? partners.items : [];
  items.forEach((item, i) => {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) return;
    if (!indexById.has(item.id)) indexById.set(item.id, i);
    const name = clipTeamStatusName(item.name);
    if (name && !nameById.has(item.id)) nameById.set(item.id, name);
  });
  return { nameById, indexById };
}

function busySummary(activities: readonly (readonly DirectActivity[])[]): {
  running: Set<string>;
  queued: Map<string, number>;
} {
  const running = new Set<string>();
  const queued = new Map<string, number>();
  for (const lanes of activities) {
    if (!Array.isArray(lanes)) continue;
    for (const lane of lanes) {
      if (!isRecord(lane) || typeof lane.partnerId !== 'string' || lane.partnerId.length === 0) continue;
      if (lane.phase === 'running' || lane.phase === 'queued') running.add(lane.partnerId);
      const q = finiteNumber(lane.queued);
      if (q !== null && q > 0) {
        const add = Math.min(999, Math.floor(q));
        queued.set(lane.partnerId, Math.min(999, (queued.get(lane.partnerId) ?? 0) + add));
      }
    }
  }
  return { running, queued };
}

function buildTeams(input: TeamStatusInput, names: PartnerNameLookup, busy: ReturnType<typeof busySummary>): TeamStatusTeam[] {
  const teams: TeamStatusTeam[] = [];
  const seenChannels = new Set<string>();
  const channels = isRecord(input.channels) && Array.isArray(input.channels.items) ? input.channels.items : [];
  for (const channel of channels) {
    if (!isRecord(channel) || channel.kind !== 'team') continue;
    const channelId = typeof channel.id === 'string' ? channel.id : '';
    if (channelId) {
      if (seenChannels.has(channelId)) continue;
      seenChannels.add(channelId);
    }
    if (teams.length >= TEAM_STATUS_MAX_TEAMS) break;

    // Member order: `members` (with nicknames) first, then any extra `memberIds`.
    const order: string[] = [];
    const nicknames = new Map<string, string>();
    const members = Array.isArray(channel.members) ? channel.members : [];
    for (const member of members) {
      if (!isRecord(member) || typeof member.partnerId !== 'string' || member.partnerId.length === 0) continue;
      if (!order.includes(member.partnerId)) order.push(member.partnerId);
      const nick = clipTeamStatusName(member.nickname);
      if (nick) nicknames.set(member.partnerId, nick);
    }
    const memberIds = Array.isArray(channel.memberIds) ? channel.memberIds : [];
    for (const partnerId of memberIds) {
      if (typeof partnerId === 'string' && partnerId.length > 0 && !order.includes(partnerId)) order.push(partnerId);
    }

    const list: TeamStatusMember[] = [];
    for (const partnerId of order.slice(0, TEAM_STATUS_MAX_MEMBERS_PER_TEAM)) {
      const name =
        nicknames.get(partnerId) || names.nameById.get(partnerId) || clipTeamStatusName(partnerId) || 'Partner';
      const queued = busy.queued.get(partnerId) ?? 0;
      const state: TeamMemberState = busy.running.has(partnerId) || queued > 0 ? 'busy' : 'idle';
      list.push({ name, state, queued });
    }
    teams.push({ name: clipTeamStatusName(channel.name) || 'Team', members: list });
  }
  return teams;
}

function buildQuota(input: TeamStatusInput, names: PartnerNameLookup, now: number): TeamStatusQuota[] {
  const rows = isRecord(input.quota) && Array.isArray(input.quota.items) ? input.quota.items : [];
  // One row per (partner, window): keep the freshest observation, drop windows that already reset.
  const freshest = new Map<string, { row: QuotaRow; observedAt: number }>();
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const partnerId = typeof raw.partnerId === 'string' ? raw.partnerId : '';
    const windowMinutes = finiteNumber(raw.windowMinutes);
    const usedPercent = finiteNumber(raw.usedPercent);
    if (!partnerId || windowMinutes === null || windowMinutes <= 0 || usedPercent === null) continue;
    const resetsAt = finiteNumber(raw.resetsAt);
    if (resetsAt !== null && resetsAt <= now) continue;
    const observedAt = finiteNumber(raw.observedAt) ?? 0;
    if (!quotaVisible(observedAt, now) || now - observedAt > QUOTA_STALE_AFTER_MS) continue;
    const key = `${partnerId}|${windowMinutes}`;
    const prev = freshest.get(key);
    if (!prev || observedAt >= prev.observedAt) freshest.set(key, { row: raw as unknown as QuotaRow, observedAt });
  }

  const entries: { order: number; entry: TeamStatusQuota }[] = [];
  for (const { row } of freshest.values()) {
    const partnerId = String(row.partnerId);
    const windowMinutes = Math.round(Number(row.windowMinutes));
    const resetsAtRaw = finiteNumber(row.resetsAt);
    const resetsAt = resetsAtRaw === null ? null : Math.floor(resetsAtRaw);
    const used = Math.round(Math.min(100, Math.max(0, Number(row.usedPercent))) * 10) / 10;
    const name = names.nameById.get(partnerId) || clipTeamStatusName(partnerId) || 'Partner';
    entries.push({
      order: names.indexById.get(partnerId) ?? TEAM_STATUS_QUOTA_UNORDERED,
      entry: {
        name,
        window: windowKind(windowMinutes),
        windowMinutes,
        usedPercent: used,
        resetsAt,
        resetInMinutes: resetsAt === null ? null : Math.max(0, Math.ceil((resetsAt - now) / 60000)),
      },
    });
  }
  entries.sort(
    (a, b) =>
      a.order - b.order ||
      a.entry.windowMinutes - b.entry.windowMinutes ||
      compareText(a.entry.name, b.entry.name)
  );
  return entries.slice(0, TEAM_STATUS_MAX_QUOTA).map((e) => e.entry);
}

const TEAM_STATUS_QUOTA_UNORDERED = 1_000_000;

/** Pure projection: raw service responses in, sanitized snapshot out. */
export function buildTeamStatus(input: TeamStatusInput, now: number): TeamStatusSnapshot {
  const nowMs = Math.floor(finiteNumber(now) ?? 0);
  const names = partnerNames(input.partners);
  const busy = busySummary(input.activities);
  return {
    version: TEAM_STATUS_SNAPSHOT_VERSION,
    generatedAt: nowMs,
    teams: buildTeams(input, names, busy),
    quota: buildQuota(input, names, nowMs),
  };
}

/** Add the snapshot's age at call time (and a `stale` flag once it is older than TEAM_STATUS_STALE_SECONDS). */
export function viewTeamStatus(snapshot: TeamStatusSnapshot, now: number): TeamStatusView {
  const current = finiteNumber(now) ?? snapshot.generatedAt;
  const ageSeconds = Math.max(0, Math.round((current - snapshot.generatedAt) / 1000));
  return {
    version: TEAM_STATUS_SNAPSHOT_VERSION,
    generatedAt: snapshot.generatedAt,
    ageSeconds,
    stale: ageSeconds > TEAM_STATUS_STALE_SECONDS,
    teams: snapshot.teams,
    quota: snapshot.quota,
  };
}

/**
 * Strict read-side validation. Returns a clean copy holding only the
 * whitelisted fields, or null when the value is not a snapshot this version
 * understands (a hand-edited or truncated file behaves like "no snapshot").
 */
export function parseTeamStatusSnapshot(value: unknown): TeamStatusSnapshot | null {
  if (!isRecord(value)) return null;
  if (value.version !== TEAM_STATUS_SNAPSHOT_VERSION) return null;
  const generatedAt = finiteNumber(value.generatedAt);
  if (generatedAt === null) return null;
  if (!Array.isArray(value.teams) || value.teams.length > TEAM_STATUS_MAX_TEAMS) return null;
  if (!Array.isArray(value.quota) || value.quota.length > TEAM_STATUS_MAX_QUOTA) return null;

  const teams: TeamStatusTeam[] = [];
  for (const team of value.teams) {
    if (!isRecord(team) || typeof team.name !== 'string') return null;
    if (!Array.isArray(team.members) || team.members.length > TEAM_STATUS_MAX_MEMBERS_PER_TEAM) return null;
    const members: TeamStatusMember[] = [];
    for (const member of team.members) {
      if (!isRecord(member) || typeof member.name !== 'string') return null;
      if (member.state !== 'busy' && member.state !== 'idle') return null;
      const queued = finiteNumber(member.queued);
      if (queued === null || queued < 0 || !Number.isInteger(queued)) return null;
      members.push({ name: member.name, state: member.state, queued });
    }
    teams.push({ name: team.name, members });
  }

  const quota: TeamStatusQuota[] = [];
  for (const row of value.quota) {
    if (!isRecord(row) || typeof row.name !== 'string') return null;
    if (row.window !== '5h' && row.window !== 'week' && row.window !== 'other') return null;
    const windowMinutes = finiteNumber(row.windowMinutes);
    const usedPercent = finiteNumber(row.usedPercent);
    if (windowMinutes === null || windowMinutes <= 0 || usedPercent === null) return null;
    if (usedPercent < 0 || usedPercent > 100) return null;
    if (row.resetsAt !== null && finiteNumber(row.resetsAt) === null) return null;
    if (row.resetInMinutes !== null) {
      const resetInMinutes = finiteNumber(row.resetInMinutes);
      if (resetInMinutes === null || resetInMinutes < 0) return null;
    }
    quota.push({
      name: row.name,
      window: row.window,
      windowMinutes,
      usedPercent,
      resetsAt: row.resetsAt === null ? null : Math.floor(row.resetsAt as number),
      resetInMinutes: row.resetInMinutes === null ? null : (row.resetInMinutes as number),
    });
  }

  return { version: TEAM_STATUS_SNAPSHOT_VERSION, generatedAt: Math.floor(generatedAt), teams, quota };
}
