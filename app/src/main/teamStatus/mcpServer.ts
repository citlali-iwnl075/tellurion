import {
  parseTeamStatusSnapshot,
  viewTeamStatus,
  type TeamStatusSnapshot,
  type TeamStatusView,
} from './status';

/**
 * S187 (#29): minimal read-only MCP server for the partner tool
 * `team_system_status`.
 *
 * Same shape as the knowledge MCP core (`knowledge/mcpServer.ts`): stdio line
 * framing lives in mcpStdio.ts, this file only turns one JSON-RPC message
 * into one response. The ONLY thing it can do is call `readSnapshot()`; it
 * imports no fs / fetch / service modules, so it cannot change any state.
 */

export const TEAM_STATUS_SERVER_INFO_NAME = 'tellurion-team-status';
export const TEAM_STATUS_SERVER_VERSION = '0.1.0';

/** Protocol revisions we speak, newest first. */
export const TEAM_STATUS_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const TEAM_STATUS_LATEST_PROTOCOL_VERSION = TEAM_STATUS_PROTOCOL_VERSIONS[0];

export const TEAM_STATUS_TOOL_NAME = 'team_system_status';

export const TEAM_STATUS_UNAVAILABLE_TEXT = 'Team status is not available right now. Please try again later.';

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

export interface TeamStatusMcpOptions {
  /** Reads the sanitized snapshot (<userData>/team-status/status.json); null when missing/unreadable. */
  readSnapshot: () => Promise<TeamStatusSnapshot | null>;
  /** Injectable for tests; defaults to Date.now. */
  now?: () => number;
}

export interface TeamStatusMcp {
  /**
   * Handle one JSON-RPC message (raw JSON text or an already parsed value).
   * Returns the response object, or undefined when nothing must be sent
   * (notifications). Never throws.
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

function errorResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The single tool this server exposes. Read-only, takes no arguments. */
export function teamStatusToolDefinitions(): Record<string, unknown>[] {
  return [
    {
      name: TEAM_STATUS_TOOL_NAME,
      description:
        'Read-only team status. Returns each team with its members and whether each member is busy or idle ' +
        '(plus how many runs are queued), and each partner quota with the used percentage and when it resets. ' +
        'Changes nothing and never includes keys or local paths.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  ];
}

/** Format the snapshot view for the model: stable pretty-printed JSON. */
export function formatTeamStatusView(view: TeamStatusView): string {
  return JSON.stringify(view, null, 2);
}

export function createTeamStatusMcp(options: TeamStatusMcpOptions): TeamStatusMcp {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (typeof options.readSnapshot !== 'function') throw new TypeError('readSnapshot must be a function');
  const readSnapshot = options.readSnapshot;
  const now = options.now ?? (() => Date.now());

  function initializeResult(params: unknown): Record<string, unknown> {
    const requested =
      isPlainObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion =
      requested !== undefined && TEAM_STATUS_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : TEAM_STATUS_LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: TEAM_STATUS_SERVER_INFO_NAME, version: TEAM_STATUS_SERVER_VERSION },
    };
  }

  async function runStatus(): Promise<ToolCallResult> {
    try {
      const raw = await readSnapshot();
      const snapshot = parseTeamStatusSnapshot(raw);
      if (!snapshot) return errorResult(TEAM_STATUS_UNAVAILABLE_TEXT);
      return textResult(formatTeamStatusView(viewTeamStatus(snapshot, now())));
    } catch {
      return errorResult(TEAM_STATUS_UNAVAILABLE_TEXT);
    }
  }

  async function callTool(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainObject(params)) return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: expected an object');
    const name = params.name;
    if (typeof name !== 'string' || name.length === 0) {
      return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: tool name must be a string');
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    if (name !== TEAM_STATUS_TOOL_NAME) return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: unknown tool');
    // Strict: the tool takes no arguments, so anything passed is rejected (never echoed back).
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
    if (Object.keys(args).length > 0) {
      return fail(id, JSON_RPC_INVALID_PARAMS, `Invalid params: ${TEAM_STATUS_TOOL_NAME} takes no arguments`);
    }
    return ok(id, await runStatus());
  }

  async function dispatch(input: unknown): Promise<JsonRpcResponse | undefined> {
    let message: unknown;
    if (typeof input === 'string') {
      try {
        message = JSON.parse(input);
      } catch {
        return fail(null, JSON_RPC_PARSE_ERROR, 'Parse error');
      }
    } else {
      message = input;
    }
    if (!isPlainObject(message)) return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    let id: JsonRpcId = null;
    if (hasId) {
      const rawId = message.id;
      if (!(typeof rawId === 'string' || typeof rawId === 'number' || rawId === null)) {
        return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
      }
      id = rawId;
    }
    if (message.jsonrpc !== '2.0') return fail(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    const method = message.method;
    if (typeof method !== 'string' || method.length === 0) {
      return fail(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    }

    // Notifications (no `id` member) never get a response.
    if (!hasId) return undefined;

    try {
      switch (method) {
        case 'initialize':
          return ok(id, initializeResult(message.params));
        case 'notifications/initialized':
          return ok(id, {});
        case 'ping':
          return ok(id, {});
        case 'tools/list':
          return ok(id, { tools: teamStatusToolDefinitions() });
        case 'tools/call':
          return await callTool(id, message.params);
        default:
          return fail(id, JSON_RPC_METHOD_NOT_FOUND, 'Method not found');
      }
    } catch {
      return fail(id, JSON_RPC_INTERNAL_ERROR, 'Internal error');
    }
  }

  // Requests are handled one at a time, in arrival order.
  let chain: Promise<unknown> = Promise.resolve();
  return {
    handle(message: unknown): Promise<JsonRpcResponse | undefined> {
      const run = chain.then(() => dispatch(message));
      chain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}
