// Team list from the local service, shared by Home and the Team screen.

import { useEffect, useState } from 'react';
import type { ArchivedDirect, Channel, DeletedTeam, Event as WireEvent, Message, MessageQuote, TeamNickname, TeamResult } from '../../../../../protocol/index';
import type { Screen } from '@/components/Navigation';
import { onServiceEvent, serviceBridge, withRetry, type CreatedTeam, type Result } from '@/lib/service';
import type { FilePolicy } from '@/lib/workspace';
import { motionReduced } from '@/lib/motion';
import type { ResponderCurrent, TeamResponder } from '../../../shared/responder';

export const CURRENT_TEAM_KEY = 'tellurion.currentTeam';
const DRAWER_KEY = 'tellurion.teamDrawerCollapsed';

export function readTeamDrawerCollapsed(): boolean {
  try {
    return localStorage.getItem(DRAWER_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberTeamDrawerCollapsed(collapsed: boolean) {
  try {
    localStorage.setItem(DRAWER_KEY, collapsed ? '1' : '0');
  } catch {
    // Keep the current screen usable even if the preference cannot be saved.
  }
}

const NAVIGATE_EVENT = 'tellurion:navigate';

/** Ask the main app to show a screen (Home cards, links inside screens). */
export function navigate(screen: Screen) {
  window.dispatchEvent(new CustomEvent<Screen>(NAVIGATE_EVENT, { detail: screen }));
}
export function onNavigateRequest(cb: (screen: Screen) => void): () => void {
  const h = (e: Event) => cb((e as CustomEvent<Screen>).detail);
  window.addEventListener(NAVIGATE_EVENT, h);
  return () => window.removeEventListener(NAVIGATE_EVENT, h);
}

const OPEN_TEAM_EVENT = 'tellurion:open-team';
/** Scroll to one message once its channel is showing (a Ctrl+K search hit). */
export interface MessageFocus {
  channelId: string;
  channelSeq: number;
}
export interface OpenTeamRequest {
  channelId: string;
  /** Also switch that team to this view (search hits in a partner's own thread use 'parallel'). */
  view?: 'chat' | 'parallel';
  teamId?: string;
  /** After opening, scroll to this message and briefly highlight it. */
  focus?: MessageFocus;
  /** S103/S130: open the drawer's「给你的」or「提交」tab (unread summary / 「交了一份成果」hint jumps there). */
  tab?: 'asks' | 'files';
}

// Home sends its request before the room mounts. Keep the jump for this window only,
// separate from the drawer preference shared by ordinary visits to all rooms.
let pendingTab: OpenTeamRequest | null = null;

/** Open the Team screen on this team's channel (also when the Team screen is already showing). */
export function openTeam(
  channelId: string,
  opts: { view?: 'chat' | 'parallel'; teamId?: string; focus?: MessageFocus; tab?: 'asks' | 'files' } = {},
) {
  localStorage.setItem(CURRENT_TEAM_KEY, channelId);
  pendingTab = opts.tab ? { channelId, ...opts } : null;
  if (opts.view && opts.teamId) localStorage.setItem(`tellurion.teamView.${opts.teamId}`, opts.view);
  window.dispatchEvent(new CustomEvent<OpenTeamRequest>(OPEN_TEAM_EVENT, { detail: { channelId, ...opts } }));
  navigate('team');
}
export function onOpenTeam(cb: (req: OpenTeamRequest) => void): () => void {
  const h = (e: Event) => cb((e as CustomEvent<OpenTeamRequest>).detail);
  window.addEventListener(OPEN_TEAM_EVENT, h);
  return () => window.removeEventListener(OPEN_TEAM_EVENT, h);
}

export function onTeamScreenOpen(cb: (req: OpenTeamRequest) => void): () => void {
  const receive = (req: OpenTeamRequest) => {
    pendingTab = null;
    cb(req);
  };
  const off = onOpenTeam(receive);
  if (pendingTab && pendingTab.channelId === localStorage.getItem(CURRENT_TEAM_KEY)) receive(pendingTab);
  return off;
}

const TEAMS_CHANGED = 'tellurion:teams-changed';
/** Tell every team list on screen to read /v1/channels again (after creating a team). */
export function teamsChanged() {
  window.dispatchEvent(new Event(TEAMS_CHANGED));
}

/**
 * Create a team (optionally with its first message) and refresh the team lists.
 * Pass the same requestId when retrying the same request so the service creates it once.
 */
export async function createTeam(
  requestId: string,
  name: string | null,
  memberIds: string[],
  firstMessage: string | { text: string; recipientIds: string[] } | null,
  nicknames?: TeamNickname[] | null,
  /** S148: the team's own working folder (null = main creates one under the root) and 「伙伴改文件」 policy. */
  workspace?: { dir: string | null; policy: FilePolicy; extraDirs?: string[] } | null,
): Promise<Result<CreatedTeam>> {
  const bridge = serviceBridge();
  if (!bridge?.createTeam) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() =>
    bridge.createTeam!({
      requestId,
      name: name?.trim() || null,
      memberIds,
      firstMessage: typeof firstMessage === 'string' ? (firstMessage ? { text: firstMessage } : null) : firstMessage,
      ...(nicknames && nicknames.length > 0 ? { nicknames } : {}),
      ...(workspace ? { workspaceDir: workspace.dir, filePolicy: workspace.policy } : {}),
      ...(workspace?.extraDirs?.length ? { workspaceExtraDirs: workspace.extraDirs } : {}),
    }),
  );
  if (res.ok) teamsChanged();
  return res;
}

/** How many characters a team nickname may have (counted as characters, not UTF-16 units). */
export const NICKNAME_MAX_CHARS = 40;
// eslint-disable-next-line no-control-regex -- on purpose: the service refuses control characters
const NICKNAME_CONTROL = /[\u0000-\u001f\u007f]/;

/** Why a typed nickname would be refused: null = fine (blank clears the nickname). Same rule as the service. */
export function nicknameProblem(raw: string): 'tooLong' | 'control' | null {
  if (NICKNAME_CONTROL.test(raw)) return 'control';
  if (Array.from(raw.trim()).length > NICKNAME_MAX_CHARS) return 'tooLong';
  return null;
}

/**
 * S84: set or clear how one partner is called inside one team (PUT /v1/teams/{teamId}/members/{partnerId}/nickname).
 * null or blank clears it. Same requestId on retry; a stale requestId reused for other content is 409.
 */
export async function setTeamNickname(
  teamId: string,
  partnerId: string,
  requestId: string,
  nickname: string | null,
): Promise<Result<WireEvent>> {
  const bridge = serviceBridge();
  if (!bridge?.setTeamNickname) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() => bridge.setTeamNickname!(teamId, partnerId, requestId, nickname));
  if (res.ok) teamsChanged();
  return res;
}

export interface NamedPartner {
  id: string;
  nickname: string;
}

/**
 * S84: the name shown for a partner inside one team: the team's own nickname for them when set,
 * otherwise the partner's name. Pass no channel (or a direct channel, which has no members)
 * outside a team and the partner's own name comes back.
 */
export function teamDisplayName(channel: Pick<Channel, 'members'> | null | undefined, partner: NamedPartner | null | undefined): string {
  if (!partner) return '';
  const nick = channel?.members?.find((m) => m.partnerId === partner.id)?.nickname;
  return nick && nick.trim() ? nick : partner.nickname;
}

/**
 * Rename a team and/or change its members; only the fields given are sent. Old direct threads
 * are kept by the service. Same requestId on retry so one change is applied once.
 */
export async function patchTeam(
  teamId: string,
  requestId: string,
  change: { name?: string; memberIds?: string[] },
): Promise<Result<TeamResult>> {
  const bridge = serviceBridge();
  if (!bridge?.patchTeam) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() => bridge.patchTeam!(teamId, { requestId, ...change }));
  if (res.ok) teamsChanged();
  return res;
}

/**
 * S325: archive (hide from the lists, can be restored) or restore a team. Same requestId on retry.
 * TEAM_BUSY = a partner is still working in it.
 */
export async function setTeamArchived(teamId: string, requestId: string, archived: boolean): Promise<Result<TeamResult>> {
  const bridge = serviceBridge();
  if (!bridge?.patchTeam) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() => bridge.patchTeam!(teamId, { requestId, archived }));
  if (res.ok) teamsChanged();
  return res;
}

/**
 * S325: delete a team for good (chat, tasks, cards, memory book). Files in its working folder and
 * the partners themselves stay. `expectedRevision` is the team row's `revision` (REVISION_CONFLICT
 * when it changed meanwhile); same requestId on retry returns the first answer.
 */
export async function deleteTeam(teamId: string, requestId: string, expectedRevision: number): Promise<Result<DeletedTeam>> {
  const bridge = serviceBridge();
  if (!bridge?.deleteTeam) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() => bridge.deleteTeam!(teamId, requestId, expectedRevision));
  if (res.ok) teamsChanged();
  return res;
}

/** S325: archived teams (team channel rows), re-read whenever the team lists change. */
export function useArchivedTeams(): Channel[] {
  const [teams, setTeams] = useState<Channel[]>([]);
  useEffect(() => {
    const bridge = serviceBridge();
    if (!bridge?.archivedTeams) return;
    let alive = true;
    const load = () =>
      void bridge.archivedTeams!()
        .then((res) => {
          if (alive && res.ok) setTeams(res.data.items.filter((c) => c.kind === 'team'));
        })
        .catch(() => {});
    load();
    window.addEventListener(TEAMS_CHANGED, load);
    return () => {
      alive = false;
      window.removeEventListener(TEAMS_CHANGED, load);
    };
  }, []);
  return teams;
}

/**
 * S148: change a team's own working folder (null = back to the default the service picks) and its
 * 「伙伴改文件」 policy. Same requestId on retry; a new requestId whenever the content changes.
 */
export async function setTeamWorkspace(
  teamId: string,
  requestId: string,
  dir: string | null,
  mode: FilePolicy,
  extraDirs?: string[],
): Promise<Result<TeamResult>> {
  const bridge = serviceBridge();
  if (!bridge?.setTeamWorkspace) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() => bridge.setTeamWorkspace!(teamId, requestId, extraDirs ? { dir, extraDirs } : dir, mode));
  if (res.ok) teamsChanged();
  return res;
}

/** S159: change the team's responder model ('auto' | 'off' | provider id). */
export async function setTeamResponder(teamId: string, requestId: string, responder: TeamResponder): Promise<Result<TeamResult>> {
  const bridge = serviceBridge();
  if (!bridge?.setTeamResponder) return { ok: false, code: 'OFFLINE' };
  const res = await withRetry(() => bridge.setTeamResponder!(teamId, requestId, responder));
  if (res.ok) teamsChanged();
  return res;
}

/** S159: which provider the responder model would use right now (pure hint, no model call). */
export async function responderStatus(responder: TeamResponder = 'auto'): Promise<Result<ResponderCurrent>> {
  const bridge = serviceBridge();
  if (!bridge?.responderStatus) return { ok: false, code: 'OFFLINE' };
  return bridge.responderStatus(responder);
}

/** Partners on this team: the service's member list; older services without one mean everyone. */
export function teamMembers<T extends { id: string }>(team: Channel | null | undefined, partners: T[]): T[] {
  if (!team?.memberIds) return partners;
  return partners.filter((p) => team.memberIds!.includes(p.id));
}

export function useTeams() {
  const [teams, setTeams] = useState<Channel[] | null>(null);
  /** One direct channel per (team, partner): the parallel view's columns. */
  const [directs, setDirects] = useState<Channel[]>([]);
  const [archivedDirects, setArchivedDirects] = useState<ArchivedDirect[]>([]);
  const [ownDevice, setOwnDevice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const bridge = serviceBridge();
    if (!bridge) return setError('OFFLINE');
    let alive = true;
    let run = 0;
    const load = () => {
      const mine = ++run;
      void Promise.all([bridge.channels(), bridge.health()]).then(([ch, h]) => {
        if (!alive || mine !== run) return;
        if (!ch.ok) return setError(ch.code);
        setError(null);
        knownChannels = ch.data.items;
        setTeams(ch.data.items.filter((c) => c.kind === 'team'));
        setDirects(ch.data.items.filter((c) => c.kind === 'direct'));
        setArchivedDirects(ch.data.archivedDirects ?? []);
        if (h.ok) setOwnDevice(h.data.deviceId);
      }).catch(() => {
        if (alive && mine === run) setError('OFFLINE');
      });
    };
    const offStatus = bridge.onStatus?.((status) => {
      if (!alive) return;
      if (status.state === 'offline' || status.state === 'reconnecting' || status.state === 'reconnect_failed') {
        ++run; // Ignore snapshots still in flight from the dead service.
        setError('OFFLINE');
      } else if (status.state === 'ready') load();
    });
    load();
    window.addEventListener(TEAMS_CHANGED, load);
    // A finished import (or another device creating a team) changes the channel list too.
    const off = onServiceEvent((e) => {
      if (e === 'reset' || e.kind === 'partnersChanged' || e.kind === 'historyImported' || e.kind === 'channelsChanged') load();
    });
    return () => {
      alive = false;
      offStatus?.();
      window.removeEventListener(TEAMS_CHANGED, load);
      off();
    };
  }, []);
  return { teams, directs, archivedDirects, ownDevice, error };
}

/** Newest message of each team channel, kept live from the event stream. */
export function useLatestMessages(channelIds: string[]): Record<string, Message> {
  return useLatestMessagesState(channelIds).latest;
}

/** Same as useLatestMessages, plus whether the first read has come back (so "no messages" is known). */
export function useLatestMessagesState(channelIds: string[]): { latest: Record<string, Message>; loaded: boolean } {
  const [latest, setLatest] = useState<Record<string, Message>>({});
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const key = channelIds.join('|');
  useEffect(() => {
    const bridge = serviceBridge();
    if (!bridge || channelIds.length === 0) return;
    let alive = true;
    void Promise.all(channelIds.map((id) => bridge.messages(id, null, 1))).then((pages) => {
      if (!alive) return;
      const next: Record<string, Message> = {};
      pages.forEach((p) => {
        const m = p.ok ? p.data.items[p.data.items.length - 1] : undefined;
        if (m) next[m.channelId] = m;
      });
      setLatest((cur) => ({ ...cur, ...newer(cur, next) }));
      setLoadedKey(key);
    });
    const off = onServiceEvent((e) => {
      if (e === 'reset') return;
      const m = e.kind === 'messageCreated' ? e.message : undefined;
      if (m && channelIds.includes(m.channelId)) setLatest((cur) => ({ ...cur, ...newer(cur, { [m.channelId]: m }) }));
    });
    return () => {
      alive = false;
      off();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the id list
  }, [key]);
  return { latest, loaded: loadedKey === key || channelIds.length === 0 || !serviceBridge() };
}

/** The team whose newest message is most recent; teams without messages keep their list order. */
export function newestTeam(teams: Channel[], latest: Record<string, Message>): Channel | null {
  let best: Channel | null = null;
  let bestAt = -1;
  for (const c of teams) {
    const at = latest[c.id]?.createdAt ?? 0;
    if (best === null || at > bestAt) {
      best = c;
      bestAt = at;
    }
  }
  return best;
}

/** Entries of `incoming` that are newer than what `current` has. */
function newer(current: Record<string, Message>, incoming: Record<string, Message>): Record<string, Message> {
  const out: Record<string, Message> = {};
  for (const [id, m] of Object.entries(incoming)) if (!current[id] || current[id].channelSeq < m.channelSeq) out[id] = m;
  return out;
}

/* ---- Quote replies ------------------------------------------------------ */

/** Same cut the service makes when it stores a quote (200 characters). */
export const QUOTE_TEXT_CHARS = 200;
/** How long the highlight stays on a message after jumping to it. */
export const MESSAGE_FLASH_MS = 2000;

/** Last channel list seen by useTeams; lets focusMessage tell team channels from a partner's own thread. */
let knownChannels: Channel[] = [];

/** The quote payload for a message: author, sequence and a shortened copy of its text. */
/** Quote payload plus how many attachments the quoted message had (only known on the device that clicked 引用). */
export type QuotedMessage = MessageQuote & { attachmentCount?: number };

export function quoteFromMessage(
  m: Pick<Message, 'id' | 'channelSeq' | 'authorId' | 'authorName' | 'text'> & Pick<Message, 'attachments'>,
  /** S384: only these words of the message, picked by selecting them. */
  excerpt?: string,
): QuotedMessage {
  const chars = Array.from(m.text ?? '');
  const text = chars.length > QUOTE_TEXT_CHARS ? `${chars.slice(0, QUOTE_TEXT_CHARS).join('')}…` : chars.join('');
  const attachmentCount = m.attachments?.length ?? 0;
  return {
    id: m.id,
    channelSeq: m.channelSeq,
    authorId: m.authorId,
    authorName: m.authorName,
    text,
    ...(attachmentCount > 0 ? { attachmentCount } : {}),
    ...(excerpt ? { excerpt } : {}),
  };
}

function cssAttr(value: string): string {
  return value.replace(/[\\"]/g, '\\$&');
}

/**
 * Jump to a message by channel + sequence.
 * Already on screen (the feed or a parallel column holds it): scroll it into view and flash .msg-focus.
 * Not loaded yet: reopen the channel with a focus request so useMessageFocus pulls older pages until it shows.
 * Returns true when the message was already on screen.
 */
export function focusMessage(channelId: string, channelSeq: number): boolean {
  const node =
    typeof document === 'undefined'
      ? null
      : document.querySelector<HTMLElement>(`[data-channel="${cssAttr(channelId)}"] [data-seq="${channelSeq}"]`);
  if (node) {
    flashMessage(node);
    return true;
  }
  const channel = knownChannels.find((c) => c.id === channelId);
  if (channel && channel.kind !== 'team') {
    const team = knownChannels.find((c) => c.kind === 'team' && c.teamId === channel.teamId);
    if (team) {
      openTeam(team.id, { view: 'parallel', teamId: team.teamId, focus: { channelId, channelSeq } });
      return false;
    }
  }
  openTeam(channelId, { focus: { channelId, channelSeq } });
  return false;
}

function flashMessage(node: HTMLElement) {
  node.scrollIntoView?.({ block: 'center', behavior: motionReduced() ? 'auto' : 'smooth' }); // S158 (#127)
  node.classList.remove('msg-focus');
  void node.offsetWidth; // restart the fade animation when the same message is clicked twice
  node.classList.add('msg-focus');
  window.setTimeout(() => node.classList.remove('msg-focus'), MESSAGE_FLASH_MS);
}
