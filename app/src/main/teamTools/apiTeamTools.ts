// S219 (#29): in-process team tools for API partners.
//
// DeepSeek and custom API partners never get the stdio MCP servers that toolDelivery starts
// for CLI partners. Their tool loop (protocol/apiToolLoop.mjs) runs inside the main process
// via protocol/dispatch.mjs, so this module builds the same tools as an in-process
// tool set for runToolLoop:
//   * team_system_status  -> reads the same <userData>/team-status/status.json snapshot
//   * list_teams / send_team_message -> same rules as the cross-team broker
//     (per-partner switches, complete run context, limits and hop stay in the Rust service).
//   * send_message (S224, #137) -> same peer-dispatch tool the stdio MCP server
//     `tellurion_team` exposes to CLI partners: same argument parser, same plain-language
//     text for the model and the same `teamDispatch` switch (default on, team-channel runs
//     only). Content is the usual `{ ok: true, ... }` JSON envelope required by the loop,
//     with the same plain Chinese words as CLI partners read: `{ ok:true, text }` on success,
//     `{ ok:true, error:{ code, message } }` on failure.
//   * task_list / task_create / task_update (S225) -> the same three task-board tools on the
//     same `tellurion_team` server and the same `teamDispatch` switch; they call
//     `POST /v1/internal/team/tasks` through the injected `teamDispatchTasks` seam and use
//     the exact shared parsers / normalizers / plain-language texts as the MCP server.
//   * goal_view (S234, G2a) -> the goal-board view on the same server; calls
//     `POST /v1/internal/team/goal` through the injected `teamDispatchGoal` seam, sharing the
//     same switch, normalizer and plain-language text as the stdio MCP server. `task_create` /
//     `task_update` also carry the G1a fields (parentId, checklist, note).
//   * task_propose_change / task_review (S234b, G1b) -> the review tools on the same server; call
//     `POST /v1/internal/team/proposal` / `POST /v1/internal/team/review` through the injected
//     `teamDispatchProposal` / `teamDispatchReview` seams, sharing the same switch, parsers,
//     normalizers and plain-language texts as the stdio MCP server.
//
// The tool set matches what runToolLoop expects: `tools()` (OpenAI function definitions),
// `run(calls, signal)`, `stop()` and a `stopped` getter. Every tool result carries
// `{ ok: true, ... }` so a model-visible business error never aborts the whole run; failures
// are reported as `{ ok: true, error: { code, message } }`.

import {
  CROSS_TEAM_DEFAULT_ERROR_TEXT,
  CROSS_TEAM_ERROR_TEXTS,
  CROSS_TEAM_TOOL_LIST_TEAMS,
  CROSS_TEAM_TOOL_SEND_MESSAGE,
  isCrossTeamErrorCode,
} from '../../shared/crossTeam/tool';
import {
  toolDeliveryEnabled,
  isApiToolPartner,
  type PartnerToolSwitches,
} from '../../shared/toolDelivery/types';
import {
  publicCrossTeamTeams,
  type CrossTeamSend,
  type CrossTeamTeamCandidate,
} from '../crossTeam/broker';
import { crossTeamToolDefinitions, parseCrossTeamSendArgs } from '../crossTeam/mcpServer';
import {
  TEAM_STATUS_TOOL_NAME,
  TEAM_STATUS_UNAVAILABLE_TEXT,
  teamStatusToolDefinitions,
} from '../teamStatus/mcpServer';
import { createTeamStatusStore, type TeamStatusStore } from '../teamStatus/snapshot';
import { viewTeamStatus } from '../teamStatus/status';
import { createToolDeliverySettingsStore } from '../toolDeliverySettings';
import {
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_NAMES,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
  isTeamDispatchBrokerCode,
  normalizeTeamDispatchGoalViewData,
  normalizeTeamDispatchProposalResult,
  normalizeTeamDispatchSendData,
  normalizeTeamDispatchTaskData,
  normalizeTeamDispatchTaskListData,
  parseTeamDispatchGoalArgs,
  parseTeamDispatchProposalArgs,
  parseTeamDispatchReviewArgs,
  parseTeamDispatchTaskArgs,
  teamDispatchErrorText,
  teamDispatchGoalViewText,
  teamDispatchProposalText,
  teamDispatchReviewText,
  teamDispatchSuccessText,
  teamDispatchTaskCreateText,
  teamDispatchTaskListText,
  teamDispatchTaskOpForTool,
  teamDispatchTaskUpdateText,
  type TeamDispatchBrokerCode,
  type TeamDispatchGoalView,
  type TeamDispatchProposalResult,
  type TeamDispatchReviewData,
  type TeamDispatchSendData,
  type TeamDispatchTaskData,
  type TeamDispatchTaskListData,
  type TeamDispatchTaskOp,
} from '../../shared/teamDispatch/tool';
import type {
  TeamDispatchGoal,
  TeamDispatchProposal,
  TeamDispatchReview,
  TeamDispatchSend,
  TeamDispatchTaskInput,
  TeamDispatchTasks,
} from '../teamDispatch/broker';
import { parseTeamDispatchSendArgs, teamDispatchToolDefinitions } from '../teamDispatch/mcpServer';

import { APP_TOOLS, parseAction } from '../../shared/appTools/tool';
import { createActions, type AppHost } from '../appTools/actions';
import { projectFiles, type ProjectAccess } from './apiProjectFiles';

export interface ApiTeamToolsOptions {
  project?: ProjectAccess;
  /** S418 (#121): the same schedule and proposal tools CLI partners get, behind the same switch. */
  appTools?: AppHost;
  isPackaged?: boolean;
  userDataPath: string;
  /** Same service-backed list/send functions the cross-team broker uses. */
  listTeams: () => Promise<readonly CrossTeamTeamCandidate[]>;
  send: CrossTeamSend;
  /** S224 (#137): same lazy service call the peer-dispatch broker uses. */
  teamDispatchSend: TeamDispatchSend;
  /** S225: same lazy service call the task-board broker uses (`POST /v1/internal/team/tasks`). */
  teamDispatchTasks: TeamDispatchTasks;
  /** S234: same lazy service call the goal-board view uses (`POST /v1/internal/team/goal`). Missing = UNAVAILABLE. */
  teamDispatchGoal?: TeamDispatchGoal;
  /** S234b: same lazy service call the review route uses (`POST /v1/internal/team/review`). Missing = UNAVAILABLE. */
  teamDispatchReview?: TeamDispatchReview;
  /** S234b: same lazy service call the proposal route uses (`POST /v1/internal/team/proposal`). Missing = UNAVAILABLE. */
  teamDispatchProposal?: TeamDispatchProposal;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  settings?: { partner(partnerId: string): Promise<PartnerToolSwitches> };
  statusStore?: Pick<TeamStatusStore, 'has' | 'read'>;
}

export interface ApiTeamToolMessage {
  role: 'tool';
  tool_call_id: string;
  content: string;
}

export interface ApiTeamToolSet {
  readonly stopped: boolean;
  beforeRequest?(baseUrl:string): Promise<void>;
  tools(): Record<string, unknown>[];
  run(calls: readonly unknown[], signal?: AbortSignal): Promise<ApiTeamToolMessage[]>;
  stop(): void;
}

export interface ApiTeamTools {
  forRun(job: unknown, signal?:AbortSignal): Promise<ApiTeamToolSet | null>;
}

interface RunContext {
  runId: string;
  channelId: string;
  partnerId: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Same context check as the cross-team MCP launch: non-blank string, max 128 chars. */
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && !/\s/.test(value);
}

function readRunContext(job: Record<string, unknown>): RunContext | null {
  if (typeof job.teamChannel !== 'boolean') return null;
  if (!validId(job.runId) || !validId(job.channelId) || !validId(job.partnerId)) return null;
  if (!isApiToolPartner(job.partnerId)) return null;
  return { runId: job.runId, channelId: job.channelId, partnerId: job.partnerId };
}

function openAiDefinition(mcp: Record<string, unknown>): Record<string, unknown> | null {
  const name = mcp.name;
  if (typeof name !== 'string' || name.length === 0) return null;
  const description = typeof mcp.description === 'string' ? mcp.description : '';
  const parameters = isPlainObject(mcp.inputSchema)
    ? mcp.inputSchema
    : { type: 'object', properties: {}, additionalProperties: false };
  return { type: 'function', function: { name, description, parameters } };
}

function okContent(data: unknown): string {
  return JSON.stringify({ ok: true, data });
}

function errorContent(code: string, message: string): string {
  return JSON.stringify({ ok: true, error: { code, message } });
}

const APP_ERRORS: Record<string, string> = {
  INVALID: '参数不对。团队里建定时任务要给 recipientIds，私聊不要给。',
  NOT_FOUND: '这个频道里没有这个定时任务。',
  REVISION_CONFLICT: '定时任务刚被改过，请重新列出再试。',
  BUSY: '用户还没处理上一个提议，先等一等，不要重试。',
  FORBIDDEN: '用户没有开放这个工具。',
  UNAVAILABLE: '现在用不了，不要重试。',
};

function invalidArgsContent(): string {
  return errorContent('INVALID_ARGS', CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS);
}

function crossTeamErrorContent(code: string): string {
  const text = isCrossTeamErrorCode(code) ? CROSS_TEAM_ERROR_TEXTS[code] : CROSS_TEAM_DEFAULT_ERROR_TEXT;
  return errorContent(code, text);
}

/**
 * S224 (#137): the API tool loop requires every tool message to be JSON with `ok: true`
 * (protocol/apiToolLoop.mjs readToolMessages inspects `ok` and `error.code`), so the plain
 * Chinese text from the shared helpers is wrapped in that envelope:
 *   success -> {"ok":true,"text":"已排队给二号。..."}
 *   failure -> {"ok":true,"error":{"code":"NO_FREE_PARTNER","message":"..."}}
 */
function teamDispatchErrorContent(code: TeamDispatchBrokerCode, partners?: unknown, task?: unknown): string {
  return JSON.stringify({ ok: true, error: { code, message: teamDispatchErrorText(code, partners, task) } });
}

function teamDispatchOkContent(data: TeamDispatchSendData): string {
  return JSON.stringify({ ok: true, text: teamDispatchSuccessText(data) });
}

type ParsedArgs = { ok: true; value: Record<string, unknown> } | { ok: false };

function parseArgs(raw: unknown): ParsedArgs {
  if (typeof raw !== 'string') return { ok: false };
  const text = raw.trim();
  if (text.length === 0) return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  return isPlainObject(parsed) ? { ok: true, value: parsed } : { ok: false };
}

function sortTeams(teams: { id: string; name: string }[]): { id: string; name: string }[] {
  return teams.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function createApiTeamTools(options: ApiTeamToolsOptions): ApiTeamTools {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => Date.now());
  const settings = options.settings ?? createToolDeliverySettingsStore({ userDataPath: options.userDataPath });
  const statusStore = options.statusStore ?? createTeamStatusStore({ userDataPath: options.userDataPath });

  async function forRun(job: unknown, signal?:AbortSignal): Promise<ApiTeamToolSet | null> {
    if (!toolDeliveryEnabled(env, options.isPackaged)) return null;
    if (!isPlainObject(job)) return null;
    const ctx = readRunContext(job);
    if (!ctx) return null;
    const runCtx: RunContext = ctx;
    // Private columns may receive file and app tools, never team or cross-team tools.
    const project = options.project ? await projectFiles(options.project,job,signal).catch(()=>null) : null;
    const room = job.teamChannel === true;

    let stopped = false;
    let initial: PartnerToolSwitches;
    try {
      initial = await settings.partner(ctx.partnerId);
    } catch {
      return null;
    }
    const wantStatus = room && initial.teamStatus === true;
    const wantCross = room && initial.crossTeam === true;
    const wantDispatch = room && initial.teamDispatch === true;
    const appAction = initial.appTools && options.appTools
      ? createActions(options.appTools, { ...runCtx, teamChannel: room, signal,
          officeRoot: job.kind !== 'reply' || job.crossTeam || job.messages ? null : typeof job.workspaceDir === 'string' ? job.workspaceDir : undefined },
        async () => !stopped && !signal?.aborted && (await readSwitches())?.appTools === true)
      : null;
    if (!project && !wantStatus && !wantCross && !wantDispatch && !appAction) return null;

    let statusAvailable = false;
    if (wantStatus) {
      try {
        statusAvailable = await statusStore.has();
      } catch {
        statusAvailable = false;
      }
    }

    const statusDef = teamStatusToolDefinitions().find((def) => def.name === TEAM_STATUS_TOOL_NAME);
    const statusDirectory = statusAvailable && statusDef ? openAiDefinition(statusDef) : null;
    const crossDirectory = wantCross
      ? crossTeamToolDefinitions()
          .filter((def) => def.name === CROSS_TEAM_TOOL_LIST_TEAMS || def.name === CROSS_TEAM_TOOL_SEND_MESSAGE)
          .map(openAiDefinition)
          .filter((def): def is Record<string, unknown> => def !== null)
      : [];
    const dispatchDirectory = wantDispatch
      ? teamDispatchToolDefinitions()
          .filter(
            (def) =>
              typeof def.name === 'string' && (TEAM_DISPATCH_TOOL_NAMES as readonly string[]).includes(def.name)
          )
          .map(openAiDefinition)
          .filter((def): def is Record<string, unknown> => def !== null)
      : [];
    const directory: Record<string, unknown>[] = [
      ...(statusDirectory ? [statusDirectory] : []),
      ...crossDirectory,
      ...dispatchDirectory,
      ...(appAction ? APP_TOOLS.map(openAiDefinition).filter((def): def is Record<string, unknown> => def !== null) : []),
      ...(project?.directory ?? []),
    ];
    if (directory.length === 0) return null;

    const names = new Set(directory.map((def) => (def.function as { name: string }).name));

    async function readSwitches(): Promise<PartnerToolSwitches | null> {
      try {
        return await settings.partner(runCtx.partnerId);
      } catch {
        return null;
      }
    }

    async function invokeStatus(args: Record<string, unknown>): Promise<string> {
      if (Object.keys(args).length > 0) return invalidArgsContent();
      const switches = await readSwitches();
      if (!switches || switches.teamStatus !== true) return errorContent('UNAVAILABLE', TEAM_STATUS_UNAVAILABLE_TEXT);
      let snapshot: Awaited<ReturnType<typeof statusStore.read>>;
      try {
        snapshot = await statusStore.read();
      } catch {
        snapshot = null;
      }
      if (!snapshot) return errorContent('UNAVAILABLE', TEAM_STATUS_UNAVAILABLE_TEXT);
      try {
        return okContent(viewTeamStatus(snapshot, now()));
      } catch {
        return errorContent('UNAVAILABLE', TEAM_STATUS_UNAVAILABLE_TEXT);
      }
    }

    async function invokeListTeams(args: Record<string, unknown>): Promise<string> {
      if (Object.keys(args).length > 0) return invalidArgsContent();
      const switches = await readSwitches();
      if (!switches || switches.crossTeam !== true) return crossTeamErrorContent('UNAVAILABLE');
      let raw: unknown;
      try {
        raw = await options.listTeams();
      } catch {
        return crossTeamErrorContent('UNAVAILABLE');
      }
      let teams: { id: string; name: string }[];
      try {
        teams = publicCrossTeamTeams(raw, runCtx.channelId);
      } catch {
        return crossTeamErrorContent('UNAVAILABLE');
      }
      sortTeams(teams);
      return okContent({ teams });
    }

    async function invokeSend(args: Record<string, unknown>): Promise<string> {
      const parsed = parseCrossTeamSendArgs(args);
      if (!parsed.ok) return invalidArgsContent();
      const switches = await readSwitches();
      if (!switches || switches.crossTeam !== true) return crossTeamErrorContent('UNAVAILABLE');
      let outcome: Awaited<ReturnType<CrossTeamSend>>;
      try {
        outcome = await options.send({
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          targetTeamId: parsed.teamId,
          message: parsed.message,
          toPartnerName: parsed.toPartnerName,
        });
      } catch {
        return crossTeamErrorContent('UNAVAILABLE');
      }
      if (!isPlainObject(outcome)) return crossTeamErrorContent('UNAVAILABLE');
      if (outcome.ok === true) {
        const data = outcome.data;
        if (!isPlainObject(data)) return crossTeamErrorContent('UNAVAILABLE');
        const { teamId, teamName, woke } = data;
        if (typeof teamId !== 'string' || typeof teamName !== 'string' || typeof woke !== 'boolean') {
          return crossTeamErrorContent('UNAVAILABLE');
        }
        const rawPartner = data.wokePartner;
        const wokePartner = woke && typeof rawPartner === 'string' && rawPartner.length > 0 ? rawPartner : null;
        return okContent({ teamId, teamName, woke, wokePartner });
      }
      if (outcome.ok === false && isCrossTeamErrorCode(outcome.code)) {
        return crossTeamErrorContent(outcome.code);
      }
      return crossTeamErrorContent('UNAVAILABLE');
    }

    async function invokeSendMessage(args: Record<string, unknown>): Promise<string> {
      const parsed = parseTeamDispatchSendArgs(args);
      if (!parsed.ok) return teamDispatchErrorContent('INVALID');
      const switches = await readSwitches();
      if (!switches || switches.teamDispatch !== true) return teamDispatchErrorContent('UNAVAILABLE');
      let outcome: Awaited<ReturnType<TeamDispatchSend>>;
      try {
        outcome = await options.teamDispatchSend({
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          to: parsed.to,
          message: parsed.message,
          ...(parsed.prefer ? { prefer: parsed.prefer } : {}),
        });
      } catch {
        return teamDispatchErrorContent('UNAVAILABLE');
      }
      if (!isPlainObject(outcome)) return teamDispatchErrorContent('UNAVAILABLE');
      if (outcome.ok === true) {
        const data = normalizeTeamDispatchSendData(outcome.data);
        if (!data) return teamDispatchErrorContent('UNAVAILABLE');
        return teamDispatchOkContent(data);
      }
      if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
        return teamDispatchErrorContent(outcome.code, outcome.partners);
      }
      return teamDispatchErrorContent('UNAVAILABLE');
    }

    function taskOkContent(text: string): string {
      return JSON.stringify({ ok: true, text });
    }

    async function invokeTaskTool(op: TeamDispatchTaskOp, args: Record<string, unknown>): Promise<string> {
      // Model-supplied `op` is never accepted; the op comes from the tool name only.
      if (Object.prototype.hasOwnProperty.call(args, 'op')) return teamDispatchErrorContent('INVALID');
      const parsed = parseTeamDispatchTaskArgs({ ...args, op });
      if (!parsed.ok) return teamDispatchErrorContent('INVALID');
      const switches = await readSwitches();
      if (!switches || switches.teamDispatch !== true) return teamDispatchErrorContent('UNAVAILABLE');
      let input: TeamDispatchTaskInput;
      if (parsed.op === 'list') {
        input = {
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          op: 'list',
          ...(parsed.status !== undefined ? { status: parsed.status } : {}),
        };
      } else if (parsed.op === 'create') {
        input = {
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          op: 'create',
          title: parsed.title,
          ...(parsed.description !== undefined ? { description: parsed.description } : {}),
          ...(parsed.owner !== undefined ? { owner: parsed.owner } : {}),
          ...(parsed.blockedBy !== undefined ? { blockedBy: parsed.blockedBy } : {}),
          ...(parsed.parentId !== undefined ? { parentId: parsed.parentId } : {}),
          ...(parsed.checklist !== undefined ? { checklist: parsed.checklist } : {}),
        };
      } else {
        input = {
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          op: 'update',
          id: parsed.id,
          expectedUpdatedAt: parsed.expectedUpdatedAt,
          ...(parsed.status !== undefined ? { status: parsed.status } : {}),
          ...(parsed.owner !== undefined ? { owner: parsed.owner } : {}),
          ...(parsed.checklist !== undefined ? { checklist: parsed.checklist } : {}),
          ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        };
      }
      let outcome: Awaited<ReturnType<TeamDispatchTasks>>;
      try {
        outcome = await options.teamDispatchTasks(input);
      } catch {
        return teamDispatchErrorContent('UNAVAILABLE');
      }
      if (!isPlainObject(outcome)) return teamDispatchErrorContent('UNAVAILABLE');
      if (outcome.ok === true) {
        if (parsed.op === 'list') {
          const data: TeamDispatchTaskListData | null = normalizeTeamDispatchTaskListData(outcome.data);
          if (!data) return teamDispatchErrorContent('UNAVAILABLE');
          return taskOkContent(teamDispatchTaskListText(data, parsed.status));
        }
        const data: TeamDispatchTaskData | null = normalizeTeamDispatchTaskData(outcome.data);
        if (!data) return teamDispatchErrorContent('UNAVAILABLE');
        return taskOkContent(parsed.op === 'create' ? teamDispatchTaskCreateText(data) : teamDispatchTaskUpdateText(data));
      }
      if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
        return teamDispatchErrorContent(outcome.code, outcome.partners, outcome.task);
      }
      return teamDispatchErrorContent('UNAVAILABLE');
    }

    async function invokeGoalTool(args: Record<string, unknown>): Promise<string> {
      const parsed = parseTeamDispatchGoalArgs(args);
      if (!parsed.ok) return teamDispatchErrorContent('INVALID');
      const switches = await readSwitches();
      if (!switches || switches.teamDispatch !== true) return teamDispatchErrorContent('UNAVAILABLE');
      const goal = options.teamDispatchGoal;
      if (!goal) return teamDispatchErrorContent('UNAVAILABLE');
      let outcome: Awaited<ReturnType<TeamDispatchGoal>>;
      try {
        outcome = await goal({ runId: runCtx.runId, channelId: runCtx.channelId, partnerId: runCtx.partnerId });
      } catch {
        return teamDispatchErrorContent('UNAVAILABLE');
      }
      if (!isPlainObject(outcome)) return teamDispatchErrorContent('UNAVAILABLE');
      if (outcome.ok === true) {
        const data: TeamDispatchGoalView | null = normalizeTeamDispatchGoalViewData(outcome.data);
        if (!data) return teamDispatchErrorContent('UNAVAILABLE');
        return taskOkContent(teamDispatchGoalViewText(data));
      }
      if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
        return teamDispatchErrorContent(outcome.code);
      }
      return teamDispatchErrorContent('UNAVAILABLE');
    }

    async function invokeProposalTool(args: Record<string, unknown>): Promise<string> {
      const parsed = parseTeamDispatchProposalArgs(args);
      if (!parsed.ok) return teamDispatchErrorContent('INVALID');
      const switches = await readSwitches();
      if (!switches || switches.teamDispatch !== true) return teamDispatchErrorContent('UNAVAILABLE');
      const proposal = options.teamDispatchProposal;
      if (!proposal) return teamDispatchErrorContent('UNAVAILABLE');
      let outcome: Awaited<ReturnType<TeamDispatchProposal>>;
      try {
        outcome = await proposal({
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          id: parsed.id,
          field: parsed.field,
          reason: parsed.reason,
          discussedBy: parsed.discussedBy,
          ...(parsed.to !== undefined ? { to: parsed.to } : {}),
        });
      } catch {
        return teamDispatchErrorContent('UNAVAILABLE');
      }
      if (!isPlainObject(outcome)) return teamDispatchErrorContent('UNAVAILABLE');
      if (outcome.ok === true) {
        const data: TeamDispatchProposalResult | null = normalizeTeamDispatchProposalResult(outcome.data);
        if (!data) return teamDispatchErrorContent('UNAVAILABLE');
        return taskOkContent(teamDispatchProposalText(data));
      }
      if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
        return teamDispatchErrorContent(outcome.code);
      }
      return teamDispatchErrorContent('UNAVAILABLE');
    }

    async function invokeReviewTool(args: Record<string, unknown>): Promise<string> {
      const parsed = parseTeamDispatchReviewArgs(args);
      if (!parsed.ok) return teamDispatchErrorContent('INVALID');
      const switches = await readSwitches();
      if (!switches || switches.teamDispatch !== true) return teamDispatchErrorContent('UNAVAILABLE');
      const review = options.teamDispatchReview;
      if (!review) return teamDispatchErrorContent('UNAVAILABLE');
      let outcome: Awaited<ReturnType<TeamDispatchReview>>;
      try {
        outcome = await review({
          runId: runCtx.runId,
          channelId: runCtx.channelId,
          partnerId: runCtx.partnerId,
          id: parsed.id,
          verdict: parsed.verdict,
          ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        });
      } catch {
        return teamDispatchErrorContent('UNAVAILABLE');
      }
      if (!isPlainObject(outcome)) return teamDispatchErrorContent('UNAVAILABLE');
      if (outcome.ok === true) {
        const data: TeamDispatchReviewData | null = normalizeTeamDispatchTaskData(outcome.data);
        if (!data) return teamDispatchErrorContent('UNAVAILABLE');
        return taskOkContent(teamDispatchReviewText(data));
      }
      if (outcome.ok === false && isTeamDispatchBrokerCode(outcome.code)) {
        return teamDispatchErrorContent(outcome.code, undefined, outcome.task);
      }
      return teamDispatchErrorContent('UNAVAILABLE');
    }

    async function invoke(name: string, rawArgs: unknown, caller?:AbortSignal): Promise<string> {
      if (!names.has(name)) return invalidArgsContent();
      const parsed = parseArgs(rawArgs);
      if (!parsed.ok) return invalidArgsContent();
      try {
        if (project?.handles(name)) return await project.invoke(name,parsed.value,caller);
        if (appAction && APP_TOOLS.some((tool) => tool.name === name)) {
          const action = parseAction(name, parsed.value);
          if (!action) return invalidArgsContent();
          const out = await appAction(action,caller);
          if (!out.ok && out.code === 'WORKSPACE_REQUIRED') return errorContent(out.code,'请先为团队选择工作文件夹。');
          if (!out.ok && out.code === 'FILE_EXISTS') return errorContent(out.code,'文件已存在，请换一个文件名。');
          if (!out.ok && name === 'office_create') return errorContent(out.code, out.code === 'INVALID'
            ? '文件名或文档内容不符合要求。' : '文件未保存，请让用户检查团队目录和权限。');
          return out.ok ? okContent(out.data) : errorContent(out.code, APP_ERRORS[out.code] ?? APP_ERRORS.UNAVAILABLE!);
        }
        if (name === TEAM_STATUS_TOOL_NAME) return await invokeStatus(parsed.value);
        if (name === CROSS_TEAM_TOOL_LIST_TEAMS) return await invokeListTeams(parsed.value);
        if (name === CROSS_TEAM_TOOL_SEND_MESSAGE) return await invokeSend(parsed.value);
        if (name === TEAM_DISPATCH_TOOL_SEND_MESSAGE) return await invokeSendMessage(parsed.value);
        if (name === TEAM_DISPATCH_TOOL_GOAL_VIEW) return await invokeGoalTool(parsed.value);
        if (name === TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE) return await invokeProposalTool(parsed.value);
        if (name === TEAM_DISPATCH_TOOL_TASK_REVIEW) return await invokeReviewTool(parsed.value);
        const taskOp = teamDispatchTaskOpForTool(name);
        if (taskOp) return await invokeTaskTool(taskOp, parsed.value);
      } catch {
        if (name === TEAM_STATUS_TOOL_NAME) return errorContent('UNAVAILABLE', TEAM_STATUS_UNAVAILABLE_TEXT);
        if (
          name === TEAM_DISPATCH_TOOL_SEND_MESSAGE ||
          name === TEAM_DISPATCH_TOOL_GOAL_VIEW ||
          name === TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE ||
          name === TEAM_DISPATCH_TOOL_TASK_REVIEW ||
          teamDispatchTaskOpForTool(name) !== null
        ) {
          return teamDispatchErrorContent('UNAVAILABLE');
        }
        return crossTeamErrorContent('UNAVAILABLE');
      }
      return invalidArgsContent();
    }

    return {
      ...(project ? {beforeRequest:project.beforeRequest} : {}),
      get stopped(): boolean {
        return stopped;
      },
      tools(): Record<string, unknown>[] {
        return directory.map((def) => ({ ...def, function: { ...(def.function as Record<string, unknown>) } }));
      },
      async run(calls: readonly unknown[], signal?: AbortSignal): Promise<ApiTeamToolMessage[]> {
        if (!Array.isArray(calls)) return [];
        const messages: ApiTeamToolMessage[] = [];
        for (const rawCall of calls) {
          const call = isPlainObject(rawCall) ? rawCall : {};
          const callId = typeof call.id === 'string' ? call.id : '';
          const fn = isPlainObject(call.function) ? call.function : {};
          const name = typeof fn.name === 'string' ? fn.name : '';
          if (stopped || signal?.aborted) {
            messages.push({ role: 'tool', tool_call_id: callId, content: errorContent('CANCELLED', 'The run was cancelled.') });
            continue;
          }
          const content = await invoke(name, fn.arguments, signal);
          messages.push({ role: 'tool', tool_call_id: callId, content });
        }
        return messages;
      },
      stop(): void {
        stopped = true;
        project?.stop();
      },
    };
  }

  return { forRun };
}
