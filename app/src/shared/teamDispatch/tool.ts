// S224 (#137): shared constants and plain-language texts for the peer-dispatch tool
// (`tellurion_team` / `send_message`). Imported by the main-process broker, the loopback
// MCP child, `toolDelivery` and the API-partner tool loop (apiTeamTools).
// Must never import Electron or node:*: `toolDelivery` is loaded by plain Node
// (protocol/providers.mjs) in tests and in the CLI prepareRun path.

export const TEAM_DISPATCH_MCP_SERVER_NAME = 'tellurion_team';
export const TEAM_DISPATCH_TOOL_SEND_MESSAGE = 'send_message';
// S225: task-board tools on the same server (`/v1/internal/team/tasks`).
export const TEAM_DISPATCH_TOOL_TASK_LIST = 'task_list';
export const TEAM_DISPATCH_TOOL_TASK_CREATE = 'task_create';
export const TEAM_DISPATCH_TOOL_TASK_UPDATE = 'task_update';
// S234 (G2a): goal-board view on the same server (`/v1/internal/team/goal`).
export const TEAM_DISPATCH_TOOL_GOAL_VIEW = 'goal_view';
// S234b (G1b): change proposal + review tools on the same server (`/v1/internal/team/proposal`, `/review`).
export const TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE = 'task_propose_change';
export const TEAM_DISPATCH_TOOL_TASK_REVIEW = 'task_review';
export const TEAM_DISPATCH_TOOL_NAMES = [
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
] as const;

/** Message length after trimming: 1..4000 characters. */
export const TEAM_DISPATCH_MESSAGE_MAX = 4000;
/** At most this many names in `prefer` (only valid together with `to: "auto"`). */
export const TEAM_DISPATCH_PREFER_MAX = 8;
/** `to` (partner name / "auto" / "all") and each `prefer` item: 1..64 characters after trimming. */
export const TEAM_DISPATCH_NAME_MAX = 64;

/** Task-board limits agreed with the Rust route (lead message, S225). */
export const TEAM_DISPATCH_TASK_TITLE_MAX = 200;
export const TEAM_DISPATCH_TASK_DESCRIPTION_MAX = 4000;
export const TEAM_DISPATCH_TASK_BLOCKED_BY_MAX = 8;
export const TEAM_DISPATCH_TASK_ID_MAX = 128;
export const TEAM_DISPATCH_TASK_LIST_MAX = 100;
// S234 (G1a goal board): checklist / note / goal_view limits agreed with the Rust routes.
export const TEAM_DISPATCH_CHECKLIST_MAX = 8;
export const TEAM_DISPATCH_CHECKLIST_TITLE_MAX = 40;
export const TEAM_DISPATCH_TASK_NOTE_MAX = 2000;
export const TEAM_DISPATCH_GOAL_TITLE_MAX = 200;
export const TEAM_DISPATCH_GOAL_TASK_MAX = 200;
// S234b (G1b review / proposal): limits mirrored from the Rust goal_flow.rs cleaners.
export const TEAM_DISPATCH_REVIEW_NOTE_MAX = 1000;
export const TEAM_DISPATCH_PROPOSAL_REASON_MAX = 500;
export const TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX = 8;
export const TEAM_DISPATCH_TASK_STATUSES = ['pending', 'in_progress', 'completed'] as const;
export type TeamDispatchTaskStatus = (typeof TEAM_DISPATCH_TASK_STATUSES)[number];
export const TEAM_DISPATCH_REVIEW_VERDICTS = ['pass', 'changes'] as const;
export type TeamDispatchReviewVerdict = (typeof TEAM_DISPATCH_REVIEW_VERDICTS)[number];
export const TEAM_DISPATCH_TASK_FIELDS = ['title', 'description', 'move', 'delete'] as const;
export type TeamDispatchTaskField = (typeof TEAM_DISPATCH_TASK_FIELDS)[number];

export function isTeamDispatchTaskStatus(value: unknown): value is TeamDispatchTaskStatus {
  return typeof value === 'string' && (TEAM_DISPATCH_TASK_STATUSES as readonly string[]).includes(value);
}

export const TEAM_DISPATCH_TO_AUTO = 'auto';
export const TEAM_DISPATCH_TO_ALL = 'all';

/** Environment variables given to the stdio MCP child (never anything else). */
export const TEAM_DISPATCH_BROKER_ENV = 'TELLURION_TEAM_DISPATCH_BROKER';
export const TEAM_DISPATCH_TOKEN_ENV = 'TELLURION_TEAM_DISPATCH_TOKEN';
export const TEAM_DISPATCH_CHILD_ENV_KEYS = ['ELECTRON_RUN_AS_NODE', TEAM_DISPATCH_BROKER_ENV, TEAM_DISPATCH_TOKEN_ENV] as const;

/** Fixed tool-facing error codes agreed with the Rust route (lead message, S224). */
export const TEAM_DISPATCH_ERROR_CODES = [
  'INVALID',
  'FORBIDDEN',
  'UNKNOWN_PARTNER',
  'NO_FREE_PARTNER',
  'NOT_FOUND',
  'REVISION_CONFLICT',
  'CHAIN_LIMIT',
  'CHAIN_STOPPED',
  'RUN_LIMIT',
  'RATE_LIMIT',
  'DEPTH_LIMIT',
] as const;

export type TeamDispatchErrorCode = (typeof TEAM_DISPATCH_ERROR_CODES)[number];

export function isTeamDispatchErrorCode(value: unknown): value is TeamDispatchErrorCode {
  return typeof value === 'string' && (TEAM_DISPATCH_ERROR_CODES as readonly string[]).includes(value);
}

/** Codes the loopback broker itself may answer (tool codes + UNAVAILABLE for transport/switch/offline). */
export const TEAM_DISPATCH_BROKER_CODES = [...TEAM_DISPATCH_ERROR_CODES, 'UNAVAILABLE'] as const;

export type TeamDispatchBrokerCode = (typeof TEAM_DISPATCH_BROKER_CODES)[number];

export function isTeamDispatchBrokerCode(value: unknown): value is TeamDispatchBrokerCode {
  return typeof value === 'string' && (TEAM_DISPATCH_BROKER_CODES as readonly string[]).includes(value);
}

export interface TeamDispatchPartnerRef {
  partnerId: string;
  name: string;
}

export interface TeamDispatchPicked extends TeamDispatchPartnerRef {
  /** Quota already used, in percent (0..100 emitted by the service). */
  quotaUsed: number;
  /** False when the quota number could not be refreshed recently. */
  quotaFresh: boolean;
}

/** Success response shape agreed with the service route (`/v1/internal/team/send`). */
export interface TeamDispatchSendData {
  queued: TeamDispatchPartnerRef[];
  picked: TeamDispatchPicked | null;
}

/** Entry of NO_FREE_PARTNER's `partners` list. */
export interface TeamDispatchBusyPartner {
  name: string;
  busy: boolean;
  quotaUsed: number;
  quotaFresh: boolean;
}

/** Names or busy details attached to an error response, plus the latest task on REVISION_CONFLICT. */
export interface TeamDispatchErrorExtra {
  partners?: unknown;
  task?: unknown;
}

// ---------------------------------------------------------------------------
// S225: task-board tools (task_list / task_create / task_update)
// ---------------------------------------------------------------------------

export type TeamDispatchTaskOp = 'list' | 'create' | 'update';

/** One checklist step (G1a): title 1..40 chars after trimming, at most 8 steps per card. */
export interface TeamDispatchChecklistItem {
  title: string;
  done: boolean;
}

/**
 * Card shape agreed with the Rust route (`/v1/internal/team/tasks`). `owner` is a partner name or null.
 * S234: the G1a route also returns parentId / position / checklist / review fields / notes; they stay
 * optional here so older fixtures (and routes before G1a) still normalize cleanly.
 */
export interface TeamDispatchTask {
  id: string;
  title: string;
  status: TeamDispatchTaskStatus;
  owner: string | null;
  blockedBy: string[];
  updatedAt: number;
  parentId?: string;
  position?: number;
  checklist?: TeamDispatchChecklistItem[];
  needsReview?: boolean;
  reviewState?: string;
  reviewer?: string | null;
  reviewRound?: number;
  reviewNote?: string | null;
  description?: string | null;
  submissionNote?: string | null;
}

export interface TeamDispatchTaskListArgs {
  op: 'list';
  status?: TeamDispatchTaskStatus;
}

export interface TeamDispatchTaskCreateArgs {
  op: 'create';
  title: string;
  description?: string;
  owner?: string;
  blockedBy?: string[];
  parentId?: string;
  checklist?: TeamDispatchChecklistItem[];
}

export interface TeamDispatchTaskUpdateArgs {
  op: 'update';
  id: string;
  expectedUpdatedAt: number;
  status?: TeamDispatchTaskStatus;
  owner?: string;
  checklist?: TeamDispatchChecklistItem[];
  note?: string;
}

export type TeamDispatchTaskArgs =
  | TeamDispatchTaskListArgs
  | TeamDispatchTaskCreateArgs
  | TeamDispatchTaskUpdateArgs;

export type ParsedTeamDispatchTaskArgs = ({ ok: true } & TeamDispatchTaskArgs) | { ok: false };

/** `task_list` success data: at most 100 cards. */
export interface TeamDispatchTaskListData {
  tasks: TeamDispatchTask[];
}

/** `task_create` / `task_update` success data. */
export interface TeamDispatchTaskData {
  task: TeamDispatchTask;
}

/** `goal_view` success data (G1a `GoalView`): goal title (null when unset), autopilot switch, flat task list ≤200. */
export interface TeamDispatchGoalView {
  goalTitle: string | null;
  autopilot: boolean;
  tasks: TeamDispatchTask[];
}

// ---------------------------------------------------------------------------
// S234b (G1b): task_review / task_propose_change
// ---------------------------------------------------------------------------

/** `task_review` arguments (G1b `TeamReview` minus the run identity bound by the MCP server / tool loop). */
export interface TeamDispatchReviewArgs {
  id: string;
  verdict: TeamDispatchReviewVerdict;
  /** Required for `changes`, optional for `pass`; trimmed, 1..1000 chars. */
  note?: string;
}

export type ParsedTeamDispatchReviewArgs = ({ ok: true } & TeamDispatchReviewArgs) | { ok: false };

/** `task_review` success data: the same `{ task }` envelope as task_create / task_update (G1b `TeamTaskResult`). */
export type TeamDispatchReviewData = TeamDispatchTaskData;

/**
 * `task_propose_change` arguments (G1b `TeamProposal` minus the run identity bound by the MCP server /
 * tool loop). `to` is the proposed new title (`title`), the new description or null to clear it
 * (`description`), the new parent id or null for the top level (`move`), and is omitted for `delete`.
 */
export interface TeamDispatchProposalArgs {
  id: string;
  field: TeamDispatchTaskField;
  to?: string | null;
  reason: string;
  /** Partner ids of the members who already discussed this change (0..8 after dedupe). */
  discussedBy: string[];
}

export type ParsedTeamDispatchProposalArgs = ({ ok: true } & TeamDispatchProposalArgs) | { ok: false };

/** `task_propose_change` success data (G1b `TeamProposalResult`): approval card id, task id and field. */
export interface TeamDispatchProposalResult {
  id: string;
  taskId: string;
  field: TeamDispatchTaskField;
}

export interface TeamDispatchSendArgs {
  to: string;
  message: string;
  prefer?: string[];
}

export type ParsedTeamDispatchSendArgs =
  | ({ ok: true } & TeamDispatchSendArgs)
  | { ok: false };

const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Trim and validate a recipient / preferred partner name (`auto` / `all` included). */
export function normalizeTeamDispatchTo(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > TEAM_DISPATCH_NAME_MAX) return null;
  if (CONTROL_RE.test(trimmed)) return null;
  return trimmed;
}

/** Trim and validate the message: 1..4000 characters after trimming. */
export function normalizeTeamDispatchMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > TEAM_DISPATCH_MESSAGE_MAX) return null;
  return trimmed;
}

/**
 * Validate `send_message` arguments shared by the MCP server, the loopback broker and the
 * API-partner tool loop. Unknown keys are rejected; `to` defaults to "auto" when omitted
 * (the default usage written into the tool description); `prefer` is only accepted with
 * `to: "auto"` and holds at most 8 partner names.
 */
export function parseTeamDispatchSendArgs(raw: unknown): ParsedTeamDispatchSendArgs {
  if (!isPlainRecord(raw)) return { ok: false };
  for (const key of Object.keys(raw)) {
    if (key !== 'to' && key !== 'message' && key !== 'prefer') return { ok: false };
  }
  const message = normalizeTeamDispatchMessage(raw.message);
  if (message === null) return { ok: false };

  let to: string;
  if (raw.to === undefined || raw.to === null) {
    to = TEAM_DISPATCH_TO_AUTO;
  } else {
    const normalized = normalizeTeamDispatchTo(raw.to);
    if (normalized === null) return { ok: false };
    to = normalized === TEAM_DISPATCH_TO_ALL ? TEAM_DISPATCH_TO_ALL : normalized === TEAM_DISPATCH_TO_AUTO ? TEAM_DISPATCH_TO_AUTO : normalized;
  }

  let prefer: string[] | undefined;
  if (raw.prefer !== undefined) {
    if (!Array.isArray(raw.prefer)) return { ok: false };
    if (raw.prefer.length > TEAM_DISPATCH_PREFER_MAX) return { ok: false };
    const names: string[] = [];
    for (const item of raw.prefer) {
      const name = normalizeTeamDispatchTo(item);
      if (name === null) return { ok: false };
      if (name === TEAM_DISPATCH_TO_ALL || name === TEAM_DISPATCH_TO_AUTO) return { ok: false };
      if (!names.includes(name)) names.push(name);
    }
    if (names.length > 0) {
      if (to !== TEAM_DISPATCH_TO_AUTO) return { ok: false };
      prefer = names;
    }
  }

  return prefer ? { ok: true, to, message, prefer } : { ok: true, to, message };
}

/** Tool name → task op, or null when the tool is not one of the three task-board tools. */
export function teamDispatchTaskOpForTool(name: unknown): TeamDispatchTaskOp | null {
  if (name === TEAM_DISPATCH_TOOL_TASK_LIST) return 'list';
  if (name === TEAM_DISPATCH_TOOL_TASK_CREATE) return 'create';
  if (name === TEAM_DISPATCH_TOOL_TASK_UPDATE) return 'update';
  return null;
}

const TASK_LIST_KEYS = new Set(['op', 'status']);
const TASK_CREATE_KEYS = new Set(['op', 'title', 'description', 'owner', 'blockedBy', 'parentId', 'checklist']);
const TASK_UPDATE_KEYS = new Set(['op', 'id', 'expectedUpdatedAt', 'status', 'owner', 'checklist', 'note']);
const CHECKLIST_ITEM_KEYS = new Set(['title', 'done']);
const REVIEW_STATE_MAX = 32;
const TASK_DESCRIPTION_BAD_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

function normalizeTaskId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > TEAM_DISPATCH_TASK_ID_MAX) return null;
  if (/\s/.test(trimmed) || CONTROL_RE.test(trimmed)) return null;
  return trimmed;
}

function normalizeTaskTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > TEAM_DISPATCH_TASK_TITLE_MAX) return null;
  if (CONTROL_RE.test(trimmed)) return null;
  return trimmed;
}

/** undefined = omitted/blank; null = invalid. */
function normalizeTaskDescription(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  if (TASK_DESCRIPTION_BAD_RE.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length > TEAM_DISPATCH_TASK_DESCRIPTION_MAX) return null;
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Partner name for `owner`: 1..64 chars after trimming, control characters and auto/all rejected. */
function normalizeTaskOwner(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > TEAM_DISPATCH_NAME_MAX) return null;
  if (CONTROL_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower === TEAM_DISPATCH_TO_AUTO || lower === TEAM_DISPATCH_TO_ALL) return null;
  return trimmed;
}

/** undefined = omitted/empty; null = invalid. */
function normalizeBlockedBy(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  if (value.length > TEAM_DISPATCH_TASK_BLOCKED_BY_MAX) return null;
  const ids: string[] = [];
  for (const item of value) {
    const id = normalizeTaskId(item);
    if (id === null) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids.length > 0 ? ids : undefined;
}

/** create `parentId`: undefined = top-level (absent or blank); null = invalid. */
function normalizeTaskParentId(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return normalizeTaskId(trimmed);
}

/** undefined = omitted; null = invalid; [] = clear (update) / no steps (create). */
function normalizeTaskChecklist(value: unknown): TeamDispatchChecklistItem[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  if (value.length > TEAM_DISPATCH_CHECKLIST_MAX) return null;
  const items: TeamDispatchChecklistItem[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) return null;
    for (const key of Object.keys(item)) if (!CHECKLIST_ITEM_KEYS.has(key)) return null;
    if (typeof item.title !== 'string') return null;
    const title = item.title.trim();
    if (title.length < 1 || title.length > TEAM_DISPATCH_CHECKLIST_TITLE_MAX) return null;
    if (CONTROL_RE.test(title)) return null;
    if (typeof item.done !== 'boolean') return null;
    items.push({ title, done: item.done });
  }
  return items;
}

/** `note` (交件说明): undefined = omitted; "" clears; otherwise 0..2000 chars after trimming. */
function normalizeTaskSubmissionNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  if (TASK_DESCRIPTION_BAD_RE.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length > TEAM_DISPATCH_TASK_NOTE_MAX) return null;
  return trimmed;
}

/** `goal_view` arguments: only an empty object (no keys); null/undefined count as empty. */
export function parseTeamDispatchGoalArgs(raw: unknown): { ok: true } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true };
  if (!isPlainRecord(raw)) return { ok: false };
  return Object.keys(raw).length === 0 ? { ok: true } : { ok: false };
}

const REVIEW_KEYS = new Set(['id', 'verdict', 'note']);
const PROPOSAL_KEYS = new Set(['id', 'field', 'to', 'reason', 'discussedBy']);
/** Rust `clean_review_note`: tab and newline are allowed; every other control character (incl. CR) is rejected. */
const REVIEW_NOTE_BAD_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
/** Rust `clean_proposal_reason` / `clean_change_title`: no control characters at all. */
const ANY_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Validate `task_review` arguments `{ id, verdict: "pass" | "changes", note? }` shared by the MCP
 * server, the loopback broker and the API-partner tool loop. Unknown keys are rejected (so a
 * model-supplied runId / channelId / partnerId is INVALID). `changes` needs a non-blank `note`;
 * for `pass` a blank or omitted note is dropped.
 */
export function parseTeamDispatchReviewArgs(raw: unknown): ParsedTeamDispatchReviewArgs {
  if (!isPlainRecord(raw)) return { ok: false };
  for (const key of Object.keys(raw)) if (!REVIEW_KEYS.has(key)) return { ok: false };
  const id = normalizeTaskId(raw.id);
  if (id === null) return { ok: false };
  const verdictRaw = typeof raw.verdict === 'string' ? raw.verdict.trim() : '';
  if (verdictRaw !== 'pass' && verdictRaw !== 'changes') return { ok: false };
  let note: string | undefined;
  if (raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') return { ok: false };
    const trimmed = raw.note.trim();
    if (trimmed.length > TEAM_DISPATCH_REVIEW_NOTE_MAX) return { ok: false };
    if (REVIEW_NOTE_BAD_RE.test(trimmed)) return { ok: false };
    if (trimmed.length > 0) note = trimmed;
  }
  if (verdictRaw === 'changes' && note === undefined) return { ok: false };
  const args: TeamDispatchReviewArgs = { id, verdict: verdictRaw };
  if (note !== undefined) args.note = note;
  return { ok: true, ...args };
}

/**
 * Validate `task_propose_change` arguments `{ id, field, to?, reason, discussedBy }` shared by the
 * MCP server, the loopback broker and the API-partner tool loop. Unknown keys are rejected.
 * Mirrors the Rust cleaners: `title` needs a 1..200 target, `description` allows a blank/null target
 * (clear) up to 4000 chars, `move` allows a valid card id or a blank/null target (top level), and
 * `delete` takes no target. `reason` is 1..500 chars without control characters; `discussedBy` is
 * an array of member ids (deduped, at most 8).
 */
export function parseTeamDispatchProposalArgs(raw: unknown): ParsedTeamDispatchProposalArgs {
  if (!isPlainRecord(raw)) return { ok: false };
  for (const key of Object.keys(raw)) if (!PROPOSAL_KEYS.has(key)) return { ok: false };
  const id = normalizeTaskId(raw.id);
  if (id === null) return { ok: false };
  const fieldRaw = typeof raw.field === 'string' ? raw.field.trim() : '';
  if (!(TEAM_DISPATCH_TASK_FIELDS as readonly string[]).includes(fieldRaw)) return { ok: false };
  const field = fieldRaw as TeamDispatchTaskField;

  if (typeof raw.reason !== 'string') return { ok: false };
  const reason = raw.reason.trim();
  if (reason.length < 1 || reason.length > TEAM_DISPATCH_PROPOSAL_REASON_MAX) return { ok: false };
  if (ANY_CONTROL_RE.test(reason)) return { ok: false };

  if (!Array.isArray(raw.discussedBy)) return { ok: false };
  const discussedBy: string[] = [];
  for (const item of raw.discussedBy) {
    const member = normalizeTaskId(item);
    if (member === null) return { ok: false };
    if (!discussedBy.includes(member)) discussedBy.push(member);
  }
  if (discussedBy.length > TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX) return { ok: false };

  let to: string | null | undefined;
  if (field === 'title') {
    if (typeof raw.to !== 'string') return { ok: false };
    const trimmed = raw.to.trim();
    if (trimmed.length < 1 || trimmed.length > TEAM_DISPATCH_TASK_TITLE_MAX) return { ok: false };
    if (ANY_CONTROL_RE.test(trimmed)) return { ok: false };
    to = trimmed;
  } else if (field === 'description') {
    if (raw.to !== undefined && raw.to !== null && typeof raw.to !== 'string') return { ok: false };
    if (typeof raw.to === 'string') {
      const trimmed = raw.to.trim();
      if (trimmed.includes('\u0000') || trimmed.length > TEAM_DISPATCH_TASK_DESCRIPTION_MAX) return { ok: false };
      to = trimmed.length > 0 ? trimmed : null;
    } else {
      to = null;
    }
  } else if (field === 'move') {
    if (raw.to === undefined || raw.to === null) {
      to = null;
    } else if (typeof raw.to === 'string') {
      const trimmed = raw.to.trim();
      if (trimmed.length === 0) {
        to = null;
      } else {
        const parentId = normalizeTaskId(trimmed);
        if (parentId === null) return { ok: false };
        to = parentId;
      }
    } else {
      return { ok: false };
    }
  } else {
    // delete: no target value (blank / null / omitted are tolerated and dropped).
    if (raw.to !== undefined && raw.to !== null) {
      if (typeof raw.to !== 'string' || raw.to.trim().length > 0) return { ok: false };
    }
  }

  const args: TeamDispatchProposalArgs = { id, field, reason, discussedBy };
  if (to !== undefined) args.to = to;
  return { ok: true, ...args };
}

/**
 * Validate task-board arguments (`op: "list" | "create" | "update"`) shared by the MCP server,
 * the loopback broker and the API-partner tool loop. Unknown keys per op are rejected (so an
 * attempted `runId` / `channelId` / `partnerId` spoof is INVALID).
 */
export function parseTeamDispatchTaskArgs(raw: unknown): ParsedTeamDispatchTaskArgs {
  if (!isPlainRecord(raw)) return { ok: false };
  const op = raw.op;
  if (op === 'list') {
    for (const key of Object.keys(raw)) if (!TASK_LIST_KEYS.has(key)) return { ok: false };
    const status = raw.status;
    if (status !== undefined && !isTeamDispatchTaskStatus(status)) return { ok: false };
    return status === undefined ? { ok: true, op: 'list' } : { ok: true, op: 'list', status };
  }
  if (op === 'create') {
    for (const key of Object.keys(raw)) if (!TASK_CREATE_KEYS.has(key)) return { ok: false };
    const title = normalizeTaskTitle(raw.title);
    if (title === null) return { ok: false };
    const description = normalizeTaskDescription(raw.description);
    if (description === null) return { ok: false };
    const owner = normalizeTaskOwner(raw.owner);
    if (owner === null) return { ok: false };
    const blockedBy = normalizeBlockedBy(raw.blockedBy);
    if (blockedBy === null) return { ok: false };
    const parentId = normalizeTaskParentId(raw.parentId);
    if (parentId === null) return { ok: false };
    const checklist = normalizeTaskChecklist(raw.checklist);
    if (checklist === null) return { ok: false };
    const args: TeamDispatchTaskCreateArgs = { op: 'create', title };
    if (description !== undefined) args.description = description;
    if (owner !== undefined) args.owner = owner;
    if (blockedBy !== undefined) args.blockedBy = blockedBy;
    if (parentId !== undefined) args.parentId = parentId;
    if (checklist !== undefined) args.checklist = checklist;
    return { ok: true, ...args };
  }
  if (op === 'update') {
    for (const key of Object.keys(raw)) if (!TASK_UPDATE_KEYS.has(key)) return { ok: false };
    const id = normalizeTaskId(raw.id);
    if (id === null) return { ok: false };
    const expectedUpdatedAt = raw.expectedUpdatedAt;
    if (typeof expectedUpdatedAt !== 'number' || !Number.isSafeInteger(expectedUpdatedAt) || expectedUpdatedAt < 0) {
      return { ok: false };
    }
    const status = raw.status;
    if (status !== undefined && !isTeamDispatchTaskStatus(status)) return { ok: false };
    const owner = normalizeTaskOwner(raw.owner);
    if (owner === null) return { ok: false };
    const checklist = normalizeTaskChecklist(raw.checklist);
    if (checklist === null) return { ok: false };
    const note = normalizeTaskSubmissionNote(raw.note);
    if (note === null) return { ok: false };
    if (status === undefined && owner === undefined && checklist === undefined && note === undefined) {
      return { ok: false };
    }
    const args: TeamDispatchTaskUpdateArgs = { op: 'update', id, expectedUpdatedAt };
    if (status !== undefined) args.status = status;
    if (owner !== undefined) args.owner = owner;
    if (checklist !== undefined) args.checklist = checklist;
    if (note !== undefined) args.note = note;
    return { ok: true, ...args };
  }
  return { ok: false };
}

/** Strictly validate one card returned by the service; null when any field is wrong. */
export function normalizeTeamDispatchTask(raw: unknown): TeamDispatchTask | null {
  if (!isPlainRecord(raw)) return null;
  const id = normalizeTaskId(raw.id);
  if (id === null) return null;
  if (typeof raw.title !== 'string') return null;
  const title = raw.title.trim();
  if (title.length < 1 || title.length > TEAM_DISPATCH_TASK_TITLE_MAX) return null;
  if (!isTeamDispatchTaskStatus(raw.status)) return null;
  let owner: string | null = null;
  if (raw.owner !== null && raw.owner !== undefined) {
    if (typeof raw.owner !== 'string') return null;
    const trimmed = raw.owner.trim();
    owner = trimmed.length > 0 ? trimmed.slice(0, TEAM_DISPATCH_NAME_MAX) : null;
  }
  const blockedBy: string[] = [];
  if (raw.blockedBy !== null && raw.blockedBy !== undefined) {
    if (!Array.isArray(raw.blockedBy)) return null;
    for (const item of raw.blockedBy) {
      const ref = normalizeTaskId(item);
      if (ref === null) return null;
      if (!blockedBy.includes(ref)) blockedBy.push(ref);
    }
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt < 0) return null;
  const task: TeamDispatchTask = { id, title, status: raw.status, owner, blockedBy, updatedAt: raw.updatedAt };
  if (raw.parentId !== undefined && raw.parentId !== null) {
    const parentId = normalizeTaskId(raw.parentId);
    if (parentId === null) return null;
    task.parentId = parentId;
  }
  if (raw.position !== undefined && raw.position !== null) {
    if (typeof raw.position !== 'number' || !Number.isSafeInteger(raw.position) || raw.position < 0) return null;
    task.position = raw.position;
  }
  if (raw.checklist !== undefined && raw.checklist !== null) {
    const checklist = normalizeTaskChecklist(raw.checklist);
    if (checklist === undefined || checklist === null) return null;
    task.checklist = checklist;
  }
  if (raw.needsReview !== undefined && raw.needsReview !== null) {
    if (typeof raw.needsReview !== 'boolean') return null;
    task.needsReview = raw.needsReview;
  }
  if (raw.reviewState !== undefined && raw.reviewState !== null) {
    if (typeof raw.reviewState !== 'string') return null;
    const state = raw.reviewState.trim();
    if (state.length < 1 || state.length > REVIEW_STATE_MAX || CONTROL_RE.test(state)) return null;
    task.reviewState = state;
  }
  if (raw.reviewer !== undefined && raw.reviewer !== null) {
    if (typeof raw.reviewer !== 'string') return null;
    const trimmed = raw.reviewer.trim();
    task.reviewer = trimmed.length > 0 ? trimmed.slice(0, TEAM_DISPATCH_NAME_MAX) : null;
  }
  if (raw.reviewRound !== undefined && raw.reviewRound !== null) {
    if (typeof raw.reviewRound !== 'number' || !Number.isSafeInteger(raw.reviewRound) || raw.reviewRound < 0) return null;
    task.reviewRound = raw.reviewRound;
  }
  if (raw.reviewNote !== undefined && raw.reviewNote !== null) {
    if (typeof raw.reviewNote !== 'string') return null;
    const trimmed = raw.reviewNote.trim();
    task.reviewNote = trimmed.length > 0 ? trimmed.slice(0, TEAM_DISPATCH_TASK_NOTE_MAX) : null;
  }
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') return null;
    const trimmed = raw.description.trim();
    task.description = trimmed.length > 0 ? trimmed.slice(0, TEAM_DISPATCH_TASK_DESCRIPTION_MAX) : null;
  }
  if (raw.submissionNote !== undefined && raw.submissionNote !== null) {
    if (typeof raw.submissionNote !== 'string') return null;
    const trimmed = raw.submissionNote.trim();
    task.submissionNote = trimmed.length > 0 ? trimmed.slice(0, TEAM_DISPATCH_TASK_NOTE_MAX) : null;
  }
  return task;
}

/** `task_list` success data `{ tasks: [...] }`, capped at 100 cards. */
export function normalizeTeamDispatchTaskListData(raw: unknown): TeamDispatchTaskListData | null {
  if (!isPlainRecord(raw) || !Array.isArray(raw.tasks)) return null;
  const tasks: TeamDispatchTask[] = [];
  for (const item of raw.tasks) {
    if (tasks.length >= TEAM_DISPATCH_TASK_LIST_MAX) break;
    const task = normalizeTeamDispatchTask(item);
    if (task === null) return null;
    tasks.push(task);
  }
  return { tasks };
}

/** `task_create` / `task_update` success data `{ task: {...} }`. */
export function normalizeTeamDispatchTaskData(raw: unknown): TeamDispatchTaskData | null {
  if (!isPlainRecord(raw)) return null;
  const task = normalizeTeamDispatchTask(raw.task);
  return task === null ? null : { task };
}

/** `task_propose_change` success data `{ id, taskId, field }` (G1b `TeamProposalResult`). */
export function normalizeTeamDispatchProposalResult(raw: unknown): TeamDispatchProposalResult | null {
  if (!isPlainRecord(raw)) return null;
  const id = normalizeTaskId(raw.id);
  if (id === null) return null;
  const taskId = normalizeTaskId(raw.taskId);
  if (taskId === null) return null;
  const field = typeof raw.field === 'string' ? raw.field.trim() : '';
  if (!(TEAM_DISPATCH_TASK_FIELDS as readonly string[]).includes(field)) return null;
  return { id, taskId, field: field as TeamDispatchTaskField };
}

/** Plain-language, fixed one-line next step per error code. Never contains paths or URLs. */
export const TEAM_DISPATCH_ERROR_TEXTS: Readonly<Record<TeamDispatchErrorCode, string>> = {
  INVALID:
    `参数不对：send_message 的消息去空白后要有 1 到 ${TEAM_DISPATCH_MESSAGE_MAX} 字，` +
    `prefer 最多 ${TEAM_DISPATCH_PREFER_MAX} 个伙伴名字而且只在 to 写成 "auto" 时能用；` +
    '看板工具要按 op 给对栏位（title 1 到 200 字、description 最多 4000 字、blockedBy 最多 8 个 id、owner 不能写 auto 或 all、' +
    `parentId 要是看板上已有的卡片、checklist 最多 ${TEAM_DISPATCH_CHECKLIST_MAX} 步且每步标题 1 到 ${TEAM_DISPATCH_CHECKLIST_TITLE_MAX} 字、` +
    `note 最多 ${TEAM_DISPATCH_TASK_NOTE_MAX} 字、update 不能改 parentId）；` +
    `task_review 的 verdict 只能是 pass 或 changes，changes 一定要有 note（最多 ${TEAM_DISPATCH_REVIEW_NOTE_MAX} 字）；` +
    `task_propose_change 的 field 只能是 title / description / move / delete，reason 去空白后 1 到 ${TEAM_DISPATCH_PROPOSAL_REASON_MAX} 字，` +
    `discussedBy 要是团队成员 id 的阵列（最多 ${TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX} 个）。请修正后再调用。`,
  FORBIDDEN:
    '这次发送没有通过身份核对（工作目录、运行、频道或令牌对不上，或者这位伙伴的互相派工开关已经关掉）。不要重试，请回到自己的任务继续做。',
  UNKNOWN_PARTNER:
    '没有找到叫这个名字的伙伴。请改用现有伙伴的名字，或者把 to 写成 "auto" 让系统自动挑一位。',
  NO_FREE_PARTNER:
    '现在没有空闲的伙伴可以接活。可以把 to 改成某位伙伴的名字排队等他有空，或者先自己把这件事做完。',
  NOT_FOUND:
    '看板里没有这张卡片，可能已经被删掉，或者不在这个频道。请先用 task_list 重新看一次看板，再从里面挑卡片。',
  REVISION_CONFLICT:
    '这张卡片在你读到它之后又被别人改过了。请先重读看板上的最新内容，再拿新的 updatedAt 重试，不要用旧数据硬改。',
  CHAIN_STOPPED: '用户已停止这条派工链。请结束这一轮，收到新工作后可以在新一轮里开启新的派工链。',
  CHAIN_LIMIT:
    '这一轮连续派工的回合数已经到上限，不能再往下派了。请自己完成剩下的工作，或把结果汇报给原来的伙伴。',
  RUN_LIMIT:
    '这一次运行已经派工到次数上限了。请自己把剩下的做完，或把结果直接回给原来的伙伴。',
  RATE_LIMIT: '派工太频繁，被暂时限流了。请稍等一会儿再试，或者先自己继续做。',
  DEPTH_LIMIT: '派工的层数已经太深，不能再往下派了。请自己完成这件事，并把结果交回给派你来的伙伴。',
};

export const TEAM_DISPATCH_UNAVAILABLE_TEXT =
  '派工服务现在不可用（还没启动，或者这位伙伴的互相派工开关已经关掉）。请稍后再试，或者先自己完成这件事。';

export const TEAM_DISPATCH_DEFAULT_ERROR_TEXT = TEAM_DISPATCH_UNAVAILABLE_TEXT;

/**
 * Validate the success response shape `{ queued: [{ partnerId, name }], picked: null | { partnerId, name, quotaUsed, quotaFresh } }`.
 * Returns null when any field is missing or of the wrong type.
 */
export function normalizeTeamDispatchSendData(raw: unknown): TeamDispatchSendData | null {
  if (!isPlainRecord(raw)) return null;
  if (!Array.isArray(raw.queued)) return null;
  const queued: TeamDispatchPartnerRef[] = [];
  for (const item of raw.queued) {
    if (!isPlainRecord(item)) return null;
    const partnerId = typeof item.partnerId === 'string' ? item.partnerId.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (partnerId.length === 0 || name.length === 0) return null;
    queued.push({ partnerId, name });
  }
  let picked: TeamDispatchPicked | null = null;
  const rawPicked = raw.picked;
  if (rawPicked !== null && rawPicked !== undefined) {
    if (!isPlainRecord(rawPicked)) return null;
    const partnerId = typeof rawPicked.partnerId === 'string' ? rawPicked.partnerId.trim() : '';
    const name = typeof rawPicked.name === 'string' ? rawPicked.name.trim() : '';
    if (partnerId.length === 0 || name.length === 0) return null;
    if (typeof rawPicked.quotaUsed !== 'number' || !Number.isFinite(rawPicked.quotaUsed)) return null;
    if (typeof rawPicked.quotaFresh !== 'boolean') return null;
    picked = { partnerId, name, quotaUsed: rawPicked.quotaUsed, quotaFresh: rawPicked.quotaFresh };
  }
  return { queued, picked };
}

export function teamDispatchErrorText(code: TeamDispatchBrokerCode, partners?: unknown, task?: unknown): string {
  if (code === 'UNAVAILABLE') return TEAM_DISPATCH_UNAVAILABLE_TEXT;
  const base = TEAM_DISPATCH_ERROR_TEXTS[code] ?? TEAM_DISPATCH_DEFAULT_ERROR_TEXT;
  if (code === 'UNKNOWN_PARTNER') {
    const names = partnerNameList(partners);
    if (names.length === 0) return base;
    return base.replace('没有找到叫这个名字的伙伴', `没有找到叫这个名字的伙伴（现有伙伴：${names.join('、')}）`);
  }
  if (code === 'NO_FREE_PARTNER') {
    const lines = busyPartnerLines(partners);
    if (lines.length === 0) return base;
    return base.replace(
      '现在没有空闲的伙伴可以接活',
      `现在没有空闲的伙伴可以接活：${lines.join('；')}`,
    );
  }
  if (code === 'REVISION_CONFLICT') {
    const latest = normalizeTeamDispatchTask(task);
    if (latest === null) return base;
    return `${base}最新状态：${teamDispatchTaskSummary(latest)}。`;
  }
  return base;
}

function partnerNameList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name.length > 0 && !names.includes(name)) names.push(name.slice(0, TEAM_DISPATCH_NAME_MAX));
  }
  return names;
}

function quotaPercent(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未知';
  const n = Math.max(0, Math.min(100, Math.round(value)));
  return `${n}%`;
}

function busyPartnerLines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const lines: string[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (name.length === 0) continue;
    const busy = item.busy === true;
    const fresh = item.quotaFresh !== false;
    lines.push(
      `${name.slice(0, TEAM_DISPATCH_NAME_MAX)}：${busy ? '忙' : '有空'}，额度用了 ${quotaPercent(item.quotaUsed)}${fresh ? '' : '（数字可能不是最新）'}`,
    );
  }
  return lines;
}

/**
 * Plain-language text returned to the model after a successful queue.
 * Queued never means "read": the partner may be busy and will handle it when free.
 */
export function teamDispatchSuccessText(data: TeamDispatchSendData): string {
  const names: string[] = [];
  if (Array.isArray(data.queued)) {
    for (const item of data.queued) {
      if (!isPlainRecord(item)) continue;
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (name.length > 0 && !names.includes(name)) names.push(name);
    }
  }
  let text = names.length > 0 ? `已排队给${names.join('、')}。` : '已排队。';
  text += '消息已经放进对方的待处理清单，对方有空时才会处理，现在还不能算对方已经知道。';
  if (data.picked && typeof data.picked === 'object') {
    const picked = data.picked;
    const name = typeof picked.name === 'string' ? picked.name.trim() : '';
    const fresh = picked.quotaFresh !== false;
    text += `自动挑选：${name || '空闲伙伴'}，有空，额度用了 ${quotaPercent(picked.quotaUsed)}${fresh ? '' : '（数字可能不是最新）'}。`;
  }
  return text;
}

/** `${code}: ${plain text}` — same shape the MCP tool result uses for errors. */
export function teamDispatchToolErrorText(code: TeamDispatchBrokerCode, partners?: unknown, task?: unknown): string {
  return `${code}: ${teamDispatchErrorText(code, partners, task)}`;
}

export function teamDispatchTaskStatusLabel(status: TeamDispatchTaskStatus): string {
  if (status === 'in_progress') return '进行中';
  if (status === 'completed') return '已完成';
  return '待办';
}

/** One-card plain summary used by texts and by the REVISION_CONFLICT latest-state note. */
export function teamDispatchTaskSummary(task: TeamDispatchTask): string {
  const owner = task.owner ?? '未指派';
  const blockedBy = task.blockedBy.length > 0 ? task.blockedBy.join('、') : '无';
  return (
    `id=${task.id}，标题「${task.title}」，状态：${teamDispatchTaskStatusLabel(task.status)}，` +
    `负责人：${owner}，前置：${blockedBy}，updatedAt=${task.updatedAt}`
  );
}

/** Plain-language text returned to the model for `task_list`. */
export function teamDispatchTaskListText(data: TeamDispatchTaskListData, status?: TeamDispatchTaskStatus): string {
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const filter = status ? `状态是「${teamDispatchTaskStatusLabel(status)}」的` : '';
  if (tasks.length === 0) {
    return status ? `这个频道里${filter}卡片一张也没有。` : '这个频道目前没有卡片。';
  }
  const header = status ? `这个频道里${filter}卡片共 ${tasks.length} 张：` : `这个频道现在有 ${tasks.length} 张卡片：`;
  const lines = tasks.map((task, index) => `${index + 1}. ${teamDispatchTaskSummary(task)}`);
  return `${header}\n${lines.join('\n')}`;
}

/** Plain-language text returned to the model for `task_create`. */
export function teamDispatchTaskCreateText(data: TeamDispatchTaskData): string {
  const task = data.task;
  let text =
    `已建卡：${task.title}（${teamDispatchTaskSummary(task)}）。` +
    '看板上的卡片不会自动叫人：建卡不会叫醒任何人，也不会发出通知。';
  if (task.owner) {
    text += `要通知负责人${task.owner}，就另外用 send_message 发给他。`;
  } else {
    text += '如果有指定的负责人，就另外用 send_message 发给他，让他知道这件事。';
  }
  return text;
}

/** Plain-language text returned to the model for `task_update`. */
export function teamDispatchTaskUpdateText(data: TeamDispatchTaskData): string {
  const task = data.task;
  return (
    `已更新卡片「${task.title}」：状态：${teamDispatchTaskStatusLabel(task.status)}，` +
    `负责人：${task.owner ?? '未指派'}，updatedAt=${task.updatedAt}。` +
    '这次更新会通知到看板，但不会自动叫醒负责人；要请谁接手，就另外用 send_message 发给他。'
  );
}

// ---------------------------------------------------------------------------
// S234 (G2a): goal-board view tool (goal_view)
// ---------------------------------------------------------------------------

/** Validate the G1a `GoalView` response: `{ goalTitle?, autopilot, tasks }` with ≤200 cards. */
export function normalizeTeamDispatchGoalViewData(raw: unknown): TeamDispatchGoalView | null {
  if (!isPlainRecord(raw)) return null;
  let goalTitle: string | null = null;
  if (raw.goalTitle !== undefined && raw.goalTitle !== null) {
    if (typeof raw.goalTitle !== 'string') return null;
    const trimmed = raw.goalTitle.trim();
    if (trimmed.length > 0) goalTitle = trimmed.slice(0, TEAM_DISPATCH_GOAL_TITLE_MAX);
  }
  if (typeof raw.autopilot !== 'boolean') return null;
  if (!Array.isArray(raw.tasks)) return null;
  const tasks: TeamDispatchTask[] = [];
  for (const item of raw.tasks) {
    if (tasks.length >= TEAM_DISPATCH_GOAL_TASK_MAX) break;
    const task = normalizeTeamDispatchTask(item);
    if (task === null) return null;
    tasks.push(task);
  }
  return { goalTitle, autopilot: raw.autopilot, tasks };
}

const GOAL_REVIEW_STATE_LABELS: Readonly<Record<string, string>> = {
  none: '不用审查',
  waiting: '排队等审查',
  reviewing: '审查中',
  changes: '要改',
  passed: '审查通过',
};

function goalChecklistText(items: TeamDispatchChecklistItem[]): string {
  const done = items.filter((item) => item.done).length;
  const steps = items.map((item) => `${item.done ? '[x]' : '[ ]'} ${item.title}`).join('；');
  return `小步骤 ${done}/${items.length}（${steps}）`;
}

function goalReviewText(task: TeamDispatchTask): string | null {
  const state = task.reviewState;
  if (state !== undefined && state !== 'none') {
    const label = GOAL_REVIEW_STATE_LABELS[state] ?? state;
    const round = task.reviewRound !== undefined && task.reviewRound > 0 ? `第 ${task.reviewRound} 轮` : '';
    return round.length > 0 ? `审查：${label}（${round}）` : `审查：${label}`;
  }
  if (state === 'none') return '审查：不用审查';
  if (task.needsReview === true) return '审查：需要审查';
  return null;
}

function goalTaskLine(task: TeamDispatchTask): string {
  const parts = [
    `id=${task.id}，标题「${task.title}」`,
    `状态：${teamDispatchTaskStatusLabel(task.status)}`,
    `负责人：${task.owner ?? '未指派'}`,
  ];
  if (task.checklist && task.checklist.length > 0) parts.push(goalChecklistText(task.checklist));
  const review = goalReviewText(task);
  if (review) parts.push(review);
  return parts.join('，');
}

function goalOrderedLines(tasks: TeamDispatchTask[]): string[] {
  const known = new Set<string>();
  for (const task of tasks) known.add(task.id);
  const children = new Map<string, TeamDispatchTask[]>();
  const roots: TeamDispatchTask[] = [];
  for (const task of tasks) {
    const pid = task.parentId;
    if (pid !== undefined && pid !== task.id && known.has(pid)) {
      const list = children.get(pid) ?? [];
      list.push(task);
      children.set(pid, list);
    } else {
      roots.push(task);
    }
  }
  const sortSiblings = (list: TeamDispatchTask[]): TeamDispatchTask[] =>
    list
      .map((task, i) => ({ task, i }))
      .sort((a, b) => {
        const pa = a.task.position;
        const pb = b.task.position;
        if (pa !== undefined && pb !== undefined && pa !== pb) return pa - pb;
        return a.i - b.i;
      })
      .map((x) => x.task);
  const lines: string[] = [];
  const seen = new Set<string>();
  const walk = (task: TeamDispatchTask, depth: number, label: string): void => {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    lines.push(`${'  '.repeat(depth)}${label}. ${goalTaskLine(task)}`);
    const kids = sortSiblings(children.get(task.id) ?? []);
    kids.forEach((kid, i) => walk(kid, depth + 1, `${label}.${i + 1}`));
  };
  sortSiblings(roots).forEach((task, i) => walk(task, 0, String(i + 1)));
  // Tasks whose parent chain loops (should not happen) still get listed instead of vanishing.
  for (const task of tasks) if (!seen.has(task.id)) lines.push(`- ${goalTaskLine(task)}`);
  return lines;
}

/** Plain-language text returned to the model for `goal_view`. */
export function teamDispatchGoalViewText(view: TeamDispatchGoalView): string {
  const title = view.goalTitle ? `团队目标：「${view.goalTitle}」` : '团队目标：还没设标题';
  const autopilot = view.autopilot ? '自动推进：开着' : '自动推进：关着';
  const tasks = Array.isArray(view.tasks) ? view.tasks : [];
  const head = `${title}，${autopilot}。`;
  if (tasks.length === 0) return `${head}\n看板上还没有卡片。`;
  return `${head}\n目标看板共 ${tasks.length} 张卡片（缩进表示子任务）：\n${goalOrderedLines(tasks).join('\n')}`;
}

// ---------------------------------------------------------------------------
// S234b (G1b): review / change-proposal texts
// ---------------------------------------------------------------------------

const PROPOSAL_FIELD_LABELS: Readonly<Record<TeamDispatchTaskField, string>> = {
  title: '改标题',
  description: '改说明',
  move: '换父卡片',
  delete: '删除卡片',
};

/** Plain-language text returned to the model after a successful `task_review`. */
export function teamDispatchReviewText(data: TeamDispatchReviewData): string {
  const task = data.task;
  if (task.reviewState === 'passed') {
    return `审查通过：${goalTaskLine(task)}。这张卡片已经完成，不用再做什么。`;
  }
  if (task.reviewState === 'changes') {
    const round = task.reviewRound !== undefined && task.reviewRound > 0 ? task.reviewRound : 1;
    const tail = round >= 2 ? '已经退回两次，接下来由用户决定是否继续' : '卡片已经退回给负责人修改';
    return `已退回修改（第 ${round} 轮，${tail}）：${goalTaskLine(task)}。`;
  }
  return `审查结果已记下：${goalTaskLine(task)}。`;
}

/** Plain-language text returned to the model after a successful `task_propose_change`. */
export function teamDispatchProposalText(result: TeamDispatchProposalResult): string {
  return (
    `已送出改动提议（${PROPOSAL_FIELD_LABELS[result.field]}）：卡片 id=${result.taskId}，提议编号=${result.id}。` +
    '看板上的卡片现在还没有改：提议会出现在用户那边的协作面板里，等用户按「同意」才会生效；' +
    '按「不同意」会把理由交回给你。不要自己改看板，也不要重复送同一份提议。'
  );
}
