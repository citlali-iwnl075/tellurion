import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ControlToolCall, ControlToolResult } from '../../../protocol/index';
import { controlTools, parseControl } from '../../../protocol/control.mjs';
import {
  DESKTOP_ONLY_WHEN_ASKED,
  DESKTOP_SERVER_INSTRUCTIONS,
  desktopToolDescription,
} from '../../src/shared/control/desktopControlRules';
import {
  createMcpAdapter,
  SUPPORTED_PROTOCOL_VERSIONS,
  type McpAdapterOptions,
} from '../../src/main/control/mcpAdapter';
import { MAX_INPUT_BYTES, MAX_TOOL_CALLS, type ToolInvoke } from '../../src/main/control/apiTools';

const listedTools = controlTools.map((tool) => ({
  ...tool,
  description: desktopToolDescription(tool.name, tool.description),
}));

interface FixtureItem {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result: ControlToolResult;
}

// 与 apiTools.test.ts 使用相同夹具：八个工具、相同编号、参数与回包。
const FIXTURE: readonly FixtureItem[] = [
  {
    id: 'c1',
    name: 'desktop_windows',
    args: {},
    result: { ok: true, kind: 'windows', windows: [{ windowId: 'w-1', title: 'Notes' }] },
  },
  {
    id: 'c2',
    name: 'desktop_look',
    args: { windowId: 'win-1' },
    result: { ok: true, kind: 'view', viewId: 'v-1', width: 800, height: 600, controls: '1. button "OK"' },
  },
  { id: 'c3', name: 'desktop_focus', args: { windowId: 'win-1' }, result: { ok: true, kind: 'done' } },
  {
    id: 'c4',
    name: 'desktop_click',
    args: { viewId: 'view-1', x: 12, y: 34, button: 'left' },
    result: { ok: true, kind: 'done' },
  },
  {
    id: 'c5',
    name: 'desktop_type',
    args: { viewId: 'view-1', text: 'Hello 世界' },
    result: { ok: true, kind: 'done' },
  },
  {
    id: 'c6',
    name: 'desktop_keys',
    args: { viewId: 'view-1', keys: 'Ctrl+C' },
    result: { ok: true, kind: 'done' },
  },
  {
    id: 'c7',
    name: 'desktop_scroll',
    args: { viewId: 'view-1', x: 5, y: 6, ticks: -3 },
    result: { ok: true, kind: 'done' },
  },
  {
    id: 'c8',
    name: 'desktop_open',
    args: { target: 'https://example.test/docs' },
    result: { ok: true, kind: 'done' },
  },
];

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

class FakeInput extends EventEmitter {
  paused = false;

  push(chunk: string | Uint8Array): void {
    this.emit('data', chunk);
  }

  endInput(): void {
    this.emit('end');
  }

  failInput(): void {
    this.emit('error', new Error('secret input failure'));
  }

  pause(): void {
    this.paused = true;
  }
}

class FakeOutput extends EventEmitter {
  chunks: string[] = [];
  ended = 0;

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): void {
    this.ended += 1;
  }

  raw(): string {
    return this.chunks.join('');
  }

  messages(): Record<string, any>[] {
    return this.raw()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, any>);
  }
}

const setup = (
  invoke: ToolInvoke,
  extra: Partial<Pick<McpAdapterOptions, 'permitted' | 'maxCalls' | 'maxLineBytes'>> = {}
): { input: FakeInput; output: FakeOutput; adapter: ReturnType<typeof createMcpAdapter> } => {
  const input = new FakeInput();
  const output = new FakeOutput();
  const adapter = createMcpAdapter({ input, output, invoke, ...extra });
  return { input, output, adapter };
};

const send = (input: FakeInput, message: unknown): void => {
  input.push(JSON.stringify(message) + '\n');
};

const ask = async (
  input: FakeInput,
  output: FakeOutput,
  message: Record<string, unknown>
): Promise<Record<string, any>> => {
  const before = output.messages().length;
  send(input, message);
  await tick();
  const messages = output.messages();
  expect(messages.length).toBe(before + 1);
  return messages[messages.length - 1];
};

const sendLine = async (
  input: FakeInput,
  output: FakeOutput,
  line: string
): Promise<Record<string, any>> => {
  const before = output.messages().length;
  input.push(line + '\n');
  await tick();
  const messages = output.messages();
  expect(messages.length).toBe(before + 1);
  return messages[messages.length - 1];
};

const initialize = async (
  input: FakeInput,
  output: FakeOutput,
  id: string | number = 'init',
  version: string = SUPPORTED_PROTOCOL_VERSIONS[1]
): Promise<Record<string, any>> => {
  const before = output.messages().length;
  send(input, {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '0.0.1' } },
  });
  send(input, { jsonrpc: '2.0', method: 'notifications/initialized' });
  await tick();
  const messages = output.messages();
  expect(messages.length).toBe(before + 1);
  const reply = messages[messages.length - 1];
  expect(reply.id).toBe(id);
  expect(reply.result.protocolVersion).toBe(version);
  return reply;
};

const toolReply = (result: ControlToolResult): Record<string, unknown> => ({
  content: [{ type: 'text', text: JSON.stringify(result) }],
  isError: !result.ok,
});

describe('mcpAdapter protocol lifecycle', () => {
  it('negotiates only explicitly supported protocol versions', async () => {
    const { input, output } = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true });
    const bad = await ask(input, output, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    expect(bad.id).toBe(1);
    expect(bad.error).toEqual({ code: -32602, message: 'Invalid params' });
    const missing = await ask(input, output, { jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
    expect(missing.error).toEqual({ code: -32602, message: 'Invalid params' });
    // 仍未初始化
    const notReady = await ask(input, output, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(notReady.error).toEqual({ code: -32002, message: 'Server not initialized' });

    const ok = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(ok.result).toEqual({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      instructions: DESKTOP_SERVER_INSTRUCTIONS,
      serverInfo: { name: 'tellurion-desktop-control', version: '1.0.0' },
    });
    expect(SUPPORTED_PROTOCOL_VERSIONS).toContain('2024-11-05');

    const again = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'init2',
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(again.error).toEqual({ code: -32600, message: 'Invalid Request' });
  });

  it('rejects tool calls until initialized notification is received', async () => {
    const invoked: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      invoked.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output } = setup(invoke, { permitted: true });
    const beforeInit = await ask(input, output, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(beforeInit.error).toEqual({ code: -32002, message: 'Server not initialized' });
    const callBefore = await ask(input, output, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(callBefore.error).toEqual({ code: -32002, message: 'Server not initialized' });

    const init = await ask(input, output, {
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    expect(init.result.protocolVersion).toBe('2025-06-18');
    const half = await ask(input, output, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(half.error).toEqual({ code: -32002, message: 'Server not initialized' });

    const beforeNote = output.messages().length;
    input.push(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    await tick();
    expect(output.messages().length).toBe(beforeNote);

    const listed = await ask(input, output, { jsonrpc: '2.0', id: 5, method: 'tools/list' });
    expect(listed.result).toEqual({ tools: listedTools });
    expect(invoked).toEqual([]);
  });

  it('treats omitted permission as not permitted by default', async () => {
    const invoked: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      invoked.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output } = setup(invoke);
    const init = await initialize(input, output);
    expect(init.result.capabilities).toEqual({});
    expect(init.result.instructions).toBeUndefined();
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    expect(listed.result).toEqual({ tools: [] });
    const denied = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'deny',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(denied.result).toEqual(toolReply({ ok: false, code: 'DENIED' }));
    expect(invoked).toEqual([]);
  });

  it('exposes the shared catalog only when permitted', async () => {
    const invoked: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      invoked.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output } = setup(invoke, { permitted: false });
    const init = await initialize(input, output);
    expect(init.result.capabilities).toEqual({});
    expect(init.result.instructions).toBeUndefined();
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
    expect(listed.result).toEqual({ tools: [] });
    const denied = await ask(input, output, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(denied.result).toEqual(toolReply({ ok: false, code: 'DENIED' }));
    expect(invoked).toEqual([]);
  });

  it('lists the eight shared control tools after initialization', async () => {
    const { input, output } = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true });
    await initialize(input, output);
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    expect(listed.id).toBe('list');
    expect(listed.result.tools).toHaveLength(8);
    expect(listed.result.tools).toEqual(listedTools);
  });
});

describe('mcpAdapter framing and JSON-RPC errors', () => {
  it('handles split lines, multibyte chunks and several messages per chunk', async () => {
    const calls: { id: string; call: ControlToolCall }[] = [];
    const invoke: ToolInvoke = async (id, call) => {
      calls.push({ id, call });
      return { ok: true, kind: 'done' };
    };
    const { input, output } = setup(invoke, { permitted: true });
    const initLine =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }) + '\n';
    const readyLine = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n';
    input.push(initLine.slice(0, 5));
    input.push(initLine.slice(5, 40));
    input.push(initLine.slice(40) + readyLine);
    await tick();
    expect(output.messages()).toHaveLength(1);
    expect(output.messages()[0].id).toBe('init');

    const callLine =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'z',
        method: 'tools/call',
        params: { name: 'desktop_type', arguments: { viewId: 'v', text: '你好世界' } },
      }) + '\n';
    const bytes = Buffer.from(callLine, 'utf8');
    const cut = bytes.indexOf(Buffer.from('好', 'utf8')) + 1;
    input.push(bytes.subarray(0, cut));
    input.push(new Uint8Array(bytes.subarray(cut)) as Uint8Array);
    const listA = JSON.stringify({ jsonrpc: '2.0', id: 'l1', method: 'tools/list' }) + '\n';
    const listB = JSON.stringify({ jsonrpc: '2.0', id: 'l2', method: 'tools/list' }) + '\n';
    input.push(listA + listB);
    await tick();
    const messages = output.messages();
    const callReply = messages.find((message) => message.id === 'z');
    expect(callReply?.result).toEqual(toolReply({ ok: true, kind: 'done' }));
    expect(calls).toEqual([{ id: 'z', call: parseControl('desktop_type', { viewId: 'v', text: '你好世界' }) }]);
    expect(messages.filter((message) => message.id === 'l1')).toHaveLength(1);
    expect(messages.filter((message) => message.id === 'l2')).toHaveLength(1);
  });

  it('answers bad JSON, malformed requests and unknown methods with protocol errors', async () => {
    const { input, output } = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true });
    await initialize(input, output);
    const base = output.messages().length;
    input.push('{"secret":"sk-live-token"\n');
    await tick();
    let messages = output.messages();
    expect(messages[base]).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    expect(output.raw()).not.toContain('sk-live-token');

    const bads: unknown[] = [
      [],
      { jsonrpc: '2.0', id: 1 },
      { jsonrpc: '2.0', id: { bad: true }, method: 'tools/list' },
      { jsonrpc: '2.0', id: null, method: 'tools/list' },
      { jsonrpc: '1.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 42 },
    ];
    for (const bad of bads) input.push(JSON.stringify(bad) + '\n');
    await tick();
    messages = output.messages().slice(base + 1);
    expect(messages).toHaveLength(bads.length);
    expect(messages[0]).toMatchObject({ id: null, error: { code: -32600, message: 'Invalid Request' } });
    expect(messages[1]).toMatchObject({ id: 1, error: { code: -32600, message: 'Invalid Request' } });
    expect(messages[2]).toMatchObject({ id: null, error: { code: -32600, message: 'Invalid Request' } });
    expect(messages[3]).toMatchObject({ id: null, error: { code: -32600, message: 'Invalid Request' } });
    expect(messages[4]).toMatchObject({ id: 2, error: { code: -32600, message: 'Invalid Request' } });
    expect(messages[5]).toMatchObject({ id: 3, error: { code: -32600, message: 'Invalid Request' } });

    const unknown = await ask(input, output, { jsonrpc: '2.0', id: 'u1', method: 'resources/list' });
    expect(unknown.error).toEqual({ code: -32601, message: 'Method not found' });

    const beforeNote = output.messages().length;
    input.push(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } }) + '\n'
    );
    await tick();
    expect(output.messages().length).toBe(beforeNote);
  });

  it('accepts only safe integer or non-empty string request ids', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    const badIds: unknown[] = [1.5, '', Number.MAX_SAFE_INTEGER + 1, true, { bad: true }, null];
    for (const badId of badIds) {
      input.push(JSON.stringify({ jsonrpc: '2.0', id: badId, method: 'tools/list' }) + '\n');
    }
    await tick();
    const replies = output.messages().slice(before);
    expect(replies).toHaveLength(badIds.length);
    for (const reply of replies) {
      expect(reply).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
    }
    const zero = await ask(input, output, { jsonrpc: '2.0', id: 0, method: 'tools/list' });
    expect(zero.id).toBe(0);
    expect(zero.result).toEqual({ tools: listedTools });
    const maxId = await ask(input, output, {
      jsonrpc: '2.0',
      id: Number.MAX_SAFE_INTEGER,
      method: 'tools/list',
    });
    expect(maxId.id).toBe(Number.MAX_SAFE_INTEGER);
    const minId = await ask(input, output, {
      jsonrpc: '2.0',
      id: Number.MIN_SAFE_INTEGER,
      method: 'tools/list',
    });
    expect(minId.id).toBe(Number.MIN_SAFE_INTEGER);
    expect(calls).toEqual([]);
  });
});

describe('mcpAdapter tool calls', () => {
  it('runs all eight fixture tools and maps results like the API adapter', async () => {
    const calls: { id: string; call: ControlToolCall }[] = [];
    const invoke: ToolInvoke = async (id, call, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      calls.push({ id, call });
      const item = FIXTURE.find((entry) => entry.name === call.name);
      if (!item) throw new Error('unexpected tool');
      return item.result;
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    for (const item of FIXTURE) {
      const reply = await ask(input, output, {
        jsonrpc: '2.0',
        id: item.id,
        method: 'tools/call',
        params: { name: item.name, arguments: item.args },
      });
      expect(reply.id).toBe(item.id);
      expect(reply.result).toEqual(toolReply(item.result));
    }
    expect(calls).toEqual(FIXTURE.map((item) => ({ id: item.id, call: parseControl(item.name, item.args) })));
  });

  it('rejects unknown tools, extra fields, control characters and out-of-range integers before invoking', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const cases: Array<{ name: unknown; args?: unknown; includeArgs?: boolean }> = [
      { name: 'desktop_screenshot', args: {} },
      { name: 'desktop_windows', args: { extra: true } },
      { name: 'desktop_type', args: { viewId: 'v', text: 'bad\u0007text' } },
      { name: 'desktop_type', args: { viewId: 'v', text: 'line\nbreak' } },
      { name: 'desktop_click', args: { viewId: 'v', x: 70000, y: 0, button: 'left' } },
      { name: 'desktop_click', args: { viewId: 'v', x: -1, y: 0, button: 'left' } },
      { name: 'desktop_scroll', args: { viewId: 'v', x: 0, y: 0, ticks: 0 } },
      { name: 'desktop_scroll', args: { viewId: 'v', x: 0, y: 0, ticks: 11 } },
      { name: 'desktop_scroll', args: { viewId: 'v', x: 0, y: 0, ticks: 1.5 } },
      { name: 'desktop_windows', args: [] },
      { name: 'desktop_click', args: { viewId: 'v', x: 0, y: 0, button: 'middle' } },
      { name: 42, args: {} },
      { name: 'desktop_windows', includeArgs: false },
    ];
    for (const [index, item] of cases.entries()) {
      const params: Record<string, unknown> = { name: item.name };
      if (item.includeArgs !== false) params.arguments = item.args;
      const reply = await ask(input, output, {
        jsonrpc: '2.0',
        id: index + 1,
        method: 'tools/call',
        params,
      });
      expect(reply.id).toBe(index + 1);
      expect(reply.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    }
    const noParams = await ask(input, output, { jsonrpc: '2.0', id: 'm1', method: 'tools/call' });
    expect(noParams.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    const badParams = await ask(input, output, { jsonrpc: '2.0', id: 'm2', method: 'tools/call', params: [] });
    expect(badParams.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(calls).toEqual([]);
  });

  it('shares one execution for concurrent duplicate requests and rejects changed arguments', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const calls: string[] = [];
    const invoke: ToolInvoke = (id) => {
      calls.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const request = {
      jsonrpc: '2.0',
      id: 'dup',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    };
    send(input, request);
    send(input, request);
    send(input, {
      jsonrpc: '2.0',
      id: 'dup',
      method: 'tools/call',
      params: { name: 'desktop_look', arguments: { windowId: 'win-1' } },
    });
    await tick();
    expect(calls).toEqual(['dup']);
    let replies = output.messages().filter((message) => message.id === 'dup');
    expect(replies).toHaveLength(1);
    expect(replies[0].result).toEqual(toolReply({ ok: false, code: 'INVALID' }));

    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    replies = output.messages().filter((message) => message.id === 'dup');
    expect(replies).toHaveLength(3);
    const okReplies = replies.filter((message) => message.result.isError === false);
    expect(okReplies).toHaveLength(2);
    expect(okReplies[0].result).toEqual(toolReply({ ok: true, kind: 'done' }));
    expect(okReplies[1].result).toEqual(okReplies[0].result);
    expect(calls).toEqual(['dup']);

    // 已完成后同编号同参再请求：共享缓存结果，不再执行
    const cached = await ask(input, output, request);
    expect(cached.result).toEqual(okReplies[0].result);
    expect(calls).toEqual(['dup']);
    const changed = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'dup',
      method: 'tools/call',
      params: { name: 'desktop_focus', arguments: { windowId: 'win-1' } },
    });
    expect(changed.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(calls).toEqual(['dup']);
  });

  it('serializes concurrent requests with different ids', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    send(input, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'desktop_look', arguments: { windowId: 'win-1' } },
    });
    await tick();
    expect(invoked).toEqual(['1']);
    expect(resolvers).toHaveLength(1);
    expect(output.messages().length).toBe(before);
    const windowsResult: ControlToolResult = {
      ok: true,
      kind: 'windows',
      windows: [{ windowId: 'w-1', title: 'Notes' }],
    };
    resolvers[0](windowsResult);
    await tick();
    expect(invoked).toEqual(['1', '2']);
    expect(resolvers).toHaveLength(2);
    const firstReply = output.messages().find((message) => message.id === 1);
    expect(firstReply?.result).toEqual(toolReply(windowsResult));
    expect(output.messages().some((message) => message.id === 2)).toBe(false);
    const viewResult: ControlToolResult = {
      ok: true,
      kind: 'view',
      viewId: 'v-1',
      width: 800,
      height: 600,
      controls: '1. button "OK"',
    };
    resolvers[1](viewResult);
    await tick();
    const secondReply = output.messages().find((message) => message.id === 2);
    expect(typeof secondReply?.id).toBe('number');
    expect(secondReply?.result).toEqual(toolReply(viewResult));
  });

  it('cancels a queued request without invoking it or replying', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 'first',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    send(input, {
      jsonrpc: '2.0',
      id: 'queued',
      method: 'tools/call',
      params: { name: 'desktop_look', arguments: { windowId: 'win-1' } },
    });
    await tick();
    expect(invoked).toEqual(['first']);
    send(input, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'queued' },
    });
    await tick();
    expect(output.messages().length).toBe(before);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    const replies = output.messages().slice(before);
    expect(replies).toHaveLength(1);
    expect(replies[0].id).toBe('first');
    expect(replies[0].result).toEqual(toolReply({ ok: true, kind: 'done' }));
    expect(invoked).toEqual(['first']);
    const retry = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'queued',
      method: 'tools/call',
      params: { name: 'desktop_look', arguments: { windowId: 'win-1' } },
    });
    expect(retry.result).toEqual(toolReply({ ok: false, code: 'CANCELLED' }));
    expect(invoked).toEqual(['first']);
  });

  it('aborts the in-flight call on notifications/cancelled without a reply or retry', async () => {
    let calls = 0;
    let aborted = false;
    const invoke: ToolInvoke = (_id, _call, signal) => {
      calls += 1;
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<ControlToolResult>(() => {});
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    await tick();
    expect(calls).toBe(1);
    send(input, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 10, reason: 'user' },
    });
    await tick();
    expect(aborted).toBe(true);
    expect(output.messages().length).toBe(before);

    // 取消未知编号：忽略且不回包
    send(input, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 999 } });
    await tick();
    expect(output.messages().length).toBe(before);

    // 适配器仍可用；同编号同参数再次请求命中缓存，不重试 invoke
    const retry = await ask(input, output, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(calls).toBe(1);
    expect(retry.result).toEqual(toolReply({ ok: false, code: 'CANCELLED' }));
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 11, method: 'tools/list' });
    expect(listed.result.tools).toEqual(listedTools);
  });

  it('isolates numeric and string request ids for execution and cached replies', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    send(input, {
      jsonrpc: '2.0',
      id: '7',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    await tick();
    expect(invoked).toEqual(['7']);
    expect(resolvers).toHaveLength(1);
    const numericResult: ControlToolResult = {
      ok: true,
      kind: 'windows',
      windows: [{ windowId: 'w-7', title: 'numeric' }],
    };
    resolvers[0](numericResult);
    await tick();
    expect(invoked).toEqual(['7', '7']);
    expect(resolvers).toHaveLength(2);
    const numericReply = output.messages().slice(before).find((message) => message.id === 7);
    expect(typeof numericReply?.id).toBe('number');
    expect(numericReply?.result).toEqual(toolReply(numericResult));
    expect(output.messages().slice(before).some((message) => message.id === '7')).toBe(false);
    resolvers[1]({ ok: true, kind: 'done' });
    await tick();
    const stringReply = output.messages().slice(before).find((message) => message.id === '7');
    expect(typeof stringReply?.id).toBe('string');
    expect(stringReply?.result).toEqual(toolReply({ ok: true, kind: 'done' }));
    expect(invoked).toEqual(['7', '7']);
  });

  it('cancels only the matching typed id and preserves the other', async () => {
    let aborted = false;
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id, _call, signal) => {
      invoked.push(id);
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    send(input, {
      jsonrpc: '2.0',
      id: '7',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    await tick();
    expect(invoked).toEqual(['7']);
    // 取消排队中的字符串 "7"，数字 7 不受影响
    send(input, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: '7' },
    });
    await tick();
    expect(aborted).toBe(false);
    expect(output.messages().length).toBe(before);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    const replies = output.messages().slice(before);
    expect(replies).toHaveLength(1);
    expect(replies[0].id).toBe(7);
    expect(typeof replies[0].id).toBe('number');
    expect(replies[0].result).toEqual(toolReply({ ok: true, kind: 'done' }));
    expect(invoked).toEqual(['7']);
    const retryString = await ask(input, output, {
      jsonrpc: '2.0',
      id: '7',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(retryString.result).toEqual(toolReply({ ok: false, code: 'CANCELLED' }));
    const retryNumber = await ask(input, output, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(retryNumber.result).toEqual(toolReply({ ok: true, kind: 'done' }));
    expect(invoked).toEqual(['7']);
  });

  it('keeps UNKNOWN_RESULT cache, blocks new invokes and hides tools/list', async () => {
    let invocations = 0;
    const invoke: ToolInvoke = async () => {
      invocations += 1;
      throw new Error('secret sk-live-123');
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const beforeList = await ask(input, output, { jsonrpc: '2.0', id: 'pre-list', method: 'tools/list' });
    expect(beforeList.result).toEqual({ tools: listedTools });
    const first = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'u1',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(first.result).toEqual(toolReply({ ok: false, code: 'UNKNOWN_RESULT' }));
    expect(output.raw()).not.toContain('secret');
    // 遇 UNKNOWN_RESULT 后不再暴露工具
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 'post-list', method: 'tools/list' });
    expect(listed.result).toEqual({ tools: [] });
    // 但同编号回包缓存保留
    const repeat = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'u1',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(repeat.result).toEqual(toolReply({ ok: false, code: 'UNKNOWN_RESULT' }));
    const fresh = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'u2',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(fresh.result).toEqual(toolReply({ ok: false, code: 'UNKNOWN_RESULT' }));
    expect(invocations).toBe(1);
  });

  it('does not invoke a call cancelled in the same data chunk', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output, adapter } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    input.push(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'desktop_windows', arguments: {} },
      }) +
        '\n' +
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 1 },
        }) +
        '\n'
    );
    await tick();
    expect(calls).toEqual([]);
    expect(output.messages().length).toBe(before);
    expect(adapter.stopped).toBe(false);
    const retry = await ask(input, output, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(retry.result).toEqual(toolReply({ ok: false, code: 'CANCELLED' }));
    expect(calls).toEqual([]);
  });

  it('blocks queued work and hides tools when an abandoned invoke later fails', async () => {
    const pending: Array<{
      resolve: (result: ControlToolResult) => void;
      reject: (error: Error) => void;
    }> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    send(input, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'desktop_look', arguments: { windowId: 'win-1' } },
    });
    await tick();
    expect(invoked).toEqual(['1']);
    send(input, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    await tick();
    expect(output.messages().length).toBe(before);
    // 被取消的 A 底层 Promise 之后才 reject
    pending[0].reject(new Error('late secret failure'));
    await tick();
    expect(invoked).toEqual(['1']);
    const replies = output.messages().slice(before);
    expect(replies).toHaveLength(1);
    expect(replies[0].id).toBe(2);
    expect(replies[0].result).toEqual(toolReply({ ok: false, code: 'UNKNOWN_RESULT' }));
    expect(output.raw()).not.toContain('secret');
    // A 同编号保留原 CANCELLED 缓存
    const cachedA = await ask(input, output, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(cachedA.result).toEqual(toolReply({ ok: false, code: 'CANCELLED' }));
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    expect(listed.result).toEqual({ tools: [] });
    expect(invoked).toEqual(['1']);
  });

  it('continues queued work when an abandoned invoke explicitly returns CANCELLED', async () => {
    const pending: Array<{ resolve: (result: ControlToolResult) => void }> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        pending.push({ resolve });
      });
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    send(input, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'desktop_look', arguments: { windowId: 'win-1' } },
    });
    await tick();
    expect(invoked).toEqual(['1']);
    send(input, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    await tick();
    pending[0].resolve({ ok: false, code: 'CANCELLED' });
    await tick();
    expect(invoked).toEqual(['1', '2']);
    expect(pending).toHaveLength(2);
    pending[1].resolve({ ok: true, kind: 'done' });
    await tick();
    const replies = output.messages().slice(before);
    expect(replies).toHaveLength(1);
    expect(replies[0].id).toBe(2);
    expect(replies[0].result).toEqual(toolReply({ ok: true, kind: 'done' }));
    const listed = await ask(input, output, { jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    expect(listed.result).toEqual({ tools: listedTools });
  });

  it('stops after 32 tool calls per run and ignores further input', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const { input, output, adapter } = setup(invoke, { permitted: true });
    await initialize(input, output);
    for (let index = 0; index < MAX_TOOL_CALLS; index += 1) {
      const reply = await ask(input, output, {
        jsonrpc: '2.0',
        id: `call-${index}`,
        method: 'tools/call',
        params: { name: 'desktop_windows', arguments: {} },
      });
      expect(reply.result).toEqual(toolReply({ ok: true, kind: 'done' }));
    }
    expect(calls).toHaveLength(MAX_TOOL_CALLS);
    const over = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'call-32',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(over.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(adapter.stopped).toBe(true);
    expect(calls).toHaveLength(MAX_TOOL_CALLS);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 'call-33',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    await tick();
    expect(output.messages().length).toBe(before);
  });

  it('counts invalid tools/call requests toward maxCalls', async () => {
    let calls = 0;
    const invoke: ToolInvoke = async () => {
      calls += 1;
      return { ok: true, kind: 'done' };
    };
    const { input, output, adapter } = setup(invoke, { permitted: true, maxCalls: 1 });
    await initialize(input, output);
    const invalidReply = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'bad',
      method: 'tools/call',
      params: { name: 'desktop_screenshot', arguments: {} },
    });
    expect(invalidReply.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(adapter.stopped).toBe(false);
    const second = await ask(input, output, {
      jsonrpc: '2.0',
      id: 'valid',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(second.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(calls).toBe(0);
    expect(adapter.stopped).toBe(true);
  });

  it('only lowers maxCalls and maxLineBytes and blocks NaN or oversized configuration', async () => {
    let calls = 0;
    const invoke: ToolInvoke = async () => {
      calls += 1;
      return { ok: true, kind: 'done' };
    };

    const capped = setup(invoke, { permitted: true, maxCalls: 2 });
    await initialize(capped.input, capped.output);
    for (let index = 0; index < 2; index += 1) {
      const reply = await ask(capped.input, capped.output, {
        jsonrpc: '2.0',
        id: `c-${index}`,
        method: 'tools/call',
        params: { name: 'desktop_windows', arguments: {} },
      });
      expect(reply.result).toEqual(toolReply({ ok: true, kind: 'done' }));
    }
    const over = await ask(capped.input, capped.output, {
      jsonrpc: '2.0',
      id: 'c-2',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(over.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(capped.adapter.stopped).toBe(true);
    expect(calls).toBe(2);

    calls = 0;
    const nanCapped = setup(invoke, { permitted: true, maxCalls: Number.NaN });
    await initialize(nanCapped.input, nanCapped.output);
    for (let index = 0; index < MAX_TOOL_CALLS; index += 1) {
      const reply = await ask(nanCapped.input, nanCapped.output, {
        jsonrpc: '2.0',
        id: `n-${index}`,
        method: 'tools/call',
        params: { name: 'desktop_windows', arguments: {} },
      });
      expect(reply.result).toEqual(toolReply({ ok: true, kind: 'done' }));
    }
    const overNan = await ask(nanCapped.input, nanCapped.output, {
      jsonrpc: '2.0',
      id: 'n-32',
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(overNan.result).toEqual(toolReply({ ok: false, code: 'INVALID' }));
    expect(nanCapped.adapter.stopped).toBe(true);
    expect(calls).toBe(MAX_TOOL_CALLS);

    // 调小生效
    const small = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true, maxLineBytes: 256 });
    await initialize(small.input, small.output);
    const beforeSmall = small.output.messages().length;
    const padded =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'bigline',
        method: 'tools/list',
        params: { p: 'a'.repeat(300) },
      }) + '\n';
    small.input.push(padded);
    await tick();
    const smallMessages = small.output.messages();
    expect(smallMessages.length).toBe(beforeSmall + 1);
    expect(smallMessages[smallMessages.length - 1]).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(small.adapter.stopped).toBe(true);

    // 调大或 NaN 不能绕开 64 KiB 硬上限
    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, 1_000_000, MAX_INPUT_BYTES + 100]) {
      const huge = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true, maxLineBytes: limit });
      await initialize(huge.input, huge.output);
      const before = huge.output.messages().length;
      huge.input.push(Buffer.alloc(MAX_INPUT_BYTES + 1, 0x61));
      await tick();
      const messages = huge.output.messages();
      expect(messages.length).toBe(before + 1);
      expect(messages[messages.length - 1]).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      expect(huge.adapter.stopped).toBe(true);
      expect(huge.output.ended).toBe(1);
    }
  });

  it('aborts pending calls and ends output on EOF, ignoring later input', async () => {
    let aborted = false;
    let calls = 0;
    const invoke: ToolInvoke = (_id, _call, signal) => {
      calls += 1;
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<ControlToolResult>(() => {});
    };
    const { input, output, adapter } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    send(input, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    await tick();
    expect(calls).toBe(1);
    input.endInput();
    await tick();
    expect(aborted).toBe(true);
    expect(adapter.stopped).toBe(true);
    expect(input.paused).toBe(true);
    expect(output.ended).toBe(1);
    expect(output.messages().length).toBe(before);
    send(input, { jsonrpc: '2.0', id: 21, method: 'tools/list' });
    await tick();
    expect(output.messages().length).toBe(before);
  });

  it('stops quietly when the input or output stream fails', async () => {
    const first = setup(async () => ({ ok: true, kind: 'done' }));
    await initialize(first.input, first.output);
    first.output.emit('error', new Error('secret output failure'));
    expect(first.adapter.stopped).toBe(true);
    expect(first.output.ended).toBe(1);
    expect(first.output.raw()).not.toContain('secret');

    const second = setup(async () => ({ ok: true, kind: 'done' }));
    second.output.emit('error', new Error('secret output failure'));
    expect(second.adapter.stopped).toBe(true);

    const third = setup(async () => ({ ok: true, kind: 'done' }));
    third.input.failInput();
    expect(third.adapter.stopped).toBe(true);
    expect(third.output.raw()).not.toContain('secret');
  });

  it('maps invoke failures to fixed codes without leaking error text', async () => {
    const invoke: ToolInvoke = async () => {
      throw new Error('secret sk-live-123');
    };
    const { input, output } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const reply = await ask(input, output, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'desktop_windows', arguments: {} },
    });
    expect(reply.result).toEqual(toolReply({ ok: false, code: 'UNKNOWN_RESULT' }));
    expect(output.raw()).not.toContain('secret');
    expect(output.raw()).not.toContain('sk-live');
  });
});

describe('mcpAdapter input limit', () => {
  it('stops when an input line exceeds 64 KiB without a newline', async () => {
    const { input, output, adapter } = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true });
    await initialize(input, output);
    const before = output.messages().length;
    input.push(Buffer.alloc(MAX_INPUT_BYTES + 1, 0x61));
    await tick();
    const messages = output.messages();
    expect(messages.length).toBe(before + 1);
    expect(messages[messages.length - 1]).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(adapter.stopped).toBe(true);
    expect(output.ended).toBe(1);
    input.push(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    await tick();
    expect(output.messages().length).toBe(before + 1);
  });

  it('accepts exactly 64 KiB and rejects a longer line with a newline', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const exact = setup(invoke, { permitted: true });
    await initialize(exact.input, exact.output);
    const prefix = '{"jsonrpc":"2.0","id":"big","method":"tools/list","params":{"p":"';
    const suffix = '"}}';
    const pad = 'a'.repeat(MAX_INPUT_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
    const line = prefix + pad + suffix;
    expect(Buffer.byteLength(line)).toBe(MAX_INPUT_BYTES);
    const reply = await sendLine(exact.input, exact.output, line);
    expect(reply.id).toBe('big');
    expect(reply.result).toEqual({ tools: listedTools });

    const over = setup(invoke, { permitted: true });
    await initialize(over.input, over.output);
    const before = over.output.messages().length;
    over.input.push(
      line +
        'x' +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 'after', method: 'tools/list' }) +
        '\n'
    );
    await tick();
    const messages = over.output.messages();
    expect(messages.length).toBe(before + 1);
    expect(messages[messages.length - 1]).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(over.adapter.stopped).toBe(true);
    expect(calls).toEqual([]);
  });

  it('accepts an exactly 64 KiB CRLF line split between CR and LF', async () => {
    const invoke: ToolInvoke = async () => ({ ok: true, kind: 'done' });
    const { input, output, adapter } = setup(invoke, { permitted: true });
    await initialize(input, output);
    const prefix = '{"jsonrpc":"2.0","id":"crlf","method":"tools/list","params":{"p":"';
    const suffix = '"}}';
    const pad = 'a'.repeat(MAX_INPUT_BYTES - Buffer.byteLength(prefix) - Buffer.byteLength(suffix));
    const line = prefix + pad + suffix;
    expect(Buffer.byteLength(line)).toBe(MAX_INPUT_BYTES);
    const before = output.messages().length;
    input.push(line + '\r');
    await tick();
    expect(output.messages().length).toBe(before);
    expect(adapter.stopped).toBe(false);
    input.push('\n');
    await tick();
    const messages = output.messages();
    expect(messages.length).toBe(before + 1);
    const reply = messages[messages.length - 1];
    expect(reply.id).toBe('crlf');
    expect(reply.result).toEqual({ tools: listedTools });
    expect(adapter.stopped).toBe(false);

    // 上限 +2 且仍无 LF（即使末字节是 CR）继续严格拒绝
    const strict = setup(invoke, { permitted: true });
    await initialize(strict.input, strict.output);
    const beforeStrict = strict.output.messages().length;
    strict.input.push(line + '\r\r');
    await tick();
    const strictMessages = strict.output.messages();
    expect(strictMessages.length).toBe(beforeStrict + 1);
    expect(strictMessages[strictMessages.length - 1]).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(strict.adapter.stopped).toBe(true);
  });
});

describe('mcpAdapter with Node PassThrough streams', () => {
  it('serves requests over PassThrough streams and halts on EOF', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const invoked: string[] = [];
    const invoke: ToolInvoke = async (id, call) => {
      invoked.push(id);
      expect(call.name).toBe('desktop_windows');
      return { ok: true, kind: 'windows', windows: [{ windowId: 'w-1', title: 'Notes' }] };
    };
    const adapter = createMcpAdapter({ input, output, invoke, permitted: true });
    let raw = '';
    output.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    const messages = (): Record<string, any>[] =>
      raw
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, any>);
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (predicate()) return;
        await tick();
      }
      throw new Error('condition not reached');
    };
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '0.0.1' },
        },
      }) + '\n'
    );
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'pt-1',
        method: 'tools/call',
        params: { name: 'desktop_windows', arguments: {} },
      }) + '\n'
    );
    await waitFor(() => messages().some((message) => message.id === 'pt-1'));
    const reply = messages().find((message) => message.id === 'pt-1');
    expect(reply?.result).toEqual(
      toolReply({ ok: true, kind: 'windows', windows: [{ windowId: 'w-1', title: 'Notes' }] })
    );
    expect(invoked).toEqual(['pt-1']);
    input.end();
    await waitFor(() => adapter.stopped);
    expect(adapter.stopped).toBe(true);
    expect(output.writableEnded).toBe(true);
  });
});

describe('desktop control only-when-asked rule over MCP (S166 #101)', () => {
  it('puts the rule in initialize.instructions and on the look/open tool descriptions', async () => {
    const { input, output } = setup(async () => ({ ok: true, kind: 'done' }), { permitted: true });
    const init = await initialize(input, output);
    expect(init.result.instructions).toBe(DESKTOP_SERVER_INSTRUCTIONS);
    expect(init.result.instructions).toContain(DESKTOP_ONLY_WHEN_ASKED);
    expect(init.result.instructions).not.toMatch(/command bar/i);

    const listed = await ask(input, output, { jsonrpc: '2.0', id: 'list', method: 'tools/list' });
    const descriptions = new Map(
      listed.result.tools.map((tool: { name: string; description: string }) => [tool.name, tool.description] as const),
    );
    expect(descriptions.get('desktop_look')).toBe(
      `${controlTools.find((tool) => tool.name === 'desktop_look')!.description} ${DESKTOP_ONLY_WHEN_ASKED}`,
    );
    expect(descriptions.get('desktop_open')).toBe(
      `${controlTools.find((tool) => tool.name === 'desktop_open')!.description} ${DESKTOP_ONLY_WHEN_ASKED}`,
    );
    for (const name of ['desktop_windows', 'desktop_focus', 'desktop_click', 'desktop_type', 'desktop_keys', 'desktop_scroll']) {
      expect(descriptions.get(name)).toBe(controlTools.find((tool) => tool.name === name)!.description);
      expect(descriptions.get(name)).not.toContain(DESKTOP_ONLY_WHEN_ASKED);
    }
  });

  it('leaves out the instructions when computer control is not permitted', async () => {
    const { input, output } = setup(async () => ({ ok: true, kind: 'done' }), { permitted: false });
    const init = await initialize(input, output);
    expect('instructions' in init.result).toBe(false);
  });
});
