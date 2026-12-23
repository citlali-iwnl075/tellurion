// In-memory local service. Used by tests and by the browser preview (no Electron), so every screen
// runs the same code path as the desktop app talking to the Rust service.

import type { BriefChange, DailyBrief } from '../../../../../protocol/brief';
import type { AddTeamMemory, Attachment, BoardRow, ChainActive, ChainActiveList, ChainStopped, Channel, ChannelList, Collaboration, CreateCronJob, CreatePartner, CronDeleted, CronJob, CronJobs, CronRun, DeletedPartner, DeletedTeam, DeletedTeamMemory, DirectActivity, ForgottenPartner, Event, GoalPatch, GoalView, Health, ImportProgress, ImportSelection, ImportTeam, Message, MessageQuote, Partner, PartnerList, SetPartnerAccess, PartnerAccessReceipt, PatchCronJob, PatchPartner, PatchTeam, PatchTeamMemory, RunSteps, SearchHit, SearchPage, SetNeedsReview, SummaryRow, TeamMember, TeamMemory, TeamMemories, TeamResult, TeamStopped, UsagePage, UsageRow } from '../../../../../protocol/index';
import type { CreatedTeam, CreateTeamRequest, Result, ServiceBridge, ServiceStatus } from '@/lib/service';
import type { ResponderCurrent, TeamResponder } from '../../../shared/responder';
import { SAMPLE_STREAMS } from '@/mock/parallel';
import type { Device, DevicePage, Invitation, Pending, Platform, RevokedDevice } from '@/lib/devices';
import { attachmentKindOf, demoFileForToken, fileNameExt } from '@/lib/attachments';
import { MAX_RECIPIENTS, TOO_MANY_RECIPIENTS } from '../../../shared/recipientLimit';

const DEMO_MIMES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  md: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  html: 'text/html',
  htm: 'text/html',
};

/** Fake stored attachment for a demo send: the demo file name the token stands for. */
function fakeAttachmentForToken(token: string): Attachment {
  const file = demoFileForToken(token);
  const kind = attachmentKindOf(file.name);
  return {
    id: token,
    name: file.name,
    mime: DEMO_MIMES[fileNameExt(file.name)] ?? 'application/octet-stream',
    bytes: file.size,
    kind: kind === 'image' ? 'image' : 'file',
    ...(kind === 'text' ? { textChars: 120 } : {}),
  };
}

/** Mirror of the service's quote screening: first 200 characters, with an ellipsis when cut. */
export const QUOTE_SCREEN_CHARS = 200;
export function screenQuote(text: string): string {
  const chars = [...text];
  return chars.length > QUOTE_SCREEN_CHARS ? chars.slice(0, QUOTE_SCREEN_CHARS).join('') + '…' : text;
}

// ── S84: team member nicknames, same rules as the service's nicknames.rs ──
const INVALID_NICKNAME = Symbol('invalid nickname');
// eslint-disable-next-line no-control-regex -- on purpose: the service refuses control characters
const NICKNAME_CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
/** Trimmed nickname, or null when blank (clears it); INVALID_NICKNAME when it breaks the rules. */
function cleanNickname(raw: string): string | null | typeof INVALID_NICKNAME {
  if (NICKNAME_CONTROL.test(raw)) return INVALID_NICKNAME;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (Array.from(trimmed).length > 40) return INVALID_NICKNAME;
  return trimmed;
}
/** The members list the service returns for a team: every member in id order, nickname or null. */
function membersOf(memberIds: string[], nicknames: Map<string, string>): TeamMember[] {
  return [...memberIds].sort().map((partnerId) => ({ partnerId, nickname: nicknames.get(partnerId) ?? null }));
}

/** In-memory stand-in for the Rust service, following protocol/README.md. */
export class MemoryService implements ServiceBridge {
  seq = 0;
  store = new Map<string, Message[]>();
  drafts = new Map<string, { text: string; revision: number }>();
  channelSeq = new Map<string, number>();
  eventListeners = new Set<(e: Event) => void>();
  requests = new Map<string, Event>();
  subscribedAfter: number | null = null;

  private nextChannelSeq(ch: string) {
    const n = (this.channelSeq.get(ch) ?? 0) + 1;
    this.channelSeq.set(ch, n);
    return n;
  }

  private emit(e: Event) {
    this.eventListeners.forEach((fn) => fn(e));
  }

  /** A message written by someone else (the phone). */
  external(ch: string, text: string, deviceId = 'phone'): Event {
    return this.writeMessage(ch, `ext-${this.seq + 1}`, text, deviceId);
  }

  /** The quoted-message preview the service attaches to reads (same channel only, text screened). */
  private quoteFor(ch: string, replyToId: string): MessageQuote | null {
    const target = (this.store.get(ch) ?? []).find((m) => m.id === replyToId);
    if (!target) return null;
    return { id: target.id, channelSeq: target.channelSeq, authorId: target.authorId, authorName: target.authorName, text: screenQuote(target.text) };
  }

  writeMessage(
    ch: string,
    requestId: string,
    text: string,
    deviceId = 'desktop',
    author = { id: 'owner', name: 'You' },
    createdAt = Date.now(),
    replyToId: string | null = null,
    attachments: Attachment[] | null = null,
    kind: Message['kind'] = undefined,
    avatar = '',
    interrupted = false,
  ): Event {
    const channelSeq = this.nextChannelSeq(ch);
    const quote = replyToId ? this.quoteFor(ch, replyToId) : null;
    const message: Message = {
      id: `m-${ch}-${channelSeq}`,
      channelId: ch,
      channelSeq,
      authorId: author.id,
      authorName: author.name,
      avatar,
      deviceId,
      text,
      createdAt,
      requestId,
      ...(this.sentRecipients.get(requestId)?.length ? { recipientIds: this.sentRecipients.get(requestId)! } : {}),
      ...(kind ? { kind } : {}),
      ...(interrupted ? { interrupted: true } : {}),
      ...(quote ? { replyTo: quote } : {}),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
    };
    this.store.set(ch, [...(this.store.get(ch) ?? []), message]);
    const e: Event = {
      id: `e-${this.seq + 1}`,
      seq: ++this.seq,
      channelId: ch,
      channelSeq,
      kind: 'messageCreated',
      entityId: message.id,
      partnerId: null,
      version: 1,
      deviceId,
      createdAt: message.createdAt,
      requestId,
      message,
    };
    this.emit(e);
    return e;
  }

  /** Demo pages only: ?serviceDemo=reconnecting | reconnect_failed previews the dropped-service notice. */
  async status(): Promise<ServiceStatus> {
    const demo = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('serviceDemo');
    if (demo === 'reconnecting') return { state: 'reconnecting', attempt: 1 };
    if (demo === 'reconnect_failed') return { state: 'reconnect_failed', reason: 'retry_limit' };
    return { state: 'ready' };
  }
  async reconnect() {
    return false;
  }
  onStatus() {
    return () => {};
  }
  async health(): Promise<Result<Health>> {
    return { ok: true, data: { protocol: 1, schema: 1, workspaceId: 'memory', deviceId: 'desktop', seq: this.seq } };
  }
  partnerList: Partner[] = [];
  channelList: Channel[] = [];

  // ── Partner activity in direct channels (parallel view) ──
  directActivities = new Map<string, DirectActivity>();
  private idleActivity(ch: string): DirectActivity {
    const c = this.channelList.find((x) => x.id === ch);
    return { channelId: ch, partnerId: c?.partnerId ?? '', seq: 0, runId: null, messageId: null, phase: 'idle', queued: 0, queue: [], busySince: null, thinkingSeconds: 0, steps: [] };
  }
  async activity(ch: string): Promise<Result<DirectActivity>> {
    const c = this.channelList.find((x) => x.id === ch);
    if (!c || c.kind !== 'direct') return { ok: false, code: 'NOT_FOUND', status: 404 };
    return { ok: true, data: this.directActivities.get(ch) ?? this.idleActivity(ch) };
  }
  /** The runner reports progress (tests and the demo play the runner). */
  setActivity(ch: string, patch: Partial<DirectActivity>): Event {
    const seq = ++this.seq;
    const a: DirectActivity = { ...(this.directActivities.get(ch) ?? this.idleActivity(ch)), ...patch, seq };
    this.directActivities.set(ch, a);
    const e = { id: `e-${seq}`, seq, channelId: ch, channelSeq: null, kind: 'activityChanged', entityId: ch, partnerId: a.partnerId, version: seq, deviceId: 'desktop', createdAt: Date.now(), requestId: null, message: null, activity: a } as Event;
    this.emit(e);
    return e;
  }

  // ── Partner activity in team channels (S88: chat room live status + reply steps) ──
  teamActivities = new Map<string, DirectActivity>();
  private idleTeamActivity(ch: string, partnerId: string): DirectActivity {
    return { channelId: ch, partnerId, seq: 0, runId: null, messageId: null, phase: 'idle', queued: 0, queue: [], busySince: null, thinkingSeconds: 0, steps: [] };
  }
  /** One snapshot per team member, idle members included with seq 0 (like GET /v1/channels/{id}/activities). */
  async activities(ch: string): Promise<Result<DirectActivity[]>> {
    const c = this.channelList.find((x) => x.id === ch);
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    const ids = (c.members ?? []).map((m) => m.partnerId);
    return { ok: true, data: ids.map((pid) => this.teamActivities.get(`${ch}/${pid}`) ?? this.idleTeamActivity(ch, pid)) };
  }
  /** The runner reports one team partner's progress (tests and the demo play the runner). */
  setTeamActivity(ch: string, partnerId: string, patch: Partial<DirectActivity>): Event {
    const key = `${ch}/${partnerId}`;
    const seq = ++this.seq;
    const a: DirectActivity = { ...(this.teamActivities.get(key) ?? this.idleTeamActivity(ch, partnerId)), ...patch, channelId: ch, partnerId, seq };
    this.teamActivities.set(key, a);
    const e = { id: `e-${seq}`, seq, channelId: ch, channelSeq: null, kind: 'activityChanged', entityId: ch, partnerId, version: seq, deviceId: 'desktop', createdAt: Date.now(), requestId: null, message: null, activity: a } as Event;
    this.emit(e);
    return e;
  }
  // ── S119: stop the whole team (running replies interrupted, waiting messages voided) ──
  /** What the next stopTeam returns instead of stopping (failure tests); stopTeamCalls records calls. */
  stopTeamFails: Result<TeamStopped> | null = null;
  stopTeamCalls: string[] = [];
  async stopTeam(teamId: string): Promise<Result<TeamStopped>> {
    this.stopTeamCalls.push(teamId);
    if (this.stopTeamFails) return this.stopTeamFails;
    const c = this.channelList.find((x) => x.teamId === teamId && x.kind === 'team');
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    let interrupted = 0;
    let voided = 0;
    for (const m of c.members ?? []) {
      const a = this.teamActivities.get(`${c.id}/${m.partnerId}`);
      if (!a) continue;
      const waiting = a.queued > 0 ? a.queued : (a.queue?.length ?? 0);
      if (a.phase !== 'running' && a.phase !== 'queued' && waiting === 0) continue;
      if (a.phase === 'running') interrupted += 1;
      voided += a.phase === 'queued' ? Math.max(waiting, 1) : waiting;
      this.setTeamActivity(c.id, m.partnerId, { runId: null, messageId: null, phase: 'interrupted', queued: 0, queue: [], busySince: null, thinkingSeconds: 0, steps: [] });
    }
    return { ok: true, data: { interrupted, voided } };
  }
  // ── S230: dispatch chains running in a channel (GET /v1/channels/{c}/chains/active, D4b) ──
  /** Chains channelChains() reports (tests seed this); channelChainsFails / channelChainsCalls drive failures and count reads. */
  activeChains = new Map<string, ChainActive[]>();
  channelChainsFails: Result<ChainActiveList> | null = null;
  channelChainsCalls: string[] = [];
  async channelChains(ch: string): Promise<Result<ChainActiveList>> {
    this.channelChainsCalls.push(ch);
    if (this.channelChainsFails) return this.channelChainsFails;
    const c = this.channelList.find((x) => x.id === ch);
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    return { ok: true, data: { chains: [...(this.activeChains.get(ch) ?? [])] } };
  }
  /** What stopChain returns instead of stopping (failure tests); stopChainCalls records calls; success removes the chain. */
  stopChainFails: Result<ChainStopped> | null = null;
  stopChainCalls: { channelId: string; chainId: string }[] = [];
  async stopChain(channelId: string, chainId: string): Promise<Result<ChainStopped>> {
    this.stopChainCalls.push({ channelId, chainId });
    if (this.stopChainFails) return this.stopChainFails;
    const c = this.channelList.find((x) => x.id === channelId);
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    const list = this.activeChains.get(channelId) ?? [];
    if (!list.some((x) => x.chainId === chainId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    this.activeChains.set(channelId, list.filter((x) => x.chainId !== chainId));
    return { ok: true, data: { chainId, interrupted: 0, voided: 0 } };
  }
  // ── S237 (G3a): goal board of a team channel (GET / POST /v1/channels/{c}/goal) ──
  /** Goal views channelGoal() reports, per channel (tests seed this); channelGoalFails / channelGoalCalls drive failures and count reads. */
  goalViews = new Map<string, GoalView>();
  channelGoalFails: Result<GoalView> | null = null;
  channelGoalCalls: string[] = [];
  async channelGoal(ch: string): Promise<Result<GoalView>> {
    this.channelGoalCalls.push(ch);
    if (this.channelGoalFails) return this.channelGoalFails;
    const c = this.channelList.find((x) => x.id === ch);
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    const view = this.goalViews.get(ch);
    // No goal configured yet: the real route answers 404 and the panel stays hidden.
    if (!view) return { ok: false, code: 'NOT_FOUND', status: 404 };
    return { ok: true, data: { ...view, tasks: [...view.tasks] } };
  }
  /** What patchChannelGoal returns instead of patching (failure tests); calls are recorded; success updates goalViews. */
  patchChannelGoalFails: Result<GoalView> | null = null;
  patchChannelGoalCalls: { channelId: string; patch: GoalPatch }[] = [];
  async patchChannelGoal(channelId: string, patch: GoalPatch): Promise<Result<GoalView>> {
    this.patchChannelGoalCalls.push({ channelId, patch });
    if (this.patchChannelGoalFails) return this.patchChannelGoalFails;
    const c = this.channelList.find((x) => x.id === channelId);
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    const view = this.goalViews.get(channelId) ?? { goalTitle: null, autopilot: false, tasks: [] };
    const trimmed = typeof patch.goalTitle === 'string' ? patch.goalTitle.trim() : undefined;
    const next: GoalView = {
      ...view,
      goalTitle: trimmed === undefined ? view.goalTitle : trimmed === '' ? null : trimmed,
      autopilot: typeof patch.autopilot === 'boolean' ? patch.autopilot : view.autopilot,
    };
    this.goalViews.set(channelId, next);
    return { ok: true, data: { ...next, tasks: [...next.tasks] } };
  }
  /** Thinking seconds and step codes for finished partner replies; unknown ids are omitted (like the service). */
  async runSteps(ch: string, replyIds: string[]): Promise<Result<{ items: RunSteps[] }>> {
    const c = this.channelList.find((x) => x.id === ch);
    if (!c || c.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    const bad =
      !Array.isArray(replyIds) ||
      replyIds.length === 0 ||
      replyIds.length > 100 ||
      new Set(replyIds).size !== replyIds.length ||
      replyIds.some((id) => typeof id !== 'string' || id === '' || id.trim() !== id || id.length > 64);
    if (bad) return { ok: false, code: 'INVALID', status: 400 };
    const memberIds = new Set((c.members ?? []).map((m) => m.partnerId));
    const wanted = new Set(replyIds);
    const msgs = (this.store.get(ch) ?? []).filter((m) => wanted.has(m.id) && memberIds.has(m.authorId)).sort((a, b) => a.channelSeq - b.channelSeq);
    const items: RunSteps[] = msgs.map((m) => {
      const thinkingSeconds = 3 + (m.channelSeq % 6);
      return {
        runId: `run-${m.id}`,
        replyId: m.id,
        messageId: m.id,
        partnerId: m.authorId,
        phase: 'completed',
        thinkingSeconds,
        steps: ['provider.request', 'provider.reply'],
        startedAt: m.createdAt - thinkingSeconds * 1000,
        completedAt: m.createdAt,
      };
    });
    return { ok: true, data: { items } };
  }

  // ── Housemates import (simulated: one team per progress read) ──
  /** Teams in the pretend source database. */
  importSourceTeams: Array<{ name: string; messages: string[]; phone: number; memberIds?: string[] }> = [
    { name: '产品官网改版', messages: ['旧版的第一句', '旧版的第二句', '旧版的第三句'], phone: 1 },
    { name: '读书笔记', messages: ['读书进度怎样了'], phone: 0 },
  ];
  importPickResult: Result<{ token: string; name: string }> = { ok: true, data: { token: 'fake-token', name: 'housemates-backup.db' } };
  importFailOn: 'preview' | 'import' | null = null;
  private imports = new Map<string, { preview: boolean; teams: ImportTeam[]; indices: number[]; policy?: ImportSelection['memberPolicy'] }>();
  private imported = new Set<string>();
  async importPick() {
    return this.importPickResult;
  }
  private importTeam(i: number, preview: boolean, policy?: ImportSelection['memberPolicy']): ImportTeam {
    const t = this.importSourceTeams[i]!;
    const id = `hm-${i}`;
    const hasChanges = !this.imported.has(id);
    const added = hasChanges ? t.messages.length : 0;
    if (!preview && hasChanges) {
      this.imported.add(id);
      const memberIds = policy === 'manual' ? [] : this.partnerList
        .filter(p => t.memberIds?.includes(p.id) && !this.inactive.has(p.id)).map(p => p.id);
      this.channelList.push({ id, teamId: id, kind: 'team', name: t.name, channelSeq: 0, memberIds, members: membersOf(memberIds, new Map()) });
      for (const partnerId of memberIds) {
        this.members.add(id + '/' + partnerId);
        this.channelList.push({ id: id + '-' + partnerId, teamId: id, kind: 'direct', name: partnerId, channelSeq: 0, partnerId });
      }
      t.messages.forEach((text, k) => this.writeMessage(id, `${id}-${k}`, text, k < t.phone ? 'phone' : 'desktop'));
    }
    const delta = { changed: hasChanges, newTeam: hasChanges, tasks: 0, cards: 0, mailbox: 0 };
    return { teamId: id, channelId: id, name: t.name, messages: t.messages.length, added, delta, roomSends: t.messages.length, phoneSends: t.phone, mailbox: 0, tasks: 0, cards: 0 };
  }
  private importFails(run: { preview: boolean; teams: ImportTeam[] }) {
    return this.importFailOn === (run.preview ? 'preview' : 'import') && run.teams.length >= 1;
  }
  private importState(requestId: string): ImportProgress {
    const run = this.imports.get(requestId)!;
    const total = run.indices.length;
    const fail = this.importFails(run);
    return { requestId, preview: run.preview, state: fail ? 'failed' : run.teams.length >= total ? 'done' : 'running', totalTeams: total, teams: [...run.teams], error: fail ? 'SOURCE_LOCKED' : null };
  }
  async importStart(token: string, requestId: string, preview: boolean, selection?: ImportSelection): Promise<Result<ImportProgress>> {
    if (token !== 'fake-token') return { ok: false, code: 'INVALID' };
    const indices = this.importSourceTeams.map((_, i) => i).filter(i => !selection || selection.teamIds.includes(`hm-${i}`));
    if (!preview && (!selection || !indices.length || indices.length !== selection.teamIds.length || !this.imports.get(selection.previewId)?.preview)) {
      return { ok: false, code: 'INVALID' };
    }
    if (!this.imports.has(requestId)) this.imports.set(requestId, { preview, teams: [], indices, policy: selection?.memberPolicy });
    return { ok: true, data: this.importState(requestId) };
  }
  async importProgress(requestId: string): Promise<Result<ImportProgress>> {
    const run = this.imports.get(requestId);
    if (!run) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const next = run.indices[run.teams.length];
    if (next !== undefined && !this.importFails(run)) run.teams.push(this.importTeam(next, run.preview || this.importFailOn === 'import', run.policy));
    return { ok: true, data: this.importState(requestId) };
  }
  // ── New teams (batch 3 proposal: POST /v1/teams) ──
  private createdTeams = new Map<string, CreatedTeam>();
  createTeamFails = false;
  /** S148 tests: force a folder refusal from main when creating a team (e.g. 'SYSTEM_DIR'). */
  createTeamWorkspaceError: string | null = null;
  createTeamRequests: CreateTeamRequest[] = [];
  async createTeam(req: CreateTeamRequest): Promise<Result<CreatedTeam>> {
    this.createTeamRequests.push(req);
    const seen = this.createdTeams.get(req.requestId);
    if (seen) return { ok: true, data: seen };
    if (this.createTeamFails) return { ok: false, code: 'HTTP 500' };
    if (this.createTeamWorkspaceError) return { ok: false, code: this.createTeamWorkspaceError, status: 400 };
    const id = `t-${this.createdTeams.size + 1}-${req.requestId.slice(0, 6)}`;
    const firstLine = req.firstMessage?.text.split(/\r?\n/)[0]?.trim() ?? '';
    const name = req.name ?? ([...firstLine].slice(0, 20).join('') || '新团队');
    // S84: optional per-member nicknames, same checks as the service.
    const nicknames = new Map<string, string>();
    if (req.nicknames != null) {
      if (!Array.isArray(req.nicknames) || req.nicknames.length > 64) return { ok: false, code: 'INVALID', status: 400 };
      for (const n of req.nicknames) {
        if (!n || typeof n.partnerId !== 'string' || typeof n.nickname !== 'string') return { ok: false, code: 'INVALID', status: 400 };
        if (!req.memberIds.includes(n.partnerId) || nicknames.has(n.partnerId)) return { ok: false, code: 'INVALID', status: 400 };
        const clean = cleanNickname(n.nickname);
        if (clean === INVALID_NICKNAME || clean === null) return { ok: false, code: 'INVALID', status: 400 };
        nicknames.set(n.partnerId, clean);
      }
    }
    // S148: the team's own working folder and 「伙伴改文件」 policy (older callers send neither).
    if (req.filePolicy != null && req.filePolicy !== 'ask' && req.filePolicy !== 'auto-edit') return { ok: false, code: 'INVALID', status: 400 };
    if (req.workspaceDir != null && (typeof req.workspaceDir !== 'string' || req.workspaceDir.trim() === '')) return { ok: false, code: 'INVALID_DIR', status: 400 };
    const team: Channel = { id, teamId: id, kind: 'team', name, channelSeq: 0, memberIds: [...req.memberIds], members: membersOf(req.memberIds, nicknames), workspaceDir: req.workspaceDir ?? null, workspaceExtraDirs: req.workspaceExtraDirs, filePolicy: req.filePolicy ?? 'ask' };
    const directs: Channel[] = req.memberIds.map((p) => ({ id: `d-${id}-${p}`, teamId: id, kind: 'direct', name: p, channelSeq: 0, partnerId: p }));
    this.channelList.push(team, ...directs);
    for (const p of req.memberIds) this.members.add(`${id}/${p}`);
    const firstId = `${req.requestId}-first`;
    if (req.firstMessage?.recipientIds) this.sentRecipients.set(firstId, req.firstMessage.recipientIds);
    const message = req.firstMessage ? this.writeMessage(id, firstId, req.firstMessage.text).message! : null;
    const created = { team: { ...team }, directs, message };
    this.createdTeams.set(req.requestId, created);
    return { ok: true, data: created };
  }

  // ── Rename a team / change who's on it (PATCH /v1/teams/{id}) ──
  private patchedTeams = new Map<string, TeamResult>();
  patchTeamRequests: { teamId: string; req: PatchTeam }[] = [];
  patchTeamFails = false;
  async patchTeam(teamId: string, req: PatchTeam): Promise<Result<TeamResult>> {
    this.patchTeamRequests.push({ teamId, req });
    const seen = this.patchedTeams.get(req.requestId);
    if (seen) return { ok: true, data: seen };
    if (this.patchTeamFails) return { ok: false, code: 'HTTP 500' };
    const i = this.channelList.findIndex((c) => c.teamId === teamId && c.kind === 'team');
    if (i < 0) return { ok: false, code: 'HTTP 404', status: 404 };
    const team: Channel = { ...this.channelList[i]! };
    if (req.archived != null) {
      if (this.busyTeams.has(teamId)) return { ok: false, code: 'TEAM_BUSY', status: 409 };
      team.archived = req.archived;
    }
    team.revision = (team.revision ?? 1) + 1;
    if (req.name != null) team.name = req.name;
    if (req.memberIds != null) {
      team.memberIds = [...req.memberIds];
      // S84: channel.members follows memberIds; retained members keep their nickname, new ones start with null.
      const kept = new Map((team.members ?? []).map((m) => [m.partnerId, m.nickname ?? null]));
      team.members = membersOf(req.memberIds, new Map([...kept].filter(([, n]) => n) as [string, string][]));
      for (const p of req.memberIds) {
        // Old threads stay; a new member gets one.
        if (!this.channelList.some((c) => c.kind === 'direct' && c.teamId === team.teamId && c.partnerId === p))
          this.channelList.push({ id: `d-${team.teamId}-${p}`, teamId: team.teamId, kind: 'direct', name: p, channelSeq: 0, partnerId: p });
        this.members.add(`${team.teamId}/${p}`);
      }
    }
    this.channelList[i] = team;
    const directs = this.channelList.filter((c) => c.kind === 'direct' && c.teamId === team.teamId && team.memberIds?.includes(c.partnerId ?? ''));
    const result = { team: { ...team }, directs, message: null };
    this.patchedTeams.set(req.requestId, result);
    return { ok: true, data: result };
  }

  // ── S325: delete a team (DELETE /v1/teams/{id}) and list archived teams ──
  /** Tests: teams that report a running task (TEAM_BUSY). */
  busyTeams = new Set<string>();
  deleteTeamRequests: { teamId: string; requestId: string; expectedRevision: number }[] = [];
  private deletedTeams = new Map<string, DeletedTeam>();
  async deleteTeam(teamId: string, requestId: string, expectedRevision: number): Promise<Result<DeletedTeam>> {
    this.deleteTeamRequests.push({ teamId, requestId, expectedRevision });
    const seen = this.deletedTeams.get(requestId);
    if (seen) return { ok: true, data: seen };
    const team = this.channelList.find((c) => c.teamId === teamId && c.kind === 'team');
    if (!team) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if ((team.revision ?? 1) !== expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    if (this.busyTeams.has(teamId)) return { ok: false, code: 'TEAM_BUSY', status: 409 };
    const gone = this.channelList.filter((c) => c.teamId === teamId);
    const messages = gone.reduce((n, c) => n + (this.channelSeq.get(c.id) ?? 0), 0);
    this.channelList = this.channelList.filter((c) => c.teamId !== teamId);
    const result: DeletedTeam = {
      id: teamId, channels: gone.length, messages, tasks: 0, cards: 0, memories: 0,
      members: team.memberIds?.length ?? 0, overrides: 0, goals: 0, cronJobs: 0,
    };
    this.deletedTeams.set(requestId, result);
    return { ok: true, data: result };
  }
  async archivedTeams(): Promise<Result<ChannelList>> {
    const items = this.channelList.filter((c) => c.kind === 'team' && c.archived).map((c) => ({ ...c }));
    return { ok: true, data: { items, seq: this.seq } };
  }

  // ── A team's own working folder and file policy (S148 / svc:setTeamWorkspace) ──
  private workspaceReceipts = new Map<string, { key: string; result: TeamResult }>();
  setTeamWorkspaceRequests: { teamId: string; requestId: string; dir: string | null; extraDirs?: string[]; mode: 'ask' | 'auto-edit' }[] = [];
  setTeamWorkspaceFails = false;
  /** S148 tests: force a folder refusal from main for this change (e.g. 'SYSTEM_DIR'). */
  setTeamWorkspaceError: string | null = null;
  async setTeamWorkspace(teamId: string, requestId: string, folders: string | null | { dir: string | null; extraDirs: string[] }, mode: 'ask' | 'auto-edit'): Promise<Result<TeamResult>> {
    const { dir, extraDirs } = folders !== null && typeof folders === 'object' ? folders : { dir: folders, extraDirs: undefined };
    this.setTeamWorkspaceRequests.push({ teamId, requestId, dir, mode, ...(extraDirs ? { extraDirs } : {}) });
    const key = JSON.stringify([teamId, dir, mode, extraDirs]);
    const seen = this.workspaceReceipts.get(requestId);
    if (seen) {
      if (seen.key !== key) return { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
      return { ok: true, data: seen.result };
    }
    if (this.setTeamWorkspaceFails) return { ok: false, code: 'HTTP 500' };
    if (this.setTeamWorkspaceError) return { ok: false, code: this.setTeamWorkspaceError, status: 400 };
    if (mode !== 'ask' && mode !== 'auto-edit') return { ok: false, code: 'INVALID', status: 400 };
    if (dir != null && (typeof dir !== 'string' || dir.trim() === '')) return { ok: false, code: 'INVALID_DIR', status: 400 };
    const i = this.channelList.findIndex((c) => c.teamId === teamId && c.kind === 'team');
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const prior = this.channelList[i]!;
    const team: Channel = { ...prior, workspaceDir: dir, filePolicy: mode,
      workspaceExtraDirs: extraDirs ?? (dir === prior.workspaceDir ? prior.workspaceExtraDirs : undefined) };
    this.channelList[i] = team;
    const directs = this.channelList.filter((c) => c.kind === 'direct' && c.teamId === team.teamId && team.memberIds?.includes(c.partnerId ?? ''));
    const result: TeamResult = { team: { ...team }, directs, message: null };
    this.workspaceReceipts.set(requestId, { key, result });
    return { ok: true, data: result };
  }

  // ── How a partner is called inside one team (S84 / S83 PUT .../members/{partner}/nickname) ──
  private nicknameReceipts = new Map<string, { key: string; event: Event }>();
  setNicknameRequests: { teamId: string; partnerId: string; requestId: string; nickname: string | null }[] = [];
  private channelsChangedEvent(requestId: string | null): Event {
    const seq = ++this.seq;
    const e = { id: `e-${seq}`, seq, channelId: null, channelSeq: null, kind: 'channelsChanged', entityId: '', partnerId: null, version: seq, deviceId: 'desktop', createdAt: Date.now(), requestId, message: null } as Event;
    this.emit(e);
    return e;
  }
  async setTeamNickname(teamId: string, partnerId: string, requestId: string, nickname: string | null): Promise<Result<Event>> {
    this.setNicknameRequests.push({ teamId, partnerId, requestId, nickname });
    const key = JSON.stringify([teamId, partnerId, nickname]);
    const seen = this.nicknameReceipts.get(requestId);
    if (seen) {
      if (seen.key !== key) return { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
      return { ok: true, data: seen.event };
    }
    const i = this.channelList.findIndex((c) => c.teamId === teamId && c.kind === 'team');
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const team = this.channelList[i]!;
    if (!(team.memberIds ?? []).includes(partnerId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (nickname !== null && typeof nickname !== 'string') return { ok: false, code: 'INVALID', status: 400 };
    const clean = cleanNickname(nickname ?? '');
    if (clean === INVALID_NICKNAME) return { ok: false, code: 'INVALID', status: 400 };
    const nicknames = new Map<string, string>();
    for (const m of team.members ?? []) if (m.nickname) nicknames.set(m.partnerId, m.nickname);
    if (clean === null) nicknames.delete(partnerId);
    else nicknames.set(partnerId, clean);
    this.channelList[i] = { ...team, members: membersOf(team.memberIds ?? [], nicknames) };
    const event = this.channelsChangedEvent(requestId);
    this.nicknameReceipts.set(requestId, { key, event });
    return { ok: true, data: event };
  }

  // ── Collaboration panel, answers, approvals, interrupt, usage (batch 3) ──
  collab = new Map<string, Collaboration>();
  answers: { id: string; requestId: string; reply: string | null; choice?: 'approve' | 'reject' | null }[] = [];
  /** S127: question id → the partner's message that carried the 【提问】 block (quoted by the answer message). */
  questionSources = new Map<string, string>();
  /** S127: answer messages delivered only to the asking partner (message id → recipient partner ids). */
  directedRecipients = new Map<string, string[]>();
  decisions: { id: string; requestId: string; allowed: boolean }[] = [];
  /** S130: recorded svc:reviewSubmission calls. */
  submissionReviews: { submissionId: string; requestId: string; decision: 'accept' | 'return'; reply: string | null }[] = [];
  interrupts: string[] = [];
  /** S160a (#16): text a running run had already produced; interrupt() keeps it as an interrupted reply. */
  partialTexts = new Map<string, string>();
  usageRows: UsageRow[] = [];
  boardPage = 100;
  private collabChanged(ch: string, entityId: string, requestId: string | null): Event {
    const seq = ++this.seq;
    const c = this.collab.get(ch);
    if (c) c.seq = seq;
    const e = { id: `e-${seq}`, seq, channelId: ch, channelSeq: null, kind: 'collaborationChanged', entityId, partnerId: null, version: seq, deviceId: 'desktop', createdAt: Date.now(), requestId, message: null } as Event;
    this.emit(e);
    return e;
  }
  async collaboration(ch: string, afterTask: string | null): Promise<Result<Collaboration>> {
    const c = this.collab.get(ch) ?? { seq: this.seq, questions: [], board: [], nextTask: null, submissions: [], cards: [], approvals: [], summaries: [] };
    const start = afterTask === null ? 0 : c.board.findIndex((b) => b.id === afterTask) + 1;
    // Same tasks as the goal view, so the same parents.
    const parents = new Map((this.goalViews.get(ch)?.tasks ?? []).map((task) => [task.id, task.parentId ?? null]));
    const parentOf = (b: { id: string; parentId?: string | null }) => b.parentId ?? parents.get(b.id) ?? null;
    const board = c.board.slice(start, start + this.boardPage)
      .map((b) => ({ ...b, parentId: parentOf(b), hasChildren: c.board.some((o) => parentOf(o) === b.id) }));
    const nextTask = start + this.boardPage < c.board.length ? board[board.length - 1]!.id : null;
    // S103: unreadSummaries counts unread rows that have a messageId (same rule as the service).
    const unreadSummaries = c.summaries.filter((s) => typeof s.messageId === 'string' && s.messageId !== '' && s.readAt == null).length;
    return { ok: true, data: { ...c, board, nextTask, unreadSummaries } };
  }
  /** Add live items (tests play the partners asking). */
  ask(ch: string, patch: Partial<Collaboration>) {
    const c = this.collab.get(ch) ?? { seq: this.seq, questions: [], board: [], nextTask: null, submissions: [], cards: [], approvals: [], summaries: [] };
    this.collab.set(ch, {
      ...c,
      questions: [...c.questions, ...(patch.questions ?? [])],
      approvals: [...c.approvals, ...(patch.approvals ?? [])],
      board: [...c.board, ...(patch.board ?? [])],
      submissions: [...c.submissions, ...(patch.submissions ?? [])],
      cards: [...c.cards, ...(patch.cards ?? [])],
    });
    return this.collabChanged(ch, 'ask', null);
  }
  async answer(
    id: string,
    requestId: string,
    reply: string | null,
    choice?: 'approve' | 'reject',
  ): Promise<Result<Event>> {
    for (const [ch, c] of this.collab) {
      const q = c.questions.find((x) => x.id === id);
      if (!q) continue;
      c.questions = c.questions.filter((x) => x.id !== id);
      // S245: only record `choice` when one was sent, so legacy answer records stay identical.
      this.answers.push(choice ? { id, requestId, reply, choice } : { id, requestId, reply });
      // S127: like the service, a non-empty answer is also posted as a user message quoting the
      // partner's question message, directed only to the asking partner.
      if (reply && reply.trim() !== '') {
        const ev = this.writeMessage(ch, requestId, reply, 'desktop', undefined, Date.now(), this.questionSources.get(id) ?? null);
        if (ev.message) this.directedRecipients.set(ev.message.id, [q.partnerId]);
      }
      return { ok: true, data: this.collabChanged(ch, id, requestId) };
    }
    return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
  }
  async decide(id: string, requestId: string, allowed: boolean, resourceVersion: string): Promise<Result<Event>> {
    for (const [ch, c] of this.collab) {
      const a = c.approvals.find((x) => x.id === id);
      if (!a) continue;
      if (a.resourceVersion !== resourceVersion) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
      c.approvals = c.approvals.filter((x) => x.id !== id);
      this.decisions.push({ id, requestId, allowed });
      return { ok: true, data: this.collabChanged(ch, id, requestId) };
    }
    return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
  }
  /** S130 (S129 backend): accept ('accept', reply null) or return ('return' + non-empty note) a submitted deliverable. */
  async reviewSubmission(
    submissionId: string,
    requestId: string,
    decision: 'accept' | 'return',
    reply: string | null,
  ): Promise<Result<Event>> {
    if (decision !== 'accept' && decision !== 'return') return { ok: false, code: 'INVALID_REQUEST', status: 400 };
    if (decision === 'return' && (!reply || !reply.trim())) return { ok: false, code: 'INVALID_REQUEST', status: 400 };
    if (decision === 'accept' && reply !== null) return { ok: false, code: 'INVALID_REQUEST', status: 400 };
    for (const [ch, c] of this.collab) {
      const s = c.submissions.find((x) => x.id === submissionId);
      if (!s) continue;
      const state = s.state ?? 'submitted';
      if (state !== 'submitted') return { ok: false, code: 'ALREADY_REVIEWED', status: 409 };
      const text = decision === 'return' ? reply!.trim() : null;
      const next = {
        ...s,
        state: decision === 'accept' ? ('accepted' as const) : ('returned' as const),
        reviewNote: text,
        reviewedAt: Date.now(),
      };
      c.submissions = c.submissions.map((x) => (x.id === submissionId ? next : x));
      this.submissionReviews.push({ submissionId, requestId, decision, reply: text });
      return { ok: true, data: this.collabChanged(ch, submissionId, requestId) };
    }
    return { ok: false, code: 'NOT_FOUND', status: 404 };
  }

  // ── S159: per-team responder model (svc:setTeamResponder / svc:responderStatus) ──
  setTeamResponderRequests: { teamId: string; requestId: string; responder: TeamResponder }[] = [];
  setTeamResponderFails = false;
  /** What svc:responderStatus reports as "would pick now" (pure hint in the settings). */
  responderCurrent: ResponderCurrent = 'deepseek';
  async setTeamResponder(teamId: string, requestId: string, responder: TeamResponder): Promise<Result<TeamResult>> {
    this.setTeamResponderRequests.push({ teamId, requestId, responder });
    if (this.setTeamResponderFails) return { ok: false, code: 'HTTP 500' };
    if (!['auto', 'off', 'deepseek', 'claude', 'codex', 'gemini'].includes(responder)) return { ok: false, code: 'INVALID', status: 400 };
    const i = this.channelList.findIndex((c) => c.teamId === teamId && c.kind === 'team');
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const team: Channel = { ...this.channelList[i]!, responder };
    this.channelList[i] = team;
    const directs = this.channelList.filter((c) => c.kind === 'direct' && c.teamId === team.teamId && team.memberIds?.includes(c.partnerId ?? ''));
    return { ok: true, data: { team: { ...team }, directs, message: null } };
  }
  async responderStatus(responder: TeamResponder = 'auto'): Promise<Result<ResponderCurrent>> {
    return { ok: true, data: responder === 'off' ? 'off' : this.responderCurrent };
  }

  // ── S103: round summaries (mock for ?demo and tests) ──
  /** Recorded svc:requestSummary calls (channelId, requestId, partnerId, redo). */
  summaryRequests: { channelId: string; requestId: string; partnerId: string; redo: boolean }[] = [];
  /** Recorded svc:markSummaryRead calls (channelId, roundId, requestId). */
  summaryReads: { channelId: string; roundId: string; requestId: string }[] = [];
  /** Channels whose summary is still being written (a second request gets 409 SUMMARY_BUSY). */
  summaryBusy = new Set<string>();
  /** The partner/round of the latest accepted request per channel. */
  summaryJobs = new Map<string, { partnerId: string; roundId: string | null }>();
  private summaryRoundSeq = 0;

  /**
   * Test/demo helper: the partner finishes writing the round summary. Writes the kind="summary"
   * message, stores the SummaryRow (newest first, one per round) and emits collaborationChanged.
   */
  deliverSummary(
    ch: string,
    body: string,
    opts: { partnerId?: string; roundId?: string; version?: number; readAt?: number | null; messageId?: string; responder?: string } = {},
  ): SummaryRow {
    const c = this.collabOf(ch);
    const job = this.summaryJobs.get(ch);
    const partnerId = opts.partnerId ?? job?.partnerId ?? 'claude';
    // S159: responder-written summary — no partner author; the model id is in row.responder.
    const byResponder = partnerId === 'responder';
    const prev = opts.roundId ? c.summaries.find((s) => s.roundId === opts.roundId) : null;
    const roundId = opts.roundId ?? job?.roundId ?? prev?.roundId ?? `round-${++this.summaryRoundSeq}`;
    const version = opts.version ?? (prev ? prev.version + 1 : 1);
    let rangeEndSeq = this.channelSeq.get(ch) ?? 0;
    let messageId = opts.messageId;
    if (!messageId) {
      const partner = byResponder ? null : this.partnerList.find((p) => p.id === partnerId);
      const e = this.writeMessage(
        ch,
        `summary-${roundId}-v${version}`,
        body,
        'desktop',
        byResponder ? { id: 'system', name: '回话模型' } : { id: partnerId, name: partner?.name ?? partnerId },
        Date.now(),
        null,
        null,
        'summary',
      );
      messageId = e.message!.id;
      rangeEndSeq = e.message!.channelSeq;
    }
    const row: SummaryRow = {
      roundId,
      version,
      body,
      messageId,
      authorPartnerId: byResponder ? null : partnerId,
      createdAt: Date.now(),
      readAt: opts.readAt ?? null,
      rangeStartSeq: 1,
      rangeEndSeq,
      responder: byResponder ? (opts.responder ?? 'deepseek') : null,
    };
    c.summaries = [row, ...c.summaries.filter((s) => s.roundId !== roundId)].slice(0, 100);
    this.summaryBusy.delete(ch);
    this.collabChanged(ch, roundId, null);
    return row;
  }

  /** Simulate the running summary finishing in failure (no message/row written; lane interrupt/fail is separate). */
  failSummary(ch: string) {
    this.summaryBusy.delete(ch);
  }

  async requestSummary(channelId: string, requestId: string, partnerId: string, redo = false): Promise<Result<Event>> {
    const redoFlag = !!redo;
    this.summaryRequests.push({ channelId, requestId, partnerId, redo: redoFlag });
    const ch = this.channelList.find((c) => c.id === channelId);
    if (!ch || ch.kind !== 'team') return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (partnerId === 'responder') {
      // S159: responder-model summary (mirrors the service's /summaries/responder).
      if (ch.responder === 'off') return { ok: false, code: 'INVALID', status: 400 };
      const c0 = this.collabOf(channelId);
      const latest0 = c0.summaries[0] ?? null;
      if (redoFlag && !latest0) return { ok: false, code: 'INVALID', status: 400 };
      const lastSeq0 = this.channelSeq.get(channelId) ?? 0;
      if (!redoFlag && latest0 && (latest0.rangeEndSeq ?? 0) >= lastSeq0) {
        return { ok: false, code: 'NOTHING_TO_SUMMARIZE', status: 409 };
      }
      if (this.summaryBusy.has(channelId)) return { ok: false, code: 'SUMMARY_BUSY', status: 409 };
      const trigger0 = this.writeMessage(
        channelId,
        requestId,
        redoFlag ? '请回话模型重新总结上一份' : '请回话模型总结这一轮讨论',
        'desktop',
        { id: 'owner', name: 'You' },
        Date.now(),
        null,
        null,
        'summary_request',
      );
      this.summaryBusy.add(channelId);
      this.summaryJobs.set(channelId, { partnerId: 'responder', roundId: redoFlag ? (latest0?.roundId ?? null) : null });
      const changed0 = this.collabChanged(channelId, trigger0.message!.id, requestId);
      return { ok: true, data: { ...changed0, message: trigger0.message } };
    }
    if (!(ch.memberIds ?? []).includes(partnerId)) return { ok: false, code: 'INVALID', status: 400 };
    const c = this.collabOf(channelId);
    const latest = c.summaries[0] ?? null;
    if (redoFlag && !latest) return { ok: false, code: 'INVALID', status: 400 };
    const lastSeq = this.channelSeq.get(channelId) ?? 0;
    if (!redoFlag && latest && (latest.rangeEndSeq ?? 0) >= lastSeq) {
      return { ok: false, code: 'NOTHING_TO_SUMMARIZE', status: 409 };
    }
    if (this.summaryBusy.has(channelId)) return { ok: false, code: 'SUMMARY_BUSY', status: 409 };
    const partner = this.partnerList.find((p) => p.id === partnerId);
    const member = ch.members?.find((m) => m.partnerId === partnerId);
    const name = member?.nickname || partner?.name || partnerId;
    const trigger = this.writeMessage(
      channelId,
      requestId,
      `请 ${name} 总结这一轮讨论`,
      'desktop',
      { id: 'owner', name: 'You' },
      Date.now(),
      null,
      null,
      'summary_request',
    );
    this.summaryBusy.add(channelId);
    this.summaryJobs.set(channelId, { partnerId, roundId: redoFlag ? (latest?.roundId ?? null) : null });
    const changed = this.collabChanged(channelId, trigger.message!.id, requestId);
    return { ok: true, data: { ...changed, message: trigger.message } };
  }

  async markSummaryRead(channelId: string, roundId: string, requestId: string): Promise<Result<Event>> {
    this.summaryReads.push({ channelId, roundId, requestId });
    const c = this.collab.get(channelId);
    if (!c) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const idx = c.summaries.findIndex((s) => s.roundId === roundId);
    if (idx < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const now = Date.now();
    // Marks this round's latest row and every older unread row of this channel (newest first list).
    c.summaries = c.summaries.map((s, i) => (i >= idx && s.readAt == null ? { ...s, readAt: now } : s));
    return { ok: true, data: this.collabChanged(channelId, roundId, requestId) };
  }
  // ── Editable board (S82): same rules as the service ──
  private boardReceipts = new Map<string, { hash: string; event: Event }>();
  private boardNewSeq = 0;
  private emptyCollab(seq: number): Collaboration {
    return { seq, questions: [], board: [], nextTask: null, submissions: [], cards: [], approvals: [], summaries: [] };
  }
  private collabOf(ch: string): Collaboration {
    const c = this.collab.get(ch);
    if (c) return c;
    const fresh = this.emptyCollab(this.seq);
    this.collab.set(ch, fresh);
    return fresh;
  }
  private boardReplay(requestId: string, args: unknown[]): Result<Event> | null {
    const seen = this.boardReceipts.get(requestId);
    if (!seen) return null;
    return seen.hash === JSON.stringify(args) ? { ok: true, data: seen.event } : { ok: false, code: 'KEY_REUSE', status: 409 };
  }
  private boardStamp(row: BoardRow): number {
    return Math.max(Date.now(), (row.updatedAt ?? 0) + 1);
  }
  private boardStatus(status: string): 'pending' | 'in_progress' | 'completed' {
    const s = (status ?? '').toLowerCase();
    if (['done', 'completed', 'complete', 'closed', 'resolved'].includes(s)) return 'completed';
    if (['in_progress', 'doing', 'running', 'claimed', 'active'].includes(s)) return 'in_progress';
    return 'pending';
  }
  private ownerAllowed(ch: Channel, ownerId: string): boolean {
    if (ch.kind === 'direct') return ch.partnerId === ownerId;
    if (ch.memberIds && ch.memberIds.length > 0) return ch.memberIds.includes(ownerId);
    return true;
  }
  private cleanBlockedBy(ch: string, taskId: string | null, list: string[]): string[] | null {
    if (!Array.isArray(list) || list.length > 50) return null;
    const board = this.collabOf(ch).board;
    const out: string[] = [];
    for (const id of list) {
      if (typeof id !== 'string' || !id || id === taskId) return null;
      if (!board.some((r) => r.id === id)) return null;
      if (!out.includes(id)) out.push(id);
    }
    return out;
  }
  private boardCycle(ch: string, taskId: string, deps: string[]): boolean {
    const board = this.collabOf(ch).board;
    const seen = new Set<string>();
    const stack = [...deps];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === taskId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const row = board.find((r) => r.id === id);
      for (const next of row?.blockedBy ?? []) stack.push(next);
    }
    return false;
  }
  private boardDepsIncomplete(ch: string, blockedBy: string[] | undefined): boolean {
    const board = this.collabOf(ch).board;
    return (blockedBy ?? []).some((id) => {
      const dep = board.find((r) => r.id === id);
      return dep ? this.boardStatus(dep.status) !== 'completed' : false;
    });
  }
  private findTask(taskId: string): { ch: string; c: Collaboration; row: BoardRow } | null {
    for (const [ch, c] of this.collab) {
      const row = c.board.find((b) => b.id === taskId);
      if (row) return { ch, c, row };
    }
    return null;
  }
  private updateTask(c: Collaboration, row: BoardRow, patch: Partial<BoardRow>): BoardRow {
    const next: BoardRow = { ...row, ...patch, updatedAt: this.boardStamp(row), version: (row.version ?? 0) + 1 };
    c.board = c.board.map((b) => (b.id === row.id ? next : b));
    return next;
  }
  async createTask(channelId: string, requestId: string, title: string, description: string | null, blockedBy: string[] | null, ownerId: string | null): Promise<Result<Event>> {
    const replay = this.boardReplay(requestId, [channelId, title, description, blockedBy, ownerId]);
    if (replay) return replay;
    const ch = this.channelList.find((c) => c.id === channelId);
    if (!ch) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const cleanTitle = (title ?? '').trim();
    if (!cleanTitle || cleanTitle.length > 200 || /[\u0000-\u001f\u007f]/.test(cleanTitle)) return { ok: false, code: 'INVALID', status: 400 };
    const cleanDesc = description === null || description === undefined || description.trim() === '' ? null : description.trim();
    if (cleanDesc && (cleanDesc.length > 4000 || cleanDesc.includes('\u0000'))) return { ok: false, code: 'INVALID', status: 400 };
    const deps = blockedBy === null || blockedBy === undefined ? [] : this.cleanBlockedBy(channelId, null, blockedBy);
    if (deps === null) return { ok: false, code: 'INVALID', status: 400 };
    if (ownerId !== null && ownerId !== undefined && !this.ownerAllowed(ch, ownerId)) return { ok: false, code: 'INVALID', status: 400 };
    const c = this.collabOf(channelId);
    const row: BoardRow = {
      id: `task-${++this.boardNewSeq}-${Date.now().toString(36)}`,
      title: cleanTitle,
      status: 'pending',
      version: 1,
      deviceId: 'desktop',
      partnerId: null,
      description: cleanDesc,
      ownerId: ownerId ?? null,
      blockedBy: deps,
      updatedAt: Math.max(Date.now(), 1),
    };
    c.board = [...c.board, row];
    const event = this.collabChanged(channelId, row.id, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([channelId, title, description, blockedBy, ownerId]), event });
    return { ok: true, data: event };
  }
  async setTaskStatus(taskId: string, requestId: string, status: 'pending' | 'in_progress' | 'completed', expectedUpdatedAt: number): Promise<Result<Event>> {
    const replay = this.boardReplay(requestId, [taskId, status, expectedUpdatedAt]);
    if (replay) return replay;
    if (!['pending', 'in_progress', 'completed'].includes(status)) return { ok: false, code: 'INVALID', status: 400 };
    const found = this.findTask(taskId);
    if (!found) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const { ch, c, row } = found;
    if ((row.updatedAt ?? 0) !== expectedUpdatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const from = this.boardStatus(row.status);
    if (from === 'completed' && status === 'pending') return { ok: false, code: 'INVALID', status: 400 };
    if (status === 'completed' && this.boardDepsIncomplete(ch, row.blockedBy)) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    this.updateTask(c, row, { status });
    const event = this.collabChanged(ch, taskId, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([taskId, status, expectedUpdatedAt]), event });
    return { ok: true, data: event };
  }
  async setTaskBlockedBy(taskId: string, requestId: string, blockedBy: string[], expectedUpdatedAt: number): Promise<Result<Event>> {
    const replay = this.boardReplay(requestId, [taskId, blockedBy, expectedUpdatedAt]);
    if (replay) return replay;
    const found = this.findTask(taskId);
    if (!found) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const { ch, c, row } = found;
    if ((row.updatedAt ?? 0) !== expectedUpdatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const deps = this.cleanBlockedBy(ch, taskId, blockedBy);
    if (deps === null) return { ok: false, code: 'INVALID', status: 400 };
    if (this.boardCycle(ch, taskId, deps)) return { ok: false, code: 'INVALID', status: 400 };
    this.updateTask(c, row, { blockedBy: deps });
    const event = this.collabChanged(ch, taskId, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([taskId, blockedBy, expectedUpdatedAt]), event });
    return { ok: true, data: event };
  }
  async assignTask(taskId: string, requestId: string, partnerId: string | null, expectedUpdatedAt: number): Promise<Result<Event>> {
    const replay = this.boardReplay(requestId, [taskId, partnerId, expectedUpdatedAt]);
    if (replay) return replay;
    const found = this.findTask(taskId);
    if (!found) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const { ch, c, row } = found;
    if ((row.updatedAt ?? 0) !== expectedUpdatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    if (partnerId !== null && partnerId !== undefined) {
      const channel = this.channelList.find((x) => x.id === ch);
      if (channel && !this.ownerAllowed(channel, partnerId)) return { ok: false, code: 'INVALID', status: 400 };
    }
    this.updateTask(c, row, { ownerId: partnerId ?? null });
    const event = this.collabChanged(ch, taskId, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([taskId, partnerId, expectedUpdatedAt]), event });
    return { ok: true, data: event };
  }
  async deleteTask(taskId: string, requestId: string, expectedUpdatedAt: number): Promise<Result<Event>> {
    const replay = this.boardReplay(requestId, [taskId, expectedUpdatedAt]);
    if (replay) return replay;
    const found = this.findTask(taskId);
    if (!found) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const { ch, c, row } = found;
    if ((row.updatedAt ?? 0) !== expectedUpdatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    if (this.boardStatus(row.status) === 'in_progress') return { ok: false, code: 'TASK_IN_USE', status: 409 };
    if (c.board.some((b) => b.blockedBy?.includes(taskId))) return { ok: false, code: 'TASK_HAS_DEPENDENTS', status: 409 };
    c.board = c.board.filter((b) => b.id !== taskId);
    const event = this.collabChanged(ch, taskId, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([taskId, expectedUpdatedAt]), event });
    return { ok: true, data: event };
  }
  async reorderTask(taskId: string, requestId: string, beforeId: string | null, expectedUpdatedAt: number): Promise<Result<Event>> {
    const replay = this.boardReplay(requestId, [taskId, beforeId, expectedUpdatedAt]);
    if (replay) return replay;
    const found = this.findTask(taskId);
    if (!found) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const { ch, c, row } = found;
    if ((row.updatedAt ?? 0) !== expectedUpdatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const rest = c.board.filter((b) => b.id !== taskId);
    const at = beforeId === null ? rest.length : rest.findIndex((b) => b.id === beforeId);
    if (at < 0) return { ok: false, code: 'INVALID', status: 400 };
    c.board = [...rest.slice(0, at), row, ...rest.slice(at)];
    this.updateTask(c, row, {});
    const event = this.collabChanged(ch, taskId, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([taskId, beforeId, expectedUpdatedAt]), event });
    return { ok: true, data: event };
  }
  /** S251: 「不用审查」 toggle — mirrors POST /v1/tasks/{id}/needs-review (bumps the task stamp, emits collaborationChanged). */
  async setTaskNeedsReview(taskId: string, body: SetNeedsReview): Promise<Result<Event>> {
    const requestId = body?.requestId;
    const needsReview = body?.needsReview;
    const expectedUpdatedAt = body?.expectedUpdatedAt;
    if (typeof needsReview !== 'boolean' || typeof expectedUpdatedAt !== 'number') return { ok: false, code: 'INVALID', status: 400 };
    const replay = this.boardReplay(requestId, [taskId, needsReview, expectedUpdatedAt]);
    if (replay) return replay;
    const found = this.findTask(taskId);
    if (!found) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const { ch, c, row } = found;
    if ((row.updatedAt ?? 0) !== expectedUpdatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const next = this.updateTask(c, row, {});
    const view = this.goalViews.get(ch);
    if (view) {
      this.goalViews.set(ch, {
        ...view,
        tasks: view.tasks.map((t) => (t.id === taskId ? { ...t, needsReview, updatedAt: next.updatedAt ?? t.updatedAt } : t)),
      });
    }
    const event = this.collabChanged(ch, taskId, requestId);
    this.boardReceipts.set(requestId, { hash: JSON.stringify([taskId, needsReview, expectedUpdatedAt]), event });
    return { ok: true, data: event };
  }
  async interrupt(runId: string): Promise<Result<DirectActivity>> {
    for (const a of this.teamActivities.values()) {
      if (a.runId !== runId || a.phase !== 'running') continue;
      this.interrupts.push(runId);
      const partial = this.partialTexts.get(runId);
      this.partialTexts.delete(runId);
      const id = a.partnerId;
      if (partial?.trim()) this.writeMessage(a.channelId, '', partial, 'desktop',
        { id, name: this.partnerList.find(p => p.id === id)?.name ?? id }, Date.now(), null, null, undefined, '', true);
      this.setTeamActivity(a.channelId, id, { phase: 'interrupted', busySince: null });
      return { ok: true, data: this.teamActivities.get(a.channelId + '/' + id)! };
    }
    for (const [ch, a] of this.directActivities) {
      if (a.runId !== runId || a.phase !== 'running') continue;
      this.interrupts.push(runId);
      // S160a (#16): if the run had already produced text, keep it as a neutral interrupted reply.
      const partial = this.partialTexts.get(runId);
      this.partialTexts.delete(runId);
      if (partial && partial.trim() !== '') {
        const partnerId = this.channelList.find((x) => x.id === ch)?.partnerId ?? '';
        const partner = this.partnerList.find((p) => p.id === partnerId);
        this.writeMessage(
          ch,
          '',
          partial,
          'desktop',
          { id: partnerId, name: partner?.name ?? partnerId },
          Date.now(),
          null,
          null,
          undefined,
          '',
          true,
        );
      }
      this.setActivity(ch, { phase: 'interrupted', busySince: null });
      return { ok: true, data: this.directActivities.get(ch)! };
    }
    return { ok: false, code: 'HTTP 409', status: 409 };
  }
  /** S77: move a queued message to the front of its partner's queue (already first counts as done). */
  async prioritizeRun(runId: string): Promise<Result<DirectActivity>> {
    for (const [ch, a] of this.directActivities) {
      const queue = a.queue ?? [];
      const at = queue.findIndex((q) => q.runId === runId);
      if (at < 0) continue;
      if (at === 0) return { ok: true, data: a };
      const next = [queue[at]!, ...queue.slice(0, at), ...queue.slice(at + 1)];
      this.setActivity(ch, { queue: next });
      return { ok: true, data: this.directActivities.get(ch)! };
    }
    // S131: the team room's 「排队 N 条」 uses the same endpoint for a partner's team-channel lane.
    for (const [key, a] of this.teamActivities) {
      const queue = a.queue ?? [];
      const at = queue.findIndex((q) => q.runId === runId);
      if (at < 0) continue;
      if (at === 0) return { ok: true, data: a };
      const next = [queue[at]!, ...queue.slice(0, at), ...queue.slice(at + 1)];
      const [ch, partnerId] = key.split('/');
      this.setTeamActivity(ch!, partnerId!, { queue: next });
      return { ok: true, data: this.teamActivities.get(key)! };
    }
    // A run that is already going (or just finished) can no longer be moved; anything else is gone.
    for (const a of [...this.directActivities.values(), ...this.teamActivities.values()]) {
      if (a.runId === runId) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    }
    return { ok: false, code: 'NOT_FOUND', status: 404 };
  }
  async usage(): Promise<Result<UsagePage>> {
    return { ok: true, data: { items: this.usageRows, seq: this.seq } };
  }

  private inactive = new Map<string, 'paused' | 'removed'>();
  private accessReceipts = new Map<string, { hash: string; seq: number }>();
  private partnerChanges = new Map<string, number>();
  async partners(): Promise<Result<PartnerList>> {
    const items = this.partnerList.filter(p => !this.inactive.has(p.id));
    const inactive = this.partnerList.filter(p => this.inactive.has(p.id)).map(partner => ({ partner, state: this.inactive.get(partner.id)! }));
    return { ok: true, data: { items, seq: this.seq, ...(inactive.length ? { inactive } : {}) } };
  }

  async setPartnerAccess(change: SetPartnerAccess): Promise<Result<PartnerAccessReceipt>> {
    const { partnerId, requestId, expectedSeq, state } = change;
    const hash = JSON.stringify(change);
    const seen = this.accessReceipts.get(requestId);
    if (seen) return seen.hash === hash ? { ok: true, data: { seq: seen.seq } } : { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
    if (!this.partnerList.some(p => p.id === partnerId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (expectedSeq < (this.partnerChanges.get(partnerId) ?? 0) || expectedSeq > this.seq) {
      return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    }
    if (state !== 'active' && [...this.teamActivities.values(), ...this.directActivities.values()].some(a =>
          a.partnerId === partnerId && (a.queued > 0 || a.phase === 'queued' || a.phase === 'running'))) {
      return { ok: false, code: 'PARTNER_BUSY', status: 409 };
    }
    if (state === 'active') this.inactive.delete(partnerId);
    else this.inactive.set(partnerId, state);
    if (state === 'removed') {
      for (const c of this.channelList) {
        if (c.memberIds) c.memberIds = c.memberIds.filter(id => id !== partnerId);
        if (c.members) c.members = c.members.filter(m => m.partnerId !== partnerId);
      }
    }
    this.partnersChanged(partnerId, expectedSeq + 1, requestId);
    this.accessReceipts.set(requestId, { hash, seq: this.seq });
    return { ok: true, data: { seq: this.seq } };
  }

  // ── Custom API partners (same rules as the service, minus address checks) ──
  partnerReceipts = new Map<string, Result<Partner> | Result<DeletedPartner>>();
  private partnersChanged(id: string, revision: number, requestId: string) {
    const seq = ++this.seq;
    this.partnerChanges.set(id, seq);
    this.emit({ id: `e-${seq}`, seq, channelId: null, channelSeq: null, kind: 'partnersChanged', entityId: id, partnerId: id, version: revision, deviceId: 'desktop', createdAt: Date.now(), requestId, message: null } as Event);
  }
  async createPartner(req: CreatePartner): Promise<Result<Partner>> {
    const seen = this.partnerReceipts.get(req.requestId);
    if (seen) return seen as Result<Partner>;
    if (!req.name.trim() || !req.models.includes(req.defaultModel)) return { ok: false, code: 'HTTP 400', status: 400 };
    const id = `custom-${crypto.randomUUID()}`;
    const efforts = [...req.efforts];
    const p: Partner = {
      id, provider: req.brand, name: req.name.trim(), avatar: req.brand, model: req.defaultModel,
      effort: efforts.length ? (req.defaultEffort ?? efforts[0]!) : null,
      kind: 'api', brand: req.brand, baseUrl: req.baseUrl.replace(/\/+$/, ''), models: [...req.models], efforts, revision: 1,
    };
    this.partnerList.push(p);
    const res = { ok: true as const, data: { ...p } };
    this.partnerReceipts.set(req.requestId, res);
    this.partnersChanged(id, 1, req.requestId);
    return res;
  }
  async patchPartner(id: string, req: PatchPartner): Promise<Result<Partner>> {
    const seen = this.partnerReceipts.get(req.requestId);
    if (seen) return seen as Result<Partner>;
    const i = this.partnerList.findIndex((p) => p.id === id && p.kind === 'api');
    if (i < 0) return { ok: false, code: 'HTTP 404', status: 404 };
    const old = this.partnerList[i]!;
    if (old.revision !== req.expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const next: Partner = { ...old, revision: (old.revision ?? 1) + 1 };
    if (req.name != null) next.name = req.name.trim();
    if (req.brand != null) next.brand = next.provider = next.avatar = req.brand;
    if (req.baseUrl != null) next.baseUrl = req.baseUrl.replace(/\/+$/, '');
    if (req.models != null) next.models = [...req.models];
    if (req.defaultModel != null) next.model = req.defaultModel;
    if (!next.models!.includes(next.model ?? '')) return { ok: false, code: 'HTTP 400', status: 400 };
    if (req.efforts != null) next.efforts = [...req.efforts];
    if (req.defaultEffort != null) next.effort = req.defaultEffort;
    if (!next.efforts!.length) next.effort = null;
    else if (!next.efforts!.includes(next.effort ?? '')) next.effort = next.efforts![0]!;
    this.partnerList[i] = next;
    const res = { ok: true as const, data: { ...next } };
    this.partnerReceipts.set(req.requestId, res);
    this.partnersChanged(id, next.revision!, req.requestId);
    return res;
  }
  async deletePartner(id: string, requestId: string, expectedRevision: number): Promise<Result<DeletedPartner>> {
    const seen = this.partnerReceipts.get(requestId);
    if (seen) return seen as Result<DeletedPartner>;
    const i = this.partnerList.findIndex((p) => p.id === id && p.kind === 'api');
    if (i < 0) return { ok: false, code: 'HTTP 404', status: 404 };
    if (this.partnerList[i]!.revision !== expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const revision = expectedRevision + 1;
    this.partnerList.splice(i, 1);
    this.inactive.delete(id);
    // Out of every team; history stays.
    for (const c of this.channelList) if (c.memberIds?.includes(id)) c.memberIds = c.memberIds.filter((m) => m !== id);
    const res = { ok: true as const, data: { id, revision } };
    this.partnerReceipts.set(requestId, res);
    this.partnersChanged(id, revision, requestId);
    return res;
  }
  // 设备配对 (protocol/device-pairing.md), simulated on one machine: tests (and the preview's
  // pretend phone) play the device side with pairAs().
  deviceItems: Device[] = [];
  revokedDevices: Device[] = [];
  invitation: Invitation | null = null;
  pendingPair: Pending | null = null;
  /** Preview only: a pretend phone answers a new code after this many ms (null = never). */
  phoneAfterMs: number | null = null;
  private expirePairing() {
    if (this.invitation && Date.now() >= this.invitation.expiresAt) {
      this.invitation = null;
      this.pendingPair = null;
    }
  }
  async devices(): Promise<Result<DevicePage>> {
    this.expirePairing();
    const items = this.deviceItems.map((d) => ({ ...d })).sort((x, y) => y.pairedAt - x.pairedAt || (x.id < y.id ? -1 : 1));
    const inv = this.invitation ? { inviteId: this.invitation.inviteId, expiresAt: this.invitation.expiresAt } : null;
    return { ok: true, data: { now: Date.now(), items, pending: this.pendingPair && { ...this.pendingPair }, invitation: inv } };
  }
  async createPairing(): Promise<Result<Invitation>> {
    const digits = crypto.getRandomValues(new Uint32Array(1))[0]! % 100_000_000;
    this.invitation = { inviteId: crypto.randomUUID(), code: String(digits).padStart(8, '0'), expiresAt: Date.now() + 120_000 };
    this.pendingPair = null;
    if (this.phoneAfterMs !== null) {
      const id = this.invitation.inviteId;
      setTimeout(() => {
        if (this.invitation?.inviteId === id) this.pairAs('Pixel 8', 'android');
      }, this.phoneAfterMs);
    }
    return { ok: true, data: { ...this.invitation } };
  }
  /** The device side: a phone that entered the current code asks to pair. */
  pairAs(name: string, platform: Platform, fingerprint = [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, '0')).join('')) {
    this.expirePairing();
    if (!this.invitation || this.pendingPair) return false;
    this.pendingPair = { name, platform, fingerprint, inviteId: this.invitation.inviteId, expiresAt: this.invitation.expiresAt };
    return true;
  }
  async decidePairing(inviteId: string, allow: boolean, fingerprint: string | null): Promise<Result<{ device: Device | null }>> {
    this.expirePairing();
    if (!this.invitation || this.invitation.inviteId !== inviteId) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (!allow) {
      this.invitation = null;
      this.pendingPair = null;
      return { ok: true, data: { device: null } };
    }
    const p = this.pendingPair;
    if (!p || p.fingerprint !== fingerprint) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const old = this.revokedDevices.find((d) => d.fingerprint === p.fingerprint);
    const device: Device = { id: old?.id ?? `device-${crypto.randomUUID()}`, name: p.name, platform: p.platform, fingerprint: p.fingerprint, generation: (old?.generation ?? 0) + 1, pairedAt: Date.now() };
    if (old) this.revokedDevices = this.revokedDevices.filter((d) => d !== old);
    this.deviceItems.push(device);
    this.invitation = null;
    this.pendingPair = null;
    return { ok: true, data: { device } };
  }
  async revokeDevice(id: string, expectedGeneration: number): Promise<Result<RevokedDevice>> {
    const d = this.deviceItems.find((x) => x.id === id);
    if (!d) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (d.generation !== expectedGeneration) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    this.deviceItems = this.deviceItems.filter((x) => x !== d);
    const generation = d.generation + 1;
    this.revokedDevices.push({ ...d, generation });
    return { ok: true, data: { id, generation, revokedAt: Date.now() } };
  }
  forgetReceipts = new Map<string, Result<ForgottenPartner>>();
  async forgetPartner(teamId: string, partnerId: string, requestId: string): Promise<Result<ForgottenPartner>> {
    const seen = this.forgetReceipts.get(requestId);
    if (seen) return seen;
    const team = this.channelList.find((c) => c.teamId === teamId && c.kind === 'team');
    if (!team || (team.memberIds && !team.memberIds.includes(partnerId))) return { ok: false, code: 'HTTP 404', status: 404 };
    const seq = ++this.seq;
    const res = { ok: true as const, data: { teamId, partnerId, forgottenAt: Date.now(), version: seq } };
    this.forgetReceipts.set(requestId, res);
    this.emit({ id: `e-${seq}`, seq, channelId: team.id, channelSeq: null, kind: 'memoryCleared', entityId: teamId, partnerId, version: seq, deviceId: 'desktop', createdAt: Date.now(), requestId, message: null } as Event);
    return res;
  }
  async channels(): Promise<Result<ChannelList>> {
    // S325: archived teams (and their direct threads) leave the normal list.
    const archived = new Set(this.channelList.filter(c => c.kind === 'team' && c.archived).map(c => c.teamId));
    const items = this.channelList.filter(c => !archived.has(c.teamId)).filter(c => !c.partnerId || (!this.inactive.has(c.partnerId) &&
      this.channelList.find(t => t.kind === 'team' && t.teamId === c.teamId)?.memberIds?.includes(c.partnerId) !== false))
      .map(c => ({ ...c, channelSeq: this.channelSeq.get(c.id) ?? 0,
        ...(c.memberIds ? { memberIds: c.memberIds.filter(id => !this.inactive.has(id)) } : {}),
        ...(c.members ? { members: c.members.filter(m => !this.inactive.has(m.partnerId)) } : {}) }));
    return { ok: true, data: { items, seq: this.seq } };
  }
  async messages(ch: string, before: number | null, limit: number) {
    const all = (this.store.get(ch) ?? []).filter((m) => before === null || m.channelSeq < before);
    const items = all.slice(-limit);
    const nextBefore = all.length > items.length ? items[0]!.channelSeq : null;
    return { ok: true as const, data: { items, nextBefore, seq: this.seq } };
  }
  /** Mirrors the Rust GET /v1/search (same validation, snippet offsets and cursor format). */
  async search(q: string, before: string | null = null, limit = 30): Promise<Result<SearchPage>> {
    const invalid = { ok: false as const, code: 'INVALID', status: 400 };
    const query = typeof q === 'string' ? q.trim() : '';
    const needle = [...query.replace(/[A-Z]/g, (c) => c.toLowerCase())];
    if (needle.length < 1 || needle.length > 100) return invalid;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return invalid;
    let cursor: { at: number; id: string } | null = null;
    if (before !== null) {
      const cut = before.indexOf(':');
      const at = cut > 0 ? Number(before.slice(0, cut)) : NaN;
      const id = cut > 0 ? before.slice(cut + 1) : '';
      if (!Number.isSafeInteger(at) || at < 0 || at > Number.MAX_SAFE_INTEGER || id === '' || id.includes(':')) return invalid;
      cursor = { at: at as number, id };
    }
    const hits: SearchHit[] = [];
    for (const ch of this.channelList) {
      for (const m of this.store.get(ch.id) ?? []) {
        const chars = [...m.text];
        const lower = [...m.text.replace(/[A-Z]/g, (c) => c.toLowerCase())];
        let at = -1;
        for (let i = 0; i + needle.length <= lower.length; i++) {
          if (needle.every((c, k) => lower[i + k] === c)) {
            at = i;
            break;
          }
        }
        if (at < 0) continue;
        if (cursor && !(m.createdAt < cursor.at || (m.createdAt === cursor.at && m.id < cursor.id))) continue;
        const from = Math.max(0, at - 40);
        const to = Math.min(chars.length, at + needle.length + 40);
        const prefix = chars.slice(from, at).join('');
        const matched = chars.slice(at, at + needle.length).join('');
        hits.push({
          channelId: ch.id,
          channelName: ch.name,
          channelSeq: m.channelSeq,
          messageId: m.id,
          authorId: m.authorId,
          createdAt: m.createdAt,
          snippet: { text: chars.slice(from, to).join(''), start: prefix.length, len: matched.length },
        });
      }
    }
    hits.sort((a, b) => b.createdAt - a.createdAt || (a.messageId < b.messageId ? 1 : a.messageId > b.messageId ? -1 : 0));
    const items = hits.slice(0, limit);
    const last = items[items.length - 1];
    const nextBefore = hits.length > limit && last ? `${last.createdAt}:${last.messageId}` : null;
    return { ok: true, data: { items, nextBefore } };
  }
  /** recipientIds each team-channel send carried (undefined = archive only, as the service treats it). */
  sentRecipients = new Map<string, string[] | null | undefined>();
  /** attachmentTokens each send carried (null when there were none). */
  sentAttachments = new Map<string, string[] | null>();
  async sentMessage(ch: string, requestId: string): Promise<Result<Event | null>> {
    const e = this.requests.get(requestId);
    return { ok: true, data: e?.message?.channelId === ch && e.deviceId === 'desktop' ? e : null };
  }
  async send(ch: string, requestId: string, text: string, draftRevision: number | null, recipientIds?: string[] | null, replyToId?: string | null, attachmentTokens?: string[] | null, replyExcerpt?: string | null) {
    const seen = this.requests.get(requestId);
    if (seen) return { ok: true as const, data: seen };
    // S256: same first-round recipient cap as main/service.ts + service (12), before any write.
    if (Array.isArray(recipientIds) && recipientIds.length > MAX_RECIPIENTS) {
      return { ok: false as const, code: TOO_MANY_RECIPIENTS, status: 400 };
    }
    const invalid = { ok: false as const, code: 'INVALID', status: 400 };
    const tokens = attachmentTokens ?? [];
    if (tokens.length > 5 || tokens.some((t) => typeof t !== 'string' || t.trim() === '')) return invalid;
    // Attachments alone are a message; nothing at all is not.
    if (tokens.length === 0 && text.trim() === '') return invalid;
    const trimmedReply = typeof replyToId === 'string' ? replyToId.trim() : '';
    // Quote rules (same as the service): same-channel target must exist, and a quote needs text.
    if (trimmedReply !== '' && (text.trim() === '' || !this.quoteFor(ch, trimmedReply))) return invalid;
    this.sentRecipients.set(requestId, recipientIds);
    this.sentAttachments.set(requestId, tokens.length > 0 ? tokens : null);
    const e = this.writeMessage(
      ch,
      requestId,
      text,
      'desktop',
      undefined,
      undefined,
      trimmedReply === '' ? null : trimmedReply,
      tokens.length > 0 ? tokens.map(fakeAttachmentForToken) : null,
    );
    if (replyExcerpt && e.message?.replyTo) e.message.replyTo.excerpt = replyExcerpt;
    this.requests.set(requestId, e);
    if (this.channelList.find(c => c.id === ch)?.kind === 'team' && recipientIds?.length === 1) {
      const id = recipientIds[0]!;
      const cur = this.teamActivities.get(ch + '/' + id) ?? this.idleTeamActivity(ch, id);
      const item = { runId: 'run-' + e.message!.id, messageId: e.message!.id, channelSeq: e.message!.channelSeq };
      this.setTeamActivity(ch, id, {
        queued: cur.queued + 1, queue: [...(cur.queue ?? []), item],
        ...(['running', 'queued'].includes(cur.phase) ? {} : { phase: 'queued' as const, messageId: item.messageId }),
      });
    }
    // A message to one partner waits in that partner's queue (the real runner starts it).
    if (this.channelList.find((c) => c.id === ch)?.kind === 'direct') {
      const cur = this.directActivities.get(ch) ?? this.idleActivity(ch);
      const item = { runId: `run-${e.message!.id}`, messageId: e.message!.id, channelSeq: e.message!.channelSeq };
      const queue = [...(cur.queue ?? []), item];
      this.setActivity(ch, cur.phase === 'running' || cur.phase === 'queued' ? { queued: cur.queued + 1, queue } : { phase: 'queued', queued: 1, messageId: e.message!.id, queue });
    }
    const d = this.drafts.get(ch);
    if (d && draftRevision === d.revision && d.text === text) this.setDraft(ch, '');
    return { ok: true as const, data: e };
  }
  async draft(ch: string) {
    const d = this.drafts.get(ch) ?? { text: '', revision: 0 };
    return { ok: true as const, data: { channelId: ch, ...d } };
  }
  private setDraft(ch: string, text: string, deviceId = 'desktop'): Event {
    const revision = (this.drafts.get(ch)?.revision ?? 0) + 1;
    this.drafts.set(ch, { text, revision });
    const e = { id: `e-${this.seq + 1}`, seq: ++this.seq, channelId: ch, channelSeq: this.nextChannelSeq(ch), kind: 'draftChanged', entityId: ch, partnerId: null, version: revision, deviceId, createdAt: 0, requestId: null, message: null } as Event;
    this.emit(e);
    return e;
  }
  /** Another device edits the draft. */
  externalDraft(ch: string, text: string) {
    this.setDraft(ch, text, 'phone');
  }
  /** Every saveDraft request id the service has seen (tests check retries reuse it). */
  draftRequests: string[] = [];
  async saveDraft(ch: string, requestId: string, text: string, expectedRevision: number): Promise<Result<Event>> {
    this.draftRequests.push(requestId);
    // Same request id again (lost answer, retry): apply once, answer the same.
    const seen = this.requests.get(requestId);
    if (seen) return { ok: true, data: seen };
    const cur = this.drafts.get(ch)?.revision ?? 0;
    if (expectedRevision !== cur) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const e = this.setDraft(ch, text);
    this.requests.set(requestId, e);
    return { ok: true, data: e };
  }
  overrides = new Map<string, { model: string | null; effort: string | null; revision: number }>();
  members = new Set(['team-a/claude', 'team-b/claude']);
  async override(teamId: string, partnerId: string) {
    const k = `${teamId}/${partnerId}`;
    if (!this.members.has(k)) return { ok: false as const, code: 'NOT_FOUND', status: 404 };
    const o = this.overrides.get(k) ?? { model: null, effort: null, revision: 0 };
    return { ok: true as const, data: { teamId, partnerId, ...o } };
  }
  /** Another device changes a team override. */
  externalOverride(teamId: string, partnerId: string, model: string | null, effort: string | null) {
    const k = `${teamId}/${partnerId}`;
    const revision = (this.overrides.get(k)?.revision ?? 0) + 1;
    this.overrides.set(k, { model, effort, revision });
    const e = { id: `e-${this.seq + 1}`, seq: ++this.seq, channelId: null, channelSeq: null, kind: 'overrideChanged', entityId: teamId, partnerId, version: revision, deviceId: 'phone', createdAt: 0, requestId: null, message: null } as Event;
    this.emit(e);
    return e;
  }
  async setOverride(teamId: string, partnerId: string, _requestId: string, model: string | null, effort: string | null, expectedRevision: number): Promise<Result<Event>> {
    const k = `${teamId}/${partnerId}`;
    if (!this.members.has(k)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if ((this.overrides.get(k)?.revision ?? 0) !== expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    return { ok: true, data: this.externalOverride(teamId, partnerId, model, effort) };
  }
  async subscribe(after: number) {
    this.subscribedAfter = after;
    return { ok: true as const, data: true };
  }
  onEvent(cb: (e: Event) => void) {
    this.eventListeners.add(cb);
    return () => this.eventListeners.delete(cb);
  }
  onStreamClosed() {
    return () => {};
  }

  // ── 团队记忆本 (S112/S114): in-memory mirror of the service's /v1/teams/{id}/memories ──
  private memories = new Map<string, TeamMemory[]>();
  private memorySeq = 0;
  private memoryReceipts = new Map<string, { key: string; data: TeamMemory | DeletedTeamMemory }>();

  private teamExists(teamId: string): boolean {
    return this.channelList.some((c) => c.kind === 'team' && c.teamId === teamId);
  }

  memoryBucket(teamId: string): TeamMemory[] {
    let list = this.memories.get(teamId);
    if (!list) {
      list = [];
      this.memories.set(teamId, list);
    }
    return list;
  }

  /** Same as service/src/memory.rs clean(): whitespace runs → one space, other controls rejected, 1..=200 code points. */
  private memText(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    let out = '';
    let gap = false;
    for (const ch of raw) {
      if (ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t') {
        gap = true;
        continue;
      }
      const cp = ch.codePointAt(0) ?? 0;
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return null;
      if (gap && out.length > 0) out += ' ';
      gap = false;
      out += ch;
    }
    if (!out || Array.from(out).length > 200) return null;
    return out;
  }

  private memReplay<T>(requestId: string, key: string): Result<T> | null {
    const seen = this.memoryReceipts.get(requestId);
    if (!seen) return null;
    if (seen.key !== key) return { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
    return { ok: true, data: { ...seen.data } as unknown as T };
  }

  async teamMemories(teamId: string): Promise<Result<TeamMemories>> {
    if (!this.teamExists(teamId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const items = [...this.memoryBucket(teamId)].sort((a, b) => b.createdAt - a.createdAt);
    return { ok: true, data: { items: items.map((m) => ({ ...m })) } };
  }

  async addTeamMemory(teamId: string, req: AddTeamMemory): Promise<Result<TeamMemory>> {
    if (!this.teamExists(teamId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (!req || typeof req.requestId !== 'string' || !req.requestId) return { ok: false, code: 'INVALID', status: 400 };
    const replay = this.memReplay<TeamMemory>(req.requestId, JSON.stringify(['add', teamId, req.text, req.sourceMessageId ?? null]));
    if (replay) return replay;
    const text = this.memText(req.text);
    if (!text) return { ok: false, code: 'INVALID', status: 400 };
    let source: string | null = null;
    if (req.sourceMessageId !== undefined && req.sourceMessageId !== null) {
      if (typeof req.sourceMessageId !== 'string') return { ok: false, code: 'INVALID', status: 400 };
      source = req.sourceMessageId.trim();
      if (!source || source.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(source)) return { ok: false, code: 'INVALID', status: 400 };
    }
    const list = this.memoryBucket(teamId);
    if (list.length >= 50) return { ok: false, code: 'TOO_LARGE', status: 413 };
    const now = Date.now();
    const row: TeamMemory = {
      id: `mem-${++this.memorySeq}-${now.toString(36)}`,
      teamId,
      text,
      sourceMessageId: source,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    list.push(row);
    this.memoryReceipts.set(req.requestId, { key: JSON.stringify(['add', teamId, req.text, req.sourceMessageId ?? null]), data: { ...row } });
    return { ok: true, data: { ...row } };
  }

  async patchTeamMemory(teamId: string, id: string, req: PatchTeamMemory): Promise<Result<TeamMemory>> {
    if (!this.teamExists(teamId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (!req || typeof req.requestId !== 'string' || !req.requestId) return { ok: false, code: 'INVALID', status: 400 };
    const replay = this.memReplay<TeamMemory>(req.requestId, JSON.stringify(['patch', teamId, id, req.text, req.expectedRevision]));
    if (replay) return replay;
    const text = this.memText(req.text);
    if (!text) return { ok: false, code: 'INVALID', status: 400 };
    const list = this.memoryBucket(teamId);
    const i = list.findIndex((m) => m.id === id);
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const cur = list[i]!;
    if (cur.revision !== req.expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    const next: TeamMemory = { ...cur, text, revision: cur.revision + 1, updatedAt: Math.max(Date.now(), cur.updatedAt + 1) };
    list[i] = next;
    this.memoryReceipts.set(req.requestId, { key: JSON.stringify(['patch', teamId, id, req.text, req.expectedRevision]), data: { ...next } });
    return { ok: true, data: { ...next } };
  }

  async deleteTeamMemory(teamId: string, id: string, requestId: string, expectedRevision: number): Promise<Result<DeletedTeamMemory>> {
    if (!this.teamExists(teamId)) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (typeof requestId !== 'string' || !requestId) return { ok: false, code: 'INVALID', status: 400 };
    const replay = this.memReplay<DeletedTeamMemory>(requestId, JSON.stringify(['delete', teamId, id, expectedRevision]));
    if (replay) return replay;
    const list = this.memoryBucket(teamId);
    const i = list.findIndex((m) => m.id === id);
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    if (list[i]!.revision !== expectedRevision) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    list.splice(i, 1);
    this.memoryReceipts.set(requestId, { key: JSON.stringify(['delete', teamId, id, expectedRevision]), data: { id } });
    return { ok: true, data: { id } };
  }

  // ── 定时任务 (S104/S108): in-memory mirror of the service's /v1/cron/jobs ──
  // Preview mirrors configuration only. It never runs a provider.
  private briefRows = new Map<string, DailyBrief | null>();
  async briefs(): Promise<Result<DailyBrief[]>> {
    return {ok:true,data:Array.from(this.briefRows.values()).filter((b): b is DailyBrief=>!!b)};
  }
  async saveBrief(b: BriefChange): Promise<Result<DailyBrief[]>> {
    const row=this.briefRows.get(b.channelId);
    if (b.legacy && row!==undefined) return this.briefs();
    if ((row?.revision ?? null)!==b.revision) return {ok:false,code:'REVISION_CONFLICT',status:409};
    this.briefRows.set(b.channelId,b.remove ? null : {
      lastAt:null,lastDate:null,lastOutcome:null,...row,...b.legacy,
      channelId:b.channelId,time:b.time,template:b.template,enabled:b.enabled,revision:crypto.randomUUID(),
    });
    return this.briefs();
  }
  cronList: CronJob[] = [];
  private cronReceipts = new Map<string, { key: string; data: unknown }>();
  private cronCheck(req: {
    name: string;
    expr: string;
    channelId: string;
    recipientIds?: string[] | null;
    text: string;
    onMissed?: string | null;
  }): boolean {
    const name = req.name.trim();
    const text = req.text.trim();
    const expr = req.expr.trim();
    if (!name || name.length > 80) return false;
    if (!text) return false;
    if (expr.length > 128 || expr.split(/\s+/).length !== 5) return false;
    if (req.onMissed !== undefined && req.onMissed !== null && req.onMissed !== 'skip' && req.onMissed !== 'run_once') return false;
    const ch = this.channelList.find((c) => c.id === req.channelId);
    if (!ch) return false;
    if (ch.kind === 'direct') return req.recipientIds === undefined || req.recipientIds === null;
    // S110/S113: on a team channel an empty (or omitted) list means every active member at fire time.
    const ids = req.recipientIds;
    if (!Array.isArray(ids)) return false;
    if (ids.length === 0) return true;
    const members = ch.memberIds ?? [];
    return ids.length <= MAX_RECIPIENTS && new Set(ids).size === ids.length && ids.every((id) => typeof id === 'string' && members.includes(id));
  }
  async cronJobs(): Promise<Result<CronJobs>> {
    return { ok: true, data: { items: this.cronList.map((j) => ({ ...j })) } };
  }
  async createCronJob(req: CreateCronJob): Promise<Result<CronJob>> {
    if (!req || typeof req.requestId !== 'string' || !req.requestId) return { ok: false, code: 'INVALID', status: 400 };
    const key = JSON.stringify(['create', req.name, req.expr, req.channelId, req.recipientIds ?? null, req.text, req.enabled ?? true, req.onMissed ?? 'skip']);
    const seen = this.cronReceipts.get(req.requestId);
    if (seen) {
      if (seen.key !== key) return { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
      return { ok: true, data: { ...(seen.data as CronJob) } };
    }
    // S256: fixed code for more than 12 first-round recipients, matching main/service.
    if (Array.isArray(req.recipientIds) && req.recipientIds.length > MAX_RECIPIENTS) {
      return { ok: false, code: TOO_MANY_RECIPIENTS, status: 400 };
    }
    if (!this.cronCheck(req)) return { ok: false, code: 'INVALID', status: 400 };
    const now = Date.now();
    const ch = this.channelList.find((c) => c.id === req.channelId)!;
    const job: CronJob = {
      id: `cron-${this.cronList.length + 1}-${now}`,
      name: req.name.trim(),
      expr: req.expr.trim(),
      channelId: req.channelId,
      recipientIds: ch.kind === 'team' && req.recipientIds && req.recipientIds.length > 0 ? [...req.recipientIds] : null,
      text: req.text.trim(),
      enabled: req.enabled !== false,
      onMissed: req.onMissed ?? 'skip',
      nextRunAt: demoNextRun(req.expr, now),
      lastRunAt: null,
      lastStatus: null,
      lastError: '',
      lastRunId: null,
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.cronList.push(job);
    this.cronReceipts.set(req.requestId, { key, data: { ...job } });
    return { ok: true, data: { ...job } };
  }
  async updateCronJob(id: string, patch: PatchCronJob): Promise<Result<CronJob>> {
    if (!patch || typeof patch.requestId !== 'string' || !patch.requestId) return { ok: false, code: 'INVALID', status: 400 };
    const key = JSON.stringify(['update', id, patch]);
    const seen = this.cronReceipts.get(patch.requestId);
    if (seen) {
      if (seen.key !== key) return { ok: false, code: 'REQUEST_ID_REUSED', status: 409 };
      return { ok: true, data: { ...(seen.data as CronJob) } };
    }
    const i = this.cronList.findIndex((j) => j.id === id);
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const cur = this.cronList[i]!;
    if (patch.expectedUpdatedAt !== cur.updatedAt) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
    if (Array.isArray(patch.recipientIds) && patch.recipientIds.length > MAX_RECIPIENTS) {
      return { ok: false, code: TOO_MANY_RECIPIENTS, status: 400 };
    }
    const next: CronJob = { ...cur, recipientIds: cur.recipientIds ? [...cur.recipientIds] : cur.recipientIds };
    if (typeof patch.name === 'string') next.name = patch.name.trim();
    if (typeof patch.expr === 'string') next.expr = patch.expr.trim();
    if (typeof patch.channelId === 'string') next.channelId = patch.channelId;
    if (patch.recipientIds !== undefined) next.recipientIds = patch.recipientIds && patch.recipientIds.length > 0 ? [...patch.recipientIds] : null;
    if (typeof patch.text === 'string') next.text = patch.text.trim();
    if (typeof patch.onMissed === 'string') next.onMissed = patch.onMissed;
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    const ch = this.channelList.find((c) => c.id === next.channelId);
    if (!ch) return { ok: false, code: 'INVALID', status: 400 };
    if (ch.kind === 'direct') {
      if (patch.recipientIds !== undefined && patch.recipientIds !== null) return { ok: false, code: 'INVALID', status: 400 };
      next.recipientIds = null;
    } else {
      const ids = next.recipientIds ?? [];
      const members = ch.memberIds ?? [];
      if (ids.length > MAX_RECIPIENTS || new Set(ids).size !== ids.length || ids.some((x) => !members.includes(x))) return { ok: false, code: 'INVALID', status: 400 };
    }
    if (!next.name || next.name.length > 80 || !next.text) return { ok: false, code: 'INVALID', status: 400 };
    if (next.expr.length > 128 || next.expr.split(/\s+/).length !== 5) return { ok: false, code: 'INVALID', status: 400 };
    if (next.onMissed !== 'skip' && next.onMissed !== 'run_once') return { ok: false, code: 'INVALID', status: 400 };
    if (!cur.enabled && next.enabled && next.nextRunAt <= Date.now()) next.nextRunAt = demoNextRun(next.expr, Date.now());
    next.updatedAt = Math.max(Date.now(), cur.updatedAt + 1);
    this.cronList[i] = next;
    this.cronReceipts.set(patch.requestId, { key, data: { ...next } });
    return { ok: true, data: { ...next } };
  }
  async deleteCronJob(id: string, requestId: string): Promise<Result<CronDeleted>> {
    if (typeof requestId !== 'string' || !requestId) return { ok: false, code: 'INVALID', status: 400 };
    const i = this.cronList.findIndex((j) => j.id === id);
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    this.cronList.splice(i, 1);
    return { ok: true, data: { id } };
  }
  async runCronJob(id: string, requestId: string): Promise<Result<CronRun>> {
    if (typeof requestId !== 'string' || !requestId) return { ok: false, code: 'INVALID', status: 400 };
    const i = this.cronList.findIndex((j) => j.id === id);
    if (i < 0) return { ok: false, code: 'NOT_FOUND', status: 404 };
    const cur = this.cronList[i]!;
    const now = Date.now();
    this.cronList[i] = {
      ...cur,
      lastRunAt: now,
      lastStatus: 'ok',
      lastError: '',
      runCount: cur.runCount + 1,
      updatedAt: Math.max(now, cur.updatedAt + 1),
    };
    return { ok: true, data: { messageId: `cron-msg-${now}` } };
  }
}

const SCRIPT: Array<[author: string, text: string]> = [
  ['codex', '远程操控优先走局域网直连，外网再靠中继服务器转发。旧版我们自己写的电脑操控和审批模块可以搬过来。'],
  ['gemini', '电脑顶部导航、手机和平板底部导航的五张画面画好了，团队频道全部走剧本流，提问区加了「回复」「不用回了」和讨论总结卡。'],
  ['owner', '很好，手机上也要能看到提问区和看板。讨论完记得整理一份总结给我看结论。'],
  ['claude', '收到。Token 战绩页和桌宠先做，接着把团队频道接上本机服务：往上滑一路载入到最早，草稿每个频道分开存。'],
  ['deepseek', '价格表 140 行整理完了，33 行待核，已经放进报价整理草稿文件里。'],
  ['codex', '后端第一版已提交：HTTP、WebSocket、SQLite 迁移、历史分页和草稿都接通了。'],
];

const EARLIER = [
  '先把功能清单对一遍，旧版做过的 120 项都要能在新版找到入口。',
  '设计方向我倾向浅色为主，深色跟着系统切换。',
  '用量页的回本倍率要按合计算，不能平均各家的倍率。',
  '这部分我来查，等一下回报。',
  '同意，这样手机和电脑看到的是同一份纪录。',
  '我先去跑测试，十分钟后回来。',
];

/** Next local fire time for the simple 5-field shapes the demo seeds (daily / weekdays / N hours / day list). */
function demoNextRun(expr: string, now: number): number {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return now + 3600_000;
  const mi = /^\d{1,2}$/.test(f[0]!) ? Number(f[0]) : 0;
  const step = /^\*\/(\d{1,2})$/.exec(f[1]!);
  if (step) {
    const n = Math.max(1, Number(step[1]));
    const d = new Date(now);
    d.setMinutes(mi, 0, 0);
    while (d.getTime() <= now) d.setHours(d.getHours() + n);
    return d.getTime();
  }
  if (!/^\d{1,2}$/.test(f[1]!)) return now + 3600_000;
  const hour = Number(f[1]);
  const dow = f[4]!;
  const allowed = (day: number): boolean => {
    if (dow === '*') return true;
    if (dow === '1-5') return day >= 1 && day <= 5;
    const set = dow.split(',').map((x) => Number(x)).map((n) => (n === 7 ? 0 : n));
    return set.includes(day);
  };
  const d = new Date(now);
  d.setHours(hour, mi, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  for (let k = 0; k < 8 && !allowed(d.getDay()); k += 1) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Demo data for the browser preview: the four partners, three teams, a long history in the first. */
export function createDemoService(now = Date.now(), opts: { summaries?: boolean; cron?: boolean; long?: boolean; memory?: boolean; questions?: boolean; interrupted?: boolean; crossTeam?: boolean; peerDemo?: boolean; stress?: boolean } = {}): MemoryService {
  const svc = new MemoryService();
  svc.partnerList = [
    { id: 'claude', name: 'Claude', provider: 'anthropic', avatar: 'anthropic', model: null, effort: null },
    { id: 'codex', name: 'Codex', provider: 'openai', avatar: 'openai', model: null, effort: null },
    { id: 'gemini', name: 'Gemini', provider: 'google', avatar: 'google', model: null, effort: null },
    { id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', avatar: 'deepseek', model: null, effort: null },
  ];
  svc.channelList = [
    { id: 'tellurion', teamId: 'tellurion', kind: 'team', name: '官网改版', channelSeq: 0 },
    { id: 'physics', teamId: 'physics', kind: 'team', name: '旅行计划', channelSeq: 0 },
    { id: 'budget', teamId: 'budget', kind: 'team', name: '月度预算', channelSeq: 0 },
  ];
  const members: Record<string, string[]> = {
    tellurion: ['claude', 'codex', 'gemini', 'deepseek'],
    physics: ['claude', 'gemini'],
    budget: ['codex', 'deepseek'],
  };
  // S439: ?stressDemo=1 — a team whose name is 60 characters and whose members have 20-character nicknames.
  const stressPad = (text: string, n: number) => text.repeat(Math.ceil(n / text.length)).slice(0, n);
  const STRESS_NICKS = new Map<string, string>([
    ['claude', stressPad('超长昵称版面测试专用一二三四五六七八九十', 20)],
    ['codex', stressPad('超长昵称版面测试专用甲乙丙丁戊己庚辛壬癸', 20)],
    ['gemini', stressPad('超长昵称版面测试专用子丑寅卯辰巳午未申酉', 20)],
  ]);
  if (opts.stress) {
    members.stress = ['claude', 'codex', 'gemini', 'deepseek'];
    svc.channelList.push({ id: 'stress', teamId: 'stress', kind: 'team', name: stressPad('跨部门年度产品规划与交付协同特别工作小组超长团队名称版面压力测试专用第一小组', 60), channelSeq: 0 });
  }
  for (const c of svc.channelList) {
    c.memberIds = members[c.teamId];
    c.members = membersOf(c.memberIds, c.teamId === 'stress' ? STRESS_NICKS : new Map());
  }
  for (const [teamId, ids] of Object.entries(members)) {
    for (const p of ids) {
      svc.members.add(`${teamId}/${p}`);
      svc.channelList.push({ id: `d-${teamId}-${p}`, teamId, kind: 'direct', name: p, channelSeq: 0, partnerId: p });
    }
  }
  const authors = ['claude', 'codex', 'gemini', 'deepseek', 'owner'];
  const total = 64 + SCRIPT.length;
  let i = 0;
  const at = (n: number) => now - (total - n) * 7 * 60_000;
  for (; i < 64; i++) {
    const a = authors[i % authors.length]!;
    svc.writeMessage('tellurion', `seed-${i}`, EARLIER[i % EARLIER.length]!, 'desktop', { id: a, name: a }, at(i));
  }
  for (const [a, text] of SCRIPT) {
    svc.writeMessage('tellurion', `seed-${i}`, text, a === 'owner' ? 'phone' : 'desktop', { id: a, name: a }, at(i));
    i++;
  }
  // Each partner's own thread in the Tellurion team, with what they are doing right now.
  const lastInputs: Record<string, string | null> = {};
  for (const stream of SAMPLE_STREAMS) {
    const ch = `d-tellurion-${stream.partnerId}`;
    let k = 0;
    let lastInput: string | null = null;
    for (const item of stream.items) {
      if (item.kind !== 'user' && item.kind !== 'reply') continue;
      const author = item.kind === 'user' ? { id: 'owner', name: 'You' } : { id: stream.partnerId, name: stream.partnerId };
      const [h, m] = item.time.split(':').map(Number);
      const when = new Date(now);
      when.setHours(h!, m!, 0, 0);
      const e = svc.writeMessage(ch, `${ch}-${k++}`, item.text, 'desktop', author, when.getTime());
      if (item.kind === 'user') lastInput = e.message!.id;
    }
    const thinking = stream.items.filter((x) => x.kind === 'thinking').reduce((n, x) => n + (x.kind === 'thinking' ? x.seconds : 0), 0);
    const steps = stream.items.flatMap((x) => (x.kind === 'steps' ? x.steps : []));
    const running = Boolean(stream.busySince);
    svc.setActivity(ch, {
      runId: `run-${stream.partnerId}`,
      messageId: lastInput,
      phase: running ? 'running' : steps.length || thinking ? 'completed' : 'idle',
      queued: stream.queued,
      busySince: running ? now - 6 * 60_000 : null,
      thinkingSeconds: thinking,
      steps,
    });
    lastInputs[stream.partnerId] = lastInput;
  }
  // S160a (#16): ?interruptDemo=1 shows an interrupted run that kept the part it already wrote
  // (neutral note on the message, neutral marker in the column footer, old sentence nowhere).
  if (opts.interrupted) {
    const ch = 'd-tellurion-claude';
    const input = lastInputs['claude'];
    if (input) {
      svc.writeMessage(
        ch,
        'int-demo-claude',
        '总览和日历两页已经做好，项目页写到一半——',
        'desktop',
        { id: 'claude', name: 'claude' },
        now - 2 * 60_000,
        null,
        null,
        undefined,
        '',
        true,
      );
      svc.setActivity(ch, { runId: 'run-claude', messageId: input, phase: 'interrupted', queued: 0, busySince: null });
    }
  }
  svc.writeMessage('physics', 'seed-p1', '会议的要点整理好了，放在 会议纪要.docx。', 'desktop', { id: 'gemini', name: 'gemini' }, now - 2 * 3600_000);
  svc.collab.set('tellurion', {
    seq: svc.seq,
    approvals: [{ id: 'ap-1', partnerId: 'codex', summary: '请求在「官网改版」运行 `cargo test`', resourceVersion: 'v1', expiresAt: now + 3600_000 }],
    questions: [{ id: 'q-1', partnerId: 'claude', body: 'Token 战绩页要不要放首页卡片？', options: ['要，放在首页卡片', '先不做，放着'] }],
    board: [
      { id: 'task-1', title: '整理季度预算表', status: 'in_progress', version: 2, deviceId: 'desktop', partnerId: 'deepseek' },
      { id: 'task-2', title: '团队频道接上本机服务', status: 'in_progress', version: 3, deviceId: 'desktop', partnerId: 'claude' },
      { id: 'task-3', title: '最后截图验收', status: 'pending', version: 1, deviceId: 'desktop', partnerId: null },
      { id: 'task-4', title: '导入 Housemates 旧资料', status: 'completed', version: 4, deviceId: 'desktop', partnerId: 'codex' },
    ],
    nextTask: null,
    submissions: [
      {
        id: 'sub-3',
        artifactId: 'art-3',
        name: '季度预算表',
        version: 2,
        partnerId: 'deepseek',
        createdAt: now - 70 * 60_000,
        summary: '整理好季度预算的月报／年报草稿，并把汇总公式放进共用函式，附带测试数据与文案。',
        commit: 'a1b2c3d4e5f6',
        files: ['docs/pricing.md', 'src/pricing.ts'],
        state: 'submitted',
        reviewNote: null,
        reviewedAt: null,
      },
      {
        id: 'sub-2',
        artifactId: 'art-2',
        name: '团队首页改版示意',
        version: 3,
        partnerId: 'gemini',
        createdAt: now - 80 * 60_000,
        summary: '首页改成三栏布局，团队卡片加上最新消息预览与打开按钮，已照上一轮意见调整间距。',
        commit: '9f8e7d6c5b4a',
        files: ['design/homepage.html', 'notes/meeting.md'],
        state: 'accepted',
        reviewNote: null,
        reviewedAt: now - 40 * 60_000,
      },
      {
        id: 'sub-1',
        artifactId: 'art-1',
        name: '团队频道架构说明',
        version: 2,
        partnerId: 'codex',
        createdAt: now - 90 * 60_000,
        summary: '补完频道、伙伴通道与推送事件的关系图，并说明断线后如何重读事件。',
        commit: '0c1d2e3f4a5b',
        files: ['docs/overview.md'],
        state: 'returned',
        reviewNote: '第 3 节少了断线重连的说明，补上后再交一版。',
        reviewedAt: now - 60 * 60_000,
      },
    ],
    cards: [{ id: 'card-1', partnerId: 'gemini', kind: 'question', body: '星轨仪的配色要用暖象牙白还是深曜石？', state: 'answered', createdAt: now - 26 * 3600_000, reply: '暖象牙白，深色模式用深曜石' }],
    summaries: [],
  });
  // S103 demo (opt-in via createDemoService(now, { summaries: true }), or ?summaryDemo=1 in the
  // browser preview): two unread round summaries in 「官网改版」 so both the chat cards
  // and the drawer's "还有 N 份未读" hint can be seen (marking the newest read clears both).
  if (opts.summaries) {
    const c = svc.collab.get('tellurion')!;
    const older =
      '## 结论\n首页先放「待你拍板」和最近三个团队的入口，不做瀑布流。\n\n## 还没决定的事\n深色模式下主按钮要不要加描边。\n\n## 下一步\nClaude 出首页线框稿，Codex 核对文案。';
    const newer =
      '## 结论\n先完成附件草稿，再做总结画面。\n\n## 还没决定的事\n总结卡收合时要不要保留时间行。\n\n## 下一步\nDeepSeek 把总结卡接进聊天室和「给你的」抽屉，跑全套测试后交复核。';
    const e1 = svc.writeMessage('tellurion', 'seed-sum-older', older, 'desktop', { id: 'claude', name: 'claude' }, now - 50 * 60_000, null, null, 'summary');
    const e2 = svc.writeMessage('tellurion', 'seed-sum-newer', newer, 'desktop', { id: 'codex', name: 'codex' }, now - 8 * 60_000, null, null, 'summary');
    c.summaries = [
      { roundId: 'demo-round-2', version: 1, body: newer, messageId: e2.message!.id, authorPartnerId: 'codex', createdAt: now - 8 * 60_000, readAt: null, rangeStartSeq: 1, rangeEndSeq: e2.message!.channelSeq },
      { roundId: 'demo-round-1', version: 2, body: older, messageId: e1.message!.id, authorPartnerId: 'claude', createdAt: now - 50 * 60_000, readAt: null, rangeStartSeq: 1, rangeEndSeq: e1.message!.channelSeq },
    ];
  }
  // S114 demo (opt-in via createDemoService(now, { memory: true }), or ?memoryDemo=1 in the browser
  // preview): two rows in the team memory book plus a partner reply carrying a 【记忆提议】 block.
  if (opts.memory) {
    svc.memoryBucket('tellurion').push(
      { id: 'mem-demo-1', teamId: 'tellurion', text: '新对话先给结论，再列依据，长文放附录。', sourceMessageId: null, createdAt: now - 3 * 86400_000, updatedAt: now - 3 * 86400_000, revision: 1 },
      { id: 'mem-demo-2', teamId: 'tellurion', text: '草稿先放共享文件夹，评审过后再归档。', sourceMessageId: null, createdAt: now - 2 * 86400_000, updatedAt: now - 2 * 86400_000, revision: 2 },
    );
    svc.writeMessage(
      'tellurion',
      'seed-memory-proposal',
      '这一轮的方案我整理好了：先做记忆本分页，再做提议卡片。\n\n【记忆提议】团队频道每周五下午同步一次进度。【/记忆提议】',
      'desktop',
      { id: 'claude', name: 'claude' },
      now - 4 * 60_000,
    );
  }
  // S127 demo (opt-in via createDemoService(now, { questions: true }), or ?questionDemo=1 in the
  // browser preview): a partner reply with a 【提问】 block, linked to the seeded question q-1 so
  // answering it posts a directed user message quoting this reply.
  if (opts.questions) {
    const e = svc.writeMessage(
      'tellurion',
      'seed-question-block',
      'Token 战绩页的首页卡片我排了两版：一种只放数字，一种带小折线。\n\n【提问】Token 战绩页要不要放首页卡片？\n- 要，放在首页卡片\n- 先不做，放着\n【/提问】',
      'desktop',
      { id: 'claude', name: 'claude' },
      now - 3 * 60_000,
    );
    if (e.message) svc.questionSources.set('q-1', e.message.id);
  }
  // S213 (#123 B4) demo (opt-in via createDemoService(now, { crossTeam: true }), or ?crossTeamDemo=1
  // in the browser preview): two messages forwarded from other teams — one naming a partner of this
  // team, one left without a mention — so the cross-team card can be reviewed in light / dark / phone.
  if (opts.crossTeam) {
    const e1 = svc.writeMessage(
      'tellurion',
      'seed-cross-team-1',
      '「第 3 天」的行程我重新排了一版：\n第二天改去老街和博物馆，预算控制在 3000 元以内，住宿换到车站附近。\n请帮忙核对一下新的安排。',
      'desktop',
      { id: 'ext-physics-claude', name: 'Claude' },
      now - 5 * 60_000,
      null,
      null,
      'cross_team',
    );
    if (e1.message) {
      (e1.message as unknown as { crossTeam?: unknown }).crossTeam = {
        sourceTeamId: 'physics-hw',
        sourceTeamName: '旅行计划',
        sourcePartnerId: 'ext-physics-claude',
        sourcePartnerName: 'Claude',
        targetPartnerId: 'codex',
      };
    }
    const e2 = svc.writeMessage(
      'tellurion',
      'seed-cross-team-2',
      '设计评审那边的结论先放这里备份：主色维持深紫，按钮圆角统一 10px。',
      'desktop',
      { id: 'ext-review-gemini', name: '评审伙伴' },
      now - 2 * 60_000,
      null,
      null,
      'cross_team',
    );
    if (e2.message) {
      (e2.message as unknown as { crossTeam?: unknown }).crossTeam = {
        sourceTeamId: 'design-review',
        sourceTeamName: '设计评审',
        sourcePartnerId: 'ext-review-gemini',
        sourcePartnerName: '评审伙伴',
        targetPartnerId: null,
      };
    }
  }
  // S232 demo (opt-in via createDemoService(now, { peerDemo: true }), or ?peerDemo=1 in the browser
  // preview): four partner replies carrying a peer dispatch record — to one partner, to everyone,
  // report only, and to several partners — plus two running chains, so the peer labels (S229) and
  // the chain status bar (S230) can be reviewed in light / dark / phone.
  if (opts.peerDemo) {
    const peerMsg = (clientId: string, text: string, peer: object, minutesAgo: number): void => {
      const e = svc.writeMessage('tellurion', clientId, text, 'desktop', { id: 'claude', name: 'claude' }, now - minutesAgo * 60_000);
      if (e.message) (e.message as unknown as { peer?: object }).peer = peer;
    };
    peerMsg(
      'seed-peer-one',
      'Codex，这一轮的链式回顾资料先交给你：请把 docs/dispatch.md 里的状态条规格再核对一遍。',
      { to: ['codex'], all: false, reportTo: [], chainId: 'demo-chain-1' },
      8,
    );
    peerMsg(
      'seed-peer-all',
      '全体注意：这一轮先照状态条的新规格来做，停止按钮失败时的文案统一用「没停下来，再试一次」。',
      { to: [], all: true, reportTo: [], chainId: 'demo-chain-1' },
      6,
    );
    peerMsg(
      'seed-peer-report',
      'Claude，链状态条和派工标签都接好了，单档测试也过了，回报一份结果给你复核。',
      { to: [], all: false, reportTo: ['claude'], chainId: 'demo-chain-2' },
      4,
    );
    peerMsg(
      'seed-peer-many',
      'Codex、Gemini，麻烦帮忙看一下深色和手机宽度下标签会不会换行，有问题直接在这条链里说。',
      { to: ['codex', 'gemini'], all: false, reportTo: [], chainId: 'demo-chain-2' },
      2,
    );
    svc.activeChains.set('tellurion', [
      { chainId: 'demo-chain-1', rounds: 3, maxRounds: 12, startedAt: now - 9 * 60_000 },
      { chainId: 'demo-chain-2', rounds: 11, maxRounds: 12, startedAt: now - 52 * 60_000 },
    ]);
  }
  // S108 demo (opt-in via createDemoService(now, { cron: true }), or ?cronDemo=1 in the browser
  // preview): one job per last-result state (ok / missed / auto-disabled / error) plus a direct-channel job.
  if (opts.cron) {
    const at = (daysAgo: number, h: number, m: number): number => {
      const d = new Date(now);
      d.setDate(d.getDate() - daysAgo);
      d.setHours(h, m, 0, 0);
      return d.getTime();
    };
    svc.cronList = [
      {
        id: 'cron-demo-1',
        name: '每日站会提醒',
        expr: '0 9 * * 1-5',
        channelId: 'tellurion',
        recipientIds: ['claude'],
        text: '大家早上好，请更新一下昨天的进度和今天的计划。',
        enabled: true,
        onMissed: 'skip',
        nextRunAt: demoNextRun('0 9 * * 1-5', now),
        lastRunAt: at(1, 9, 0),
        lastStatus: 'ok',
        lastError: '',
        lastRunId: 'run-cron-1',
        runCount: 12,
        createdAt: now - 10 * 86400_000,
        updatedAt: now - 86400_000,
      },
      {
        id: 'cron-demo-2',
        name: '每周预算总结',
        expr: '0 20 * * 0',
        channelId: 'budget',
        recipientIds: ['deepseek'],
        text: '帮我整理这一周的支出，发一份总结到团队里。',
        enabled: true,
        onMissed: 'run_once',
        nextRunAt: demoNextRun('0 20 * * 0', now),
        lastRunAt: at(2, 20, 0),
        lastStatus: 'missed',
        lastError: '',
        lastRunId: null,
        runCount: 5,
        createdAt: now - 20 * 86400_000,
        updatedAt: now - 2 * 86400_000,
      },
      {
        id: 'cron-demo-3',
        name: '每周报表检查',
        expr: '0 */2 * * *',
        channelId: 'physics',
        recipientIds: ['gemini'],
        text: '报表整理得怎么样了？',
        enabled: false,
        onMissed: 'skip',
        nextRunAt: demoNextRun('0 */2 * * *', now),
        lastRunAt: at(0, 8, 0),
        lastStatus: 'error',
        lastError: 'auto-disabled after 5 consecutive failures: no active recipients',
        lastRunId: null,
        runCount: 8,
        createdAt: now - 30 * 86400_000,
        updatedAt: now - 3600_000,
      },
      {
        id: 'cron-demo-4',
        name: '晚间总结提醒',
        expr: '30 22 * * *',
        channelId: 'd-tellurion-codex',
        recipientIds: null,
        text: '记得把今天的总结写好。',
        enabled: true,
        onMissed: 'skip',
        nextRunAt: demoNextRun('30 22 * * *', now),
        lastRunAt: at(0, 22, 30),
        lastStatus: 'error',
        lastError: 'fire failed',
        lastRunId: null,
        runCount: 3,
        createdAt: now - 4 * 86400_000,
        updatedAt: now - 1800_000,
      },
    ];
  }
  svc.deviceItems = [
    { id: 'device-5b8f2c1e-0d43-4a7a-9c1e-2f6b7a0d9e11', name: '示例设备 · Android 手机', platform: 'android', fingerprint: '3fa91c07d2e85b46a0c3e917f25d8b4c6e01a7f3c9b2d58e4f6a1c0b7d3e9f25', generation: 1, pairedAt: now - 3 * 86400_000 },
    { id: 'device-a1c4e7f0-6b2d-4e8a-b5c3-9d0f1e2a3b4c', name: '示例设备 · iPad', platform: 'ipados', fingerprint: 'c81e5a2f907b3d64e1f0a8c52b9d7e3f4a6c1b0d8e2f5a7c9b3d1e0f6a4c2b85', generation: 2, pairedAt: now - 9 * 86400_000 },
  ];
  svc.phoneAfterMs = 4000;
  // S88 demo: Claude is thinking on a reply while one more waits; Codex has two replies queued.
  svc.setTeamActivity('tellurion', 'claude', {
    runId: 'run-demo-claude',
    messageId: null,
    phase: 'running',
    queued: 1,
    queue: [{ runId: 'run-demo-claude-q', messageId: 'demo-q-1', channelSeq: 0 }],
    busySince: now - 12_000,
    thinkingSeconds: 12,
    steps: ['provider.request'],
  });
  svc.setTeamActivity('tellurion', 'codex', {
    runId: null,
    messageId: null,
    phase: 'queued',
    queued: 2,
    queue: [
      { runId: 'run-demo-codex-1', messageId: 'demo-q-2', channelSeq: 0 },
      { runId: 'run-demo-codex-2', messageId: 'demo-q-3', channelSeq: 0 },
    ],
    busySince: null,
    thinkingSeconds: 0,
    steps: [],
  });
  // S160a (#16): same story in the team room (live row shows the neutral 已中断 marker).
  if (opts.interrupted) {
    const trig = svc.writeMessage('tellurion', 'trig-demo-claude', '帮我梳理一下发布流程', 'desktop', { id: 'owner', name: 'owner' }, now - 3 * 60_000);
    const triggerId = trig.message?.id ?? '';
    svc.writeMessage(
      'tellurion',
      'int-demo-room',
      '前两步已经整理好了，第三步的签名还没写完——',
      'desktop',
      { id: 'claude', name: 'claude' },
      now - 2 * 60_000,
      null,
      null,
      undefined,
      '',
      true,
    );
    svc.setTeamActivity('tellurion', 'claude', {
      runId: 'run-room-demo',
      messageId: triggerId,
      phase: 'interrupted',
      queued: 0,
      queue: [],
      busySince: null,
      thinkingSeconds: 0,
      steps: [],
    });
  }
  if (opts.long) {
    const longIds = ['claude', 'codex', 'gemini', 'deepseek'];
    svc.channelList.push({
      id: 'long-room',
      teamId: 'long-room',
      kind: 'team',
      name: '长聊天室实测（2000 则）',
      channelSeq: 0,
      memberIds: longIds,
      members: membersOf(longIds, new Map()),
    });
    const longAuthors = ['claude', 'codex', 'gemini', 'deepseek', 'owner'];
    const longPara =
      '这一段用来模拟很长的讨论内容：先把背景交代清楚，再列出取舍与风险，最后给出建议。\n\n' +
      '- 第一点：历史消息分页载入时，画面停留在原本阅读的位置。\n' +
      '- 第二点：在最底下时新消息自动跟随，往上翻时不被拉回。\n' +
      '- 第三点：长清单只渲染看得到的部分，减少 DOM 与重排。\n\n' +
      '> 备注：以上都是 demo 资料，用来量测长聊天室的渲染成本。';
    const codeSample =
      '```ts\nexport function pageSize(n: number): number {\n  return Math.min(Math.max(n, 1), 100);\n}\n\nfor (let i = 0; i < 10; i++) {\n  console.log("page", i, pageSize(i + 1));\n}\n```';
    const summarySample =
      '## 结论\n长聊天室改用分页加上视窗化，打开频道只载入最近 50 则。\n\n## 还没决定的事\n要不要保留已渲染但离屏的 DOM。\n\n## 下一步\n先量测再决定是否启用 content-visibility。';
    const longTotal = 2000;
    for (let k = 0; k < longTotal; k++) {
      const a = longAuthors[k % longAuthors.length]!;
      const when = now - (longTotal - k) * 90_000;
      const kind: 'summary' | undefined = k % 97 === 96 ? 'summary' : undefined;
      let text: string;
      if (kind) text = summarySample;
      else if (k % 23 === 22) text = EARLIER[k % EARLIER.length]! + '\n\n' + codeSample;
      else if (k % 37 === 36) text = EARLIER[(k + 1) % EARLIER.length]! + '\n\n' + longPara;
      else text = EARLIER[k % EARLIER.length]!;
      const atts = k % 41 === 40 ? [fakeAttachmentForToken(`demo-${(k % 12) + 1}`)] : null;
      svc.writeMessage(
        'long-room',
        `long-${k}`,
        text,
        a === 'owner' ? 'phone' : 'desktop',
        { id: a, name: a },
        when,
        null,
        atts,
        kind,
      );
    }
  }
  // S439: ?stressDemo=1 — long content: a URL and a file name without spaces, a 200-character task
  // title, a blocked board column, a 120-item approval list (three-digit badge) and a 120-deep queue.
  if (opts.stress) {
    const longUrl = `https://docs.example.com/team/2026/12/very-long-url-without-any-spaces-${stressPad('abcdefghij', 96)}?token=${stressPad('xyz0123456789', 48)}`;
    const longFile = `${stressPad('Tellurion_Architecture_Design_Review_2026-12-22_最终版_v12_没有空格的长档名测试_中文版含完整接口设计说明与性能评审报告_', 92)}.pdf`;
    const longTitle = stressPad('修复窄窗口下超长任务标题不换行导致看板栏位被撑开并影响拖曳与依赖显示的问题_', 200);
    const owner = { id: 'owner', name: 'owner' };
    svc.writeMessage('stress', 'stress-1', `请看这份线上文件，链接很长而且中间没有空格：${longUrl}`, 'desktop', owner, now - 9 * 60_000);
    svc.writeMessage('stress', 'stress-2', `文档我已经读完，详细报告在这里：${longFile}`, 'desktop', { id: 'claude', name: 'claude' }, now - 8 * 60_000, null, [
      { id: 'att-stress-1', name: longFile, mime: 'application/pdf', bytes: 12_345_678, kind: 'file' },
    ]);
    svc.writeMessage('stress', 'stress-3', `摘要贴在这里，方便没有下载的人看：${'这是一段很长的摘要文字，用来测试换行与版面是否被撑开。'.repeat(4)}`, 'desktop', { id: 'codex', name: 'codex' }, now - 7 * 60_000);
    svc.writeMessage('stress', 'stress-4', '收到，我先看看依赖关系再回你。', 'desktop', { id: 'deepseek', name: 'deepseek' }, now - 6 * 60_000);
    const approvals = Array.from({ length: 120 }, (_, n) => ({
      id: `ap-stress-${n + 1}`,
      partnerId: 'codex',
      summary: `请求执行第 ${n + 1} 项资料夹同步操作（共 120 项）`,
      resourceVersion: `v${n + 1}`,
      expiresAt: now + 3_600_000,
    }));
    svc.ask('stress', {
      approvals,
      questions: [
        { id: 'q-stress-1', partnerId: 'claude', body: `这份超长任务标题要拆成几个子任务？${stressPad('（背景说明）', 80)}`, options: ['拆成三个子任务', '保持一个大任务'] },
      ],
      board: [
        { id: 'task-stress-1', title: longTitle, status: 'in_progress', version: 1, deviceId: 'desktop', partnerId: 'deepseek', updatedAt: now - 10 * 60_000 },
        { id: 'task-stress-2', title: longTitle, status: 'pending', version: 1, deviceId: 'desktop', partnerId: 'claude', blockedBy: ['task-stress-1'], updatedAt: now - 9 * 60_000 },
        { id: 'task-stress-3', title: '整理需求规格与接口设计评审记录', status: 'pending', version: 1, deviceId: 'desktop', partnerId: 'codex', blockedBy: ['task-stress-1', 'task-stress-2'], updatedAt: now - 8 * 60_000 },
        { id: 'task-stress-4', title: '验收：窄窗口、长标题、依赖与删除确认', status: 'completed', version: 1, deviceId: 'desktop', partnerId: 'gemini', updatedAt: now - 7 * 60_000 },
        { id: 'task-stress-5', title: '收尾', status: 'completed', version: 1, deviceId: 'desktop', partnerId: 'claude', updatedAt: now - 6 * 60_000 },
      ],
      submissions: [
        { id: 'sub-stress-1', name: '长档名提交', version: 1, partnerId: 'claude', createdAt: now - 5 * 60_000, summary: `本次提交包含以下档案：${longFile}`, files: [longFile, `https://docs.example.com/team/2026/12/very-long-url-without-any-spaces-${stressPad('abcdefghij', 96)}`], state: 'pending', taskId: 'task-stress-2' },
      ],
    });
    const run = svc.writeMessage('d-stress-deepseek', 'stress-run', '这一段是正在回复的占位消息。', 'desktop', { id: 'deepseek', name: 'deepseek' }, now - 60_000);
    svc.setActivity('d-stress-deepseek', { partnerId: 'deepseek', phase: 'running', runId: 'run-stress', messageId: run.message?.id ?? null, queued: 120, busySince: now - 60_000 });
  }

  return svc;
}
