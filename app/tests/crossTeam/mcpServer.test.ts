// @vitest-environment node
// S206 (#123) B3: MCP server core for `tellurion_cross_team` (fake broker fetch, no network).
import { describe, expect, it } from 'vitest';
import {
  CROSS_TEAM_LATEST_PROTOCOL_VERSION,
  CROSS_TEAM_SERVER_INFO_NAME,
  CROSS_TEAM_SERVER_VERSION,
  createCrossTeamMcp,
  parseCrossTeamSendArgs,
  type CrossTeamFetch,
} from '../../src/main/crossTeam/mcpServer';
import {
  CROSS_TEAM_ERROR_TEXTS,
  CROSS_TEAM_MCP_SERVER_NAME,
  CROSS_TEAM_MESSAGE_MAX,
  CROSS_TEAM_PARTNER_NAME_MAX,
  CROSS_TEAM_TOOL_LIST_TEAMS,
  CROSS_TEAM_TOOL_SEND_MESSAGE,
} from '../../src/shared/crossTeam/tool';

const TEAM_A = '11111111-1111-4111-8111-111111111111';
const TEAM_B = '22222222-2222-4222-8222-222222222222';
const CWD = 'C:\\work\\run-1';
const BROKER = 'http://127.0.0.1:45555';
const TOKEN = 't'.repeat(64);

interface RecordedCall {
  url: string;
  headers: Record<string, string> | undefined;
  body: unknown;
}

function fakeFetch(
  respond: (call: { url: string; body: unknown }) => unknown | Promise<unknown>,
  opts: { throws?: boolean; rawText?: string; status?: number } = {}
) {
  const calls: RecordedCall[] = [];
  const fetch: CrossTeamFetch = async (url, init) => {
    const parsed = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, headers: init?.headers, body: parsed });
    if (opts.throws) throw new Error(`connect ECONNREFUSED ${url}`);
    const text = opts.rawText ?? JSON.stringify(await respond({ url, body: parsed }));
    return { ok: (opts.status ?? 200) < 400, status: opts.status ?? 200, text: async () => text };
  };
  return { fetch, calls };
}

function make(fetch: CrossTeamFetch, extra: { cwd?: string; timeoutMs?: number } = {}) {
  return createCrossTeamMcp({ brokerUrl: BROKER, token: TOKEN, cwd: CWD, fetch, ...extra });
}

async function callTool(fetch: CrossTeamFetch, name: string, args?: unknown) {
  const mcp = make(fetch);
  const res = await mcp.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: args === undefined ? { name } : { name, arguments: args },
  });
  if (!res || !('result' in res)) throw new Error('expected a result');
  return res.result as { content: { type: string; text: string }[]; isError?: true };
}

function errorText(result: { content: { text: string }[]; isError?: true }): string {
  expect(result.isError).toBe(true);
  expect(result.content).toHaveLength(1);
  return result.content[0].text;
}

function payloadText(result: { content: { text: string }[]; isError?: true }): unknown {
  expect(result.isError).toBeUndefined();
  return JSON.parse(result.content[0].text);
}

describe('createCrossTeamMcp options', () => {
  it('validates broker URL, token and fetch', () => {
    expect(() => createCrossTeamMcp({ brokerUrl: 'http://example.com:80', token: TOKEN })).toThrow();
    expect(() => createCrossTeamMcp({ brokerUrl: 'http://127.0.0.1', token: TOKEN })).toThrow();
    expect(() => createCrossTeamMcp({ brokerUrl: BROKER, token: 'short' })).toThrow();
    expect(() => createCrossTeamMcp({ brokerUrl: BROKER, token: TOKEN, fetch: 'nope' as never })).toThrow();
    expect(() => createCrossTeamMcp({ brokerUrl: BROKER, token: TOKEN, fetch: fakeFetch(() => ({})).fetch })).not.toThrow();
  });
});

describe('JSON-RPC plumbing', () => {
  it('initialize echoes supported protocol revisions and falls back to the latest', async () => {
    const mcp = make(fakeFetch(() => ({})).fetch);
    for (const rev of ['2025-03-26', '2024-11-05', '2025-06-18']) {
      const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: rev } });
      expect(res).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: rev,
          capabilities: { tools: {} },
          serverInfo: { name: CROSS_TEAM_SERVER_INFO_NAME, version: CROSS_TEAM_SERVER_VERSION },
        },
      });
    }
    const fallback = await mcp.handle({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    expect(fallback).toMatchObject({ id: 'a', result: { protocolVersion: CROSS_TEAM_LATEST_PROTOCOL_VERSION } });
    const none = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'initialize' });
    expect(none).toMatchObject({ result: { protocolVersion: CROSS_TEAM_LATEST_PROTOCOL_VERSION } });
    expect(CROSS_TEAM_SERVER_INFO_NAME).toBe(CROSS_TEAM_MCP_SERVER_NAME);
  });

  it('answers ping and ignores notifications', async () => {
    const mcp = make(fakeFetch(() => ({})).fetch);
    expect(await mcp.handle({ jsonrpc: '2.0', id: 9, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 9, result: {} });
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'tools/list' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'whatever', params: {} })).toBeUndefined();
  });

  it('reports parse errors and invalid requests', async () => {
    const mcp = make(fakeFetch(() => ({})).fetch);
    expect(await mcp.handle('{not json')).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await mcp.handle(42)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await mcp.handle([])).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 5 })).toMatchObject({ id: 5, error: { code: -32600 } });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 6, method: 'unknown/method' })).toMatchObject({
      id: 6,
      error: { code: -32601 },
    });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} })).toMatchObject({
      id: 7,
      error: { code: -32602 },
    });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 7 } })).toMatchObject({
      id: 8,
      error: { code: -32602 },
    });
  });

  it('handles raw JSON text as well as parsed objects', async () => {
    const mcp = make(fakeFetch(() => ({})).fetch);
    const res = await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }));
    expect(res).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
  });
});

describe('tools/list', () => {
  it('lists exactly the two tools with strict schemas and no broadcast parameter', async () => {
    const mcp = make(fakeFetch(() => ({})).fetch);
    const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (res as { result: { tools: Record<string, any>[] } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual([CROSS_TEAM_TOOL_LIST_TEAMS, CROSS_TEAM_TOOL_SEND_MESSAGE]);

    const list = tools[0];
    expect(list.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(list.annotations.readOnlyHint).toBe(true);

    const send = tools[1];
    expect(send.inputSchema.type).toBe('object');
    expect(send.inputSchema.additionalProperties).toBe(false);
    expect(send.inputSchema.required).toEqual(['team_id', 'message']);
    expect(Object.keys(send.inputSchema.properties).sort()).toEqual(['message', 'team_id', 'to_partner']);
    expect(send.inputSchema.properties.team_id).toMatchObject({ type: 'string', minLength: 1, maxLength: 64 });
    expect(send.inputSchema.properties.message).toMatchObject({ type: 'string', minLength: 1, maxLength: CROSS_TEAM_MESSAGE_MAX });
    expect(send.inputSchema.properties.to_partner).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: CROSS_TEAM_PARTNER_NAME_MAX,
    });
    // No broadcast / multi-recipient argument anywhere in the schemas.
    expect(JSON.stringify(tools.map((t) => t.inputSchema))).not.toMatch(/broadcast|team_ids/i);
  });
});

describe('tools/call list_teams', () => {
  it('posts {cwd} with the bearer token and returns sorted {id,name} teams', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      ok: true,
      data: {
        teams: [
          { id: TEAM_B, name: 'Beta', extra: 'must not leak' },
          { id: TEAM_A, name: 'Alpha' },
          { id: TEAM_A, name: 'Alpha duplicate' },
          { id: 'bad', name: '' },
        ],
      },
    }));
    const result = await callTool(fetch, CROSS_TEAM_TOOL_LIST_TEAMS, {});
    expect(payloadText(result)).toEqual({
      teams: [
        { id: TEAM_A, name: 'Alpha' },
        { id: TEAM_B, name: 'Beta' },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BROKER}/v1/list-teams`);
    expect(calls[0].headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].body).toEqual({ cwd: CWD });
  });

  it('accepts omitted arguments but rejects any argument key as INVALID_ARGS', async () => {
    const f1 = fakeFetch(() => ({ ok: true, data: { teams: [] } }));
    expect(payloadText(await callTool(f1.fetch, CROSS_TEAM_TOOL_LIST_TEAMS))).toEqual({ teams: [] });
    const f2 = fakeFetch(() => ({ ok: true, data: { teams: [] } }));
    const bad = await callTool(f2.fetch, CROSS_TEAM_TOOL_LIST_TEAMS, { all: true });
    expect(errorText(bad)).toContain('INVALID_ARGS');
    expect(f2.calls).toHaveLength(0);
  });

  it('rejects unknown tool names with INVALID_ARGS', async () => {
    const f = fakeFetch(() => ({ ok: true, data: {} }));
    const res = await callTool(f.fetch, 'send_to_everyone', {});
    expect(errorText(res)).toContain('INVALID_ARGS');
    expect(f.calls).toHaveLength(0);
  });

  it('collapses broker failures, non-JSON and unknown codes to UNAVAILABLE', async () => {
    const cases: CrossTeamFetch[] = [
      fakeFetch(() => ({}), { throws: true }).fetch,
      fakeFetch(() => ({}), { rawText: 'not json' }).fetch,
      fakeFetch(() => ({ ok: false, code: 'UNAUTHORIZED' })).fetch,
      fakeFetch(() => ({ ok: false, code: 'SOMETHING_NEW' })).fetch,
      fakeFetch(() => ({ ok: false, code: 'UNAVAILABLE' })).fetch,
      fakeFetch(() => ({ ok: true, data: null })).fetch,
      fakeFetch(() => ({ ok: true, data: { teams: 'nope' } })).fetch,
    ];
    for (const fetch of cases) {
      const res = await callTool(fetch, CROSS_TEAM_TOOL_LIST_TEAMS, {});
      const text = errorText(res);
      expect(text.startsWith('UNAVAILABLE:')).toBe(true);
      expect(text).not.toContain('127.0.0.1');
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(CWD);
    }
  });
});

describe('tools/call send_team_message', () => {
  it('validates arguments strictly through parseCrossTeamSendArgs', () => {
    const good = parseCrossTeamSendArgs({ team_id: TEAM_A, message: ' hi ', to_partner: ' 小克 ' });
    expect(good).toEqual({ ok: true, teamId: TEAM_A, message: 'hi', toPartnerName: '小克' });
    expect(parseCrossTeamSendArgs({ team_id: TEAM_A, message: 'hi' })).toEqual({
      ok: true,
      teamId: TEAM_A,
      message: 'hi',
      toPartnerName: null,
    });
    const bad: unknown[] = [
      undefined,
      null,
      [],
      'text',
      {},
      { team_id: TEAM_A },
      { message: 'hi' },
      { team_id: TEAM_A, message: 'hi', extra: 1 },
      { team_id: TEAM_A, message: 'hi', team_ids: [TEAM_A] },
      { team_id: '*', message: 'hi' },
      { team_id: `${TEAM_A},${TEAM_B}`, message: 'hi' },
      { team_id: [TEAM_A, TEAM_B], message: 'hi' },
      { team_id: 'not-a-uuid', message: 'hi' },
      { team_id: TEAM_A, message: '' },
      { team_id: TEAM_A, message: '   ' },
      { team_id: TEAM_A, message: 'x'.repeat(CROSS_TEAM_MESSAGE_MAX + 1) },
      { team_id: TEAM_A, message: 7 },
      { team_id: TEAM_A, message: 'hi', to_partner: '' },
      { team_id: TEAM_A, message: 'hi', to_partner: '   ' },
      { team_id: TEAM_A, message: 'hi', to_partner: 'x'.repeat(CROSS_TEAM_PARTNER_NAME_MAX + 1) },
      { team_id: TEAM_A, message: 'hi', to_partner: 9 },
      { team_id: TEAM_A, message: 'hi', to_partner: null },
    ];
    for (const args of bad) expect(parseCrossTeamSendArgs(args)).toEqual({ ok: false });
  });

  it('returns INVALID_ARGS without calling the broker for any bad argument', async () => {
    const { fetch, calls } = fakeFetch(() => ({ ok: true, data: {} }));
    const badArgs: unknown[] = [
      {},
      { team_id: '*', message: 'hi' },
      { team_id: 'not-a-uuid', message: 'hi' },
      { team_id: TEAM_A, message: '' },
      { team_id: TEAM_A, message: 'x'.repeat(CROSS_TEAM_MESSAGE_MAX + 1) },
      { team_id: TEAM_A, message: 'hi', to_partner: '' },
      { team_id: TEAM_A, message: 'hi', unknown: true },
    ];
    for (const args of badArgs) {
      const res = await callTool(fetch, CROSS_TEAM_TOOL_SEND_MESSAGE, args);
      expect(errorText(res)).toBe(`INVALID_ARGS: ${CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS}`);
    }
    expect(calls).toHaveLength(0);
  });

  it('posts the normalised message and returns {ok, teamId, teamName, woke, wokePartner}', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      ok: true,
      data: { teamId: TEAM_A, teamName: 'Alpha', woke: true, wokePartner: '小克', hop: 1 },
    }));
    const res = await callTool(fetch, CROSS_TEAM_TOOL_SEND_MESSAGE, {
      team_id: ` ${TEAM_A} `,
      message: '  please check the report  ',
      to_partner: ' 小克 ',
    });
    expect(payloadText(res)).toEqual({
      ok: true,
      teamId: TEAM_A,
      teamName: 'Alpha',
      woke: true,
      wokePartner: '小克',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BROKER}/v1/send`);
    expect(calls[0].headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].body).toEqual({
      cwd: CWD,
      teamId: TEAM_A,
      message: 'please check the report',
      toPartnerName: '小克',
    });
  });

  it('omits toPartnerName when not given and forces woke=false partner to null', async () => {
    const { fetch, calls } = fakeFetch(() => ({
      ok: true,
      data: { teamId: TEAM_A, teamName: 'Alpha', woke: false, wokePartner: 'leaked?' },
    }));
    const res = await callTool(fetch, CROSS_TEAM_TOOL_SEND_MESSAGE, { team_id: TEAM_A, message: 'hi' });
    expect(payloadText(res)).toEqual({ ok: true, teamId: TEAM_A, teamName: 'Alpha', woke: false, wokePartner: null });
    expect(calls[0].body).toEqual({ cwd: CWD, teamId: TEAM_A, message: 'hi' });
  });

  it('maps every fixed broker error code to its fixed one-line text', async () => {
    const codes = [
      'INVALID_ARGS',
      'UNKNOWN_TEAM',
      'SAME_TEAM',
      'UNKNOWN_PARTNER',
      'SAME_PARTNER',
      'RATE_LIMITED',
      'LOOP_LIMIT',
      'UNAVAILABLE',
      'NOT_IMPLEMENTED',
    ] as const;
    for (const code of codes) {
      const { fetch } = fakeFetch(() => ({ ok: false, code }));
      const res = await callTool(fetch, CROSS_TEAM_TOOL_SEND_MESSAGE, { team_id: TEAM_A, message: 'hi' });
      expect(errorText(res)).toBe(`${code}: ${CROSS_TEAM_ERROR_TEXTS[code]}`);
    }
  });

  it('treats transport errors, garbage payloads and malformed data as UNAVAILABLE', async () => {
    const fetchList: CrossTeamFetch[] = [
      fakeFetch(() => ({}), { throws: true }).fetch,
      fakeFetch(() => ({}), { rawText: '' }).fetch,
      fakeFetch(() => ({ ok: true, data: [] })).fetch,
      fakeFetch(() => ({ ok: true, data: { teamId: 1, teamName: 'x', woke: false } })).fetch,
      fakeFetch(() => ({ ok: true, data: { teamId: TEAM_A, teamName: 'x', woke: 'no' } })).fetch,
      fakeFetch(() => ({ ok: false, code: 'FORBIDDEN' })).fetch,
      fakeFetch(() => ({ ok: false, code: 'BAD_REQUEST' })).fetch,
    ];
    for (const fetch of fetchList) {
      const res = await callTool(fetch, CROSS_TEAM_TOOL_SEND_MESSAGE, { team_id: TEAM_A, message: 'hi' });
      expect(errorText(res)).toBe(`UNAVAILABLE: ${CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE}`);
    }
  });

  it('aborts a hanging broker call after timeoutMs and answers UNAVAILABLE', async () => {
    const fetch: CrossTeamFetch = async (_url, init) => {
      await new Promise<void>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
      return { ok: true, status: 200, text: async () => '{}' };
    };
    const mcp = make(fetch, { timeoutMs: 20 });
    const res = await mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: CROSS_TEAM_TOOL_SEND_MESSAGE, arguments: { team_id: TEAM_A, message: 'hi' } },
    });
    const result = (res as { result: { isError?: true; content: { text: string }[] } }).result;
    expect(result.isError).toBe(true);
    expect(result.content[0].text.startsWith('UNAVAILABLE:')).toBe(true);
  });
});
