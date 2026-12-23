// S267 (#66): group Token-page usage by project.
// Rules (from the task): a team and its direct chats share one project when they share a working
// folder; a team without a folder falls back to the team name; a direct chat without a folder (or
// a record with no channel at all) lands in the "unassigned" bucket at the bottom of the table.

import type { ChannelKind } from '../../../../../protocol/index';
import { projectTotals, type UsageRecord } from './usage';

/** Minimal channel shape needed for project grouping (mirrors protocol Channel). */
export interface ProjectChannel {
  id: string;
  teamId: string;
  kind: ChannelKind;
  name: string;
  workspaceDir?: string | null;
}

export type ProjectKind = 'folder' | 'team' | 'named' | 'unassigned' | 'legacy';

export interface ProjectIdentity {
  key: string;
  kind: ProjectKind;
  /** Folder basename or team name; null for unassigned (caller supplies the i18n label). */
  title: string | null;
  /** Original workspace folder (folder groups only), for tooltips. */
  folder: string | null;
  /** Old project id used for preview samples / unknown channels (legacy fallback). */
  legacyId: string | null;
}

export interface ProjectGroup {
  key: string;
  kind: ProjectKind;
  title: string | null;
  folder: string | null;
  legacyId: string | null;
  tokens: number;
  valueUsd: number;
  partnerIds: string[];
}

/** Windows-friendly folder key: trim, unify separators, drop trailing slashes, ignore case. */
export function normalizeFolder(folder: string): string {
  const trimmed = folder.trim();
  if (!trimmed) return '';
  let s = trimmed.replace(/\//g, '\\');
  s = s.replace(/\\+$/, '');
  return s.toLowerCase();
}

/** Display name of a working folder: its last path segment (root paths keep their drive/name). */
export function folderTitle(folder: string): string {
  const trimmed = folder.trim();
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : trimmed;
}

/**
 * Build a record -> project classifier from the current channel list.
 * Lookups tolerate old rows that only carry projectId (= channel id) or just teamId.
 */
export function createProjectClassifier(channels: ProjectChannel[]): (record: UsageRecord) => ProjectIdentity {
  const byId = new Map<string, ProjectChannel>();
  const teamById = new Map<string, ProjectChannel>();
  for (const c of channels) {
    byId.set(c.id, c);
    if (c.kind === 'team') teamById.set(c.teamId || c.id, c);
  }

  return (record: UsageRecord): ProjectIdentity => {
    const channel =
      (record.channelId ? byId.get(record.channelId) : undefined) ??
      (record.projectId ? byId.get(record.projectId) : undefined) ??
      (!record.channelId && !record.channelKind && record.teamId ? teamById.get(record.teamId) : undefined);
    const teamId = (channel?.teamId || record.teamId || '').trim();
    const teamChannel = teamId ? teamById.get(teamId) : undefined;
    const folder = (channel?.workspaceDir || teamChannel?.workspaceDir || '').trim();
    if (folder) {
      return { key: `folder:${normalizeFolder(folder)}`, kind: 'folder', title: folderTitle(folder), folder, legacyId: null };
    }
    // A direct chat with no folder never falls back to the team name — it is "unassigned"
    // (even when the channel itself is not in the current channel list).
    const kind = channel?.kind ?? record.channelKind ?? null;
    if (kind === 'direct') {
      return { key: 'unassigned', kind: 'unassigned', title: null, folder: null, legacyId: null };
    }
    const team = teamChannel ?? (channel?.kind === 'team' ? channel : undefined);
    if (team) {
      const id = team.teamId || team.id;
      const title = team.name || id;
      return { key: `team:${id}`, kind: 'team', title, folder: null, legacyId: null };
    }
    if (record.projectName) {
      return { key: `named:${record.projectName}`, kind: 'named', title: record.projectName, folder: null, legacyId: null };
    }
    if (record.projectId) {
      return { key: `legacy:${record.projectId}`, kind: 'legacy', title: null, folder: null, legacyId: record.projectId };
    }
    return { key: 'unassigned', kind: 'unassigned', title: null, folder: null, legacyId: null };
  };
}

/**
 * Merge usage rows into project groups: same working folder = one project; team without folder =
 * team name; direct chat / unknown without folder = one "unassigned" group sorted last.
 */
export function projectGroups(records: UsageRecord[], channels: ProjectChannel[]): ProjectGroup[] {
  const classify = createProjectClassifier(channels);
  const meta = new Map<string, ProjectIdentity>();
  const totals = projectTotals(records, (record) => {
    const info = classify(record);
    if (!meta.has(info.key)) meta.set(info.key, info);
    return info.key;
  });
  const groups: ProjectGroup[] = totals.map((t) => {
    const info = meta.get(t.projectId as string)!;
    return {
      key: info.key,
      kind: info.kind,
      title: info.title,
      folder: info.folder,
      legacyId: info.legacyId,
      tokens: t.tokens,
      valueUsd: t.valueUsd,
      partnerIds: t.partnerIds,
    };
  });
  // Keep the "unassigned" bucket last regardless of its token count.
  return groups.sort((a, b) => {
    const au = a.kind === 'unassigned' ? 1 : 0;
    const bu = b.kind === 'unassigned' ? 1 : 0;
    if (au !== bu) return au - bu;
    return b.tokens - a.tokens;
  });
}
