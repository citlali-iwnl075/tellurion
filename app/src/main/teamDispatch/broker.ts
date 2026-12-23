// S224 (#137): loopback broker for the `tellurion_team` MCP child (peer dispatch, D2).
//
// Same threat model as the cross-team broker (S206) and the image-generation broker (S195):
// - The main process listens on 127.0.0.1 with an ephemeral port. The stdio child only gets
//   the loopback URL and a random per-run token through its environment. The token is bound
//   to { cwd, runId, channelId, partnerId }; every request must repeat the cwd it believes
//   it runs in and a mismatch answers 403. runId / channelId / partnerId are NEVER read from
//   the request body: unknown body keys (including those three) are rejected with INVALID.
// - Every request re-reads the per-partner tool switches from `toolDeliverySettings`; if
//   `teamDispatch` was switched off (or the file became unreadable) the broker answers
//   `UNAVAILABLE` immediately.
// - The child can only ask to queue one plain-text message (`to`: partner name, "all" or
//   "auto"; optional `prefer` only with "auto"). It never sees channel content or other runs.
// - S224 is developed before the Rust route (`/v1/internal/team/send`, owner: partner 1).
//   The default `send` returns the explicit error code `UNAVAILABLE` (never a fake success);
//   the real mapping lives in `createServiceTeamDispatchSend` and is unit-tested with a fake
//   `request`, so service.ts only has to keep wiring it in.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import {
  TEAM_DISPATCH_PREFER_MAX,
  isTeamDispatchBrokerCode,
  isTeamDispatchErrorCode,
  normalizeTeamDispatchGoalViewData,
  normalizeTeamDispatchProposalResult,
  normalizeTeamDispatchSendData,
  normalizeTeamDispatchTask,
  normalizeTeamDispatchTaskData,
  normalizeTeamDispatchTaskListData,
  parseTeamDispatchGoalArgs,
  parseTeamDispatchProposalArgs,
  parseTeamDispatchReviewArgs,
  parseTeamDispatchSendArgs,
  parseTeamDispatchTaskArgs,
  type TeamDispatchErrorCode,
  type TeamDispatchGoalView,
  type TeamDispatchPartnerRef,
  type TeamDispatchPicked,
  type TeamDispatchProposalArgs,
  type TeamDispatchProposalResult,
  type TeamDispatchReviewArgs,
  type TeamDispatchReviewData,
  type TeamDispatchSendData,
  type TeamDispatchTaskArgs,
  type TeamDispatchTaskData,
  type TeamDispatchTaskListData,
  type TeamDispatchTaskOp,
} from '../../shared/teamDispatch/tool';
import { isToolDeliveryPartner } from '../../shared/toolDelivery/types';
import type { ToolDeliverySettingsStore } from '../toolDeliverySettings';

export const TEAM_DISPATCH_BROKER_SEND_PATH = '/v1/send';
/** S225: task-board path on the same loopback broker (`task_list` / `task_create` / `task_update`). */
export const TEAM_DISPATCH_BROKER_TASKS_PATH = '/v1/tasks';
/** S234 (G2a): goal-board path on the same loopback broker (`goal_view`). */
export const TEAM_DISPATCH_BROKER_GOAL_PATH = '/v1/goal';
/** S234b (G1b): task review path on the same loopback broker (`task_review`). */
export const TEAM_DISPATCH_BROKER_REVIEW_PATH = '/v1/review';
/** S234b (G1b): change-proposal path on the same loopback broker (`task_propose_change`). */
export const TEAM_DISPATCH_BROKER_PROPOSAL_PATH = '/v1/proposal';
export const TEAM_DISPATCH_BROKER_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
export const TEAM_DISPATCH_BROKER_MAX_TOKENS = 32;
/** 4000 characters can be up to 12-16 KiB in UTF-8 plus JSON overhead. */
export const TEAM_DISPATCH_BROKER_MAX_BODY_BYTES = 64 * 1024;
export const TEAM_DISPATCH_SERVICE_SEND_PATH = '/v1/internal/team/send';
export const TEAM_DISPATCH_SERVICE_TASKS_PATH = '/v1/internal/team/tasks';
export const TEAM_DISPATCH_SERVICE_GOAL_PATH = '/v1/internal/team/goal';
export const TEAM_DISPATCH_SERVICE_REVIEW_PATH = '/v1/internal/team/review';
export const TEAM_DISPATCH_SERVICE_PROPOSAL_PATH = '/v1/internal/team/proposal';

export type TeamDispatchBrokerCode = TeamDispatchErrorCode | 'UNAVAILABLE';

export interface TeamDispatchIssueContext {
  cwd: string;
  runId: string;
  channelId: string;
  partnerId: string;
}

export interface TeamDispatchSendInput {
  runId: string;
  channelId: string;
  partnerId: string;
  to: string;
  message: string;
  prefer?: string[];
}

export type TeamDispatchSendOutcome =
  | { ok: true; data: TeamDispatchSendData }
  | { ok: false; code: TeamDispatchBrokerCode; partners?: unknown; task?: unknown };

/** Injectable seam for tests and the service wiring. */
export type TeamDispatchSend = (input: TeamDispatchSendInput) => Promise<TeamDispatchSendOutcome>;

/** S225: `{ runId, channelId, partnerId }` plus the validated task-board op arguments. */
export type TeamDispatchTaskInput = { runId: string; channelId: string; partnerId: string } & TeamDispatchTaskArgs;

export type TeamDispatchTaskOutcome =
  | { ok: true; data: TeamDispatchTaskListData | TeamDispatchTaskData }
  | { ok: false; code: TeamDispatchBrokerCode; partners?: unknown; task?: unknown };

/** Injectable seam for the task-board tools; default is explicit `UNAVAILABLE`. */
export type TeamDispatchTasks = (input: TeamDispatchTaskInput) => Promise<TeamDispatchTaskOutcome>;

/** S234 (G2a): `{ runId, channelId, partnerId }` for the goal-board view (`POST /v1/internal/team/goal`). */
export interface TeamDispatchGoalInput {
  runId: string;
  channelId: string;
  partnerId: string;
}

export type TeamDispatchGoalOutcome =
  | { ok: true; data: TeamDispatchGoalView }
  | { ok: false; code: TeamDispatchBrokerCode };

/** Injectable seam for the goal-board view; default is explicit `UNAVAILABLE`. */
export type TeamDispatchGoal = (input: TeamDispatchGoalInput) => Promise<TeamDispatchGoalOutcome>;

/** S234b (G1b): `{ runId, channelId, partnerId }` plus validated review arguments (`POST /v1/internal/team/review`). */
export type TeamDispatchReviewInput = { runId: string; channelId: string; partnerId: string } & TeamDispatchReviewArgs;

export type TeamDispatchReviewOutcome =
  | { ok: true; data: TeamDispatchReviewData }
  | { ok: false; code: TeamDispatchBrokerCode; task?: unknown };

/** Injectable seam for `task_review`; default is explicit `UNAVAILABLE`. */
export type TeamDispatchReview = (input: TeamDispatchReviewInput) => Promise<TeamDispatchReviewOutcome>;

/** S234b (G1b): `{ runId, channelId, partnerId }` plus validated proposal arguments (`POST /v1/internal/team/proposal`). */
export type TeamDispatchProposalInput = { runId: string; channelId: string; partnerId: string } & TeamDispatchProposalArgs;

export type TeamDispatchProposalOutcome =
  | { ok: true; data: TeamDispatchProposalResult }
  | { ok: false; code: TeamDispatchBrokerCode };

/** Injectable seam for `task_propose_change`; default is explicit `UNAVAILABLE`. */
export type TeamDispatchProposal = (input: TeamDispatchProposalInput) => Promise<TeamDispatchProposalOutcome>;

/** `(path, method, body) => Promise<json>`; in service.ts this lazily reads the current client. */
export type TeamDispatchRequest = (path: string, method: string, body: unknown) => Promise<unknown>;

export interface TeamDispatchBrokerOptions {
  /** Re-read on every request; `partner(partnerId).teamDispatch` must be true. */
  settings: Pick<ToolDeliverySettingsStore, 'partner'>;
  /** Default: explicit `UNAVAILABLE` until the service route is wired. Tests inject a fake. */
  send?: TeamDispatchSend;
  /** S225: `POST /v1/internal/team/tasks` seam; default returns `UNAVAILABLE`. */
  tasks?: TeamDispatchTasks;
  /** S234: `POST /v1/internal/team/goal` seam; default returns `UNAVAILABLE`. */
  goal?: TeamDispatchGoal;
  /** S234b: `POST /v1/internal/team/review` seam; default returns `UNAVAILABLE`. */
  review?: TeamDispatchReview;
  /** S234b: `POST /v1/internal/team/proposal` seam; default returns `UNAVAILABLE`. */
  proposal?: TeamDispatchProposal;
  now?: () => number;
  randomToken?: () => string;
  tokenTtlMs?: number;
  maxTokens?: number;
}

export interface TeamDispatchBroker {
  /** Base URL (`http://127.0.0.1:<port>`) once the loopback server is up; null before start. */
  readonly url: string | null;
  /** Start listening on 127.0.0.1:0 (idempotent); resolves with the base URL. */
  start(): Promise<string>;
  /** Mint a random token bound to the run context. Requires `start()` first for delivery. */
  issue(ctx: TeamDispatchIssueContext): string;
  revoke(token: string): void;
  dispose(): Promise<void>;
}

const TOKEN_RE = /^\S{16,256}$/;
const ID_RE = /^\S{1,128}$/;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function statusFor(code: TeamDispatchBrokerCode): number {
  switch (code) {
    case 'INVALID':
      return 400;
    case 'FORBIDDEN':
      return 403;
    case 'UNKNOWN_PARTNER':
    case 'NOT_FOUND':
      return 404;
    case 'NO_FREE_PARTNER':
    case 'REVISION_CONFLICT':
    case 'CHAIN_STOPPED':
    case 'CHAIN_LIMIT':
    case 'DEPTH_LIMIT':
      return 409;
    case 'RUN_LIMIT':
    case 'RATE_LIMIT':
      return 429;
    case 'UNAVAILABLE':
    default:
      return 503;
  }
}

function fail(
  res: ServerResponse,
  code: TeamDispatchBrokerCode,
  extra?: { partners?: unknown; task?: unknown },
): void {
  const body: Record<string, unknown> = { ok: false, code };
  if (extra?.partners !== undefined) body.partners = extra.partners;
  if (extra?.task !== undefined) body.task = extra.task;
  sendJson(res, statusFor(code), body);
}

/** Read the request body as UTF-8, resolving null as soon as it exceeds `max` bytes. */
function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > max) {
        settled = true;
        resolveBody(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

/** Only cwd + the tool arguments: runId / channelId / partnerId can never be spoofed. */
const SEND_BODY_KEYS = new Set(['cwd', 'to', 'message', 'prefer']);
/** Superset of every op's fields; `parseTeamDispatchTaskArgs` then enforces the per-op keys. */
const TASKS_BODY_KEYS = new Set([
  'cwd',
  'op',
  'status',
  'title',
  'description',
  'owner',
  'blockedBy',
  'parentId',
  'checklist',
  'note',
  'id',
  'expectedUpdatedAt',
]);
/** S234: goal view carries no tool arguments; only the cwd echo is allowed. */
const GOAL_BODY_KEYS = new Set(['cwd']);
/** S234b: review arguments; run identity never comes from the body. */
const REVIEW_BODY_KEYS = new Set(['cwd', 'id', 'verdict', 'note']);
/** S234b: change-proposal arguments; run identity never comes from the body. */
const PROPOSAL_BODY_KEYS = new Set(['cwd', 'id', 'field', 'to', 'reason', 'discussedBy']);

export interface TeamDispatchFailureExtras {
  code: TeamDispatchBrokerCode;
  partners?: unknown;
  task?: unknown;
}

function partnersOf(...sources: unknown[]): unknown {
  for (const source of sources) {
    if (isPlainObject(source) && source.partners !== undefined) return source.partners;
  }
  return undefined;
}

function taskOf(...sources: unknown[]): unknown {
  for (const source of sources) {
    if (isPlainObject(source) && source.task !== undefined) return source.task;
  }
  return undefined;
}

/** `send`/`tasks`/`goal`/`review`/`proposal`: which `/v1/internal/team/*` route failed. */
export type TeamDispatchFailureKind = 'send' | 'tasks' | 'goal' | 'review' | 'proposal';

/**
 * Translate a thrown service/client error (or an `{ error, status, partners?, task? }` body) into
 * the fixed broker error codes. Unknown errors collapse to `UNAVAILABLE`.
 */
export function teamDispatchFailureFromError(
  err: unknown,
  kind: TeamDispatchFailureKind = 'send',
): TeamDispatchFailureExtras {
  const record = isPlainObject(err) ? err : null;
  const body = record && isPlainObject(record.body) ? record.body : null;
  const candidates: unknown[] = [];
  if (typeof err === 'string') candidates.push(err);
  if (record) {
    candidates.push(record.error, record.code, record.message);
  }
  if (body) {
    candidates.push(body.error, body.code);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.trim();
    if (isTeamDispatchErrorCode(name)) {
      const partners = partnersOf(record, body);
      const task = taskOf(record, body);
      const failure: TeamDispatchFailureExtras = { code: name };
      if (partners !== undefined) failure.partners = partners;
      if (task !== undefined) failure.task = task;
      return failure;
    }
    if (name === 'UNAVAILABLE' || name === 'OFFLINE' || name === 'NOT_IMPLEMENTED' || name === 'FAILED') {
      return { code: 'UNAVAILABLE' };
    }
  }
  const status = record && typeof record.status === 'number' ? record.status : body && typeof body.status === 'number' ? body.status : undefined;
  const extras = (code: TeamDispatchBrokerCode): TeamDispatchFailureExtras => {
    const partners = partnersOf(record, body);
    const task = taskOf(record, body);
    const failure: TeamDispatchFailureExtras = { code };
    if (partners !== undefined) failure.partners = partners;
    if (task !== undefined) failure.task = task;
    return failure;
  };
  if (status === 400) return extras('INVALID');
  if (status === 401 || status === 403) return extras('FORBIDDEN');
  if (status === 404) {
    // goal: a 404 means the route is not live yet, not "card missing" / "unknown partner".
    return extras(kind === 'send' ? 'UNKNOWN_PARTNER' : kind === 'goal' ? 'UNAVAILABLE' : 'NOT_FOUND');
  }
  if (status === 409 && kind !== 'send' && kind !== 'goal') return extras('REVISION_CONFLICT');
  if (status === 429) return extras('RATE_LIMIT');
  if (status === 503) return extras('UNAVAILABLE');
  return extras('UNAVAILABLE');
}

/** A failure body may carry `{ error, status, partners? }` directly or nested in `body`. */
function looksLikeFailure(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.error === 'string' || typeof value.code === 'string') return true;
  if (isPlainObject(value.body) && (typeof value.body.error === 'string' || typeof value.body.code === 'string')) {
    return true;
  }
  const status = value.status;
  return typeof status === 'number' && status >= 400;
}

/**
 * The real call: `POST /v1/internal/team/send` with the six contract fields
 * `{ runId, channelId, partnerId, to, message, prefer? }`.
 * Success response: `{ queued: [{ partnerId, name }], picked: null | { partnerId, name, quotaUsed, quotaFresh } }`.
 * Failure response: `{ error, status, partners? }` (also accepted as code / thrown error code).
 */
export function createServiceTeamDispatchSend(request: TeamDispatchRequest): TeamDispatchSend {
  return async (input) => {
    const body: Record<string, unknown> = {
      runId: input.runId,
      channelId: input.channelId,
      partnerId: input.partnerId,
      to: input.to,
      message: input.message,
    };
    if (Array.isArray(input.prefer) && input.prefer.length > 0) body.prefer = input.prefer.slice(0, TEAM_DISPATCH_PREFER_MAX);
    let raw: unknown;
    try {
      raw = await request(TEAM_DISPATCH_SERVICE_SEND_PATH, 'POST', body);
    } catch (err) {
      return { ok: false, ...teamDispatchFailureFromError(err, 'send') };
    }
    if (looksLikeFailure(raw)) {
      return { ok: false, ...teamDispatchFailureFromError(raw, 'send') };
    }
    const data = normalizeTeamDispatchSendData(raw);
    if (data) return { ok: true, data };
    return { ok: false, code: 'UNAVAILABLE' };
  };
}

/**
 * S225: the real task-board call: `POST /v1/internal/team/tasks` with
 * `{ runId, channelId, partnerId, op, ...opFields }`.
 * Success: `{ tasks: [...] }` for list, `{ task }` for create/update.
 * Failure: `{ error, status, partners?, task? }` (also accepted as code / thrown error code).
 */
export function createServiceTeamDispatchTasks(request: TeamDispatchRequest): TeamDispatchTasks {
  return async (input) => {
    const body: Record<string, unknown> = {
      runId: input.runId,
      channelId: input.channelId,
      partnerId: input.partnerId,
      op: input.op,
    };
    if (input.op === 'list') {
      if (input.status !== undefined) body.status = input.status;
    } else if (input.op === 'create') {
      body.title = input.title;
      if (input.description !== undefined) body.description = input.description;
      if (input.owner !== undefined) body.owner = input.owner;
      if (input.blockedBy !== undefined) body.blockedBy = input.blockedBy.slice(0, 8);
      if (input.parentId !== undefined) body.parentId = input.parentId;
      if (input.checklist !== undefined) body.checklist = input.checklist;
    } else {
      body.id = input.id;
      body.expectedUpdatedAt = input.expectedUpdatedAt;
      if (input.status !== undefined) body.status = input.status;
      if (input.owner !== undefined) body.owner = input.owner;
      if (input.checklist !== undefined) body.checklist = input.checklist;
      if (input.note !== undefined) body.note = input.note;
    }
    let raw: unknown;
    try {
      raw = await request(TEAM_DISPATCH_SERVICE_TASKS_PATH, 'POST', body);
    } catch (err) {
      return { ok: false, ...teamDispatchFailureFromError(err, 'tasks') };
    }
    if (looksLikeFailure(raw)) {
      return { ok: false, ...teamDispatchFailureFromError(raw, 'tasks') };
    }
    if (input.op === 'list') {
      const data = normalizeTeamDispatchTaskListData(raw);
      if (data) return { ok: true, data };
      return { ok: false, code: 'UNAVAILABLE' };
    }
    const data = normalizeTeamDispatchTaskData(raw);
    if (data) return { ok: true, data };
    return { ok: false, code: 'UNAVAILABLE' };
  };
}

/**
 * S234 (G2a): the real goal-board call: `POST /v1/internal/team/goal` with
 * `{ runId, channelId, partnerId }`. Success: GoalView `{ goalTitle?, autopilot, tasks }`.
 * Failure: `{ error, status }` (also accepted as code / thrown error code).
 */
export function createServiceTeamDispatchGoal(request: TeamDispatchRequest): TeamDispatchGoal {
  return async (input) => {
    let raw: unknown;
    try {
      raw = await request(TEAM_DISPATCH_SERVICE_GOAL_PATH, 'POST', {
        runId: input.runId,
        channelId: input.channelId,
        partnerId: input.partnerId,
      });
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'goal');
      return { ok: false, code: failure.code };
    }
    if (looksLikeFailure(raw)) {
      const failure = teamDispatchFailureFromError(raw, 'goal');
      return { ok: false, code: failure.code };
    }
    const data = normalizeTeamDispatchGoalViewData(raw);
    if (data) return { ok: true, data };
    return { ok: false, code: 'UNAVAILABLE' };
  };
}

/**
 * S234b (G1b): the real review call: `POST /v1/internal/team/review` with
 * `{ runId, channelId, partnerId, id, verdict, note? }`. Success: `{ task }` (TeamTaskResult).
 * Failure: `{ error, status, task? }` (also accepted as code / thrown error code).
 */
export function createServiceTeamDispatchReview(request: TeamDispatchRequest): TeamDispatchReview {
  return async (input) => {
    const body: Record<string, unknown> = {
      runId: input.runId,
      channelId: input.channelId,
      partnerId: input.partnerId,
      id: input.id,
      verdict: input.verdict,
    };
    if (input.note !== undefined) body.note = input.note;
    let raw: unknown;
    try {
      raw = await request(TEAM_DISPATCH_SERVICE_REVIEW_PATH, 'POST', body);
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'review');
      return failure.task !== undefined ? { ok: false, code: failure.code, task: failure.task } : { ok: false, code: failure.code };
    }
    if (looksLikeFailure(raw)) {
      const failure = teamDispatchFailureFromError(raw, 'review');
      return failure.task !== undefined ? { ok: false, code: failure.code, task: failure.task } : { ok: false, code: failure.code };
    }
    const data = normalizeTeamDispatchTaskData(raw);
    if (data) return { ok: true, data };
    return { ok: false, code: 'UNAVAILABLE' };
  };
}

/**
 * S234b (G1b): the real change-proposal call: `POST /v1/internal/team/proposal` with
 * `{ runId, channelId, partnerId, id, field, to?, reason, discussedBy }`.
 * Success: `{ id, taskId, field }` (TeamProposalResult).
 * Failure: `{ error, status }` (also accepted as code / thrown error code).
 */
export function createServiceTeamDispatchProposal(request: TeamDispatchRequest): TeamDispatchProposal {
  return async (input) => {
    const body: Record<string, unknown> = {
      runId: input.runId,
      channelId: input.channelId,
      partnerId: input.partnerId,
      id: input.id,
      field: input.field,
      reason: input.reason,
      discussedBy: input.discussedBy,
    };
    if (input.to !== undefined) body.to = input.to;
    let raw: unknown;
    try {
      raw = await request(TEAM_DISPATCH_SERVICE_PROPOSAL_PATH, 'POST', body);
    } catch (err) {
      return { ok: false, code: teamDispatchFailureFromError(err, 'proposal').code };
    }
    if (looksLikeFailure(raw)) {
      return { ok: false, code: teamDispatchFailureFromError(raw, 'proposal').code };
    }
    const data = normalizeTeamDispatchProposalResult(raw);
    if (data) return { ok: true, data };
    return { ok: false, code: 'UNAVAILABLE' };
  };
}

function sanitizeFailure(outcome: { code: TeamDispatchBrokerCode; partners?: unknown; task?: unknown }): TeamDispatchSendOutcome {
  if (!isTeamDispatchBrokerCode(outcome.code)) return { ok: false, code: 'UNAVAILABLE' };
  return {
    ok: false,
    code: outcome.code,
    ...(outcome.partners !== undefined ? { partners: outcome.partners } : {}),
    ...(outcome.task !== undefined ? { task: outcome.task } : {}),
  };
}

function sanitizeOutcome(outcome: TeamDispatchSendOutcome): TeamDispatchSendOutcome {
  if (!outcome || typeof outcome !== 'object') return { ok: false, code: 'UNAVAILABLE' };
  if (outcome.ok === true) {
    const data = normalizeTeamDispatchSendData(outcome.data);
    return data ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE' };
  }
  if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
    return sanitizeFailure(outcome);
  }
  return { ok: false, code: 'UNAVAILABLE' };
}

interface TeamDispatchTokenEntry {
  cwd: string;
  runId: string;
  channelId: string;
  partnerId: string;
  issuedAt: number;
}

function sanitizeTaskOutcome(op: TeamDispatchTaskOp, outcome: TeamDispatchTaskOutcome): TeamDispatchTaskOutcome {
  if (!outcome || typeof outcome !== 'object') return { ok: false, code: 'UNAVAILABLE' };
  if (outcome.ok === true) {
    const data = op === 'list' ? normalizeTeamDispatchTaskListData(outcome.data) : normalizeTeamDispatchTaskData(outcome.data);
    return data ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE' };
  }
  if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
    const failure: { ok: false; code: TeamDispatchBrokerCode; partners?: unknown; task?: unknown } = {
      ok: false,
      code: outcome.code,
    };
    if (outcome.partners !== undefined) failure.partners = outcome.partners;
    if (outcome.task !== undefined) {
      const latest = normalizeTeamDispatchTask(outcome.task);
      if (latest !== null) failure.task = latest;
    }
    return failure;
  }
  return { ok: false, code: 'UNAVAILABLE' };
}

function sanitizeGoalOutcome(outcome: TeamDispatchGoalOutcome): TeamDispatchGoalOutcome {
  if (!outcome || typeof outcome !== 'object') return { ok: false, code: 'UNAVAILABLE' };
  if (outcome.ok === true) {
    const data = normalizeTeamDispatchGoalViewData(outcome.data);
    return data ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE' };
  }
  if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
    return { ok: false, code: outcome.code };
  }
  return { ok: false, code: 'UNAVAILABLE' };
}

function sanitizeReviewOutcome(outcome: TeamDispatchReviewOutcome): TeamDispatchReviewOutcome {
  if (!outcome || typeof outcome !== 'object') return { ok: false, code: 'UNAVAILABLE' };
  if (outcome.ok === true) {
    const data = normalizeTeamDispatchTaskData(outcome.data);
    return data ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE' };
  }
  if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
    const failure: { ok: false; code: TeamDispatchBrokerCode; task?: unknown } = { ok: false, code: outcome.code };
    if (outcome.task !== undefined) {
      const latest = normalizeTeamDispatchTask(outcome.task);
      if (latest !== null) failure.task = latest;
    }
    return failure;
  }
  return { ok: false, code: 'UNAVAILABLE' };
}

function sanitizeProposalOutcome(outcome: TeamDispatchProposalOutcome): TeamDispatchProposalOutcome {
  if (!outcome || typeof outcome !== 'object') return { ok: false, code: 'UNAVAILABLE' };
  if (outcome.ok === true) {
    const data = normalizeTeamDispatchProposalResult(outcome.data);
    return data ? { ok: true, data } : { ok: false, code: 'UNAVAILABLE' };
  }
  if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
    return { ok: false, code: outcome.code };
  }
  return { ok: false, code: 'UNAVAILABLE' };
}

function buildTaskInput(
  entry: { runId: string; channelId: string; partnerId: string },
  parsed: TeamDispatchTaskArgs,
): TeamDispatchTaskInput {
  const base = { runId: entry.runId, channelId: entry.channelId, partnerId: entry.partnerId };
  if (parsed.op === 'list') {
    return parsed.status !== undefined
      ? { ...base, op: 'list', status: parsed.status }
      : { ...base, op: 'list' };
  }
  if (parsed.op === 'create') {
    return {
      ...base,
      op: 'create',
      title: parsed.title,
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.owner !== undefined ? { owner: parsed.owner } : {}),
      ...(parsed.blockedBy !== undefined ? { blockedBy: parsed.blockedBy } : {}),
      ...(parsed.parentId !== undefined ? { parentId: parsed.parentId } : {}),
      ...(parsed.checklist !== undefined ? { checklist: parsed.checklist } : {}),
    };
  }
  return {
    ...base,
    op: 'update',
    id: parsed.id,
    expectedUpdatedAt: parsed.expectedUpdatedAt,
    ...(parsed.status !== undefined ? { status: parsed.status } : {}),
    ...(parsed.owner !== undefined ? { owner: parsed.owner } : {}),
    ...(parsed.checklist !== undefined ? { checklist: parsed.checklist } : {}),
    ...(parsed.note !== undefined ? { note: parsed.note } : {}),
  };
}

export function createTeamDispatchBroker(options: TeamDispatchBrokerOptions): TeamDispatchBroker {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (!options.settings || typeof options.settings.partner !== 'function') {
    throw new TypeError('settings.partner is required');
  }
  const settings = options.settings;
  const send: TeamDispatchSend = options.send ?? (async () => ({ ok: false, code: 'UNAVAILABLE' }));
  const tasks: TeamDispatchTasks = options.tasks ?? (async () => ({ ok: false, code: 'UNAVAILABLE' }));
  const goal: TeamDispatchGoal = options.goal ?? (async () => ({ ok: false, code: 'UNAVAILABLE' }));
  const review: TeamDispatchReview = options.review ?? (async () => ({ ok: false, code: 'UNAVAILABLE' }));
  const proposal: TeamDispatchProposal = options.proposal ?? (async () => ({ ok: false, code: 'UNAVAILABLE' }));
  const now = options.now ?? (() => Date.now());
  const randomToken = options.randomToken ?? (() => randomBytes(32).toString('hex'));
  const tokenTtlMs = options.tokenTtlMs ?? TEAM_DISPATCH_BROKER_TOKEN_TTL_MS;
  const maxTokens = options.maxTokens ?? TEAM_DISPATCH_BROKER_MAX_TOKENS;
  if (typeof tokenTtlMs !== 'number' || !Number.isFinite(tokenTtlMs) || tokenTtlMs <= 0) {
    throw new TypeError('tokenTtlMs must be a positive number');
  }
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new TypeError('maxTokens must be a positive integer');
  }

  const tokens = new Map<string, TeamDispatchTokenEntry>();
  let server: Server | null = null;
  let baseUrl: string | null = null;
  let starting: Promise<string> | null = null;

  /** Drop every token whose age reached `tokenTtlMs` (Map preserves insertion order). */
  function pruneTokens(at: number): void {
    for (const [hash, entry] of tokens) {
      if (at - entry.issuedAt >= tokenTtlMs) tokens.delete(hash);
    }
  }

  /** Re-read the switches on every request; unreadable settings mean "off". */
  async function teamDispatchEnabled(partnerId: string): Promise<boolean> {
    try {
      const switches = await settings.partner(partnerId);
      return switches?.teamDispatch === true;
    } catch {
      return false;
    }
  }

  async function handleSend(entry: TeamDispatchTokenEntry, payload: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const parsed = parseTeamDispatchSendArgs({ to: payload.to, message: payload.message, prefer: payload.prefer });
    if (!parsed.ok) return fail(res, 'INVALID');

    if (!(await teamDispatchEnabled(entry.partnerId))) return fail(res, 'UNAVAILABLE');

    let outcome: TeamDispatchSendOutcome;
    try {
      const input: TeamDispatchSendInput = {
        runId: entry.runId,
        channelId: entry.channelId,
        partnerId: entry.partnerId,
        to: parsed.to,
        message: parsed.message,
      };
      if (parsed.prefer) input.prefer = parsed.prefer;
      outcome = sanitizeOutcome(await send(input));
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'send');
      return fail(res, failure.code, failure);
    }
    if (outcome.ok === true) {
      return sendJson(res, 200, { ok: true, data: outcome.data });
    }
    return fail(res, outcome.code, outcome);
  }

  async function handleTasks(entry: TeamDispatchTokenEntry, payload: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const argsRaw: Record<string, unknown> = { ...payload };
    delete argsRaw.cwd;
    const parsed = parseTeamDispatchTaskArgs(argsRaw);
    if (!parsed.ok) return fail(res, 'INVALID');

    if (!(await teamDispatchEnabled(entry.partnerId))) return fail(res, 'UNAVAILABLE');

    const input = buildTaskInput(entry, parsed);
    let outcome: TeamDispatchTaskOutcome;
    try {
      outcome = sanitizeTaskOutcome(parsed.op, await tasks(input));
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'tasks');
      return fail(res, failure.code, failure);
    }
    if (outcome.ok === true) {
      return sendJson(res, 200, { ok: true, data: outcome.data });
    }
    return fail(res, outcome.code, outcome);
  }

  async function handleGoal(entry: TeamDispatchTokenEntry, payload: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const argsRaw: Record<string, unknown> = { ...payload };
    delete argsRaw.cwd;
    const parsed = parseTeamDispatchGoalArgs(argsRaw);
    if (!parsed.ok) return fail(res, 'INVALID');

    if (!(await teamDispatchEnabled(entry.partnerId))) return fail(res, 'UNAVAILABLE');

    const input: TeamDispatchGoalInput = { runId: entry.runId, channelId: entry.channelId, partnerId: entry.partnerId };
    let outcome: TeamDispatchGoalOutcome;
    try {
      outcome = sanitizeGoalOutcome(await goal(input));
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'goal');
      return fail(res, failure.code);
    }
    if (outcome.ok === true) {
      return sendJson(res, 200, { ok: true, data: outcome.data });
    }
    return fail(res, outcome.code);
  }

  async function handleReview(entry: TeamDispatchTokenEntry, payload: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const argsRaw: Record<string, unknown> = { ...payload };
    delete argsRaw.cwd;
    const parsed = parseTeamDispatchReviewArgs(argsRaw);
    if (!parsed.ok) return fail(res, 'INVALID');

    if (!(await teamDispatchEnabled(entry.partnerId))) return fail(res, 'UNAVAILABLE');

    const input: TeamDispatchReviewInput = {
      runId: entry.runId,
      channelId: entry.channelId,
      partnerId: entry.partnerId,
      id: parsed.id,
      verdict: parsed.verdict,
      ...(parsed.note !== undefined ? { note: parsed.note } : {}),
    };
    let outcome: TeamDispatchReviewOutcome;
    try {
      outcome = sanitizeReviewOutcome(await review(input));
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'review');
      return fail(res, failure.code, failure);
    }
    if (outcome.ok === true) {
      return sendJson(res, 200, { ok: true, data: outcome.data });
    }
    return fail(res, outcome.code, outcome);
  }

  async function handleProposal(entry: TeamDispatchTokenEntry, payload: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const argsRaw: Record<string, unknown> = { ...payload };
    delete argsRaw.cwd;
    const parsed = parseTeamDispatchProposalArgs(argsRaw);
    if (!parsed.ok) return fail(res, 'INVALID');

    if (!(await teamDispatchEnabled(entry.partnerId))) return fail(res, 'UNAVAILABLE');

    const input: TeamDispatchProposalInput = {
      runId: entry.runId,
      channelId: entry.channelId,
      partnerId: entry.partnerId,
      id: parsed.id,
      field: parsed.field,
      reason: parsed.reason,
      discussedBy: parsed.discussedBy,
      ...(parsed.to !== undefined ? { to: parsed.to } : {}),
    };
    let outcome: TeamDispatchProposalOutcome;
    try {
      outcome = sanitizeProposalOutcome(await proposal(input));
    } catch (err) {
      const failure = teamDispatchFailureFromError(err, 'proposal');
      return fail(res, failure.code);
    }
    if (outcome.ok === true) {
      return sendJson(res, 200, { ok: true, data: outcome.data });
    }
    return fail(res, outcome.code);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url || '').split('?')[0];
    if (
      path !== TEAM_DISPATCH_BROKER_SEND_PATH &&
      path !== TEAM_DISPATCH_BROKER_TASKS_PATH &&
      path !== TEAM_DISPATCH_BROKER_GOAL_PATH &&
      path !== TEAM_DISPATCH_BROKER_REVIEW_PATH &&
      path !== TEAM_DISPATCH_BROKER_PROPOSAL_PATH
    ) {
      return fail(res, 'INVALID');
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return fail(res, 'INVALID');
    }

    const auth = req.headers.authorization;
    const match = typeof auth === 'string' ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
    pruneTokens(now());
    const entry = match ? tokens.get(hashToken(match[1])) : undefined;
    if (!entry) {
      req.resume();
      const body = { ok: false, code: 'FORBIDDEN' };
      sendJson(res, 401, body);
      return;
    }

    let text: string | null;
    try {
      text = await readBody(req, TEAM_DISPATCH_BROKER_MAX_BODY_BYTES);
    } catch {
      return fail(res, 'INVALID');
    }
    if (text === null) {
      req.resume();
      return fail(res, 'INVALID');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return fail(res, 'INVALID');
    }
    if (!isPlainObject(payload)) return fail(res, 'INVALID');
    const allowedKeys =
      path === TEAM_DISPATCH_BROKER_SEND_PATH
        ? SEND_BODY_KEYS
        : path === TEAM_DISPATCH_BROKER_TASKS_PATH
          ? TASKS_BODY_KEYS
          : path === TEAM_DISPATCH_BROKER_GOAL_PATH
            ? GOAL_BODY_KEYS
            : path === TEAM_DISPATCH_BROKER_REVIEW_PATH
              ? REVIEW_BODY_KEYS
              : PROPOSAL_BODY_KEYS;
    for (const key of Object.keys(payload)) {
      if (!allowedKeys.has(key)) return fail(res, 'INVALID');
    }

    // The request must repeat the cwd it believes it runs in and it must match the token.
    if (typeof payload.cwd !== 'string' || !payload.cwd.trim() || !isAbsolute(payload.cwd)) {
      return fail(res, 'INVALID');
    }
    if (resolve(payload.cwd) !== entry.cwd) return fail(res, 'FORBIDDEN');

    if (path === TEAM_DISPATCH_BROKER_SEND_PATH) {
      return handleSend(entry, payload, res);
    }
    if (path === TEAM_DISPATCH_BROKER_GOAL_PATH) {
      return handleGoal(entry, payload, res);
    }
    if (path === TEAM_DISPATCH_BROKER_REVIEW_PATH) {
      return handleReview(entry, payload, res);
    }
    if (path === TEAM_DISPATCH_BROKER_PROPOSAL_PATH) {
      return handleProposal(entry, payload, res);
    }
    return handleTasks(entry, payload, res);
  }

  const start = (): Promise<string> => {
    if (baseUrl) return Promise.resolve(baseUrl);
    if (starting) return starting;
    const pending = new Promise<string>((resolveStart, rejectStart) => {
      const s = createServer((req, res) => {
        void handle(req, res).catch(() => {
          if (!res.headersSent) sendJson(res, 503, { ok: false, code: 'UNAVAILABLE' });
          else if (!res.writableEnded) res.end();
        });
      });
      const onError = (err: Error) => {
        starting = null;
        rejectStart(err);
      };
      s.once('error', onError);
      s.listen(0, '127.0.0.1', () => {
        s.off('error', onError);
        s.on('error', () => undefined);
        const address = s.address();
        if (!address || typeof address === 'string') {
          starting = null;
          s.close();
          rejectStart(new Error('team dispatch broker failed to listen'));
          return;
        }
        server = s;
        baseUrl = `http://127.0.0.1:${address.port}`;
        starting = null;
        resolveStart(baseUrl);
      });
    });
    starting = pending;
    pending.catch(() => {
      if (starting === pending) starting = null;
    });
    return pending;
  };

  const issue = (ctx: TeamDispatchIssueContext): string => {
    if (!isPlainObject(ctx)) throw new TypeError('context is required');
    const { cwd, runId, channelId, partnerId } = ctx;
    if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) {
      throw new TypeError('cwd must be an absolute path');
    }
    if (typeof runId !== 'string' || !ID_RE.test(runId)) throw new TypeError('runId is invalid');
    if (typeof channelId !== 'string' || !ID_RE.test(channelId)) throw new TypeError('channelId is invalid');
    if (!isToolDeliveryPartner(partnerId)) throw new TypeError('partnerId is invalid');
    const at = now();
    pruneTokens(at);
    const target = resolve(cwd);
    // A fresh token for the same cwd supersedes any older one for that cwd.
    for (const [hash, entry] of tokens) {
      if (entry.cwd === target) tokens.delete(hash);
    }
    const token = randomToken();
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
      throw new TypeError('token generator returned an invalid token');
    }
    tokens.set(hashToken(token), { cwd: target, runId, channelId, partnerId, issuedAt: at });
    // Cap the number of live tokens: evict the oldest (first inserted) until within limit.
    while (tokens.size > maxTokens) {
      const oldest = tokens.keys().next();
      if (oldest.done) break;
      tokens.delete(oldest.value);
    }
    return token;
  };

  const revoke = (token: string): void => {
    if (typeof token === 'string') tokens.delete(hashToken(token));
  };

  const dispose = async (): Promise<void> => {
    tokens.clear();
    const s = server;
    server = null;
    baseUrl = null;
    starting = null;
    if (!s) return;
    await new Promise<void>((resolveClose) => {
      s.close(() => resolveClose());
      const closeAll = (s as Server & { closeAllConnections?: () => void }).closeAllConnections;
      if (typeof closeAll === 'function') closeAll.call(s);
    });
  };

  return {
    get url() {
      return baseUrl;
    },
    start,
    issue,
    revoke,
    dispose,
  };
}

export type { TeamDispatchPartnerRef, TeamDispatchPicked, TeamDispatchSendData };
