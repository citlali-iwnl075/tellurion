// Renderer side of the local service: typed bridge, one event stream, channel history and drafts.
// Designed against the three Housemates bugs: drafts lost on switching, history vanishing when
// scrolling up, and messages from the phone missing on the desktop.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BriefChange, DailyBrief } from '../../../../../protocol/brief';
import type { AddTeamMemory, Channel, Collaboration, CronDeleted, CronJob, DeletedTeam, CronJobs, CronRun, CreateCronJob, DeletedTeamMemory, DirectActivity, Draft, Event, GoalPatch, GoalView, Health, ImportProgress, ImportSelection, Message, MessagePage, ChannelList, ChainActive, ChainActiveList, ChainStopped, CreatePartner, DeletedPartner, ForgottenPartner, Partner as WirePartner, PartnerList, SetPartnerAccess, PartnerAccessReceipt, PatchCronJob, PatchPartner, PatchTeam, PatchTeamMemory, RunStepsPage, SearchPage, SetNeedsReview, TeamMemory, TeamMemories, TeamNickname, TeamOverride, TeamResult, TeamStopped, UsagePage } from '../../../../../protocol/index';
import type { ResponderCurrent, TeamResponder } from '../../../shared/responder';

/** Batch 3 (not in protocol/ yet): POST /v1/teams. name null = the service names it from the first message. */
export interface CreateTeamRequest {
  requestId: string;
  name: string | null;
  memberIds: string[];
  firstMessage: { text: string; recipientIds?: string[] } | null;
  /** S84: optional per-member nicknames (only partners in memberIds, no duplicates, trimmed 1-40 chars). */
  nicknames?: TeamNickname[] | null;
  /** S148: the team's own working folder (null/omitted = main creates one under the root workspace). */
  workspaceDir?: string | null;
  workspaceExtraDirs?: string[];
  /** S148: 'ask' = ask before partners change files (default); 'auto-edit' = edit directly (commands still ask). */
  filePolicy?: 'ask' | 'auto-edit';
}
export interface CreatedTeam {
  team: Channel;
  directs: Channel[];
  message: Message | null;
  /** S148: set when the team was created but its working folder could not be attached. */
  workspaceWarning?: string;
}

export type Result<T> = { ok: true; data: T } | { ok: false; code: string; status?: number };
export type ServiceStatus = { state: 'starting' } | { state: 'ready' } | { state: 'offline'; reason: string }
  | { state: 'reconnecting'; attempt: number } | { state: 'reconnect_failed'; reason: string };

export interface ServiceBridge {
  reconnect?(): Promise<boolean>;
  status(): Promise<ServiceStatus>;
  onStatus(cb: (s: ServiceStatus) => void): () => void;
  health(): Promise<Result<Health>>;
  partners(): Promise<Result<PartnerList>>;
  acpAgents?(): Promise<Result<import('../../../../../protocol/acpAgents.mjs').AcpAgent[]>>;
  setPartnerAccess?(change: SetPartnerAccess): Promise<Result<PartnerAccessReceipt>>;
  channels(): Promise<Result<ChannelList>>;
  sentMessage?(channelId: string, requestId: string): Promise<Result<Event | null>>;
  messages(channelId: string, before: number | null, limit: number): Promise<Result<MessagePage>>;
  /**
   * Cross-channel message search (protocol: GET /v1/search). q is trimmed and must be 1..100 chars;
   * limit defaults to 30 (max 50); before is the previous page's nextBefore cursor (null = first page).
   */
  search(q: string, before?: string | null, limit?: number): Promise<Result<SearchPage>>;
  /**
   * recipientIds: who in a team channel should get it (everyone = all member IDs, listed explicitly).
   * Leave it out for direct channels, which always go to their partner.
   * replyToId: id of a message in the same channel to quote; leave it out for a plain message.
   * replyExcerpt: the words picked out of that message (last argument); leave it out to quote all of it.
   * attachmentTokens: tokens from the attachment bridge (main takes them when the send is accepted).
   */
  send(
    channelId: string,
    requestId: string,
    text: string,
    draftRevision: number | null,
    recipientIds?: string[] | null,
    replyToId?: string | null,
    attachmentTokens?: string[] | null,
    replyExcerpt?: string | null,
  ): Promise<Result<Event>>;
  draft(channelId: string): Promise<Result<Draft>>;
  saveDraft(channelId: string, requestId: string, text: string, expectedRevision: number): Promise<Result<Event>>;
  override(teamId: string, partnerId: string): Promise<Result<TeamOverride>>;
  setOverride(teamId: string, partnerId: string, requestId: string, model: string | null, effort: string | null, expectedRevision: number): Promise<Result<Event>>;
  subscribe(after: number): Promise<Result<boolean>>;
  onEvent(cb: (e: Event) => void): () => void;
  onStreamClosed(cb: (code: number) => void): () => void;
  /** What the partner of a direct channel is doing (protocol: GET /v1/channels/{id}/activity). */
  activity?(channelId: string): Promise<Result<DirectActivity>>;
  /** S88: one snapshot per member of a team channel (idle members come back with seq 0). */
  activities?(channelId: string): Promise<Result<DirectActivity[]>>;
  /** S88: thinking seconds and step codes of finished partner replies (1..100 distinct reply ids per call). */
  runSteps?(channelId: string, replyIds: string[]): Promise<Result<RunStepsPage>>;
  /** Housemates import (desktop: the file is picked in a system dialog; the path never reaches us). */
  importPick?(): Promise<Result<{ token: string; name: string }>>;
  importStart?(token: string, requestId: string, preview: boolean, selection?: ImportSelection): Promise<Result<ImportProgress>>;
  importProgress?(requestId: string): Promise<Result<ImportProgress>>;
  /** New team, optionally with its first message (same requestId on retry creates it once). */
  createTeam?(req: CreateTeamRequest): Promise<Result<CreatedTeam>>;
  /** PATCH /v1/teams/{teamId}: omitted fields stay as they are; old direct threads are kept. */
  patchTeam?(teamId: string, req: PatchTeam): Promise<Result<TeamResult>>;
  /** S325: delete a team for good; files and partners stay. */
  deleteTeam?(teamId: string, requestId: string, expectedRevision: number): Promise<Result<DeletedTeam>>;
  /** S325: archived teams' team channel rows. */
  archivedTeams?(): Promise<Result<ChannelList>>;
  /** S148: change a team's own working folder (null = back to the default) and its file policy. */
  setMemberPermission?(team: string, request: string, partner: string,
    mode: import('../../../shared/memberPermission').PermissionChoice, duration: import('../../../shared/memberPermission').Duration,
    revision: number): Promise<Result<TeamResult>>;
  setTeamWorkspace?(teamId: string, requestId: string, dir: string | null | { dir: string | null; extraDirs: string[] }, mode: 'ask' | 'auto-edit'): Promise<Result<TeamResult>>;
  /** S159: per-team responder model ('auto' | 'off' | provider id) for progress questions and summaries. */
  setTeamResponder?(teamId: string, requestId: string, responder: TeamResponder): Promise<Result<TeamResult>>;
  /** S159: which provider the responder model would pick right now (pure: no model call, no network). */
  responderStatus?(responder?: TeamResponder): Promise<Result<ResponderCurrent>>;
  /**
   * S84 (S83 PUT /v1/teams/{teamId}/members/{partnerId}/nickname): a partner's name inside one team.
   * null or blank clears it. Same requestId + same target and nickname replays the old event;
   * reusing a requestId for something else is 409 REQUEST_ID_REUSED, a partner not on the team is 404,
   * and a nickname that is not 1-40 characters or has control characters is 400 INVALID.
   */
  setTeamNickname?(teamId: string, partnerId: string, requestId: string, nickname: string | null): Promise<Result<Event>>;
  /** Questions, approvals, board, submissions and imported cards of a team channel. */
  collaboration?(channelId: string, afterTask: string | null, beforeSummary?: string | null): Promise<Result<Collaboration>>;
  /**
   * reply null = "no need to answer". S245: `choice` is only for a 'task_change' proposal
   * ('approve' | 'reject'); the service rejects any other value (400 INVALID).
   */
  answer?(questionId: string, requestId: string, reply: string | null, choice?: 'approve' | 'reject'): Promise<Result<Event>>;
  allowRunCommands?(id: string, requestId: string, version: string): Promise<Result<Event>>;
  commandState?(): Promise<Result<import('../../../shared/commandAccess').CommandState>>;
  revokeCommands?(runId: string): Promise<Result<boolean>>;
  commandRecords?(channelId: string): Promise<Result<import('../../../../../protocol/index').CommandRecord[]>>;
  onCommandChanged?(cb: () => void): () => void;
  decide?(approvalId: string, requestId: string, allowed: boolean, resourceVersion: string): Promise<Result<Event>>;
  /** S129/S130: accept ('accept', reply null) or return ('return' with a non-empty reason) a submission; 409 ALREADY_REVIEWED once reviewed. */
  reviewSubmission?(submissionId: string, requestId: string, decision: 'accept' | 'return', reply: string | null): Promise<Result<Event>>;
  /**
   * S82: editable team board. Each action carries requestId (same id on retry) and the card's current
   * updatedAt; conflicted writes come back as REVISION_CONFLICT (409), missing cards as NOT_FOUND,
   * and bad input (empty title, dependency cycle, cross-channel dep, too many deps) as INVALID (400).
   */
  createTask?(channelId: string, requestId: string, title: string, description: string | null, blockedBy: string[] | null, ownerId: string | null): Promise<Result<Event>>;
  setTaskStatus?(taskId: string, requestId: string, status: 'pending' | 'in_progress' | 'completed', expectedUpdatedAt: number): Promise<Result<Event>>;
  setTaskBlockedBy?(taskId: string, requestId: string, blockedBy: string[], expectedUpdatedAt: number): Promise<Result<Event>>;
  assignTask?(taskId: string, requestId: string, partnerId: string | null, expectedUpdatedAt: number): Promise<Result<Event>>;
  /** S410: start a goal task again that a restart had paused. */
  resumeTask?(taskId: string, requestId: string, expectedUpdatedAt: number): Promise<Result<Event>>;
  deleteTask?(taskId: string, requestId: string, expectedUpdatedAt: number): Promise<Result<Event>>;
  reorderTask?(taskId: string, requestId: string, beforeId: string | null, expectedUpdatedAt: number): Promise<Result<Event>>;
  interrupt?(runId: string): Promise<Result<DirectActivity>>;
  /**
   * Move a queued message to the front of its partner's queue (protocol: POST /v1/runs/{id}/prioritize).
   * Refused with NOT_FOUND (already gone) or REVISION_CONFLICT / 409 (already started or finished).
   */
  prioritizeRun?(runId: string): Promise<Result<DirectActivity>>;
  usage?(): Promise<Result<UsagePage>>;
  /** Custom API partners (protocol「自订 API 伙伴」). Keys go to main separately, never here. */
  createPartner?(req: CreatePartner): Promise<Result<WirePartner>>;
  patchPartner?(partnerId: string, req: PatchPartner): Promise<Result<WirePartner>>;
  deletePartner?(partnerId: string, requestId: string, expectedRevision: number): Promise<Result<DeletedPartner>>;
  /** 清空记忆 (POST /v1/teams/{teamId}/members/{partnerId}/forget): 409 while the partner is working. */
  forgetPartner?(teamId: string, partnerId: string, requestId: string): Promise<Result<ForgottenPartner>>;
  /**
   * S93: ask one member of a team channel to write a summary of the current round.
   * 409 SUMMARY_BUSY (one is already being written), 409 NOTHING_TO_SUMMARIZE (no new discussion since the
   * last summary), 400 INVALID (partner not on the team / direct channel / redo with no earlier summary),
   * 404 NOT_FOUND. On success the service writes a `summary_request` message and starts a `summary` run.
   * S159: partnerId 'responder' = let the team's responder model write the summary (no run; the main
   * process posts /summaries/responder and responder-complete itself).
   */
  requestSummary?(channelId: string, requestId: string, partnerId: string, redo?: boolean): Promise<Result<Event>>;
  /**
   * S93: mark a round's latest summary and all earlier unread versions of it read (404 for an unknown
   * roundId). Direct bridge: `markSummaryRead(channelId, roundId, requestId)` — exactly 3 arguments.
   */
  markSummaryRead?(channelId: string, roundId: string, requestId: string): Promise<Result<Event>>;
  /**
   * S104/S108: scheduled messages (protocol「定时任务」). Optional so older fakes and builds keep working.
   * Errors: INVALID (bad expression/name/text/target), NOT_FOUND, REVISION_CONFLICT (stale expectedUpdatedAt),
   * REQUEST_ID_REUSED.
   */
  briefs?(): Promise<Result<DailyBrief[]>>;
  saveBrief?(input: BriefChange): Promise<Result<DailyBrief[]>>;
  cronJobs?(): Promise<Result<CronJobs>>;
  createCronJob?(req: CreateCronJob): Promise<Result<CronJob>>;
  updateCronJob?(id: string, patch: PatchCronJob): Promise<Result<CronJob>>;
  deleteCronJob?(id: string, requestId: string): Promise<Result<CronDeleted>>;
  runCronJob?(id: string, requestId: string): Promise<Result<CronRun>>;
  /**
   * S112: team memory book (protocol「团队记忆本」), one book per team, team channels only.
   * Errors: INVALID (text not 1-200 chars / bad locator), NOT_FOUND (unknown team or memory),
   * REVISION_CONFLICT (stale expectedRevision), REQUEST_ID_REUSED, TOO_LARGE (team is at 50 entries).
   */
  teamMemories?(teamId: string): Promise<Result<TeamMemories>>;
  addTeamMemory?(teamId: string, req: AddTeamMemory): Promise<Result<TeamMemory>>;
  patchTeamMemory?(teamId: string, id: string, req: PatchTeamMemory): Promise<Result<TeamMemory>>;
  deleteTeamMemory?(teamId: string, id: string, requestId: string, expectedRevision: number): Promise<Result<DeletedTeamMemory>>;
  stopTeam?(teamId: string): Promise<Result<TeamStopped>>;
  /**
   * S230 (D4b, contract agreed with 一号 S228 while the route is still being built):
   * dispatch chains running in a team channel — GET /v1/channels/{c}/chains/active
   * → {chains:[{chainId, rounds, maxRounds, startedAt}]}. Optional: a missing route (404) or
   * any failure just hides the chain bar, no error is reported.
   */
  channelChains?(channelId: string): Promise<Result<ChainActiveList>>;
  /** S230 (D4b): stop one running chain — POST /v1/channels/{c}/chains/{chainId}/stop (S223) → ChainStopped. */
  stopChain?(channelId: string, chainId: string): Promise<Result<ChainStopped>>;
  /**
   * S237 (G3a): the goal board of a team channel — GET /v1/channels/{c}/goal → GoalView.
   * Optional: a missing route (404) or any failure just hides the goal panel, no error is reported.
   */
  channelGoal?(channelId: string): Promise<Result<GoalView>>;
  /** S237 (G3a): pause / resume auto-dispatch — POST /v1/channels/{c}/goal { goalTitle?, autopilot? } → GoalView. */
  patchChannelGoal?(channelId: string, patch: GoalPatch): Promise<Result<GoalView>>;
  /** S237 (G3a): per-task "needs review" switch — POST /v1/tasks/{id}/needs-review (SetNeedsReview) → Event. */
  setTaskNeedsReview?(taskId: string, body: SetNeedsReview): Promise<Result<Event>>;
}

let override: ServiceBridge | undefined;
/** Tests inject a fake bridge. */
export function setServiceBridge(b: ServiceBridge | undefined) {
  sync?.dispose();
  override = b;
  sync = null;
}
export function serviceBridge(): ServiceBridge | undefined {
  return override ?? (window as unknown as { tellurion?: { service?: ServiceBridge } }).tellurion?.service;
}

export const PAGE_SIZE = 50;
/** authorId the service uses for the person using the app (protocol: profile 'owner'). */
export const OWNER_ID = 'owner';
/** True when a message or quote was written by the local owner (shown as the profile name / 「我」). */
export function isOwnAuthor(authorId: string | null | undefined): boolean {
  return authorId === OWNER_ID;
}
// S257: the main process now only sends fixed codes (NETWORK/TIMEOUT/HTTP_503); the old raw
// strings stay in the set so existing bridge fakes/tests keep the same retry behaviour.
const RETRYABLE = new Set(['OFFLINE', 'BUSY', 'HTTP 503', 'TimeoutError', 'fetch failed', 'NETWORK', 'TIMEOUT', 'HTTP_503']);

/** Same requestId on every retry, so the service applies the write once. */
export async function withRetry<T>(run: () => Promise<Result<T>>, attempts = 3, retryWindowMs = Infinity): Promise<Result<T>> {
  let last: Result<T> = { ok: false, code: 'OFFLINE' };
  const deadline = Date.now() + retryWindowMs;
  for (let i = 0; i < attempts; i++) {
    if (i && Date.now() >= deadline) break;
    last = await run();
    if (last.ok || !(RETRYABLE.has(last.code) || last.status === 503)) return last;
    const delay = 300 * 2 ** i;
    if (i + 1 >= attempts || Date.now() + delay >= deadline) break;
    await new Promise((r) => setTimeout(r, delay));
  }
  return last;
}

// ── One event stream for the whole window ──

type Listener = (e: Event | 'reset') => void;

class Sync {
  cursor = 0;
  private listeners = new Set<Listener>();
  private started: Promise<boolean> | null = null;
  private offs: Array<() => void> = [];

  private generation = 0;
  private offStatus?: () => void;
  private suspended = false;
  constructor(private bridge: ServiceBridge) {
    this.offStatus = bridge.onStatus?.(s => {
      if (s.state !== 'ready') {
        this.suspended = true;
        this.detach();
      } else {
        this.suspended = false;
        this.detach();
        void this.start().then(ok => { if (ok) this.listeners.forEach(fn => fn('reset')); });
      }
    });
  }
  private detach() {
    ++this.generation;
    this.offs.forEach(off => off());
    this.offs = [];
    this.started = null;
  }
  dispose() { this.offStatus?.(); this.detach(); }

  /** Read health.seq first; snapshots taken after this point plus events after it never miss anything. */
  start(): Promise<boolean> {
    if (this.suspended) return Promise.resolve(false);
    const generation = this.generation;
    this.started ??= (async () => {
      const h = await this.bridge.health();
      if (generation !== this.generation) return false;
      if (!h.ok) {
        this.started = null;
        return false;
      }
      this.cursor = h.data.seq;
      this.offs.push(this.bridge.onEvent((e) => { if (generation === this.generation) this.apply(e); }));
      this.offs.push(
        this.bridge.onStreamClosed((code) => {
          if (generation !== this.generation) return;
          // 4409: cursor no longer valid → everyone re-reads snapshots.
          if (code === 4409) {
            this.detach();
            this.listeners.forEach((fn) => fn('reset'));
          } else if (code !== 4401) {
            setTimeout(() => { if (generation === this.generation) void this.bridge.subscribe(this.cursor); }, 1000);
          }
        }),
      );
      const sub = await this.bridge.subscribe(this.cursor);
      if (generation !== this.generation) return false;
      if (!sub.ok) this.detach();
      return sub.ok;
    })();
    return this.started;
  }

  private apply(e: Event) {
    if (e.seq <= this.cursor) return; // replayed after a reconnect
    this.cursor = e.seq;
    this.listeners.forEach((fn) => fn(e));
  }

  listen(fn: Listener) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

let sync: Sync | null = null;
function getSync(bridge: ServiceBridge): Sync {
  sync ??= new Sync(bridge);
  return sync;
}

/** Listen to every service event in this window (starts the shared stream if needed). */
export function onServiceEvent(fn: (e: Event | 'reset') => void, afterSubscribe?: () => void): () => void {
  const bridge = serviceBridge();
  if (!bridge) return () => {};
  const s = getSync(bridge);
  const off = s.listen(fn);
  let live = true;
  // Take a first snapshot after the event cursor is established. A write during
  // the initial health check might otherwise be absent from both snapshots and events.
  void s.start().then(() => { if (live) afterSubscribe?.(); });
  return () => { live = false; off(); };
}

export function useServiceStatus(): ServiceStatus | null {
  const bridge = serviceBridge();
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let fresh = true;
    const off = bridge.onStatus?.(s => { fresh = false; setStatus(s); });
    void bridge.status?.().then(s => { if (fresh) setStatus(s); }).catch(() => undefined);
    return () => { fresh = false; off?.(); };
  }, [bridge]);
  return status;
}

// ── Channel history ──

function mergeMessages(current: Message[], incoming: Message[]): Message[] {
  const byId = new Map(current.map((m) => [m.id, m]));
  for (const m of incoming) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.channelSeq - b.channelSeq);
}

export interface ChannelHistory {
  messages: Message[];
  /** More history above (scrolling up loads it). */
  hasOlder: boolean;
  loading: boolean;
  error: string | null;
  retry?(): void;
  loadOlder(): Promise<void>;
  /** Pass the same requestId when retrying the same message, so it is written once. */
  send(
    text: string,
    draftRevision: number | null,
    requestId?: string,
    recipientIds?: string[] | null,
    replyToId?: string | null,
    attachmentTokens?: string[] | null,
    replyExcerpt?: string | null,
  ): Promise<Result<Event>>;
}

const EMPTY_MESSAGES: Message[] = [];
const NOOP_LOAD_OLDER = async (): Promise<void> => {};

export function useChannelHistory(channelId: string | null): ChannelHistory {
  const bridge = serviceBridge();
  const [messages, setMessages] = useState<Message[]>([]);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  // Which channel the states above belong to: after a switch, they still hold the old channel's
  // page until the effect below resets them.
  const [dataChannel, setDataChannel] = useState<string | null>(null);
  const current = useRef(channelId);
  current.current = channelId;

  useEffect(() => {
    setDataChannel(channelId);
    setMessages([]);
    setNextBefore(null);
    setError(null);
    setLoading(false);
    if (!bridge || !channelId) return;
    const s = getSync(bridge);
    let alive = true;
    const off = s.listen((e) => {
      // A reimport can correct an old author without inserting a message.
      if (e === 'reset' || (e.kind === 'historyImported' && e.channelId === channelId)) return setEpoch((n) => n + 1);
      if (e.kind === 'messageCreated' && e.message && e.channelId === channelId) {
        setMessages((cur) => mergeMessages(cur, [e.message!]));
      }
    });
    setLoading(true);
    void (async () => {
      await s.start();
      const page = await bridge.messages(channelId, null, PAGE_SIZE)
        .catch(() => ({ ok: false as const, code: 'OFFLINE' }));
      if (!alive) return;
      setLoading(false);
      if (!page.ok) return setError(page.code);
      setMessages((cur) => mergeMessages(cur, page.data.items));
      setNextBefore(page.data.nextBefore);
    })();
    return () => {
      alive = false;
      off();
    };
  }, [bridge, channelId, epoch]);

  const loadOlder = useCallback(async () => {
    if (!bridge || !channelId || nextBefore === null || loading) return;
    setLoading(true);
    const page = await bridge.messages(channelId, nextBefore, PAGE_SIZE)
      .catch(() => ({ ok: false as const, code: 'OFFLINE' }));
    setLoading(false);
    if (current.current !== channelId) return; // switched away meanwhile
    if (!page.ok) return setError(page.code);
    setError(null);
    setMessages((cur) => mergeMessages(cur, page.data.items));
    setNextBefore(page.data.nextBefore);
  }, [bridge, channelId, nextBefore, loading]);

  const send = useCallback(
    async (
      text: string,
      draftRevision: number | null,
      requestId: string = crypto.randomUUID(),
      recipientIds?: string[] | null,
      replyToId?: string | null,
      attachmentTokens?: string[] | null,
      replyExcerpt?: string | null,
    ): Promise<Result<Event>> => {
      if (!bridge || !channelId) return { ok: false, code: 'OFFLINE' };
      // A timeout can follow a committed write. Only a person can initiate another POST.
      const res = await bridge.send(channelId, requestId, text, draftRevision, recipientIds, replyToId, attachmentTokens, ...(replyExcerpt ? [replyExcerpt] : []))
        .catch(() => ({ ok: false as const, code: 'NETWORK' }));
      if (res.ok && res.data.message && current.current === channelId) {
        setMessages((cur) => mergeMessages(cur, [res.data.message!]));
      }
      return res;
    },
    [bridge, channelId],
  );

  if (dataChannel !== channelId) {
    // Switched to another channel (or the very first render): never hand out the previous
    // channel's messages / cursor under the new channel's name.
    return { messages: EMPTY_MESSAGES, hasOlder: false, loading: channelId !== null, error: null, loadOlder: NOOP_LOAD_OLDER, send };
  }
  return { messages, hasOlder: nextBefore !== null, loading, error, loadOlder, send, retry: () => setEpoch(n => n + 1) };
}

// ── S409: reset 之后重读快照的共用逻辑 ──

// S409b: 读不到不等于闲着。失败后的重试间隔依次是 1、2、5、10 秒，之后每 10 秒一次，直到读到或 stop()。
const RESET_READ_RETRY_MS = [1000, 2000, 5000, 10000] as const;

/**
 * S409: stream 断线重置（reset）之后重读一份快照（首次读取也走这里，S409b）。
 * - 每 reset 一次代次 +1：连续两次 reset 时，只有最后一次读回来的结果算数；
 * - 读取失败（回应失败或抛错）就按 1、2、5、10、10… 秒继续重试，不设上限；stop()（换频道或卸载）之后就停、结果也不再用；
 * - hadEvent 告诉 apply 这轮 reset 之后有没有收到过新事件：收到过就照 seq 比较，没收到才直接采用。
 */
function resetReads<T>(
  read: () => Promise<{ ok: true; data: T } | { ok: false }>,
  apply: (data: T, hadEvent: boolean) => void,
): { reset(): void; event(): void; stop(): void } {
  let alive = true;
  let gen = 0;
  let sawEvent = false;
  let tries = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const run = () => {
    const mine = gen;
    const failed = () => {
      if (!alive || mine !== gen) return;
      const wait = RESET_READ_RETRY_MS[Math.min(tries, RESET_READ_RETRY_MS.length - 1)];
      tries++;
      clear();
      timer = setTimeout(() => {
        timer = null;
        if (alive && mine === gen) run();
      }, wait);
    };
    let p: Promise<{ ok: true; data: T } | { ok: false }>;
    try {
      p = read();
    } catch {
      failed();
      return;
    }
    void p.then(
      (r) => {
        if (!alive || mine !== gen) return;
        if (!r.ok) {
          failed();
          return;
        }
        apply(r.data, sawEvent);
      },
      () => failed(),
    );
  };
  return {
    reset() {
      if (!alive) return;
      gen++;
      sawEvent = false;
      tries = 0;
      clear();
      run();
    },
    event() {
      sawEvent = true;
    },
    stop() {
      alive = false;
      clear();
    },
  };
}

// ── Partner activity in a direct channel (parallel view) ──

/** Live snapshot: subscribe first, then read; only a higher seq replaces what we have. */
export function useActivity(channelId: string | null): DirectActivity | null {
  const bridge = serviceBridge();
  const [activity, setActivity] = useState<DirectActivity | null>(null);
  useEffect(() => {
    setActivity(null);
    if (!bridge?.activity || !channelId) return;
    let alive = true;
    const take = (a: DirectActivity) => setActivity((cur) => (cur && cur.seq >= a.seq ? cur : a));
    // S409: reset 之后重读快照；读的途中已收到本频道的新事件就照 seq 比，还没收到才直接采用。
    const reads = resetReads<DirectActivity>(
      () => bridge.activity!(channelId),
      (data, hadEvent) => {
        if (hadEvent) take(data);
        else setActivity(data);
      },
    );
    const s = getSync(bridge);
    const off = s.listen((e) => {
      if (e === 'reset') {
        reads.reset();
        return;
      }
      if (e.kind === 'activityChanged' && e.channelId === channelId && e.activity) {
        reads.event();
        take(e.activity);
      }
    });
    void (async () => {
      await s.start().catch(() => false);
      // S409b: 首次读取也走重试（读不到不等于闲着）；失败期间收到新事件照样 take。
      if (alive) reads.reset();
    })();
    return () => {
      alive = false;
      reads.stop();
      off();
    };
  }, [bridge, channelId]);
  return activity;
}

// ── Partner activity in a team channel (S88: chat room live status) ──

/**
 * S88: one snapshot per member of a team channel, kept up to date from `activityChanged` events.
 * Members that never ran come back as idle with seq 0; only a higher seq replaces what we have.
 * A bridge without `activities` or an old service (404) simply leaves the list empty — no errors.
 */
export function useTeamActivities(channelId: string | null): DirectActivity[] {
  const bridge = serviceBridge();
  const [byPartner, setByPartner] = useState<Record<string, DirectActivity>>({});
  useEffect(() => {
    setByPartner({});
    if (!bridge?.activities || !channelId) return;
    let alive = true;
    const take = (a: DirectActivity) =>
      setByPartner((cur) => {
        const prev = cur[a.partnerId];
        if (prev && prev.seq >= a.seq) return cur;
        return { ...cur, [a.partnerId]: a };
      });
    // S409: reset 之后重读整份快照；读的途中已收到新事件就照 seq 比，还没收到才直接采用（整份换新）。
    const reads = resetReads<DirectActivity[]>(
      () => bridge.activities!(channelId),
      (list, hadEvent) => {
        if (hadEvent) {
          for (const a of list) take(a);
          return;
        }
        const next: Record<string, DirectActivity> = {};
        for (const a of list) next[a.partnerId] = a;
        setByPartner(next);
      },
    );
    const s = getSync(bridge);
    const off = s.listen((e) => {
      if (e === 'reset') {
        // S409b: 不先清成空——重读失败也保留旧数据，新的整份快照到了才换掉。
        reads.reset();
        return;
      }
      if (e.kind === 'activityChanged' && e.channelId === channelId && e.activity) {
        reads.event();
        take(e.activity);
      }
    });
    void (async () => {
      await s.start().catch(() => false);
      // S409b: 首次读取也走重试；读到之前列表保持原样（不显示成整队空闲）。
      if (alive) reads.reset();
    })();
    return () => {
      alive = false;
      reads.stop();
      off();
    };
  }, [bridge, channelId]);
  return Object.values(byPartner);
}

// ── Dispatch chains running in a team channel (S230: D4b chain status bar) ──

/** S230: the chain bar shows at most this many rows. Use protocol ChainActive / ChainActiveList. */
export const MAX_ACTIVE_CHAINS = 3;

/** Keep only well-formed rows, at most MAX_ACTIVE_CHAINS; anything else counts as "no bar". */
function readActiveChains(data: unknown): ChainActive[] {
  const list = (data as { chains?: unknown } | null)?.chains;
  if (!Array.isArray(list)) return [];
  const out: ChainActive[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    if (typeof c.chainId !== 'string' || c.chainId === '') continue;
    if (typeof c.rounds !== 'number' || !Number.isFinite(c.rounds)) continue;
    if (typeof c.maxRounds !== 'number' || !Number.isFinite(c.maxRounds)) continue;
    out.push({
      chainId: c.chainId,
      rounds: Math.max(0, Math.floor(c.rounds)),
      maxRounds: Math.max(0, Math.floor(c.maxRounds)),
      startedAt: typeof c.startedAt === 'number' && Number.isFinite(c.startedAt) ? c.startedAt : 0,
    });
    if (out.length >= MAX_ACTIVE_CHAINS) break;
  }
  return out;
}

export interface ActiveChainsState {
  chains: ChainActive[];
  /** S230: ask the service to stop one chain; true = the chain was stopped and removed from the bar. */
  stopChain(chainId: string): Promise<boolean>;
}

/**
 * S230 (D4b): chains currently running in a team channel, for the chain status bar.
 * Refetched only when the event stream reports something in this channel — a new message or a
 * run-state change — plus once on entering the channel; no polling timer. Overlapping refetches
 * collapse into one trailing read. A bridge without `channelChains`, a 404 (route not landed yet)
 * or any failure simply gives an empty list: the bar is hidden and nothing is reported.
 */
export function useActiveChains(channelId: string | null): ActiveChainsState {
  const bridge = serviceBridge();
  const [chains, setChains] = useState<ChainActive[]>([]);
  useEffect(() => {
    setChains([]);
    const b = bridge;
    if (!b || !b.channelChains || !channelId) return;
    // Call through the bridge object (not a detached method) so a class-based test double keeps `this`.
    const fetchChains = (id: string) => b.channelChains!(id);
    let alive = true;
    let busy = false;
    let again = false;
    const read = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const r = await fetchChains(channelId);
          if (!alive) return;
          setChains(r.ok ? readActiveChains(r.data) : []);
        } while (again && alive);
      } catch {
        if (alive) setChains([]);
      } finally {
        busy = false;
      }
    };
    const s = getSync(b);
    const off = s.listen((e) => {
      if (e === 'reset') return void read();
      if (e.channelId !== channelId) return;
      if (e.kind === 'messageCreated' || e.kind === 'activityChanged') void read();
    });
    void (async () => {
      await s.start();
      if (alive) await read();
    })();
    return () => {
      alive = false;
      off();
    };
  }, [bridge, channelId]);
  const stop = useCallback(
    async (chainId: string): Promise<boolean> => {
      const b = bridge;
      if (!b || !b.stopChain || !channelId) return false;
      const callStop = (ch: string, id: string) => b.stopChain!(ch, id);
      try {
        const r = await callStop(channelId, chainId);
        if (!r.ok) return false;
        setChains((cur) => cur.filter((c) => c.chainId !== chainId));
        return true;
      } catch {
        return false;
      }
    },
    [bridge, channelId],
  );
  return { chains, stopChain: stop };
}

export interface ChannelGoalState {
  /** Latest GoalView the service reported for this channel; null = not read yet / failed (the panel stays hidden). */
  view: GoalView | null;
  /** S237: pause / resume auto-dispatch; true = the service saved it and `view` was refreshed. */
  setAutopilot(next: boolean): Promise<boolean>;
  /** S253: save the goal title ("" clears it); true = the service saved it and `view` was refreshed. */
  setTitle(title: string): Promise<boolean>;
  /** S241: read the board again now (after the panel added a task or sent a note); resolves once that read settled. */
  refresh(): Promise<void>;
}

/**
 * S237 (G3a): the goal board of a team channel for the goal panel.
 * Refetched once on entering the channel, then only when the event stream reports something in this
 * channel — a new message, an activity change or a collaboration change — no polling timer.
 * Overlapping refetches collapse into one trailing read. A bridge without `channelGoal`, a 404
 * (route not landed yet) or any failure gives `view: null`: the panel is hidden and nothing is reported.
 */
export function useChannelGoal(channelId: string | null): ChannelGoalState {
  const bridge = serviceBridge();
  const [view, setView] = useState<GoalView | null>(null);
  // S241: lets callers trigger the same (collapsed) read after a write that happened outside the goal route.
  const readRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    setView(null);
    readRef.current = null;
    const b = bridge;
    if (!b || !b.channelGoal || !channelId) return;
    // Call through the bridge object (not a detached method) so a class-based test double keeps `this`.
    const fetchGoal = (id: string) => b.channelGoal!(id);
    let alive = true;
    let busy = false;
    let again = false;
    const read = async () => {
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        do {
          again = false;
          const r = await fetchGoal(channelId);
          if (!alive) return;
          setView(r.ok && r.data && Array.isArray(r.data.tasks) ? r.data : null);
        } while (again && alive);
      } catch {
        if (alive) setView(null);
      } finally {
        busy = false;
      }
    };
    const s = getSync(b);
    readRef.current = read;
    const off = s.listen((e) => {
      if (e === 'reset') return void read();
      if (e.kind === 'collaborationChanged') {
        if (e.channelId === channelId || e.channelId === null) void read();
        return;
      }
      if (e.channelId !== channelId) return;
      if (e.kind === 'messageCreated' || e.kind === 'activityChanged') void read();
    });
    void (async () => {
      await s.start();
      if (alive) await read();
    })();
    return () => {
      alive = false;
      if (readRef.current === read) readRef.current = null;
      off();
    };
  }, [bridge, channelId]);
  const patchGoal = useCallback(
    async (patch: GoalPatch): Promise<boolean> => {
      const b = bridge;
      if (!b || !b.patchChannelGoal || !channelId) return false;
      const callPatch = (ch: string, p: GoalPatch) => b.patchChannelGoal!(ch, p);
      try {
        const r = await callPatch(channelId, patch);
        if (!r.ok) return false;
        setView(r.data && Array.isArray(r.data.tasks) ? r.data : null);
        return true;
      } catch {
        return false;
      }
    },
    [bridge, channelId],
  );
  const setAutopilot = useCallback((next: boolean) => patchGoal({ autopilot: next }), [patchGoal]);
  const setTitle = useCallback((title: string) => patchGoal({ goalTitle: title.trim() }), [patchGoal]);
  const refresh = useCallback(async (): Promise<void> => {
    const read = readRef.current;
    if (read) await read();
  }, []);
  return { view, setAutopilot, setTitle, refresh };
}
