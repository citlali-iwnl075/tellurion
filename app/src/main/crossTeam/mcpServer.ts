// S206 (#123): minimal MCP server for the partner tool `tellurion_cross_team`.
//
// Same shape as the image-generation MCP core (imageGen/mcpServer.ts): stdio line framing
// lives in mcpStdio.ts; this file turns one JSON-RPC message into one response. It never
// talks to the Rust service directly: it only posts `{ cwd, ... }` to the main-process
// loopback broker with the per-run token from its environment, and it never echoes URLs,
// absolute paths, stacks or raw broker/service responses back to the model.
import {
  CROSS_TEAM_DEFAULT_ERROR_TEXT,
  CROSS_TEAM_ERROR_TEXTS,
  CROSS_TEAM_MCP_SERVER_NAME,
  CROSS_TEAM_MESSAGE_MAX,
  CROSS_TEAM_PARTNER_NAME_MAX,
  CROSS_TEAM_TEAM_ID_MAX,
  CROSS_TEAM_TEAM_ID_RE,
  CROSS_TEAM_TOOL_LIST_TEAMS,
  CROSS_TEAM_TOOL_SEND_MESSAGE,
  isCrossTeamErrorCode,
  type CrossTeamErrorCode,
} from '../../shared/crossTeam/tool';

export const CROSS_TEAM_SERVER_INFO_NAME = CROSS_TEAM_MCP_SERVER_NAME;
export const CROSS_TEAM_SERVER_VERSION = '0.1.0';

/** Protocol revisions we speak, newest first. */
export const CROSS_TEAM_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const CROSS_TEAM_LATEST_PROTOCOL_VERSION = CROSS_TEAM_PROTOCOL_VERSIONS[0];

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

export type CrossTeamFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface CrossTeamMcpOptions {
  /** Loopback broker base URL (`http://127.0.0.1:<port>`). */
  brokerUrl: string;
  /** Random per-run token from the child environment. */
  token: string;
  /** The cwd this child was started in; sent with each broker call and checked by the broker. */
  cwd?: string;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: CrossTeamFetch;
  /** Timeout for one loopback broker call; defaults to 15 s. */
  timeoutMs?: number;
}

export interface CrossTeamMcp {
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

function errorResult(code: CrossTeamErrorCode): ToolCallResult {
  const text = CROSS_TEAM_ERROR_TEXTS[code] ?? CROSS_TEAM_DEFAULT_ERROR_TEXT;
  return { content: [{ type: 'text', text: `${code}: ${text}` }], isError: true };
}

/** The two tools this server exposes. */
export function crossTeamToolDefinitions(): Record<string, unknown>[] {
  return [
    {
      name: CROSS_TEAM_TOOL_LIST_TEAMS,
      description:
        'List the other teams you can send a message to (only their name and id). You cannot see the other ' +
        'team channel content or its members. Takes no arguments.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: CROSS_TEAM_TOOL_SEND_MESSAGE,
      description:
        'Leave one plain-text message in the channel of another team of the same user (one team at a time, no ' +
        'group broadcast). You only see the other team name and id, never its channel content. By default the ' +
        'message is only left there without disturbing anyone; fill to_partner with the display name of a partner ' +
        'in the target team to wake that one partner. Rate and reply-chain limits apply: on RATE_LIMITED or ' +
        'LOOP_LIMIT do not retry, just tell the user the message was not sent.',
      inputSchema: {
        type: 'object',
        properties: {
          team_id: {
            type: 'string',
            minLength: 1,
            maxLength: CROSS_TEAM_TEAM_ID_MAX,
            description: 'Target team id; must be an id returned by list_teams.',
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: CROSS_TEAM_MESSAGE_MAX,
            description: 'Plain-text message to deliver.',
          },
          to_partner: {
            type: 'string',
            minLength: 1,
            maxLength: CROSS_TEAM_PARTNER_NAME_MAX,
            description: 'Optional: display name of a partner in the target team to wake; leave empty to only leave the message.',
          },
        },
        required: ['team_id', 'message'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  ];
}

type ParsedSendArgs =
  | { ok: true; teamId: string; message: string; toPartnerName: string | null }
  | { ok: false };

export function parseCrossTeamSendArgs(args: unknown): ParsedSendArgs {
  if (!isPlainObject(args)) return { ok: false };
  for (const key of Object.keys(args)) {
    if (key !== 'team_id' && key !== 'message' && key !== 'to_partner') return { ok: false };
  }
  const rawTeamId = args.team_id;
  if (typeof rawTeamId !== 'string') return { ok: false };
  const teamId = rawTeamId.trim();
  if (teamId.length < 1 || teamId.length > CROSS_TEAM_TEAM_ID_MAX) return { ok: false };
  // Single id only: no arrays, no `*`, no comma lists; must look like a team id.
  if (!CROSS_TEAM_TEAM_ID_RE.test(teamId)) return { ok: false };
  const rawMessage = args.message;
  if (typeof rawMessage !== 'string') return { ok: false };
  const message = rawMessage.trim();
  if (message.length < 1 || message.length > CROSS_TEAM_MESSAGE_MAX) return { ok: false };
  let toPartnerName: string | null = null;
  if (args.to_partner !== undefined) {
    if (typeof args.to_partner !== 'string') return { ok: false };
    const partner = args.to_partner.trim();
    if (partner.length < 1 || partner.length > CROSS_TEAM_PARTNER_NAME_MAX) return { ok: false };
    toPartnerName = partner;
  }
  return { ok: true, teamId, message, toPartnerName };
}

export function createCrossTeamMcp(options: CrossTeamMcpOptions): CrossTeamMcp {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (typeof options.brokerUrl !== 'string' || !BROKER_URL_RE.test(options.brokerUrl)) {
    throw new TypeError('brokerUrl must be a loopback http://127.0.0.1:<port> URL');
  }
  if (typeof options.token !== 'string' || !TOKEN_RE.test(options.token)) {
    throw new TypeError('token must be a non-empty opaque string');
  }
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as CrossTeamFetch);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS;
  const brokerUrl = options.brokerUrl;
  const token = options.token;
  const cwd = options.cwd ?? process.cwd();

  function initializeResult(params: unknown): Record<string, unknown> {
    const requested =
      isPlainObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion =
      requested !== undefined && CROSS_TEAM_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : CROSS_TEAM_LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: CROSS_TEAM_SERVER_INFO_NAME, version: CROSS_TEAM_SERVER_VERSION },
    };
  }

  async function callBroker(path: string, body: unknown): Promise<ToolCallResult> {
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
      if (!isPlainObject(payload.data)) return errorResult('UNAVAILABLE');
      return textResult(JSON.stringify(payload.data));
    }
    if (payload.ok === false && isCrossTeamErrorCode(payload.code)) return errorResult(payload.code);
    // Transport codes (UNAUTHORIZED/FORBIDDEN/BAD_REQUEST/...) all collapse to UNAVAILABLE.
    return errorResult('UNAVAILABLE');
  }

  async function listTeams(args: unknown): Promise<ToolCallResult> {
    if (args !== undefined && args !== null) {
      if (!isPlainObject(args) || Object.keys(args).length > 0) return errorResult('INVALID_ARGS');
    }
    const result = await callBroker('/v1/list-teams', { cwd });
    if (result.isError) return result;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.content[0].text);
    } catch {
      return errorResult('UNAVAILABLE');
    }
    const rawTeams = isPlainObject(parsed) ? parsed.teams : undefined;
    if (!Array.isArray(rawTeams)) return errorResult('UNAVAILABLE');
    const teams: { id: string; name: string }[] = [];
    for (const item of rawTeams) {
      if (!isPlainObject(item)) continue;
      if (typeof item.id !== 'string' || typeof item.name !== 'string') continue;
      const id = item.id.trim();
      const name = item.name.trim();
      if (!id || !name) continue;
      if (teams.some((t) => t.id === id)) continue;
      teams.push({ id, name });
    }
    teams.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return textResult(JSON.stringify({ teams }));
  }

  async function sendMessage(args: unknown): Promise<ToolCallResult> {
    const parsed = parseCrossTeamSendArgs(args);
    if (!parsed.ok) return errorResult('INVALID_ARGS');
    const body: Record<string, unknown> = { cwd, teamId: parsed.teamId, message: parsed.message };
    if (parsed.toPartnerName !== null) body.toPartnerName = parsed.toPartnerName;
    const result = await callBroker('/v1/send', body);
    if (result.isError) return result;
    let parsedData: unknown;
    try {
      parsedData = JSON.parse(result.content[0].text);
    } catch {
      return errorResult('UNAVAILABLE');
    }
    if (!isPlainObject(parsedData)) return errorResult('UNAVAILABLE');
    const { teamId, teamName, woke } = parsedData;
    if (typeof teamId !== 'string' || typeof teamName !== 'string' || typeof woke !== 'boolean') {
      return errorResult('UNAVAILABLE');
    }
    const rawPartner = parsedData.wokePartner;
    const wokePartner = woke && typeof rawPartner === 'string' && rawPartner.length > 0 ? rawPartner : null;
    return textResult(JSON.stringify({ ok: true, teamId, teamName, woke, wokePartner }));
  }

  async function callTool(name: string, args: unknown): Promise<ToolCallResult> {
    if (name === CROSS_TEAM_TOOL_LIST_TEAMS) return listTeams(args);
    if (name === CROSS_TEAM_TOOL_SEND_MESSAGE) return sendMessage(args);
    return errorResult('INVALID_ARGS');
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
        return ok(rpcId, { tools: crossTeamToolDefinitions() });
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
