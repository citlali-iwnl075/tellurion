// @vitest-environment node
// S224 (#137): JSON-RPC core of the `tellurion_team` MCP server (one tool: send_message).
// Locks the tool schema, plain-language results (queued never claims "read", each error
// code has a next step), argument checks, and that transport problems collapse to UNAVAILABLE.
import { describe, expect, it } from 'vitest';
import {
  TEAM_DISPATCH_PROTOCOL_VERSIONS,
  TEAM_DISPATCH_SERVER_INFO_NAME,
  createTeamDispatchMcp,
  teamDispatchToolDefinitions,
  type JsonRpcResponse,
  type TeamDispatchFetch,
} from '../../src/main/teamDispatch/mcpServer';
import {
  TEAM_DISPATCH_ERROR_CODES,
  TEAM_DISPATCH_ERROR_TEXTS,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_UNAVAILABLE_TEXT,
} from '../../src/shared/teamDispatch/tool';
import { CHANNEL, CWD, RUN } from './harness';

const BROKER = 'http://127.0.0.1:23456';
const TOKEN = 'a'.repeat(64);

interface Reply {
  status?: number;
  body: unknown;
}

function fakeFetch(responder: (body: any) => Reply | Promise<Reply>) {
  const calls: { url: string; headers: Record<string, string>; body: any; method?: string }[] = [];
  const fn: TeamDispatchFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ url, headers: init?.headers ?? {}, body, method: init?.method });
    const reply = await responder(body);
    return {
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      text: async () => (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
    };
  };
  return { fn, calls };
}


function respond(responder: (body: any) => Reply | Promise<Reply>): TeamDispatchFetch {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    const reply = await responder(body);
    return {
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      text: async () => (typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
    };
  };
}

function okData(extra: Record<string, unknown> = {}) {
  return {
    queued: [{ partnerId: 'p2', name: '二号' }],
    picked: null,
    ...extra,
  };
}

function textOf(res: JsonRpcResponse | undefined): { text: string; isError: boolean } {
  expect(res && 'result' in res).toBe(true);
  const result = (res as { result: { content: { type: string; text: string }[]; isError?: boolean } }).result;
  expect(result.content).toHaveLength(1);
  expect(result.content[0].type).toBe('text');
  return { text: result.content[0].text, isError: result.isError === true };
}

function make(fetchFn: TeamDispatchFetch, overrides: Record<string, unknown> = {}) {
  return createTeamDispatchMcp({
    brokerUrl: BROKER,
    token: TOKEN,
    cwd: CWD,
    fetch: fetchFn,
    ...overrides,
  });
}

async function call(
  mcp: ReturnType<typeof createTeamDispatchMcp>,
  args: unknown,
  id: string | number = 1,
): Promise<JsonRpcResponse | undefined> {
  return mcp.handle({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: TEAM_DISPATCH_TOOL_SEND_MESSAGE, arguments: args },
  });
}

describe('tellurion_team MCP: initialize / tools/list', () => {
  it('validates constructor options', () => {
    expect(() => createTeamDispatchMcp(undefined as never)).toThrow();
    expect(() => createTeamDispatchMcp({ brokerUrl: 'http://example.com:80', token: TOKEN })).toThrow();
    expect(() => createTeamDispatchMcp({ brokerUrl: BROKER, token: 'short' })).toThrow();
    expect(() => createTeamDispatchMcp({ brokerUrl: BROKER, token: TOKEN, fetch: 'nope' as never })).toThrow();
  });

  it('negotiates the protocol version and reports capabilities/serverInfo', async () => {
    const mcp = make(respond(async () => ({ body: { ok: true, data: okData() } })));
    for (const version of TEAM_DISPATCH_PROTOCOL_VERSIONS) {
      const res = await mcp.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'x', version: '1' } },
      });
      expect(res).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: TEAM_DISPATCH_SERVER_INFO_NAME, version: '0.4.0' },
        },
      });
    }
    expect(TEAM_DISPATCH_SERVER_INFO_NAME).toBe('tellurion_team');
    const unknown = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    expect((unknown as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      TEAM_DISPATCH_PROTOCOL_VERSIONS[0]
    );
    const empty = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'initialize' });
    expect((empty as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      TEAM_DISPATCH_PROTOCOL_VERSIONS[0]
    );
  });

  it('answers ping and never answers notifications', async () => {
    const mcp = make(respond(async () => ({ body: { ok: true, data: okData() } })));
    expect(await mcp.handle({ jsonrpc: '2.0', id: 'p', method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 'p', result: {} });
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'ping' })).toBeUndefined();
  });

  it('lists send_message plus the task-board tools and goal_view (send_message first, same server)', async () => {
    const mcp = make(respond(async () => ({ body: { ok: true, data: okData() } })));
    const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (res as { result: { tools: Record<string, any>[] } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual([
      TEAM_DISPATCH_TOOL_SEND_MESSAGE,
      TEAM_DISPATCH_TOOL_TASK_LIST,
      TEAM_DISPATCH_TOOL_TASK_CREATE,
      TEAM_DISPATCH_TOOL_TASK_UPDATE,
      TEAM_DISPATCH_TOOL_GOAL_VIEW,
      TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
      TEAM_DISPATCH_TOOL_TASK_REVIEW,
    ]);
    const tool = tools[0];
    expect(tool.name).toBe('send_message');
    expect(tool.name).toBe(TEAM_DISPATCH_TOOL_SEND_MESSAGE);
    expect(tool.description).toContain('"auto"');
    expect(tool.description).toContain('默认用法');
    expect(tool.description).toContain('"all"');
    expect(tool.description).toContain('伙伴的名字');
    expect(tool.description).toContain('prefer');
    expect(tool.description).toContain('8');
    expect(tool.description).toContain('4000');
    expect(tool.inputSchema).toMatchObject({
      type: 'object',
      required: ['message'],
      additionalProperties: false,
    });
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['message', 'prefer', 'to']);
    expect(tool.inputSchema.properties.message).toMatchObject({ type: 'string', minLength: 1, maxLength: 4000 });
    expect(tool.inputSchema.properties.to).toMatchObject({ type: 'string', minLength: 1, maxLength: 64 });
    expect(tool.inputSchema.properties.prefer).toMatchObject({ type: 'array', maxItems: 8 });
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    // S225 task-board tools: shared schemas, no `op` property, create reminds about send_message.
    const [taskList, taskCreate, taskUpdate] = tools.slice(1);
    expect(taskList.inputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(taskList.inputSchema.properties)).toEqual(['status']);
    expect(taskList.inputSchema.properties.status.enum).toEqual(['pending', 'in_progress', 'completed']);
    expect(taskList.annotations).toMatchObject({ readOnlyHint: true });

    expect(taskCreate.inputSchema).toMatchObject({
      type: 'object',
      required: ['title'],
      additionalProperties: false,
    });
    expect(Object.keys(taskCreate.inputSchema.properties).sort()).toEqual(['blockedBy', 'checklist', 'description', 'owner', 'parentId', 'title']);
    expect(taskCreate.inputSchema.properties.title).toMatchObject({ type: 'string', minLength: 1, maxLength: 200 });
    expect(taskCreate.inputSchema.properties.description).toMatchObject({ type: 'string', maxLength: 4000 });
    expect(taskCreate.inputSchema.properties.blockedBy).toMatchObject({ type: 'array', maxItems: 8 });
    expect(taskCreate.description).toContain('send_message');

    expect(taskUpdate.inputSchema).toMatchObject({
      type: 'object',
      required: ['id', 'expectedUpdatedAt'],
      additionalProperties: false,
    });
    expect(Object.keys(taskUpdate.inputSchema.properties).sort()).toEqual(['checklist', 'expectedUpdatedAt', 'id', 'note', 'owner', 'status']);
    expect(taskUpdate.inputSchema.properties.expectedUpdatedAt).toMatchObject({ type: 'integer', minimum: 0 });
    expect(taskUpdate.inputSchema.properties.status.enum).toEqual(['pending', 'in_progress', 'completed']);
    expect(taskUpdate.description).toContain('REVISION_CONFLICT');

    // S234b: task_propose_change + task_review share the same broker server.
    const [proposal, review] = tools.slice(5);
    expect(proposal.name).toBe('task_propose_change');
    expect(proposal.inputSchema).toMatchObject({
      type: 'object',
      required: ['id', 'field', 'reason', 'discussedBy'],
      additionalProperties: false,
    });
    expect(Object.keys(proposal.inputSchema.properties).sort()).toEqual(['discussedBy', 'field', 'id', 'reason', 'to']);
    expect(proposal.inputSchema.properties.field.enum).toEqual(['title', 'description', 'move', 'delete']);
    expect(proposal.inputSchema.properties.reason).toMatchObject({ type: 'string', minLength: 1, maxLength: 500 });
    expect(proposal.inputSchema.properties.discussedBy).toMatchObject({ type: 'array', maxItems: 8 });
    expect(proposal.description).toContain('同意');
    expect(review.name).toBe('task_review');
    expect(review.inputSchema).toMatchObject({
      type: 'object',
      required: ['id', 'verdict'],
      additionalProperties: false,
    });
    expect(Object.keys(review.inputSchema.properties).sort()).toEqual(['id', 'note', 'verdict']);
    expect(review.inputSchema.properties.verdict.enum).toEqual(['pass', 'changes']);
    expect(review.inputSchema.properties.note).toMatchObject({ type: 'string', maxLength: 1000 });
    expect(review.description).toContain('changes');
    expect(proposal.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(review.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });

    expect(teamDispatchToolDefinitions()).toHaveLength(7);
  });

  it('answers unknown methods, malformed JSON and missing tool names with JSON-RPC errors', async () => {
    const mcp = make(respond(async () => ({ body: { ok: true, data: okData() } })));
    expect(await mcp.handle('{bad json')).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    expect(await mcp.handle('[]')).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 5, method: 'resources/list' })).toMatchObject({
      jsonrpc: '2.0',
      id: 5,
      error: { code: -32601 },
    });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {} })).toMatchObject({
      jsonrpc: '2.0',
      id: 6,
      error: { code: -32602 },
    });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 7, method: 42 })).toMatchObject({
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32600 },
    });
  });
});

describe('tellurion_team MCP: tools/call send_message', () => {
  it('posts {cwd,to,message} to the broker with the bearer token and returns plain success text', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: okData() } }));
    const mcp = make(fn);
    const res = await call(mcp, { to: 'auto', message: '  帮我看一下表格  ' });
    expect(calls).toEqual([
      {
        url: `${BROKER}/v1/send`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: { cwd: CWD, to: 'auto', message: '帮我看一下表格' },
      },
    ]);
    const { text, isError } = textOf(res);
    expect(isError).toBe(false);
    expect(text).toContain('已排队给二号');
    expect(text).not.toContain('已读');
    expect(text).not.toContain(BROKER);
    expect(text).not.toContain(CWD);
  });

  it('omitting `to` defaults to auto; prefer is forwarded only with auto', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: okData() } }));
    const mcp = make(fn);
    await call(mcp, { message: '默认收件' });
    await call(mcp, { to: 'auto', message: 'hi', prefer: ['三号', ' 三号 ', '二号'] });
    await call(mcp, { to: 'all', message: '开会了' });
    await call(mcp, { to: ' 二号 ', message: '早上好' });
    expect(calls.map((c) => c.body)).toEqual([
      { cwd: CWD, to: 'auto', message: '默认收件' },
      { cwd: CWD, to: 'auto', message: 'hi', prefer: ['三号', '二号'] },
      { cwd: CWD, to: 'all', message: '开会了' },
      { cwd: CWD, to: '二号', message: '早上好' },
    ]);
  });

  it('auto pick text mentions the chosen partner, availability and quota', async () => {
    const data = okData({
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true },
    });
    const mcp = make(respond(async () => ({ body: { ok: true, data } })));
    const { text, isError } = textOf(await call(mcp, { to: 'auto', message: 'hi' }));
    expect(isError).toBe(false);
    expect(text).toContain('已排队给二号');
    expect(text).toContain('自动挑选：二号，有空，额度用了 12%');
    expect(text).not.toContain('已读');

    const stale = make(respond(async () => ({
      body: { ok: true, data: okData({ picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: false } }) },
    })));
    expect(textOf(await call(stale, { to: 'auto', message: 'hi' })).text).toContain('数字可能不是最新');
  });

  it('rejects invalid arguments with INVALID before touching the broker', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: okData() } }));
    const mcp = make(fn);
    const badArgs: unknown[] = [
      undefined,
      null,
      'hi',
      {},
      { to: 'auto', message: '' },
      { to: 'auto', message: '   ' },
      { to: 'auto', message: 'x'.repeat(4001) },
      { to: '', message: 'hi' },
      { to: 'x'.repeat(65), message: 'hi' },
      { to: 'auto', message: 'hi', prefer: '二号' },
      { to: 'auto', message: 'hi', prefer: Array.from({ length: 9 }, (_, i) => `p${i}`) },
      { to: '二号', message: 'hi', prefer: ['三号'] },
      { to: 'all', message: 'hi', prefer: ['三号'] },
      { to: 'auto', message: 'hi', prefer: [''] },
      { to: 'auto', message: 'hi', prefer: ['all'] },
      { to: 'auto', message: 'hi', runId: RUN },
      { to: 'auto', message: 'hi', channelId: CHANNEL },
      { to: 'auto', message: 'hi', partnerId: 'claude' },
      { to: 'auto', message: 'hi', unknown: true },
    ];
    for (const args of badArgs) {
      const { text, isError } = textOf(await call(mcp, args));
      expect(isError).toBe(true);
      expect(text).toBe(`INVALID: ${TEAM_DISPATCH_ERROR_TEXTS.INVALID}`);
    }
    expect(calls).toHaveLength(0);
  });

  it('accepts a 4000-character message and forwards it trimmed', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: okData() } }));
    const mcp = make(fn);
    const message = '字'.repeat(4000);
    const { isError } = textOf(await call(mcp, { to: 'auto', message: `  ${message}  ` }));
    expect(isError).toBe(false);
    expect(calls[0].body.message).toBe(message);
  });

  it('renders every error code as `${code}: 白话` with isError and no URLs/paths', async () => {
    for (const code of TEAM_DISPATCH_ERROR_CODES) {
      const extras: Record<string, unknown> = {};
      if (code === 'UNKNOWN_PARTNER') extras.partners = ['二号', '三号'];
      if (code === 'NO_FREE_PARTNER') {
        extras.partners = [
          { name: '二号', busy: true, quotaUsed: 80, quotaFresh: true },
          { name: '三号', busy: true, quotaUsed: 10, quotaFresh: false },
        ];
      }
      const mcp = make(respond(async () => ({ status: 400, body: { ok: false, code, ...extras } })));
      const { text, isError } = textOf(await call(mcp, { to: 'auto', message: 'hi' }));
      expect(isError).toBe(true);
      expect(text.startsWith(`${code}: `)).toBe(true);
      if (code === 'UNKNOWN_PARTNER') {
        expect(text).toContain('现有伙伴：二号、三号');
        expect(text).toContain('"auto"');
      } else if (code === 'NO_FREE_PARTNER') {
        expect(text).toContain('二号：忙，额度用了 80%');
        expect(text).toContain('三号：忙，额度用了 10%（数字可能不是最新）');
        expect(text).toContain('排队等他有空');
      } else {
        expect(text).toBe(`${code}: ${TEAM_DISPATCH_ERROR_TEXTS[code]}`);
      }
      expect(text).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);
    }
  });

  it('collapses unknown codes, malformed payloads, HTTP/network errors and timeouts to UNAVAILABLE', async () => {
    const fetches: TeamDispatchFetch[] = [
      async () => ({ ok: false, status: 500, text: async () => JSON.stringify({ ok: false, code: 'PAYLOAD_TOO_LARGE' }) }),
      async () => ({ ok: false, status: 500, text: async () => 'not json' }),
      async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: { queued: 'nope' } }) }),
      async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: null }) }),
      async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ result: 1 }) }),
      async () => ({ ok: true, status: 200, text: async () => JSON.stringify([1, 2]) }),
      async () => {
        throw new Error('ECONNREFUSED');
      },
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    ];
    for (const fn of fetches) {
      const mcp = make(fn, { timeoutMs: 30 });
      const { text, isError } = textOf(await call(mcp, { to: 'auto', message: 'hi' }));
      expect(isError).toBe(true);
      expect(text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    }
  });

  it('handles an unknown tool name inside tools/call as INVALID without calling the broker', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: okData() } }));
    const mcp = make(fn);
    const res = await mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'delete_everything', arguments: { to: 'auto', message: 'hi' } },
    });
    const { text, isError } = textOf(res);
    expect(isError).toBe(true);
    expect(text.startsWith('INVALID: ')).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('tellurion_team MCP: tools/call task_list / task_create / task_update (S225)', () => {
  async function callNamed(
    mcp: ReturnType<typeof createTeamDispatchMcp>,
    name: string,
    args: unknown,
    id: string | number = 1,
  ): Promise<JsonRpcResponse | undefined> {
    return mcp.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  }

  const TASK = {
    id: 'task-1',
    title: '修好登录',
    status: 'pending',
    owner: null,
    blockedBy: [],
    updatedAt: 1700000000000,
  };

  it('task_list posts {cwd, op:"list", status?} to /v1/tasks and returns a plain list with updatedAt', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { tasks: [TASK] } } }));
    const mcp = make(fn);
    const listed = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_LIST, {}));
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain('这个频道现在有 1 张卡片');
    expect(listed.text).toContain('id=task-1');
    expect(listed.text).toContain('状态：待办');
    expect(listed.text).toContain('负责人：未指派');
    expect(listed.text).toContain('updatedAt=1700000000000');

    textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_LIST, { status: 'in_progress' }));
    expect(calls).toEqual([
      {
        url: `${BROKER}/v1/tasks`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: { cwd: CWD, op: 'list' },
      },
      {
        url: `${BROKER}/v1/tasks`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: { cwd: CWD, op: 'list', status: 'in_progress' },
      },
    ]);

    const empty = make(respond(async () => ({ body: { ok: true, data: { tasks: [] } } })));
    expect(textOf(await callNamed(empty, TEAM_DISPATCH_TOOL_TASK_LIST, { status: 'completed' })).text).toContain(
      '状态是「已完成」的卡片一张也没有'
    );
  });

  it('task_create posts trimmed fields to /v1/tasks and reminds the model to send_message to wake the owner', async () => {
    const created = { ...TASK, id: 'task-new', owner: '二号', blockedBy: ['task-0'], updatedAt: 1700000000100 };
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { task: created } } }));
    const mcp = make(fn);
    const res = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_CREATE, {
        title: '  修好登录  ',
        description: '  登录按钮没反应  ',
        owner: ' 二号 ',
        blockedBy: ['task-0', ' task-0 '],
      })
    );
    expect(res.isError).toBe(false);
    expect(res.text).toContain('已建卡：修好登录');
    expect(res.text).toContain('建卡不会叫醒');
    expect(res.text).toContain('send_message');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BROKER}/v1/tasks`);
    expect(calls[0].body).toEqual({
      cwd: CWD,
      op: 'create',
      title: '修好登录',
      description: '登录按钮没反应',
      owner: '二号',
      blockedBy: ['task-0'],
    });

    const unowned = make(respond(async () => ({ body: { ok: true, data: { task: TASK } } })));
    const text = textOf(await callNamed(unowned, TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi' })).text;
    expect(text).toContain('send_message');
    expect(text).not.toContain('已读');
  });

  it('task_update posts id/expectedUpdatedAt/status/owner to /v1/tasks and renders the updated card', async () => {
    const updated = { ...TASK, status: 'in_progress', owner: '三号', updatedAt: 1700000000200 };
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { task: updated } } }));
    const mcp = make(fn);
    const res = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_UPDATE, {
        id: ' task-1 ',
        expectedUpdatedAt: 1700000000000,
        status: 'in_progress',
        owner: '三号',
      })
    );
    expect(res.isError).toBe(false);
    expect(res.text).toContain('已更新卡片「修好登录」');
    expect(res.text).toContain('状态：进行中');
    expect(res.text).toContain('负责人：三号');
    expect(res.text).toContain('updatedAt=1700000000200');
    expect(calls[0].body).toEqual({
      cwd: CWD,
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: 1700000000000,
      status: 'in_progress',
      owner: '三号',
    });
  });

  it('rejects invalid task arguments and any identity/op spoofing with INVALID before touching the broker', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { tasks: [] } } }));
    const mcp = make(fn);
    const cases: [string, unknown][] = [
      [TEAM_DISPATCH_TOOL_TASK_LIST, undefined],
      [TEAM_DISPATCH_TOOL_TASK_LIST, { status: 'blocked' }],
      [TEAM_DISPATCH_TOOL_TASK_LIST, { runId: RUN }],
      [TEAM_DISPATCH_TOOL_TASK_LIST, { op: 'list' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, {}],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: '   ' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x'.repeat(201) }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', description: 'x'.repeat(4001) }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', owner: 'auto' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', owner: 'ALL' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', owner: 'x'.repeat(65) }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', blockedBy: Array.from({ length: 9 }, (_, i) => `t${i}`) }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', blockedBy: [''] }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', runId: RUN }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', channelId: CHANNEL }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', partnerId: 'claude' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', op: 'create' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1700000000000 }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { expectedUpdatedAt: 1700000000000, status: 'completed' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: -1, status: 'completed' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1.5, status: 'completed' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: '1700000000000', status: 'completed' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, status: 'done' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, status: 'completed', owner: 'all' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task 1', expectedUpdatedAt: 1, status: 'completed' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, status: 'completed', runId: RUN }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, status: 'completed', op: 'update' }],
    ];
    for (const [name, args] of cases) {
      const { text, isError } = textOf(await callNamed(mcp, name, args));
      expect(isError).toBe(true);
      expect(text).toBe(`INVALID: ${TEAM_DISPATCH_ERROR_TEXTS.INVALID}`);
    }
    expect(calls).toHaveLength(0);
  });

  it('renders REVISION_CONFLICT with the latest card and NOT_FOUND as plain next steps', async () => {
    const latest = { ...TASK, status: 'in_progress', owner: '二号', updatedAt: 1700000000500 };
    const mcp = make(
      respond(async (body) => {
        if (body.op === 'update' && body.id === 'task-1') {
          return { status: 409, body: { ok: false, code: 'REVISION_CONFLICT', task: latest } };
        }
        return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
      })
    );
    const conflict = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_UPDATE, {
        id: 'task-1',
        expectedUpdatedAt: 1700000000000,
        status: 'completed',
      })
    );
    expect(conflict.isError).toBe(true);
    expect(conflict.text.startsWith(`REVISION_CONFLICT: ${TEAM_DISPATCH_ERROR_TEXTS.REVISION_CONFLICT}`)).toBe(true);
    expect(conflict.text).toContain('最新状态：id=task-1');
    expect(conflict.text).toContain('状态：进行中');
    expect(conflict.text).toContain('负责人：二号');
    expect(conflict.text).toContain('updatedAt=1700000000500');
    expect(conflict.text).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);

    const missing = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-9', expectedUpdatedAt: 1, status: 'completed' })
    );
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe(`NOT_FOUND: ${TEAM_DISPATCH_ERROR_TEXTS.NOT_FOUND}`);
    expect(missing.text).toContain('task_list');
  });

  it('collapses malformed task payloads and unknown codes to UNAVAILABLE', async () => {
    const bodies: unknown[] = [
      { ok: true, data: { tasks: 'nope' } },
      { ok: true, data: { tasks: [{ id: 'x' }] } },
      { ok: true, data: { task: { id: 'x', title: 't', status: 'pending', updatedAt: 'soon' } } },
      { ok: true, data: null },
      { ok: false, code: 'SOMETHING_NEW' },
    ];
    for (const body of bodies) {
      const mcp = make(respond(async () => ({ status: 500, body })));
      const { text, isError } = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi' }));
      expect(isError).toBe(true);
      expect(text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    }
  });
});

describe('tellurion_team MCP: goal_view + G1a task fields (S234)', () => {
  async function callNamed(
    mcp: ReturnType<typeof createTeamDispatchMcp>,
    name: string,
    args: unknown,
    id: string | number = 1
  ): Promise<JsonRpcResponse | undefined> {
    return mcp.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  }

  const PARENT = {
    id: 'task-1',
    title: '修好登录',
    status: 'in_progress',
    owner: '二号',
    blockedBy: [],
    updatedAt: 1700000000000,
    parentId: null,
    position: 0,
    checklist: [
      { title: '改 CSS', done: true },
      { title: '补测试', done: false },
    ],
    needsReview: true,
    reviewState: 'waiting',
    reviewer: '小克',
    reviewRound: 1,
    reviewNote: null,
    description: '登录按钮没反应',
    submissionNote: null,
  };
  const CHILD = {
    id: 'task-2',
    title: '补测试',
    status: 'pending',
    owner: null,
    blockedBy: ['task-1'],
    updatedAt: 1700000000100,
    parentId: 'task-1',
    position: 0,
    checklist: [],
    needsReview: false,
    reviewState: 'none',
    reviewRound: 0,
  };

  it('goal_view posts {cwd} to /v1/goal and renders the whole board in plain text', async () => {
    const { fn, calls } = fakeFetch(() => ({
      body: { ok: true, data: { goalTitle: '登录问题清零', autopilot: true, tasks: [PARENT, CHILD] } },
    }));
    const mcp = make(fn);
    const res = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_GOAL_VIEW, undefined));
    expect(res.isError).toBe(false);
    expect(res.text).toContain('团队目标：「登录问题清零」');
    expect(res.text).toContain('自动推进：开着');
    expect(res.text).toContain('目标看板共 2 张卡片');
    expect(res.text).toContain('1. id=task-1，标题「修好登录」');
    expect(res.text).toContain('小步骤 1/2（[x] 改 CSS；[ ] 补测试）');
    expect(res.text).toContain('审查：排队等审查（第 1 轮）');
    expect(res.text).toContain('  1.1. id=task-2，标题「补测试」');
    expect(res.text).toContain('审查：不用审查');
    expect(res.text).not.toMatch(/https?:\/\/|[A-Za-z]:\\/);
    expect(calls).toEqual([
      {
        url: `${BROKER}/v1/goal`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: { cwd: CWD },
      },
    ]);

    const blank = make(
      respond(async () => ({ body: { ok: true, data: { goalTitle: null, autopilot: false, tasks: [] } } }))
    );
    const empty = textOf(await callNamed(blank, TEAM_DISPATCH_TOOL_GOAL_VIEW, {}));
    expect(empty.isError).toBe(false);
    expect(empty.text).toContain('团队目标：还没设标题');
    expect(empty.text).toContain('自动推进：关着');
    expect(empty.text).toContain('看板上还没有卡片');
  });

  it('goal_view rejects any argument key with INVALID before touching the broker', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { autopilot: true, tasks: [] } } }));
    const mcp = make(fn);
    for (const args of [{ status: 'pending' }, { runId: RUN }, { limit: 5 }, 'nope', [1]]) {
      const { text, isError } = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_GOAL_VIEW, args));
      expect(isError).toBe(true);
      expect(text).toBe(`INVALID: ${TEAM_DISPATCH_ERROR_TEXTS.INVALID}`);
    }
    expect(calls).toHaveLength(0);
  });

  it('task_create forwards parentId/checklist and task_update forwards checklist/note', async () => {
    const created = { ...CHILD, id: 'task-new', title: '子卡', status: 'pending', parentId: 'task-1', position: 1 };
    const updated = { ...PARENT, checklist: [], submissionNote: '已交件', updatedAt: 1700000000300 };
    const { fn, calls } = fakeFetch((body) => {
      if (body.op === 'create') return { body: { ok: true, data: { task: created } } };
      return { body: { ok: true, data: { task: updated } } };
    });
    const mcp = make(fn);
    const createdRes = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_CREATE, {
        title: ' 子卡 ',
        parentId: ' task-1 ',
        checklist: [
          { title: ' 第一步 ', done: false },
          { title: '第二步', done: true },
        ],
      })
    );
    expect(createdRes.isError).toBe(false);
    expect(createdRes.text).toContain('已建卡：子卡');
    const updatedRes = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_UPDATE, {
        id: 'task-1',
        expectedUpdatedAt: 1700000000000,
        checklist: [],
        note: ' 已交件 ',
      })
    );
    expect(updatedRes.isError).toBe(false);
    expect(updatedRes.text).toContain('已更新卡片「修好登录」');
    expect(calls.map((c) => c.body)).toEqual([
      {
        cwd: CWD,
        op: 'create',
        title: '子卡',
        parentId: 'task-1',
        checklist: [
          { title: '第一步', done: false },
          { title: '第二步', done: true },
        ],
      },
      {
        cwd: CWD,
        op: 'update',
        id: 'task-1',
        expectedUpdatedAt: 1700000000000,
        checklist: [],
        note: '已交件',
      },
    ]);
  });

  it('rejects G1a field mistakes (parentId on update, bad checklist, overlong note) with INVALID', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { task: PARENT } } }));
    const mcp = make(fn);
    const cases: [string, unknown][] = [
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', parentId: 'bad id' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', parentId: 7 }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', checklist: 'nope' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', checklist: [{ title: '', done: false }] }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', checklist: [{ title: 'x'.repeat(41), done: false }] }],
      [
        TEAM_DISPATCH_TOOL_TASK_CREATE,
        { title: 'hi', checklist: Array.from({ length: 9 }, (_, i) => ({ title: `s${i}`, done: false })) },
      ],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', note: 'nope' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'hi', status: 'pending' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, parentId: 'task-2' }],
      [
        TEAM_DISPATCH_TOOL_TASK_UPDATE,
        { id: 'task-1', expectedUpdatedAt: 1, checklist: [{ title: 'ok', done: false, extra: 1 }] },
      ],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, note: 'x'.repeat(2001) }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1, note: 42 }],
    ];
    for (const [name, args] of cases) {
      const { text, isError } = textOf(await callNamed(mcp, name, args));
      expect(isError).toBe(true);
      expect(text).toBe(`INVALID: ${TEAM_DISPATCH_ERROR_TEXTS.INVALID}`);
    }
    expect(calls).toHaveLength(0);
  });

  it('collapses malformed goal payloads and a missing route (404) to UNAVAILABLE', async () => {
    const bodies: unknown[] = [
      { ok: true, data: null },
      { ok: true, data: { autopilot: true } },
      { ok: true, data: { autopilot: true, tasks: [{ id: 'x' }] } },
      { ok: true, data: { autopilot: 'yes', tasks: [] } },
    ];
    for (const body of bodies) {
      const mcp = make(respond(async () => ({ status: 500, body })));
      const { text, isError } = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_GOAL_VIEW, {}));
      expect(isError).toBe(true);
      expect(text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    }
    const missing = make(respond(async () => ({ status: 404, body: { ok: false, error: 'NOT_FOUND' } })));
    const res = textOf(await callNamed(missing, TEAM_DISPATCH_TOOL_GOAL_VIEW, {}));
    expect(res.isError).toBe(true);
    expect(res.text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
  });
});

describe('tellurion_team MCP: task_review + task_propose_change (S234b)', () => {
  async function callNamed(
    mcp: ReturnType<typeof createTeamDispatchMcp>,
    name: string,
    args: unknown,
    id: string | number = 1
  ): Promise<JsonRpcResponse | undefined> {
    return mcp.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  }

  const CARD = {
    id: 'task-1',
    title: '修好登录',
    status: 'completed',
    owner: '二号',
    blockedBy: [],
    updatedAt: 1700000000000,
    parentId: null,
    position: 0,
    checklist: [],
    needsReview: true,
    reviewState: 'passed',
    reviewer: '小克',
    reviewRound: 1,
    reviewNote: null,
  };
  const PASSED = { ...CARD, reviewState: 'passed' };
  const CHANGES1 = { ...CARD, status: 'in_progress', reviewState: 'changes', reviewRound: 1 };
  const CHANGES2 = { ...CARD, status: 'in_progress', reviewState: 'changes', reviewRound: 2 };

  it('task_review posts {cwd,id,verdict[,note]} to /v1/review and renders pass / changes texts', async () => {
    const { fn, calls } = fakeFetch((body) =>
      body.verdict === 'pass'
        ? { body: { ok: true, data: { task: PASSED } } }
        : { body: { ok: true, data: { task: body.note && body.note.includes('第二次') ? CHANGES2 : CHANGES1 } } }
    );
    const mcp = make(fn);

    const passed = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', note: '   ' }));
    expect(passed.isError).toBe(false);
    expect(passed.text).toBe(
      '审查通过：id=task-1，标题「修好登录」，状态：已完成，负责人：二号，审查：审查通过（第 1 轮）。这张卡片已经完成，不用再做什么。'
    );

    const changed = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes', note: '  登录按钮还是没反应 ' })
    );
    expect(changed.isError).toBe(false);
    expect(changed.text).toBe(
      '已退回修改（第 1 轮，卡片已经退回给负责人修改）：id=task-1，标题「修好登录」，状态：进行中，负责人：二号，审查：要改（第 1 轮）。'
    );

    const twice = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes', note: '第二次退回' })
    );
    expect(twice.isError).toBe(false);
    expect(twice.text).toBe(
      '已退回修改（第 2 轮，已经退回两次，接下来由用户决定是否继续）：id=task-1，标题「修好登录」，状态：进行中，负责人：二号，审查：要改（第 2 轮）。'
    );

    expect(calls.map((c) => c.url)).toEqual([`${BROKER}/v1/review`, `${BROKER}/v1/review`, `${BROKER}/v1/review`]);
    expect(calls.map((c) => c.method)).toEqual(['POST', 'POST', 'POST']);
    expect(calls[0].body).toEqual({ cwd: CWD, id: 'task-1', verdict: 'pass' });
    expect(calls[1].body).toEqual({ cwd: CWD, id: 'task-1', verdict: 'changes', note: '登录按钮还是没反应' });
    expect(calls[2].body).toEqual({ cwd: CWD, id: 'task-1', verdict: 'changes', note: '第二次退回' });
  });

  it('task_propose_change posts {cwd,id,field,reason,discussedBy[,to]} to /v1/proposal and explains the user decides', async () => {
    const { fn, calls } = fakeFetch((body) => ({
      body: { ok: true, data: { id: 'q-card-1', taskId: body.id, field: body.field } },
    }));
    const mcp = make(fn);

    const title = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, {
        id: 'task-1',
        field: 'title',
        to: ' 修好登录页 ',
        reason: '  标题写错了 ',
        discussedBy: [' 小克 ', '小克', '二号'],
      })
    );
    expect(title.isError).toBe(false);
    expect(title.text).toBe(
      '已送出改动提议（改标题）：卡片 id=task-1，提议编号=q-card-1。看板上的卡片现在还没有改：' +
        '提议会出现在用户那边的协作面板里，等用户按「同意」才会生效；按「不同意」会把理由交回给你。' +
        '不要自己改看板，也不要重复送同一份提议。'
    );

    const del = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, {
        id: 'task-1',
        field: 'delete',
        reason: '重复卡片',
        discussedBy: ['小克', '二号'],
      })
    );
    expect(del.isError).toBe(false);
    expect(del.text).toContain('已送出改动提议（删除卡片）：卡片 id=task-1，提议编号=q-card-1。');

    expect(calls.map((c) => c.url)).toEqual([`${BROKER}/v1/proposal`, `${BROKER}/v1/proposal`]);
    expect(calls[0].body).toEqual({
      cwd: CWD,
      id: 'task-1',
      field: 'title',
      to: '修好登录页',
      reason: '标题写错了',
      discussedBy: ['小克', '二号'],
    });
    expect(calls[1].body).toEqual({
      cwd: CWD,
      id: 'task-1',
      field: 'delete',
      reason: '重复卡片',
      discussedBy: ['小克', '二号'],
    });
    expect('to' in (calls[1].body as Record<string, unknown>)).toBe(false);
  });

  it('rejects review / proposal argument mistakes with INVALID before calling the broker', async () => {
    const { fn, calls } = fakeFetch(() => ({ body: { ok: true, data: { task: PASSED } } }));
    const mcp = make(fn);
    const cases: [string, unknown][] = [
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'approve' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes', note: '   ' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', note: 'x'.repeat(1001) }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', extra: 1 }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'bad id', verdict: 'pass' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { verdict: 'pass' }],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'owner', reason: 'x', discussedBy: ['小克'] },
      ],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'title', to: '新标题', reason: ' ', discussedBy: ['小克'] }],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'title', reason: 'x', discussedBy: ['小克'] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'delete', to: 'task-2', reason: 'x', discussedBy: ['小克'] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'move', to: 'bad id', reason: 'x', discussedBy: ['小克'] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        {
          id: 'task-1',
          field: 'move',
          to: null,
          reason: 'x',
          discussedBy: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
        },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'title', to: '新标题', reason: 'x'.repeat(501), discussedBy: ['小克'] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'title', to: '新标题', reason: 'x', discussedBy: ['bad id'] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'title', to: '新标题', reason: 'x', discussedBy: '小克' },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'description', to: 5, reason: 'x', discussedBy: [] },
      ],
    ];
    for (const [name, args] of cases) {
      const { text, isError } = textOf(await callNamed(mcp, name, args));
      expect(isError).toBe(true);
      expect(text).toBe(`INVALID: ${TEAM_DISPATCH_ERROR_TEXTS.INVALID}`);
    }
    expect(calls).toHaveLength(0);
  });

  it('passes FORBIDDEN / NOT_FOUND through and keeps the latest card on REVISION_CONFLICT', async () => {
    const latest = { ...CHANGES1, title: '改过的标题', updatedAt: 1700000009999 };
    const { fn } = fakeFetch((body) => {
      if (body.id === 'forbidden') return { status: 403, body: { ok: false, code: 'FORBIDDEN' } };
      if (body.id === 'missing') return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
      if (body.id === 'conflict') return { status: 409, body: { ok: false, code: 'REVISION_CONFLICT', task: latest } };
      return { body: { ok: true, data: { task: PASSED } } };
    });
    const mcp = make(fn);

    const forbidden = textOf(await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'forbidden', verdict: 'pass' }));
    expect(forbidden.isError).toBe(true);
    expect(forbidden.text).toBe(`FORBIDDEN: ${TEAM_DISPATCH_ERROR_TEXTS.FORBIDDEN}`);

    const missing = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, {
        id: 'missing',
        field: 'delete',
        reason: 'x',
        discussedBy: ['小克'],
      })
    );
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe(`NOT_FOUND: ${TEAM_DISPATCH_ERROR_TEXTS.NOT_FOUND}`);

    const conflict = textOf(
      await callNamed(mcp, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'conflict', verdict: 'changes', note: '重做' })
    );
    expect(conflict.isError).toBe(true);
    expect(conflict.text.startsWith(`REVISION_CONFLICT: ${TEAM_DISPATCH_ERROR_TEXTS.REVISION_CONFLICT}`)).toBe(true);
    expect(conflict.text).toContain('改过的标题');
    expect(conflict.text).toContain('1700000009999');
  });

  it('collapses malformed review / proposal payloads and a missing route (404 without code) to UNAVAILABLE', async () => {
    const badBodies: { name: string; args: unknown; body: unknown }[] = [
      { name: TEAM_DISPATCH_TOOL_TASK_REVIEW, args: { id: 'task-1', verdict: 'pass' }, body: { ok: true, data: null } },
      {
        name: TEAM_DISPATCH_TOOL_TASK_REVIEW,
        args: { id: 'task-1', verdict: 'pass' },
        body: { ok: true, data: { task: null } },
      },
      {
        name: TEAM_DISPATCH_TOOL_TASK_REVIEW,
        args: { id: 'task-1', verdict: 'pass' },
        body: { ok: true, data: { id: 'task-1' } },
      },
      {
        name: TEAM_DISPATCH_TOOL_TASK_REVIEW,
        args: { id: 'task-1', verdict: 'pass' },
        body: { ok: true, data: { task: { ...PASSED, updatedAt: 'soon' } } },
      },
      {
        name: TEAM_DISPATCH_TOOL_TASK_REVIEW,
        args: { id: 'task-1', verdict: 'pass' },
        body: { ok: true, data: { task: { ...PASSED, status: 'done' } } },
      },
      {
        name: TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        args: { id: 'task-1', field: 'delete', reason: 'x', discussedBy: ['小克'] },
        body: { ok: true, data: null },
      },
      {
        name: TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        args: { id: 'task-1', field: 'delete', reason: 'x', discussedBy: ['小克'] },
        body: { ok: true, data: { id: 'q-1', taskId: 'task-1', field: 'owner' } },
      },
      {
        name: TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        args: { id: 'task-1', field: 'delete', reason: 'x', discussedBy: ['小克'] },
        body: { ok: false, code: 'SOMETHING_NEW' },
      },
    ];
    for (const item of badBodies) {
      const mcp = make(respond(async () => ({ status: 500, body: item.body })));
      const { text, isError } = textOf(await callNamed(mcp, item.name, item.args));
      expect(isError).toBe(true);
      expect(text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    }
    const missing = make(respond(async () => ({ status: 404, body: { ok: false, error: 'NOT_FOUND' } })));
    const reviewMissing = textOf(await callNamed(missing, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass' }));
    expect(reviewMissing.isError).toBe(true);
    expect(reviewMissing.text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    const proposalMissing = textOf(
      await callNamed(missing, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, {
        id: 'task-1',
        field: 'delete',
        reason: 'x',
        discussedBy: ['小克'],
      })
    );
    expect(proposalMissing.isError).toBe(true);
    expect(proposalMissing.text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
  });
});
