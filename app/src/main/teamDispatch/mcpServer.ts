// S224 (#137): minimal MCP server for the partner tool `tellurion_team` (peer dispatch).
// S225: same server also exposes the task-board tools `task_list` / `task_create` / `task_update`
// (loopback broker path `/v1/tasks`, service route `POST /v1/internal/team/tasks`).
// S234 (G2a): adds `goal_view` (loopback `/v1/goal`, service `POST /v1/internal/team/goal`) and the
// G1a card fields on `task_create` (parentId, checklist) / `task_update` (checklist, note).
// S234b (G1b): adds `task_propose_change` (loopback `/v1/proposal`) and `task_review` (`/v1/review`).
//
// Same shape as the cross-team MCP core (crossTeam/mcpServer.ts): stdio line framing lives
// in mcpStdio.ts; this file turns one JSON-RPC message into one response. It never talks to
// the Rust service directly: it only posts `{ cwd, ...tool args }` to the
// main-process loopback broker with the per-run token from its environment, and it never
// echoes URLs, absolute paths, stacks or raw broker/service responses back to the model.
// The text handed back to the model is plain Chinese: queued never claims the recipient has
// read it, and every error code ends with a concrete next step.
import {
  TEAM_DISPATCH_CHECKLIST_MAX,
  TEAM_DISPATCH_CHECKLIST_TITLE_MAX,
  TEAM_DISPATCH_MCP_SERVER_NAME,
  TEAM_DISPATCH_MESSAGE_MAX,
  TEAM_DISPATCH_NAME_MAX,
  TEAM_DISPATCH_PREFER_MAX,
  TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX,
  TEAM_DISPATCH_PROPOSAL_REASON_MAX,
  TEAM_DISPATCH_REVIEW_NOTE_MAX,
  TEAM_DISPATCH_REVIEW_VERDICTS,
  TEAM_DISPATCH_TASK_BLOCKED_BY_MAX,
  TEAM_DISPATCH_TASK_DESCRIPTION_MAX,
  TEAM_DISPATCH_TASK_FIELDS,
  TEAM_DISPATCH_TASK_ID_MAX,
  TEAM_DISPATCH_TASK_NOTE_MAX,
  TEAM_DISPATCH_TASK_STATUSES,
  TEAM_DISPATCH_TASK_TITLE_MAX,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  isTeamDispatchBrokerCode,
  normalizeTeamDispatchGoalViewData,
  normalizeTeamDispatchProposalResult,
  normalizeTeamDispatchSendData,
  normalizeTeamDispatchTaskData,
  normalizeTeamDispatchTaskListData,
  parseTeamDispatchGoalArgs,
  parseTeamDispatchProposalArgs,
  parseTeamDispatchReviewArgs,
  parseTeamDispatchSendArgs,
  parseTeamDispatchTaskArgs,
  teamDispatchGoalViewText,
  teamDispatchProposalText,
  teamDispatchReviewText,
  teamDispatchSuccessText,
  teamDispatchTaskCreateText,
  teamDispatchTaskListText,
  teamDispatchTaskUpdateText,
  teamDispatchToolErrorText,
  type TeamDispatchBrokerCode,
  type TeamDispatchTaskOp,
  type TeamDispatchTaskStatus,
} from '../../shared/teamDispatch/tool';

export const TEAM_DISPATCH_SERVER_INFO_NAME = TEAM_DISPATCH_MCP_SERVER_NAME;
export const TEAM_DISPATCH_SERVER_VERSION = '0.4.0';

/** Protocol revisions we speak, newest first. */
export const TEAM_DISPATCH_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const TEAM_DISPATCH_LATEST_PROTOCOL_VERSION = TEAM_DISPATCH_PROTOCOL_VERSIONS[0];

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

export type TeamDispatchFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface TeamDispatchMcpOptions {
  /** Loopback broker base URL (`http://127.0.0.1:<port>`). */
  brokerUrl: string;
  /** Random per-run token from the child environment. */
  token: string;
  /** The cwd this child was started in; sent with each broker call and checked by the broker. */
  cwd?: string;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: TeamDispatchFetch;
  /** Timeout for one loopback broker call; defaults to 15 s. */
  timeoutMs?: number;
}

export interface TeamDispatchMcp {
  /**
   * Handle one JSON-RPC message (raw JSON text or an already parsed value).
   * Returns the response object, or undefined when nothing must be sent (notifications).
   * Never throws.
   */
  handle(message: unknown): Promise<JsonRpcResponse | undefined>;
}

type ToolTextContent = { type: 'text'; text: string };
type ToolCallResult = { content: ToolTextContent[]; isError?: true };

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

const BROKER_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const TOKEN_RE = /^\S{16,256}$/;
const DEFAULT_BROKER_TIMEOUT_MS = 15_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function textResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(code: TeamDispatchBrokerCode, partners?: unknown, task?: unknown): ToolCallResult {
  return { content: [{ type: 'text', text: teamDispatchToolErrorText(code, partners, task) }], isError: true };
}

/**
 * Tools this server exposes: `send_message({ to, message, prefer? })`, the S225 task-board tools
 * `task_list`, `task_create` and `task_update`, the S234 goal-board view `goal_view()`, and the
 * S234b review tools `task_propose_change` and `task_review`.
 */
export function teamDispatchToolDefinitions(): Record<string, unknown>[] {
  return [
    {
      name: TEAM_DISPATCH_TOOL_SEND_MESSAGE,
      description:
        '把一件差事派给团队里的其他伙伴（消息先排队，对方有空时才会处理，不代表对方已经知道）。' +
        '遇到 CHAIN_STOPPED 就停止这条链，不要重试。收到新工作后可以在新一轮里开启新的派工链。' +
        'to 的默认用法是 "auto"：不指定谁，让系统自动挑一位有空、额度够的伙伴；' +
        '也可以把 to 写成某位伙伴的名字点名排队，或写成 "all" 发给所有其他伙伴。' +
        `prefer 是可选的伙伴名字阵列（最多 ${TEAM_DISPATCH_PREFER_MAX} 个），只在 to 为 "auto" 时有效，用来优先找这些人。` +
        `message 去空白后要有 1 到 ${TEAM_DISPATCH_MESSAGE_MAX} 字。` +
        '不写 to 时等同 "auto"。遇到 NO_FREE_PARTNER 时可以把 to 改成某位伙伴的名字排队等他，或者先自己做完。',
      inputSchema: {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_NAME_MAX,
            description: '收件人：伙伴名字、"all"（所有其他伙伴）或 "auto"（自动挑一位，推荐默认用法），不写时等同 "auto"。',
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_MESSAGE_MAX,
            description: `要交给对方的事情，去空白后 1 到 ${TEAM_DISPATCH_MESSAGE_MAX} 字。`,
          },
          prefer: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: TEAM_DISPATCH_NAME_MAX },
            maxItems: TEAM_DISPATCH_PREFER_MAX,
            description: '可选：只在 to 为 "auto" 时有效，优先想找的伙伴名字（最多 8 个）。',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: TEAM_DISPATCH_TOOL_TASK_LIST,
      description:
        '查看这个团队频道的任务看板（只读，最多回 100 张卡片，可以重复调用）。' +
        '可选 status 只看某个状态：pending（待办）、in_progress（进行中）、completed（已完成）。' +
        '每张卡片会给出 id、标题、状态、负责人（伙伴名字或未指派）、前置卡片 blockedBy、updatedAt；' +
        '有的话还会给出 parentId／position（父子层级与顺序）、checklist（小步骤清单）、审查栏位、description 与交件说明 submissionNote；' +
        '要改卡片之前，先用这个工具读到它最新的 updatedAt。',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [...TEAM_DISPATCH_TASK_STATUSES],
            description: '可选：只看这个状态的卡片（pending / in_progress / completed）。',
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: TEAM_DISPATCH_TOOL_TASK_CREATE,
      description:
        '在这个团队频道新建一张看板卡片。' +
        `title 去空白后要有 1 到 ${TEAM_DISPATCH_TASK_TITLE_MAX} 字；` +
        `description 可选，最多 ${TEAM_DISPATCH_TASK_DESCRIPTION_MAX} 字；` +
        `owner 可选，写成某位伙伴的名字（不能写 auto 或 all）；` +
        `blockedBy 可选，是前置卡片的 id 阵列（最多 ${TEAM_DISPATCH_TASK_BLOCKED_BY_MAX} 个）；` +
        'parentId 可选，填看板上已有的卡片 id 就建成它的子任务（空白或不填＝顶层卡片，最多 3 层）；' +
        `checklist 可选，是这张卡片的小步骤清单（最多 ${TEAM_DISPATCH_CHECKLIST_MAX} 步，每步有 title 与 done）。` +
        '建卡不会叫醒 owner，也不会发出通知；要通知他就另外用 send_message 发给他。',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_TASK_TITLE_MAX,
            description: `卡片标题，去空白后 1 到 ${TEAM_DISPATCH_TASK_TITLE_MAX} 字。`,
          },
          description: {
            type: 'string',
            maxLength: TEAM_DISPATCH_TASK_DESCRIPTION_MAX,
            description: `可选：详细说明，最多 ${TEAM_DISPATCH_TASK_DESCRIPTION_MAX} 字。`,
          },
          owner: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_NAME_MAX,
            description: '可选：负责人，写伙伴名字（不能写 auto 或 all）。',
          },
          blockedBy: {
            type: 'array',
            items: { type: 'string', minLength: 1, maxLength: TEAM_DISPATCH_TASK_ID_MAX },
            maxItems: TEAM_DISPATCH_TASK_BLOCKED_BY_MAX,
            description: `可选：前置卡片的 id 阵列，最多 ${TEAM_DISPATCH_TASK_BLOCKED_BY_MAX} 个。`,
          },
          parentId: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_TASK_ID_MAX,
            description: '可选：父卡片 id（看板上已有的卡片），建成它的子任务；不填或空白＝顶层卡片。',
          },
          checklist: {
            type: 'array',
            maxItems: TEAM_DISPATCH_CHECKLIST_MAX,
            items: checklistItemSchema(),
            description: `可选：小步骤清单，最多 ${TEAM_DISPATCH_CHECKLIST_MAX} 步；之后可以用 task_update 整份替换。`,
          },
        },
        required: ['title'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: TEAM_DISPATCH_TOOL_TASK_UPDATE,
      description:
        '更新看板上一张卡片的 status、owner、checklist 或 note（至少要给一个）。' +
        'id 是卡片 id；expectedUpdatedAt 要填你最近一次读到这张卡片时的 updatedAt。' +
        '如果卡片在你读完以后被别人改过，会回 REVISION_CONFLICT 并附上最新卡片，' +
        '请先重读看板再拿新的 updatedAt 重试。' +
        'status 可填 pending / in_progress / completed；owner 填伙伴名字（不能写 auto 或 all）；' +
        `checklist 会整份替换原本的小步骤（最多 ${TEAM_DISPATCH_CHECKLIST_MAX} 步，传 [] 等于清空）；` +
        `note 是交件说明（最多 ${TEAM_DISPATCH_TASK_NOTE_MAX} 字，传 "" 等于清空）。` +
        '要换父卡片、改标题／说明或删除卡片，不要用这个工具，请改用 task_propose_change。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', minLength: 1, maxLength: TEAM_DISPATCH_TASK_ID_MAX, description: '要更新的卡片 id。' },
          expectedUpdatedAt: {
            type: 'integer',
            minimum: 0,
            description: '你最近一次读到这张卡片时的 updatedAt（用来避免互相覆盖）。',
          },
          status: {
            type: 'string',
            enum: [...TEAM_DISPATCH_TASK_STATUSES],
            description: '可选：新的状态（pending / in_progress / completed）。',
          },
          owner: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_NAME_MAX,
            description: '可选：新的负责人，写伙伴名字（不能写 auto 或 all）。',
          },
          checklist: {
            type: 'array',
            maxItems: TEAM_DISPATCH_CHECKLIST_MAX,
            items: checklistItemSchema(),
            description: `可选：整份替换小步骤清单（最多 ${TEAM_DISPATCH_CHECKLIST_MAX} 步，传 [] 等于清空）。`,
          },
          note: {
            type: 'string',
            maxLength: TEAM_DISPATCH_TASK_NOTE_MAX,
            description: `可选：交件说明，最多 ${TEAM_DISPATCH_TASK_NOTE_MAX} 字；传 "" 等于清空。`,
          },
        },
        required: ['id', 'expectedUpdatedAt'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: TEAM_DISPATCH_TOOL_GOAL_VIEW,
      description:
        '查看这个团队频道当前的目标看板（只读，可以重复调用）。' +
        '会回团队目标标题、自动推进开关（autopilot），以及整个看板最多 200 张卡片：' +
        '每张卡片给出 id、标题、状态、负责人、小步骤 checklist（完成进度与每一步）、审查状态，' +
        '并用缩进表示父子任务层级。动手拆解目标或认领卡片前先用它看全局。',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
      description:
        '对看板上的卡片提出改动提议（不会直接改卡片）：可以提议改标题、改说明、换父卡片或删除。' +
        '提议会变成用户那边协作面板里的一张同意卡，等用户按「同意」才会生效；按「不同意」会把理由交回给你。' +
        'id 是卡片 id；field 填 title / description / move / delete；' +
        `to 的用法：field 为 title 时填新标题（去空白后 1 到 ${TEAM_DISPATCH_TASK_TITLE_MAX} 字）；` +
        `为 description 时填新说明（最多 ${TEAM_DISPATCH_TASK_DESCRIPTION_MAX} 字，空白或 null 等于清空）；` +
        '为 move 时填新的父卡片 id（空白或 null 等于搬到顶层）；为 delete 时不要填 to。' +
        `reason 必填，写清楚为什么要改（去空白后 1 到 ${TEAM_DISPATCH_PROPOSAL_REASON_MAX} 字）；` +
        `discussedBy 必填，填讨论过这件事的团队成员 id 阵列（最多 ${TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX} 个，可以传 []）。` +
        '要直接改状态、负责人、小步骤或交件说明请用 task_update，不要用这个工具。',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_TASK_ID_MAX,
            description: '要提议修改的卡片 id。',
          },
          field: {
            type: 'string',
            enum: [...TEAM_DISPATCH_TASK_FIELDS],
            description: '要改哪一项：title（标题）/ description（说明）/ move（换父卡片）/ delete（删除）。',
          },
          to: {
            type: 'string',
            maxLength: TEAM_DISPATCH_TASK_DESCRIPTION_MAX,
            description: '新值：title 时是新标题；description 时是新说明（空白＝清空）；move 时是新父卡片 id（空白＝顶层）；delete 不要填。',
          },
          reason: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_PROPOSAL_REASON_MAX,
            description: `为什么要改，去空白后 1 到 ${TEAM_DISPATCH_PROPOSAL_REASON_MAX} 字。`,
          },
          discussedBy: {
            type: 'array',
            maxItems: TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX,
            items: { type: 'string', minLength: 1, maxLength: TEAM_DISPATCH_TASK_ID_MAX },
            description: `讨论过这件事的团队成员 id 阵列（最多 ${TEAM_DISPATCH_PROPOSAL_DISCUSSED_MAX} 个，可以传 []）。`,
          },
        },
        required: ['id', 'field', 'reason', 'discussedBy'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: TEAM_DISPATCH_TOOL_TASK_REVIEW,
      description:
        '审查一张已经交件、正在等审查的卡片：只有被指定的审查者才能用。' +
        'id 是卡片 id；verdict 填 pass（通过）或 changes（退回修改）。' +
        `verdict 为 changes 时 note 必填，写清楚要改什么（最多 ${TEAM_DISPATCH_REVIEW_NOTE_MAX} 字）；verdict 为 pass 时 note 可以省略。` +
        '退回一次，卡片会回到负责人手上修改；同一张卡片被退回两次后，会转给用户决定。' +
        '通过或退回都会记下这一轮的结果，不要重复送同一个 verdict。',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: TEAM_DISPATCH_TASK_ID_MAX,
            description: '要审查的卡片 id。',
          },
          verdict: {
            type: 'string',
            enum: [...TEAM_DISPATCH_REVIEW_VERDICTS],
            description: '审查结果：pass＝通过；changes＝退回修改。',
          },
          note: {
            type: 'string',
            maxLength: TEAM_DISPATCH_REVIEW_NOTE_MAX,
            description: `审查意见：changes 时必填，pass 时可以省略；最多 ${TEAM_DISPATCH_REVIEW_NOTE_MAX} 字。`,
          },
        },
        required: ['id', 'verdict'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  ];
}

function checklistItemSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        minLength: 1,
        maxLength: TEAM_DISPATCH_CHECKLIST_TITLE_MAX,
        description: `小步骤标题，去空白后 1 到 ${TEAM_DISPATCH_CHECKLIST_TITLE_MAX} 字。`,
      },
      done: { type: 'boolean', description: '这一步做完了没有。' },
    },
    required: ['title', 'done'],
    additionalProperties: false,
  };
}

export { parseTeamDispatchSendArgs };

export function createTeamDispatchMcp(options: TeamDispatchMcpOptions): TeamDispatchMcp {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (typeof options.brokerUrl !== 'string' || !BROKER_URL_RE.test(options.brokerUrl)) {
    throw new TypeError('brokerUrl must be a loopback http://127.0.0.1:<port> URL');
  }
  if (typeof options.token !== 'string' || !TOKEN_RE.test(options.token)) {
    throw new TypeError('token must be a non-empty opaque string');
  }
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as TeamDispatchFetch);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS;
  const brokerUrl = options.brokerUrl;
  const token = options.token;
  const cwd = options.cwd ?? process.cwd();

  function initializeResult(params: unknown): Record<string, unknown> {
    const requested =
      isPlainObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion =
      requested !== undefined && TEAM_DISPATCH_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : TEAM_DISPATCH_LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: TEAM_DISPATCH_SERVER_INFO_NAME, version: TEAM_DISPATCH_SERVER_VERSION },
    };
  }

  type BrokerKind = 'send' | 'taskList' | 'taskCreate' | 'taskUpdate' | 'goal' | 'review' | 'proposal';

  async function callBroker(
    path: string,
    body: unknown,
    kind: BrokerKind,
    statusFilter?: TeamDispatchTaskStatus,
  ): Promise<ToolCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: { ok: boolean; status: number; text(): Promise<string> };
    try {
      res = await fetchImpl(`${brokerUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      return errorResult('UNAVAILABLE');
    } finally {
      clearTimeout(timer);
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      return errorResult('UNAVAILABLE');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return errorResult('UNAVAILABLE');
    }
    if (!isPlainObject(payload)) return errorResult('UNAVAILABLE');
    if (payload.ok === true) {
      if (kind === 'send') {
        const data = normalizeTeamDispatchSendData(payload.data);
        if (!data) return errorResult('UNAVAILABLE');
        return textResult(teamDispatchSuccessText(data));
      }
      if (kind === 'taskList') {
        const data = normalizeTeamDispatchTaskListData(payload.data);
        if (!data) return errorResult('UNAVAILABLE');
        return textResult(teamDispatchTaskListText(data, statusFilter));
      }
      if (kind === 'goal') {
        const data = normalizeTeamDispatchGoalViewData(payload.data);
        if (!data) return errorResult('UNAVAILABLE');
        return textResult(teamDispatchGoalViewText(data));
      }
      if (kind === 'review') {
        const data = normalizeTeamDispatchTaskData(payload.data);
        if (!data) return errorResult('UNAVAILABLE');
        return textResult(teamDispatchReviewText(data));
      }
      if (kind === 'proposal') {
        const data = normalizeTeamDispatchProposalResult(payload.data);
        if (!data) return errorResult('UNAVAILABLE');
        return textResult(teamDispatchProposalText(data));
      }
      const data = normalizeTeamDispatchTaskData(payload.data);
      if (!data) return errorResult('UNAVAILABLE');
      return textResult(kind === 'taskCreate' ? teamDispatchTaskCreateText(data) : teamDispatchTaskUpdateText(data));
    }
    if (payload.ok === false && isTeamDispatchBrokerCode(payload.code)) {
      return errorResult(payload.code, payload.partners, payload.task);
    }
    // Transport-level codes (401/403/400/...) that are not part of the tool contract
    // collapse to UNAVAILABLE.
    return errorResult('UNAVAILABLE');
  }

  async function sendMessage(args: unknown): Promise<ToolCallResult> {
    const parsed = parseTeamDispatchSendArgs(args);
    if (!parsed.ok) return errorResult('INVALID');
    const body: Record<string, unknown> = { cwd, to: parsed.to, message: parsed.message };
    if (parsed.prefer) body.prefer = parsed.prefer;
    return callBroker('/v1/send', body, 'send');
  }

  /**
   * Attach the op for the task-board parser. A model-supplied `op` key is rejected (the tool
   * schema has no `op` property; runId / channelId / partnerId can never come from arguments).
   */
  function withTaskOp(args: unknown, op: TeamDispatchTaskOp): unknown {
    if (!isPlainObject(args)) return args;
    if (Object.prototype.hasOwnProperty.call(args, 'op')) return { ...args, op: '__invalid__' };
    return { ...args, op };
  }

  async function callTaskTool(op: TeamDispatchTaskOp, args: unknown): Promise<ToolCallResult> {
    const parsed = parseTeamDispatchTaskArgs(withTaskOp(args, op));
    if (!parsed.ok) return errorResult('INVALID');
    if (parsed.op === 'list') {
      const body: Record<string, unknown> = { cwd, op: 'list' };
      if (parsed.status !== undefined) body.status = parsed.status;
      return callBroker('/v1/tasks', body, 'taskList', parsed.status);
    }
    if (parsed.op === 'create') {
      const body: Record<string, unknown> = { cwd, op: 'create', title: parsed.title };
      if (parsed.description !== undefined) body.description = parsed.description;
      if (parsed.owner !== undefined) body.owner = parsed.owner;
      if (parsed.blockedBy !== undefined) body.blockedBy = parsed.blockedBy;
      if (parsed.parentId !== undefined) body.parentId = parsed.parentId;
      if (parsed.checklist !== undefined) body.checklist = parsed.checklist;
      return callBroker('/v1/tasks', body, 'taskCreate');
    }
    const body: Record<string, unknown> = {
      cwd,
      op: 'update',
      id: parsed.id,
      expectedUpdatedAt: parsed.expectedUpdatedAt,
    };
    if (parsed.status !== undefined) body.status = parsed.status;
    if (parsed.owner !== undefined) body.owner = parsed.owner;
    if (parsed.checklist !== undefined) body.checklist = parsed.checklist;
    if (parsed.note !== undefined) body.note = parsed.note;
    return callBroker('/v1/tasks', body, 'taskUpdate');
  }

  async function callGoalTool(args: unknown): Promise<ToolCallResult> {
    const parsed = parseTeamDispatchGoalArgs(args);
    if (!parsed.ok) return errorResult('INVALID');
    return callBroker('/v1/goal', { cwd }, 'goal');
  }

  async function callProposalTool(args: unknown): Promise<ToolCallResult> {
    const parsed = parseTeamDispatchProposalArgs(args);
    if (!parsed.ok) return errorResult('INVALID');
    const body: Record<string, unknown> = {
      cwd,
      id: parsed.id,
      field: parsed.field,
      reason: parsed.reason,
      discussedBy: parsed.discussedBy,
    };
    if (parsed.to !== undefined) body.to = parsed.to;
    return callBroker('/v1/proposal', body, 'proposal');
  }

  async function callReviewTool(args: unknown): Promise<ToolCallResult> {
    const parsed = parseTeamDispatchReviewArgs(args);
    if (!parsed.ok) return errorResult('INVALID');
    const body: Record<string, unknown> = { cwd, id: parsed.id, verdict: parsed.verdict };
    if (parsed.note !== undefined) body.note = parsed.note;
    return callBroker('/v1/review', body, 'review');
  }

  async function callTool(name: string, args: unknown): Promise<ToolCallResult> {
    if (name === TEAM_DISPATCH_TOOL_SEND_MESSAGE) return sendMessage(args);
    if (name === TEAM_DISPATCH_TOOL_TASK_LIST) return callTaskTool('list', args);
    if (name === TEAM_DISPATCH_TOOL_TASK_CREATE) return callTaskTool('create', args);
    if (name === TEAM_DISPATCH_TOOL_TASK_UPDATE) return callTaskTool('update', args);
    if (name === TEAM_DISPATCH_TOOL_GOAL_VIEW) return callGoalTool(args);
    if (name === TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE) return callProposalTool(args);
    if (name === TEAM_DISPATCH_TOOL_TASK_REVIEW) return callReviewTool(args);
    return errorResult('INVALID');
  }

  async function handleRaw(message: unknown): Promise<JsonRpcResponse | undefined> {
    let value: unknown = message;
    if (typeof message === 'string') {
      try {
        value = JSON.parse(message);
      } catch {
        return fail(null, JSON_RPC_PARSE_ERROR, 'Parse error');
      }
    }
    if (!isPlainObject(value)) return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    const id = value.id;
    const hasId = id !== undefined && id !== null;
    const rpcId: JsonRpcId = typeof id === 'string' || typeof id === 'number' ? id : null;
    const method = value.method;
    // Notifications (no id) never get a response.
    if (typeof method !== 'string') {
      return hasId ? fail(rpcId, JSON_RPC_INVALID_REQUEST, 'Invalid Request') : undefined;
    }
    if (!hasId) return undefined;
    const params = value.params;
    switch (method) {
      case 'initialize':
        return ok(rpcId, initializeResult(params));
      case 'ping':
        return ok(rpcId, {});
      case 'tools/list':
        return ok(rpcId, { tools: teamDispatchToolDefinitions() });
      case 'tools/call': {
        if (!isPlainObject(params) || typeof params.name !== 'string') {
          return fail(rpcId, JSON_RPC_INVALID_PARAMS, 'Invalid params: tools/call needs a tool name');
        }
        const result = await callTool(params.name, params.arguments);
        return ok(rpcId, result);
      }
      default:
        return fail(rpcId, JSON_RPC_METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 64)}`);
    }
  }

  return {
    async handle(message: unknown): Promise<JsonRpcResponse | undefined> {
      try {
        return await handleRaw(message);
      } catch {
        const maybeId =
          isPlainObject(message) && (typeof message.id === 'string' || typeof message.id === 'number')
            ? (message.id as string | number)
            : null;
        return fail(maybeId, JSON_RPC_INTERNAL_ERROR, 'Internal error');
      }
    },
  };
}
