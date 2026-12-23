import type { BriefChange, BriefFinish, BriefWork, DailyBrief } from './brief';
import type {
  ActivityPhase, QuotaPage,
  DevicePage, Invitation, PairingDecision, Device, RevokedDevice,
  PairDevice, DeviceChallenge, DeviceProof, DeviceIdentity, PhoneLane, PhoneInboxBatch, PhoneDirectory, PhoneCommand, PhoneReceipt,
  ControlProposal, ControlClaim, ControlTicket,
  Partner, CreatePartner, PatchPartner, DeletePartner, DeletedPartner, DeleteTeam, DeletedTeam, SetPartnerAccess, PartnerAccessReceipt,
  ForgetPartner, ForgottenPartner,
  DirectActivity, RunSteps, RunStepsPage, ImportRequest, ImportProgress, ChannelList, Draft, Event, EventPage, Health, MessagePage, PartnerList,
  SaveDraft, SendMessage, SetOverride, TeamOverride, CreateTeam, PatchTeam, SetTeamWorkspace, TeamResult, UsagePage, Collaboration, Answer, Decide, ReviewSubmission,
  ApprovalProposal, ApprovalCancel,
  FileEditRecord, FileEditRecorded, FileConflicts,
  SetTeamResponder, ResponderReply, StartResponderSummary, ResponderSummaryStart, CompleteResponderSummary,
  CreateTask, SetStatus, SetBlockedBy, Assign, ResumeTask, DeleteTask, ReorderTask, SetNickname, StartSummary, MarkSummaryRead,
  SearchPage, RemoteConnection, RemoteState, AttachmentUpload, AttachmentCreated, AttachmentMeta,
  CronJob, CronJobs, CreateCronJob, PatchCronJob, DeleteCronJob, RunCronJob, CronRun, CronDeleted,
  TeamMemory, TeamMemories, AddTeamMemory, PatchTeamMemory, DeleteTeamMemory, DeletedTeamMemory,
  TeamStopped, ChainActiveList, ChainStopped,
} from './index.js';

type Messages = `/v1/channels/${string}/messages`;
type DraftPath = `/v1/channels/${string}/draft`;
type OverridePath = `/v1/teams/${string}/overrides/${string}`;
type SearchPath = '/v1/search';

/** For Electron main only. Expose specific typed operations over IPC, never arbitrary paths. */
export type RemoteCleanupHost = Record<'cancelPendingRequest'|'clearInputQueue'|'releasePointer'|'stopView',
  (sessionId: string|null) => boolean | Promise<boolean>>;
export function finishRemoteCleanup(request:(path:string,method?:string,body?:unknown)=>Promise<unknown>, host:RemoteCleanupHost): Promise<boolean>;
export interface LocalClient {
  readonly closed?: Promise<void>;
  request(path: `/v1/internal/partner-health?after=${number}`): Promise<{ events: PartnerHealthEvent[]; running: string[] }>;
  request(path: '/v1/internal/partner-limits'): Promise<{partnerId:string; until:number; version:number}[]>;
  request(path: '/v1/internal/partner-limits/release', method:'POST', body:{partnerId:string; until:number; version:number}): Promise<boolean>;
  request(path: '/v1/internal/partner-daily-holds', method:'POST', body:{holds:{partnerId:string; until:number}[]}): Promise<number>;
  request(path: '/v1/internal/program-update', method:'POST', body:{partner:string; token:string; acquire:boolean}): Promise<boolean>;
  request(path: `/v1/internal/remote/ai/${string}/acquire`, method:'POST', body:Record<string,never>): Promise<string>;
  request(path: `/v1/internal/remote/ai/${string}/release`, method:'POST', body:{instance:string}): Promise<null>;
  request(path: '/v1/devices'): Promise<DevicePage>;
  request(path: '/v1/remote'): Promise<RemoteState>;
  request(path: '/v1/internal/remote/connections', method: 'POST', body: { deviceId: string; generation: number }): Promise<string>;
  request(path: `/v1/internal/remote/connections/${string}/state`): Promise<RemoteConnection>;
  request(path: `/v1/internal/remote/connections/${string}/ask`, method: 'POST', body: { control: boolean }): Promise<RemoteConnection>;
  request(path: `/v1/internal/remote/connections/${string}/close`, method: 'POST', body: Record<string, never>): Promise<null>;
  request(path: `/v1/internal/remote/connections/${string}/give-back`, method: 'POST', body: Record<string, never>): Promise<null>;
  request(path: `/v1/internal/remote/connections/${string}/input`, method: 'POST', body: { sessionId: string; seq: number; count: number; valid: boolean }): Promise<'approved' | 'duplicate' | 'revoked'>;
  request(path: `/v1/remote/requests/${string}/decision`, method: 'POST', body: { allow: boolean }): Promise<RemoteState>;
  request(path: `/v1/remote/sessions/${string}/take-back`, method: 'POST', body: Record<string, never>): Promise<RemoteState>;
  request(path: `/v1/remote/sessions/${string}/stop`, method: 'POST', body: Record<string, never>): Promise<RemoteState>;
  request(path: '/v1/pairings', method:'POST', body:Record<string,never>): Promise<Invitation>;
  request(path: `/v1/pairings/${string}/decision`, method:'POST', body:PairingDecision): Promise<{device: Device | null}>;
  request(path: `/v1/devices/${string}/revoke`, method:'POST', body:{expectedGeneration:number}): Promise<RevokedDevice>;
  // Simulated device-side routes. Never expose the local client or its token over the network.
  request(path: '/v1/device/invitation'): Promise<Omit<Invitation,'code'>>;
  request(path: '/v1/device/pair', method:'POST', body:PairDevice): Promise<{status:'pending'; fingerprint:string; expiresAt:number}>;
  request(path: '/v1/device/challenge', method:'POST', body:{fingerprint:string}): Promise<DeviceChallenge>;
  request(path: '/v1/device/prove', method:'POST', body:DeviceProof): Promise<DeviceIdentity>;
  request(path: '/v1/device/lanes'): Promise<PhoneLane[]>;
  request(path: `/v1/device/inbox/${string}`): Promise<PhoneInboxBatch>;
  request(path: `/v1/device/sections/${string}/${string}/${number}`): Promise<Record<string, unknown>[]>;
  request(path: '/v1/device/compose'): Promise<PhoneDirectory>;
  request(path: '/v1/device/write', method:'POST', body:PhoneCommand): Promise<PhoneReceipt>;
  request(path: '/v1/internal/control/propose', method:'POST', body:ControlProposal): Promise<ControlTicket>;
  request(path: '/v1/internal/control/claim' | '/v1/internal/control/cancel', method:'POST', body:ControlClaim): Promise<ControlTicket>;
  request(path: `/v1/channels/${string}/collaboration` | `/v1/channels/${string}/collaboration?afterTask=${string}` | `/v1/channels/${string}/collaboration?beforeSummary=${string}` | `/v1/channels/${string}/collaboration?afterTask=${string}&beforeSummary=${string}`): Promise<Collaboration>;
  request(path: `/v1/questions/${string}/answer`, method:'POST', body:Answer): Promise<Event>;
  request(path: `/v1/approvals/${string}/decision`, method:'POST', body:Decide): Promise<Event>;
  request(path: `/v1/submissions/${string}/review`, method:'POST', body:ReviewSubmission): Promise<Event>;
  request(path: `/v1/channels/${string}/tasks`, method:'POST', body:CreateTask): Promise<Event>;
  request(path: `/v1/tasks/${string}/status`, method:'POST', body:SetStatus): Promise<Event>;
  request(path: `/v1/tasks/${string}/blocked-by`, method:'POST', body:SetBlockedBy): Promise<Event>;
  request(path: `/v1/tasks/${string}/assign`, method:'POST', body:Assign): Promise<Event>;
  request(path: `/v1/tasks/${string}/resume`, method:'POST', body:ResumeTask): Promise<Event>;
  request(path: `/v1/tasks/${string}/delete`, method:'POST', body:DeleteTask): Promise<Event>;
  request(path: `/v1/tasks/${string}/reorder`, method:'POST', body:ReorderTask): Promise<Event>;
  request(path: `/v1/channels/${string}/summaries`, method:'POST', body:StartSummary): Promise<Event>;
  request(path: `/v1/channels/${string}/summaries/${string}/read`, method:'POST', body:MarkSummaryRead): Promise<Event>;
  request(path: `/v1/teams/${string}/member-permission`, method: 'PUT', body: import('./index').SetMemberPermission): Promise<TeamResult>;
  // S159: responder (progress questions + summaries written by a model).
  request(path: `/v1/teams/${string}/responder`, method: 'PUT', body: SetTeamResponder): Promise<TeamResult>;
  request(path: `/v1/channels/${string}/responder`, method: 'POST', body: ResponderReply): Promise<Event>;
  request(path: `/v1/channels/${string}/summaries/responder`, method: 'POST', body: StartResponderSummary): Promise<ResponderSummaryStart>;
  request(path: `/v1/channels/${string}/summaries/${string}/responder-complete`, method: 'POST', body: CompleteResponderSummary): Promise<Event>;
  request(path: '/v1/teams', method: 'POST', body: CreateTeam): Promise<TeamResult>;
  request(path: `/v1/teams/${string}`, method: 'PATCH', body: PatchTeam): Promise<TeamResult>;
  request(path: `/v1/teams/${string}`, method: 'DELETE', body: DeleteTeam): Promise<DeletedTeam>;
  // S147: set (or clear, dir=null) a team's workspace folder and file-permission mode ('ask'|'auto-edit').
  request(path: `/v1/teams/${string}/workspace`, method: 'PUT', body: SetTeamWorkspace): Promise<TeamResult>;
  // S147: generic CLI approval handoff (main process only; desktop control keeps its own routes).
  request(path: '/v1/internal/approvals/record', method: 'POST', body: import('./index').RecordCommand): Promise<boolean>;
  request(path: `/v1/channels/${string}/command-records`): Promise<import('./index').CommandRecord[]>;
  request(path: '/v1/internal/approvals/propose', method: 'POST', body: ApprovalProposal): Promise<ControlTicket>;
  request(path: `/v1/internal/approvals/${string}/cancel`, method: 'POST', body: ApprovalCancel): Promise<ControlTicket>;
  // 1b #20: workspace file edit ledger (main process only; dispatch-enabled local runs).
  request(path: '/v1/internal/file-edits', method: 'POST', body: FileEditRecord): Promise<FileEditRecorded>;
  request(path: '/v1/internal/file-edits/check', method: 'POST', body: FileEditRecord): Promise<FileConflicts>;
  request(path: `/v1/teams/${string}/members/${string}/forget`, method: 'POST', body: ForgetPartner): Promise<ForgottenPartner>;
  request(path: `/v1/teams/${string}/members/${string}/nickname`, method: 'PUT', body: SetNickname): Promise<Event>;
  request(path: `/v1/teams/${string}/memories`): Promise<TeamMemories>;
  request(path: `/v1/teams/${string}/memories`, method: 'POST', body: AddTeamMemory): Promise<TeamMemory>;
  request(path: `/v1/teams/${string}/memories/${string}`, method: 'PATCH', body: PatchTeamMemory): Promise<TeamMemory>;
  request(path: `/v1/teams/${string}/memories/${string}`, method: 'DELETE', body: DeleteTeamMemory): Promise<DeletedTeamMemory>;
  request(path: `/v1/teams/${string}/stop`, method: 'POST'): Promise<TeamStopped>;
  request(path: `/v1/channels/${string}/activities`): Promise<DirectActivity[]>;
  request(path: `/v1/channels/${string}/chains/active`): Promise<ChainActiveList>;
  request(path: `/v1/channels/${string}/chains/${string}/stop`, method: 'POST', body: Record<string, never>): Promise<ChainStopped>;
  request(path: `/v1/channels/${string}/steps?replyIds=${string}`): Promise<RunStepsPage>;
  request(path: `/v1/runs/${string}/interrupt`, method:'POST'): Promise<DirectActivity>;
  request(path: `/v1/runs/${string}/prioritize`, method:'POST'): Promise<DirectActivity>;
  request(path: '/v1/usage/daily'): Promise<UsagePage>;
  request(path: '/v1/quota'): Promise<QuotaPage>;
  request(path: '/v1/imports/housemates', method: 'POST', body: ImportRequest): Promise<ImportProgress>;
  request(path: `/v1/imports/housemates/${string}`): Promise<ImportProgress>;
  request(path: '/v1/health'): Promise<Health>;
  request(path: '/v1/partners'): Promise<PartnerList>;
  request(path: '/v1/partners/access', method: 'POST', body: SetPartnerAccess): Promise<PartnerAccessReceipt>;
  request(path: '/v1/partners', method: 'POST', body: CreatePartner): Promise<Partner>;
  request(path: `/v1/partners/${string}`, method: 'PATCH', body: PatchPartner): Promise<Partner>;
  request(path: `/v1/partners/${string}`, method: 'DELETE', body: DeletePartner): Promise<DeletedPartner>;
  // S104: cron jobs. No cron events in v1: read the list on open and reload after every action.
  request(path: '/v1/cron/jobs'): Promise<CronJobs>;
  request(path: '/v1/cron/briefs'): Promise<DailyBrief[]>;
  request(path: '/v1/cron/briefs', method: 'POST', body: BriefChange): Promise<DailyBrief[]>;
  request(path: '/v1/internal/briefs/claim', method: 'POST', body: Record<string, never>): Promise<BriefWork | null>;
  request(path: '/v1/internal/briefs/finish', method: 'POST', body: BriefFinish): Promise<boolean>;
  request(path: '/v1/cron/jobs', method: 'POST', body: CreateCronJob): Promise<CronJob>;
  request(path: `/v1/cron/jobs/${string}`, method: 'PATCH', body: PatchCronJob): Promise<CronJob>;
  request(path: `/v1/cron/jobs/${string}`, method: 'DELETE', body: DeleteCronJob): Promise<CronDeleted>;
  request(path: `/v1/cron/jobs/${string}/run`, method: 'POST', body: RunCronJob): Promise<CronRun>;
  request(path: '/v1/channels'): Promise<ChannelList>;
  request(path: '/v1/channels?archived=true'): Promise<ChannelList>;
  request(path: Messages | `${Messages}?${string}`): Promise<MessagePage>;
  request(path: Messages, method: 'POST', body: SendMessage): Promise<Event>;
  request(path: `${Messages}/by-request/${string}`): Promise<Event | null>;
  request(path: SearchPath | `${SearchPath}?${string}`): Promise<SearchPage>;
  request(path: `/v1/channels/${string}/activity`): Promise<DirectActivity>;
  request(path: DraftPath): Promise<Draft>;
  request(path: DraftPath, method: 'PUT', body: SaveDraft): Promise<Event>;
  request(path: OverridePath): Promise<TeamOverride>;
  request(path: OverridePath, method: 'PUT', body: SetOverride): Promise<Event>;
  request(path: `/v1/events?after=${number}${string}`): Promise<EventPage>;
  request(path: '/v1/attachments', method: 'POST', body: AttachmentUpload): Promise<AttachmentCreated>;
  uploadBlob(path: `/v1/attachments/${string}/blob`, bytes: Uint8Array): Promise<AttachmentCreated>;
  /** GET /v1/attachments/{id}/content: raw bytes, ≤ 20 MiB or one aligned 1 MiB chunk for saving; rejects NOT_FOUND / TOO_LARGE / UNAVAILABLE. */
  attachmentContent(id: string, partOffset?: number): Promise<Uint8Array>;
  /** GET /v1/attachments/{id}: metadata only (id, name, mime, bytes), never the storage path; rejects NOT_FOUND / UNAVAILABLE. */
  attachmentMeta(id: string): Promise<AttachmentMeta>;
  subscribe(after: number, onEvent: (event: Event) => void): WebSocket;
  /** 1b 4.2: inject a mid-turn user line into a running Claude workspace run of that channel/partner. */
  sendToRun(channelId: string, partnerId: string, text: string): { injected: boolean };
  /** 1b 4.2: partner ids that currently have a running Claude workspace run in this channel. */
  activePartners(channelId: string): string[];
  stop(): Promise<void>;
}

/** Renderer -> main only. Never forward this object to the local service or log it. */
export interface ApiConnectionTest {
  partnerId?: string;
  baseUrl: string;
  model?: string;
  apiKey?: string;
}
export interface ApiConnectionResult {
  via: 'models' | 'chat';
  models: string[];
}

export interface ProviderSettings {
  geminiCatalog?: import('./providers.mjs').ProviderRunConfig['geminiCatalog'];
  path?: string;
  apiKey?: string;
  model?: string;
  effort?: string;
  billing?: 'api'|'subscription';
}
export type Providers = Partial<Record<'claude'|'codex'|'gemini'|'deepseek', ProviderSettings>> & {
  resolveAcp?(id: string): string | null;
  /** Main process only, called with the current registry entry at dispatch time. */
  partnerKey?(id: import('./apiEndpoint.mjs').CustomId, baseUrl: string): string | null;
  /**
   * Main process only. Called for `claude` / `codex` CLI runs after the temporary cwd is
   * created and before the CLI is spawned; non-null `args` are appended after the existing
   * arguments (before codex's final `-`). Absent or null leaves the arguments unchanged.
   */
  prepareRun?(id: 'claude'|'codex', cwd: string, job?: import('./providers.mjs').ProviderJob): Promise<import('./providers.mjs').PreparedRun | null>;
  /** Trusted desktop preference, checked before running and before committing a channel reply. */
  allowPeerMentions?(partnerId: string): Promise<boolean>;
  /**
   * S219 main process only. In-process team tools for DeepSeek / custom API partners in team
   * channels (team_system_status, list_teams, send_team_message) inside protocol/apiToolLoop.
   * Called by dispatch.mjs only when no desktop control lease supplied tools; null = text-only.
   */
  apiTeamTools?(job: import('./providers.mjs').ProviderJob, signal?: AbortSignal): Promise<{
    tools(): readonly unknown[]; run(calls: readonly unknown[], signal?: AbortSignal): Promise<unknown[]>; stop(): void; readonly stopped: boolean;
  } | null>;
  /**
   * S221 main process only. "带上我自己的 Claude 设置" switch: when it resolves `true`, Claude
   * CLI runs on this dispatch drop the isolated `--setting-sources project,local` and read the
   * user's own Claude settings / CLAUDE.md / skills / plugins. Read on every run; absent,
   * false, throwing or non-boolean keeps the isolated arguments. Codex / Gemini / API ignore it.
   */
  claudeUserSettings?(): boolean | Promise<boolean>;
  /**
   * S323 main process only.「关于我」: the user's self-introduction text (<userData>/about-me.json),
   * re-read on every run by dispatch.mjs and attached as a「关于使用者」paragraph by promptRules.
   * Blank, whitespace-only, throwing or non-string = nothing attached (summary runs never get it).
   * Local only: never written into CLAUDE.md / AGENTS.md or ~/.claude / ~/.codex.
   */
  aboutUser?(): string | Promise<string>;
  /**
   * S347 main process only. Raw bytes of one attachment row (`GET /v1/attachments/{id}/content`).
   * Called by dispatch.mjs only for Claude / Codex runs that carry image attachments; providers.mjs
   * turns the bytes into a Claude image content block or Codex --image / app-server localImage.
   * Absent, rejecting, empty or more than MAX_IMAGE_BYTES bytes falls back to「这张图你看不到」.
   */
  attachmentContent?(id: string): Promise<Uint8Array> | Uint8Array;
  /**
   * S344d main process only. 多账号：called by dispatch.mjs for `claude` / `codex` CLI runs before
   * the CLI is spawned; returns the extra environment for the active account
   * (`CLAUDE_CONFIG_DIR` for claude, `CODEX_HOME` for codex). `null` = 系统默认 (inject nothing).
   * Throwing, non-object, or keys outside the provider's own one are ignored (sanitizeAccountEnv).
   */
  accountEnv?(partnerId: string): Record<string, string> | null | Promise<Record<string, string> | null>;
  /** Read per eligible reply. Never derived from a message, tool or model name alone. */
  codexFast?(model: string, teamId: string): boolean | Promise<boolean>;
  /**
   * S415 main process only. Codex 原生聊天记录（②③）: called by dispatch.mjs for codex reply /
   * goal runs on every run; returns the per-run plan (title, mapping accessors) or null for
   * mode 'off' (and on any failure). Absent / null / throwing = ① 仅临时, identical to before.
   */
  codexHistory?(job: import('./providers.mjs').ProviderJob, home: string | null): import('./providers.mjs').CodexHistoryPlan | null | Promise<import('./providers.mjs').CodexHistoryPlan | null>;
  /**
   * S147 main process only. Ask the desktop user to allow/deny one workspace CLI action
   * (creates a generic approval card, waits for svc:decide / timeout / abort).
   * Resolves 'allowed' | 'denied' | 'timeout' | 'cancelled'. Absent in tests.
   */
  autoEdit?(scope: {partnerId: string; channelId: string; root: string}): Promise<boolean>;
  onCommandEnd?(runId: string): void;
  onCommandDisconnect?(): void;
  approve?(input: { runId: string; operation: string; command?: string; cwd?: string; scope?: {partnerId:string;channelId:string;root:string}; summary: string; callId?: string; ttlMs?: number; signal?: AbortSignal }): Promise<'allowed'|'denied'|'timeout'|'cancelled'>;
  /**
   * S148 main process only. Pre-run re-check of a claimed job's team workspace folder
   * (realpath + isDirectory + forbiddenDirReason; app/src/main/workspace.ts is the single source).
   * `{ ok: true, path }` carries the canonical realpath used as cwd; `{ ok: false }` fails the run.
   */
  workspaceCheck?(dir: string): { ok: true; path: string } | { ok: false; code: 'INVALID_DIR'|'NOT_FOUND'|'NOT_DIR'|'SYSTEM_DIR' };
  /** Save scoped Office originals after authorization and before file changes. */
  onWork?(input: import('./providers.mjs').WorkUpdate): void;
  checkpoint?(input: import('./providers.mjs').WorkspaceChangeContext): Promise<import('./providers.mjs').WorkspaceCheckpoint>;
  /** 1b #20 main process only. Map a CLI file path onto the team workspace realpath. */
  workspaceResolve?(workspaceRealDir: string, rawPath: string): { ok: true; rel: string; abs: string } | { ok: false; code: string };
  /** 1b #20 main process only. Workspace file edit ledger used for collision warnings. */
  fileEdits?: {
    record(input: { runId: string; paths: string[] }): Promise<unknown>;
    check?(input: { runId: string; paths: string[] }): Promise<{ conflicts: { path: string; partnerId: string; partnerName?: string | null; minutesAgo: number }[] }>;
  };
};
/** Trusted parent only. A reserved request ID identifies work requiring a fresh in-memory grant. */
export interface ControlJob {
  runId: string; requestId: string; partnerId: string; channelId: string; text: string;
  partner?: Partner;
}
export interface ControlLease {
  tools: { tools(): readonly unknown[]; run(calls: readonly unknown[], signal?: AbortSignal): Promise<unknown[]>; stop(): void; readonly stopped: boolean };
  signal: AbortSignal;
  close(): void;
}
export type StartControl = (job: ControlJob, signal: AbortSignal) => ControlLease;
export function startLocal(executable: string, profile: string, options?: { demo?: boolean; providers?: Providers; quotaOnly?: Pick<Providers, 'claude' | 'codex' | 'gemini'>; control?: StartControl; remoteCleanup?: RemoteCleanupHost }): Promise<LocalClient>;

export interface PartnerHealthEvent {
  seq: number; at: number; channelId: string; partnerId: string; runId: string;
  phase: ActivityPhase; evidence: 'reply' | 'login' | 'disconnected' | 'none';
}
