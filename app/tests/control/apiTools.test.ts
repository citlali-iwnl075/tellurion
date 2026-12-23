import { describe, expect, it } from 'vitest';
import type { ControlToolCall, ControlToolResult } from '../../../protocol/index';
import { controlTools, parseControl } from '../../../protocol/control.mjs';
import {
  clampLimit,
  cleanResult,
  createApiTools,
  createCallGate,
  MAX_INPUT_BYTES,
  MAX_TOOL_CALLS,
  toApiTools,
  upstreamIdKey,
  type ToolInvoke,
} from '../../src/main/control/apiTools';
import { DESKTOP_ONLY_WHEN_ASKED, desktopToolDescription } from '../../src/shared/control/desktopControlRules';

interface FixtureItem {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result: ControlToolResult;
}

// 与 mcpAdapter.test.ts 使用相同夹具：八个工具、相同编号、参数与回包。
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

const toolCall = (id: string, name: string, argsJson: string): Record<string, unknown> => ({
  id,
  type: 'function',
  function: { name, arguments: argsJson },
});

const done = JSON.stringify({ ok: true, kind: 'done' });
const invalid = JSON.stringify({ ok: false, code: 'INVALID' });
const cancelled = JSON.stringify({ ok: false, code: 'CANCELLED' });
const unknownResult = JSON.stringify({ ok: false, code: 'UNKNOWN_RESULT' });

const windowsCall = parseControl('desktop_windows', {}) as ControlToolCall;
const lookCall = parseControl('desktop_look', { windowId: 'win-1' }) as ControlToolCall;

describe('apiTools catalog', () => {
  it('converts the shared control catalog into function tools only when explicitly permitted', () => {
    expect(controlTools).toHaveLength(8);
    expect(MAX_TOOL_CALLS).toBe(32);
    expect(MAX_INPUT_BYTES).toBe(64 * 1024);
    expect(toApiTools()).toEqual([]);
    expect(toApiTools(undefined)).toEqual([]);
    expect(toApiTools(false)).toEqual([]);
    expect(toApiTools('true' as unknown as boolean)).toEqual([]);

    const tools = toApiTools(true);
    expect(tools).toHaveLength(8);
    expect(tools.map((tool) => tool.function.name)).toEqual(controlTools.map((tool) => tool.name));
    for (const [index, tool] of tools.entries()) {
      expect(tool.type).toBe('function');
      expect(tool.function.description).toBe(
        desktopToolDescription(tool.function.name, controlTools[index].description),
      );
      expect(tool.function.parameters).toEqual(controlTools[index].inputSchema);
    }
  });

  it('hides tools and denies calls without explicit permission', async () => {
    const seen: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      seen.push(id);
      return { ok: true, kind: 'done' };
    };
    const contexts = [
      createApiTools({ invoke }),
      createApiTools({ invoke, permitted: false }),
    ];
    for (const api of contexts) {
      expect(api.tools()).toEqual([]);
      const messages = await api.run([toolCall('p1', 'desktop_windows', '{}')]);
      expect(messages).toEqual([
        { role: 'tool', tool_call_id: 'p1', content: JSON.stringify({ ok: false, code: 'DENIED' }) },
      ]);
    }
    expect(seen).toEqual([]);
  });
});

describe('apiTools tool_calls processing', () => {
  it('runs all eight fixture tools and maps results with the original tool_call_id', async () => {
    const calls: { id: string; call: ControlToolCall }[] = [];
    const invoke: ToolInvoke = async (id, call, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      calls.push({ id, call });
      const item = FIXTURE.find((entry) => entry.name === call.name);
      if (!item) throw new Error('unexpected tool');
      return item.result;
    };
    const api = createApiTools({ invoke, permitted: true });
    expect(api.tools()).toEqual(toApiTools(true));
    const input = FIXTURE.map((item) => toolCall(item.id, item.name, JSON.stringify(item.args)));
    const messages = await api.run(input);
    expect(calls).toEqual(FIXTURE.map((item) => ({ id: item.id, call: parseControl(item.name, item.args) })));
    expect(messages).toEqual(
      FIXTURE.map((item) => ({ role: 'tool', tool_call_id: item.id, content: JSON.stringify(item.result) }))
    );
    expect(api.tools()).toEqual(toApiTools(true));
  });

  it('preserves the original tool_call_id verbatim', async () => {
    const invoke: ToolInvoke = async () => ({ ok: true, kind: 'done' });
    const api = createApiTools({ invoke, permitted: true });
    const ids = ['call_abc_DEF-123', '0', '工具-1'];
    const messages = await api.run(ids.map((id) => toolCall(id, 'desktop_windows', '{}')));
    expect(messages.map((message) => message.tool_call_id)).toEqual(ids);
    expect(messages.every((message) => message.role === 'tool')).toBe(true);
  });

  it('awaits each tool call before invoking the next one', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const api = createApiTools({ invoke, permitted: true });
    const pending = api.run([
      toolCall('a', 'desktop_windows', '{}'),
      toolCall('b', 'desktop_windows', '{}'),
      toolCall('c', 'desktop_windows', '{}'),
    ]);
    await tick();
    expect(invoked).toEqual(['a']);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['a', 'b']);
    resolvers[1]({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['a', 'b', 'c']);
    resolvers[2]({ ok: true, kind: 'done' });
    const messages = await pending;
    expect(messages.map((message) => message.tool_call_id)).toEqual(['a', 'b', 'c']);
    expect(messages.map((message) => message.content)).toEqual([done, done, done]);
  });

  it('serializes concurrent run batches on the same instance', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const invoke: ToolInvoke = (id) => {
      invoked.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const api = createApiTools({ invoke, permitted: true });
    const first = api.run([toolCall('a', 'desktop_windows', '{}')]);
    await tick();
    const second = api.run([toolCall('b', 'desktop_windows', '{}')]);
    await tick();
    expect(invoked).toEqual(['a']);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['a', 'b']);
    resolvers[1]({ ok: true, kind: 'done' });
    const [firstMessages, secondMessages] = await Promise.all([first, second]);
    expect(firstMessages).toEqual([{ role: 'tool', tool_call_id: 'a', content: done }]);
    expect(secondMessages).toEqual([{ role: 'tool', tool_call_id: 'b', content: done }]);
  });

  it('rejects malformed tool calls without forwarding them', async () => {
    const seen: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      seen.push(id);
      return { ok: true, kind: 'done' };
    };
    const api = createApiTools({ invoke, permitted: true });
    const cases: Array<{ raw: unknown; id: string }> = [
      { raw: toolCall('id1', 'desktop_screenshot', '{}'), id: 'id1' },
      { raw: toolCall('id2', 'desktop_windows', '{"extra":1}'), id: 'id2' },
      { raw: toolCall('id3', 'desktop_windows', '{"x":'), id: 'id3' },
      {
        raw: toolCall('id4', 'desktop_type', JSON.stringify({ viewId: 'v', text: 'bad\u0001text' })),
        id: 'id4',
      },
      {
        raw: toolCall('id5', 'desktop_click', JSON.stringify({ viewId: 'v', x: 70000, y: 0, button: 'left' })),
        id: 'id5',
      },
      {
        raw: toolCall('id6', 'desktop_click', JSON.stringify({ viewId: 'v', x: -1, y: 0, button: 'left' })),
        id: 'id6',
      },
      {
        raw: toolCall('id7', 'desktop_scroll', JSON.stringify({ viewId: 'v', x: 0, y: 0, ticks: 0 })),
        id: 'id7',
      },
      {
        raw: toolCall('id8', 'desktop_scroll', JSON.stringify({ viewId: 'v', x: 0, y: 0, ticks: 11 })),
        id: 'id8',
      },
      {
        raw: toolCall('id9', 'desktop_click', JSON.stringify({ viewId: 'v', x: 1.5, y: 0, button: 'left' })),
        id: 'id9',
      },
      { raw: toolCall('id10', 'desktop_type', '["not an object"]'), id: 'id10' },
      {
        raw: toolCall('id11', 'desktop_type', JSON.stringify({ viewId: 'v', text: 'ok' }) + 'trailing'),
        id: 'id11',
      },
      {
        raw: toolCall('id12', 'desktop_click', JSON.stringify({ viewId: 'v', x: 0, y: 0, button: 'middle' })),
        id: 'id12',
      },
      { raw: { id: 'id13', type: 'function', function: { name: 'desktop_windows' } }, id: 'id13' },
      { raw: { id: 'id14', type: 'other', function: { name: 'desktop_windows', arguments: '{}' } }, id: 'id14' },
      { raw: { id: '', type: 'function', function: { name: 'desktop_windows', arguments: '{}' } }, id: '' },
    ];
    const messages = await api.run(cases.map((item) => item.raw));
    expect(seen).toEqual([]);
    expect(api.stopped).toBe(false);
    expect(messages.map((message) => message.tool_call_id)).toEqual(cases.map((item) => item.id));
    for (const message of messages) {
      expect(message.role).toBe('tool');
      expect(message.content).toBe(invalid);
    }
    const ok = await api.run([toolCall('ok1', 'desktop_windows', '{}')]);
    expect(ok[0].content).toBe(done);
    expect(seen).toEqual(['ok1']);
  });

  it('shares one execution for the same id and arguments and rejects changed arguments', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const calls: string[] = [];
    const invoke: ToolInvoke = (id) => {
      calls.push(id);
      return new Promise<ControlToolResult>((resolve) => {
        resolvers.push(resolve);
      });
    };
    const api = createApiTools({ invoke, permitted: true });
    const first = api.run([toolCall('dup', 'desktop_windows', '{}')]);
    await tick();
    const second = api.run([toolCall('dup', 'desktop_windows', '{}')]);
    await tick();
    const changed = api.run([toolCall('dup', 'desktop_look', JSON.stringify({ windowId: 'win-1' }))]);
    await tick();
    expect(calls).toEqual(['dup']);
    expect((await changed)[0].content).toBe(invalid);
    resolvers[0]({ ok: true, kind: 'done' });
    const [firstMessages, secondMessages] = [await first, await second];
    expect(firstMessages[0]).toEqual({ role: 'tool', tool_call_id: 'dup', content: done });
    expect(secondMessages[0]).toEqual(firstMessages[0]);
    // 已完成后再次相同编号与参数仍共享缓存结果，不再执行
    const again = await api.run([toolCall('dup', 'desktop_windows', '{}')]);
    expect(again[0].content).toBe(done);
    expect(calls).toEqual(['dup']);
  });

  it('stops after 32 calls in one run and refuses later calls', async () => {
    let invocations = 0;
    const invoke: ToolInvoke = async () => {
      invocations += 1;
      return { ok: true, kind: 'done' };
    };
    const api = createApiTools({ invoke, permitted: true });
    const input = Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, index) =>
      toolCall(`call-${index}`, 'desktop_windows', '{}')
    );
    const messages = await api.run(input);
    expect(invocations).toBe(MAX_TOOL_CALLS);
    expect(messages).toHaveLength(MAX_TOOL_CALLS + 1);
    expect(messages.slice(0, MAX_TOOL_CALLS).every((message) => message.content === done)).toBe(true);
    expect(messages[MAX_TOOL_CALLS]).toEqual({
      role: 'tool',
      tool_call_id: `call-${MAX_TOOL_CALLS}`,
      content: invalid,
    });
    expect(api.stopped).toBe(true);
    expect(api.tools()).toEqual([]);
    const later = await api.run([toolCall('after', 'desktop_windows', '{}')]);
    expect(later[0].content).toBe(invalid);
    expect(invocations).toBe(MAX_TOOL_CALLS);
  });

  it('only lowers maxCalls and refuses NaN or out-of-range limits', async () => {
    let invocations = 0;
    const invoke: ToolInvoke = async () => {
      invocations += 1;
      return { ok: true, kind: 'done' };
    };
    const lowered = createApiTools({ invoke, permitted: true, maxCalls: 2 });
    const three = await lowered.run([
      toolCall('m1', 'desktop_windows', '{}'),
      toolCall('m2', 'desktop_windows', '{}'),
      toolCall('m3', 'desktop_windows', '{}'),
    ]);
    expect(three.map((message) => message.content)).toEqual([done, done, invalid]);
    expect(invocations).toBe(2);
    expect(lowered.stopped).toBe(true);

    invocations = 0;
    const nan = createApiTools({ invoke, permitted: true, maxCalls: Number.NaN });
    const input = Array.from({ length: MAX_TOOL_CALLS + 1 }, (_, index) =>
      toolCall(`nan-${index}`, 'desktop_windows', '{}')
    );
    const messages = await nan.run(input);
    expect(invocations).toBe(MAX_TOOL_CALLS);
    expect(messages[MAX_TOOL_CALLS].content).toBe(invalid);
    expect(nan.stopped).toBe(true);
  });

  it('aborts waiting on cancel and returns CANCELLED for the rest without retrying', async () => {
    let invocations = 0;
    let aborted = false;
    const invoke: ToolInvoke = (_id, _call, signal) => {
      invocations += 1;
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<ControlToolResult>(() => {});
    };
    const api = createApiTools({ invoke, permitted: true });
    const controller = new AbortController();
    const pending = api.run(
      [toolCall('x1', 'desktop_windows', '{}'), toolCall('x2', 'desktop_windows', '{}')],
      controller.signal
    );
    await tick();
    expect(invocations).toBe(1);
    controller.abort();
    const messages = await pending;
    expect(aborted).toBe(true);
    expect(invocations).toBe(1);
    expect(messages).toEqual([
      { role: 'tool', tool_call_id: 'x1', content: cancelled },
      { role: 'tool', tool_call_id: 'x2', content: cancelled },
    ]);
    expect(api.stopped).toBe(true);
    expect(api.tools()).toEqual([]);
    // 断线/取消后不重试：相同编号与参数再次请求也只回 CANCELLED
    const again = await api.run([toolCall('x1', 'desktop_windows', '{}')]);
    expect(again[0].content).toBe(cancelled);
    expect(invocations).toBe(1);
  });

  it('does not invoke anything when the signal is already aborted', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const api = createApiTools({ invoke, permitted: true });
    const controller = new AbortController();
    controller.abort();
    const messages = await api.run(
      [toolCall('a1', 'desktop_windows', '{}'), toolCall('a2', 'desktop_windows', '{}')],
      controller.signal
    );
    expect(calls).toEqual([]);
    expect(messages.map((message) => message.content)).toEqual([cancelled, cancelled]);
  });

  it('stops in-flight calls when stop is called', async () => {
    let aborted = false;
    const invoke: ToolInvoke = (_id, _call, signal) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      return new Promise<ControlToolResult>(() => {});
    };
    const api = createApiTools({ invoke, permitted: true });
    const pending = api.run([toolCall('s1', 'desktop_windows', '{}')]);
    await tick();
    expect(api.tools()).toHaveLength(8);
    api.stop();
    const messages = await pending;
    expect(aborted).toBe(true);
    expect(messages[0].content).toBe(cancelled);
    expect(api.stopped).toBe(true);
    expect(api.tools()).toEqual([]);
    const after = await api.run([toolCall('s2', 'desktop_windows', '{}')]);
    expect(after[0].content).toBe(cancelled);
  });

  it('does not invoke when stop is called synchronously right after run starts', async () => {
    const calls: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      calls.push(id);
      return { ok: true, kind: 'done' };
    };
    const api = createApiTools({ invoke, permitted: true });
    const pending = api.run([toolCall('sync1', 'desktop_windows', '{}')]);
    api.stop();
    const messages = await pending;
    expect(calls).toEqual([]);
    expect(messages).toEqual([{ role: 'tool', tool_call_id: 'sync1', content: cancelled }]);
    expect(api.stopped).toBe(true);
    expect(api.tools()).toEqual([]);
  });

  it('rejects a call whose complete JSON exceeds 64 KiB and stops before invoking', async () => {
    const seen: string[] = [];
    const invoke: ToolInvoke = async (id) => {
      seen.push(id);
      return { ok: true, kind: 'done' };
    };

    // 65537 个空格作为 function.arguments 前缀（仍是合法 JSON）也必须被拒绝
    const spacesApi = createApiTools({ invoke, permitted: true });
    const oversized = toolCall('big', 'desktop_windows', `${' '.repeat(65537)}{}`);
    const blocked = await spacesApi.run([
      oversized,
      toolCall('after-big', 'desktop_windows', '{}'),
    ]);
    expect(blocked.map((message) => message.content)).toEqual([invalid, invalid]);
    expect(blocked.map((message) => message.tool_call_id)).toEqual(['big', 'after-big']);
    expect(seen).toEqual([]);
    expect(spacesApi.stopped).toBe(true);
    expect(spacesApi.tools()).toEqual([]);

    // id 也计入完整调用 JSON 的字节数
    const idApi = createApiTools({ invoke, permitted: true });
    const hugeId = toolCall('i'.repeat(MAX_INPUT_BYTES), 'desktop_windows', '{}');
    const idRejected = await idApi.run([hugeId]);
    expect(idRejected[0].content).toBe(invalid);
    expect(idApi.stopped).toBe(true);
    expect(seen).toEqual([]);

    // 精确边界：完整调用 JSON 恰好 64 KiB 接受，多 1 字节拒绝
    const makeCall = (padding: number): Record<string, unknown> =>
      toolCall('edge', 'desktop_windows', `${' '.repeat(padding)}{}`);
    const baseSize = Buffer.byteLength(JSON.stringify(makeCall(0)), 'utf8');
    const exactPadding = MAX_INPUT_BYTES - baseSize;
    expect(Buffer.byteLength(JSON.stringify(makeCall(exactPadding)), 'utf8')).toBe(MAX_INPUT_BYTES);

    const exactApi = createApiTools({ invoke, permitted: true });
    const accepted = await exactApi.run([makeCall(exactPadding)]);
    expect(accepted[0].content).toBe(done);
    expect(seen).toEqual(['edge']);

    seen.length = 0;
    const overApi = createApiTools({ invoke, permitted: true });
    const rejected = await overApi.run([makeCall(exactPadding + 1)]);
    expect(rejected[0].content).toBe(invalid);
    expect(seen).toEqual([]);
    expect(overApi.stopped).toBe(true);
  });

  it('maps invoke failures to UNKNOWN_RESULT without leaking error text and blocks new actions', async () => {
    let invocations = 0;
    const invoke: ToolInvoke = async () => {
      invocations += 1;
      throw new Error('secret sk-live-token 12345');
    };
    const api = createApiTools({ invoke, permitted: true });
    const messages = await api.run([toolCall('f1', 'desktop_windows', '{}')]);
    expect(messages).toEqual([
      { role: 'tool', tool_call_id: 'f1', content: unknownResult },
    ]);
    expect(messages[0].content).not.toContain('secret');
    expect(messages[0].content).not.toContain('token');
    expect(api.stopped).toBe(true);
    expect(api.tools()).toEqual([]);
    const repeat = await api.run([toolCall('f1', 'desktop_windows', '{}')]);
    expect(repeat[0].content).toBe(messages[0].content);
    expect(invocations).toBe(1);
    const fresh = await api.run([toolCall('f2', 'desktop_windows', '{}')]);
    expect(fresh[0].content).toBe(unknownResult);
    expect(invocations).toBe(1);
  });

  it('treats malformed invoke results as UNKNOWN_RESULT without leaking extra fields', async () => {
    const malformed = { ok: true, kind: 'weird', secret: 'hidden' } as unknown as ControlToolResult;
    const invoke: ToolInvoke = async () => malformed;
    const api = createApiTools({ invoke, permitted: true });
    const messages = await api.run([toolCall('w1', 'desktop_windows', '{}')]);
    expect(messages[0].content).toBe(unknownResult);
    expect(messages[0].content).not.toContain('hidden');
  });
});

describe('apiTools shared call gate', () => {
  it('serializes calls and starts the next one only after invoke really settles', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const gate = createCallGate({
      invoke: (id) => {
        invoked.push(id);
        return new Promise<ControlToolResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    const first = gate.call('a', windowsCall);
    const second = gate.call('b', windowsCall);
    await tick();
    expect(invoked).toEqual(['a']);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['a', 'b']);
    resolvers[1]({ ok: true, kind: 'windows', windows: [{ windowId: 'w', title: 'T' }] });
    expect(await first).toEqual({ ok: true, kind: 'done' });
    expect(await second).toEqual({ ok: true, kind: 'windows', windows: [{ windowId: 'w', title: 'T' }] });
    expect(invoked).toEqual(['a', 'b']);
  });

  it('registers shared calls before invoking and isolates typed ids', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const gate = createCallGate({
      invoke: (id) => {
        invoked.push(id);
        return new Promise<ControlToolResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    const dupA = gate.call('dup', windowsCall);
    const dupB = gate.call('dup', windowsCall);
    const num = gate.call(7, windowsCall);
    const str = gate.call('7', windowsCall);
    await tick();
    expect(invoked).toEqual(['dup']);
    expect(resolvers).toHaveLength(1);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['dup', '7']);
    expect(resolvers).toHaveLength(2);
    resolvers[1]({ ok: true, kind: 'windows', windows: [{ windowId: 'n', title: 'num' }] });
    await tick();
    expect(invoked).toEqual(['dup', '7', '7']);
    expect(resolvers).toHaveLength(3);
    resolvers[2]({ ok: true, kind: 'windows', windows: [{ windowId: 's', title: 'str' }] });
    expect(await dupA).toEqual({ ok: true, kind: 'done' });
    expect(await dupB).toEqual({ ok: true, kind: 'done' });
    expect(await num).toEqual({ ok: true, kind: 'windows', windows: [{ windowId: 'n', title: 'num' }] });
    expect(await str).toEqual({ ok: true, kind: 'windows', windows: [{ windowId: 's', title: 'str' }] });
    expect(upstreamIdKey(7)).toBe('n:7');
    expect(upstreamIdKey('7')).toBe('s:7');
    expect(upstreamIdKey('')).toBeNull();
    expect(upstreamIdKey(1.5)).toBeNull();
    expect(upstreamIdKey(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
    expect(upstreamIdKey(Number.NaN)).toBeNull();
    expect(upstreamIdKey(null)).toBeNull();
    expect(await gate.call(1.5, windowsCall)).toEqual({ ok: false, code: 'INVALID' });
    expect(await gate.call('', windowsCall)).toEqual({ ok: false, code: 'INVALID' });
    expect(invoked).toEqual(['dup', '7', '7']);
  });

  it('cancels queued entries immediately without invoking them', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    const gate = createCallGate({
      invoke: (id) => {
        invoked.push(id);
        return new Promise<ControlToolResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    const first = gate.call('a', windowsCall);
    const queuedController = new AbortController();
    const queued = gate.call('b', windowsCall, queuedController.signal);
    await tick();
    expect(invoked).toEqual(['a']);
    queuedController.abort();
    expect(await queued).toEqual({ ok: false, code: 'CANCELLED' });
    expect(invoked).toEqual(['a']);
    resolvers[0]({ ok: true, kind: 'done' });
    expect(await first).toEqual({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['a']);
  });

  it('cancels a running wait immediately but holds the queue until invoke settles', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    let aborted = false;
    const gate = createCallGate({
      invoke: (id, _call, signal) => {
        invoked.push(id);
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise<ControlToolResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    const controller = new AbortController();
    const first = gate.call('a', windowsCall, controller.signal);
    const second = gate.call('b', windowsCall);
    await tick();
    expect(invoked).toEqual(['a']);
    controller.abort();
    expect(await first).toEqual({ ok: false, code: 'CANCELLED' });
    expect(aborted).toBe(true);
    await tick();
    // 底层 invoke 尚未真正结束前，不能开始第二个
    expect(invoked).toEqual(['a']);
    resolvers[0]({ ok: true, kind: 'done' });
    await tick();
    expect(invoked).toEqual(['a', 'b']);
    resolvers[1]({ ok: true, kind: 'done' });
    expect(await second).toEqual({ ok: true, kind: 'done' });
    // 已取消的编号保留 CANCELLED 缓存，不重试
    expect(await gate.call('a', windowsCall)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(invoked).toEqual(['a', 'b']);
    expect(lookCall.name).toBe('desktop_look');
  });

  it('keeps the cancelled result and blocks queued work when the abandoned invoke rejects', async () => {
    const pending: Array<{
      resolve: (result: ControlToolResult) => void;
      reject: (error: Error) => void;
    }> = [];
    const invoked: string[] = [];
    const gate = createCallGate({
      invoke: (id) => {
        invoked.push(id);
        return new Promise<ControlToolResult>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      },
    });
    const controller = new AbortController();
    const first = gate.call('a', windowsCall, controller.signal);
    const second = gate.call('b', windowsCall);
    await tick();
    expect(invoked).toEqual(['a']);
    controller.abort();
    expect(await first).toEqual({ ok: false, code: 'CANCELLED' });
    // A 的底层 Promise 之后才 reject（结果不明）
    pending[0].reject(new Error('late unknown failure'));
    await tick();
    // A 的缓存保持 CANCELLED，B 不得执行并以 UNKNOWN_RESULT 结算
    expect(await second).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(invoked).toEqual(['a']);
    expect(gate.stopped).toBe(true);
    expect(gate.stopCode).toBe('UNKNOWN_RESULT');
    expect(await gate.call('a', windowsCall)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(await gate.call('fresh', windowsCall)).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(invoked).toEqual(['a']);
  });

  it('continues queued work when the abandoned invoke explicitly returns CANCELLED', async () => {
    const pending: Array<{ resolve: (result: ControlToolResult) => void }> = [];
    const invoked: string[] = [];
    const gate = createCallGate({
      invoke: (id) => {
        invoked.push(id);
        return new Promise<ControlToolResult>((resolve) => {
          pending.push({ resolve });
        });
      },
    });
    const controller = new AbortController();
    const first = gate.call('a', windowsCall, controller.signal);
    const second = gate.call('b', windowsCall);
    await tick();
    expect(invoked).toEqual(['a']);
    controller.abort();
    expect(await first).toEqual({ ok: false, code: 'CANCELLED' });
    pending[0].resolve({ ok: false, code: 'CANCELLED' });
    await tick();
    expect(invoked).toEqual(['a', 'b']);
    pending[1].resolve({ ok: true, kind: 'done' });
    expect(await second).toEqual({ ok: true, kind: 'done' });
    expect(await gate.call('a', windowsCall)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(gate.stopped).toBe(false);
  });

  it('halts on UNKNOWN_RESULT, keeps the same-id cache and blocks new invokes', async () => {
    const invoked: string[] = [];
    const gate = createCallGate({
      invoke: (id) => {
        invoked.push(id);
        if (id === 'bad') return Promise.reject(new Error('secret'));
        return new Promise<ControlToolResult>(() => {});
      },
    });
    const bad = gate.call('bad', windowsCall);
    const queued = gate.call('queued', windowsCall);
    await tick();
    expect(await bad).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(await queued).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(invoked).toEqual(['bad']);
    expect(gate.stopped).toBe(true);
    expect(gate.stopCode).toBe('UNKNOWN_RESULT');
    expect(await gate.call('fresh', windowsCall)).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(await gate.call('bad', windowsCall)).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(await gate.call('bad', lookCall)).toEqual({ ok: false, code: 'INVALID' });
    expect(invoked).toEqual(['bad']);
  });

  it('stop settles queued and running entries with the first stop code and aborts running work', async () => {
    const resolvers: Array<(result: ControlToolResult) => void> = [];
    const invoked: string[] = [];
    let aborted = false;
    const gate = createCallGate({
      invoke: (id, _call, signal) => {
        invoked.push(id);
        signal.addEventListener('abort', () => {
          aborted = true;
        });
        return new Promise<ControlToolResult>((resolve) => {
          resolvers.push(resolve);
        });
      },
    });
    const running = gate.call('run', windowsCall);
    const queued = gate.call('wait', windowsCall);
    await tick();
    expect(invoked).toEqual(['run']);
    gate.stop();
    gate.stop('INVALID');
    expect(await running).toEqual({ ok: false, code: 'CANCELLED' });
    expect(await queued).toEqual({ ok: false, code: 'CANCELLED' });
    expect(aborted).toBe(true);
    expect(gate.stopCode).toBe('CANCELLED');
    expect(await gate.call('later', windowsCall)).toEqual({ ok: false, code: 'CANCELLED' });
    expect(invoked).toEqual(['run']);
    resolvers.length = 0;
  });
});

describe('apiTools limits', () => {
  it('clamps configured limits so they can only be lowered', () => {
    expect(clampLimit(undefined, 32)).toBe(32);
    expect(clampLimit(Number.NaN, 32)).toBe(32);
    expect(clampLimit(Number.POSITIVE_INFINITY, 32)).toBe(32);
    expect(clampLimit(-1, 32)).toBe(32);
    expect(clampLimit(0, 32)).toBe(32);
    expect(clampLimit(1.5, 32)).toBe(32);
    expect(clampLimit('8' as unknown as number, 32)).toBe(32);
    expect(clampLimit(100, 32)).toBe(32);
    expect(clampLimit(5, 32)).toBe(5);
    expect(clampLimit(MAX_INPUT_BYTES + 1, MAX_INPUT_BYTES)).toBe(MAX_INPUT_BYTES);
  });
});

describe('apiTools result cleaning', () => {
  it('keeps only whitelisted result fields', () => {
    expect(cleanResult({ ok: false, code: 'DENIED', message: 'secret' })).toEqual({ ok: false, code: 'DENIED' });
    expect(cleanResult({ ok: false, code: 'WHATEVER' })).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(cleanResult({ ok: true, kind: 'done', extra: 'secret' })).toEqual({ ok: true, kind: 'done' });
    expect(
      cleanResult({ ok: true, kind: 'windows', windows: [{ windowId: 'w', title: 'T', secret: 1 }] })
    ).toEqual({ ok: true, kind: 'windows', windows: [{ windowId: 'w', title: 'T' }] });
    expect(cleanResult({ ok: true, kind: 'windows', windows: [{ windowId: 1, title: 'T' }] })).toEqual({
      ok: false,
      code: 'UNKNOWN_RESULT',
    });
    expect(
      cleanResult({ ok: true, kind: 'view', viewId: 'v', width: 10, height: 20, controls: 'c', secret: 'x' })
    ).toEqual({ ok: true, kind: 'view', viewId: 'v', width: 10, height: 20, controls: 'c' });
    expect(
      cleanResult({ ok: true, kind: 'view', viewId: 'v', width: Number.NaN, height: 20, controls: 'c' })
    ).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(cleanResult(null)).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
    expect(cleanResult({ ok: true, kind: 'other' })).toEqual({ ok: false, code: 'UNKNOWN_RESULT' });
  });
});

describe('api tools carry the desktop rule (S166 #101)', () => {
  it('appends ONLY_WHEN_ASKED to desktop_look and desktop_open, and leaves the rest alone', () => {
    const byName = new Map(
      toApiTools(true).map((tool) => [tool.function.name, tool.function.description] as const),
    );
    expect(byName.get('desktop_look')?.endsWith(` ${DESKTOP_ONLY_WHEN_ASKED}`)).toBe(true);
    expect(byName.get('desktop_open')?.endsWith(` ${DESKTOP_ONLY_WHEN_ASKED}`)).toBe(true);
    for (const name of ['desktop_windows', 'desktop_focus', 'desktop_click', 'desktop_type', 'desktop_keys', 'desktop_scroll']) {
      expect(byName.get(name)).not.toContain(DESKTOP_ONLY_WHEN_ASKED);
    }
    expect(toApiTools(false)).toEqual([]);
  });
});
