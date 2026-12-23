// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  createImageGenMcp,
  IMAGE_GEN_BROKER_UNAVAILABLE_TEXT,
  IMAGE_GEN_DEFAULT_ERROR_TEXT,
  IMAGE_GEN_ERROR_TEXTS,
  IMAGE_GEN_LATEST_PROTOCOL_VERSION,
  IMAGE_GEN_PROTOCOL_VERSIONS,
  IMAGE_GEN_SERVER_INFO_NAME,
  IMAGE_GEN_SERVER_VERSION,
  imageGenToolDefinitions,
  type ImageGenMcp,
  type JsonRpcResponse,
} from '../../src/main/imageGen/mcpServer';
import type { ImageGenFetch } from '../../src/main/imageGen/providerApi';

const TOKEN = 'token-0123456789abcdef0123456789';
const BROKER_URL = 'http://127.0.0.1:43210';

function recordingFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch: ImageGenFetch = async (url, init) => {
    calls.push({ url, init });
    return respond();
  };
  return { fetch, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeMcp(fetch: ImageGenFetch, timeoutMs = 200): ImageGenMcp {
  return createImageGenMcp({ brokerUrl: BROKER_URL, token: TOKEN, fetch, timeoutMs });
}

type Outcome = { result?: Record<string, unknown>; error?: { code: number; message: string }; id?: unknown };

async function rpc(mcp: ImageGenMcp, message: unknown): Promise<Outcome> {
  const reply = (await mcp.handle(message)) as JsonRpcResponse | undefined;
  expect(reply).toBeDefined();
  const r = reply as { id: unknown; result?: Record<string, unknown>; error?: { code: number; message: string } };
  return { id: r.id, result: r.result, error: r.error };
}

function textOf(outcome: Outcome): string {
  const content = outcome.result?.content as { type: string; text: string }[];
  return content[0].text;
}

describe('createImageGenMcp options (S195)', () => {
  it('validates options and loopback URL / token', () => {
    expect(() => createImageGenMcp(null as never)).toThrow(TypeError);
    const fetch: ImageGenFetch = async () => jsonResponse({});
    expect(() => createImageGenMcp({ brokerUrl: 'http://localhost:1234', token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => createImageGenMcp({ brokerUrl: 'https://127.0.0.1:1234', token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => createImageGenMcp({ brokerUrl: 'http://127.0.0.1', token: TOKEN, fetch })).toThrow(TypeError);
    expect(() => createImageGenMcp({ brokerUrl: BROKER_URL, token: 'short', fetch })).toThrow(TypeError);
    expect(() => createImageGenMcp({ brokerUrl: BROKER_URL, token: `has space ${'x'.repeat(20)}`, fetch })).toThrow(TypeError);
    expect(() => createImageGenMcp({ brokerUrl: BROKER_URL, token: TOKEN, fetch: 'nope' as never })).toThrow(TypeError);
  });

  it('exposes exactly the generate_image schema with three sizes and additionalProperties false', () => {
    const defs = imageGenToolDefinitions();
    expect(defs).toHaveLength(1);
    const tool = defs[0] as {
      name: string;
      description: string;
      inputSchema: {
        type: string;
        properties: Record<string, { type: string; enum?: string[] }>;
        required: string[];
        additionalProperties: boolean;
      };
    };
    expect(tool.name).toBe('generate_image');
    expect(tool.description.length).toBeGreaterThan(40);
    expect(tool.inputSchema.type).toBe('object');
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(['prompt', 'size']);
    expect(tool.inputSchema.properties.prompt.type).toBe('string');
    expect(tool.inputSchema.properties.size.enum).toEqual(['1024x1024', '1536x1024', '1024x1536']);
    expect(tool.inputSchema.required).toEqual(['prompt']);
    expect(tool.inputSchema.additionalProperties).toBe(false);
  });
});

describe('image generation MCP JSON-RPC (S195)', () => {
  it('negotiates protocol versions and reports tools capability', async () => {
    const mcp = makeMcp(async () => jsonResponse({}));
    expect(IMAGE_GEN_PROTOCOL_VERSIONS).toEqual(['2025-06-18', '2025-03-26', '2024-11-05']);
    expect(IMAGE_GEN_LATEST_PROTOCOL_VERSION).toBe('2025-06-18');

    for (const version of IMAGE_GEN_PROTOCOL_VERSIONS) {
      const out = await rpc(mcp, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      expect(out.result?.protocolVersion).toBe(version);
      expect(out.result?.capabilities).toEqual({ tools: {} });
      expect(out.result?.serverInfo).toEqual({ name: IMAGE_GEN_SERVER_INFO_NAME, version: IMAGE_GEN_SERVER_VERSION });
    }
    const unknown = await rpc(mcp, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '1999-01-01' },
    });
    expect(unknown.result?.protocolVersion).toBe(IMAGE_GEN_LATEST_PROTOCOL_VERSION);
  });

  it('ignores notifications (no id) and answers ping / notifications/initialized with an id', async () => {
    const mcp = makeMcp(async () => jsonResponse({}));
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'initialize', params: {} })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'no/such/method' })).toBeUndefined();
    expect((await rpc(mcp, { jsonrpc: '2.0', id: 'p', method: 'ping' })).result).toEqual({});
    expect((await rpc(mcp, { jsonrpc: '2.0', id: 'n', method: 'notifications/initialized' })).result).toEqual({});
  });

  it('lists the generate_image tool', async () => {
    const mcp = makeMcp(async () => jsonResponse({}));
    const out = await rpc(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = out.result?.tools as { name: string }[];
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('generate_image');
  });

  it('tools/call posts prompt+size to the broker with the per-run token and returns the relative path', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse({
        ok: true,
        data: { path: 'generated-images/image-1.png', size: '1536x1024', bytes: 1234 },
      })
    );
    const mcp = makeMcp(fetch);
    const out = await rpc(mcp, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: '  a red fox  ', size: '1536x1024' } },
    });
    expect(out.id).toBe(9);
    expect(out.result).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ path: 'generated-images/image-1.png', size: '1536x1024', bytes: 1234 }) }],
    });
    expect('isError' in (out.result ?? {})).toBe(false);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BROKER_URL}/v1/generate`);
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.redirect).toBe('error');
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0].init?.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ prompt: 'a red fox', size: '1536x1024' });
  });

  it('defaults size to 1024x1024 when omitted', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse({ ok: true, data: { path: 'generated-images/a.png', size: '1024x1024', bytes: 1 } })
    );
    const mcp = makeMcp(fetch);
    const out = await rpc(mcp, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'cat' } },
    });
    expect(out.error).toBeUndefined();
    expect(JSON.parse(String(calls[0].init?.body)).size).toBe('1024x1024');
  });

  it('turns broker error codes into plain-language isError results (never leaks unknowns)', async () => {
    const fetchFor = (code: string) =>
      makeMcp(async () => jsonResponse({ ok: false, code }));
    for (const code of Object.keys(IMAGE_GEN_ERROR_TEXTS)) {
      const out = await rpc(await fetchFor(code), {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'generate_image', arguments: { prompt: 'cat' } },
      });
      expect(out.result, code).toEqual({ content: [{ type: 'text', text: IMAGE_GEN_ERROR_TEXTS[code] }], isError: true });
    }
    const unknown = await rpc(await fetchFor('SOMETHING_NEW'), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'cat' } },
    });
    expect(textOf(unknown)).toBe(IMAGE_GEN_DEFAULT_ERROR_TEXT);
    expect(unknown.result?.isError).toBe(true);

    // Non-2xx statuses still carry a JSON error body from the broker.
    const badStatus = makeMcp(async () => jsonResponse({ ok: false, code: 'PROVIDER_AUTH' }, 502));
    const out = await rpc(badStatus, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'cat' } },
    });
    expect(textOf(out)).toBe(IMAGE_GEN_ERROR_TEXTS.PROVIDER_AUTH);
  });

  it('reports a friendly error when the broker is unreachable, returns non-JSON or bad data', async () => {
    const call = (mcp: ImageGenMcp) =>
      rpc(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'cat' } } });

    const unreachable = await call(makeMcp(async () => Promise.reject(new Error('ECONNREFUSED'))));
    expect(unreachable.result).toEqual({
      content: [{ type: 'text', text: IMAGE_GEN_BROKER_UNAVAILABLE_TEXT }],
      isError: true,
    });

    const notJson = await call(makeMcp(async () => new Response('<html>', { status: 200 })));
    expect(notJson.result).toEqual({
      content: [{ type: 'text', text: IMAGE_GEN_DEFAULT_ERROR_TEXT }],
      isError: true,
    });

    const badPayloads: unknown[] = [
      [],
      { ok: true },
      { ok: true, data: { path: '../escape.png', size: '1024x1024', bytes: 5 } },
      { ok: true, data: { path: '/abs/path.png', size: '1024x1024', bytes: 5 } },
      { ok: true, data: { path: 'a/b.png', size: '512x512', bytes: 5 } },
      { ok: true, data: { path: 'a/b.png', size: '1024x1024', bytes: 0 } },
      { ok: true, data: { path: 'a/b.png', size: '1024x1024', bytes: '5' } },
      { ok: true, data: { path: '', size: '1024x1024', bytes: 5 } },
      { ok: true, data: { path: `${'a'.repeat(513)}.png`, size: '1024x1024', bytes: 5 } },
    ];
    for (const payload of badPayloads) {
      const out = await call(makeMcp(async () => jsonResponse(payload)));
      expect(out.result, JSON.stringify(payload)).toEqual({
        content: [{ type: 'text', text: IMAGE_GEN_DEFAULT_ERROR_TEXT }],
        isError: true,
      });
    }
  });

  it('aborts the broker request on timeout and answers with the unavailable text', async () => {
    let aborted = false;
    const hanging: ImageGenFetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('aborted'));
          },
          { once: true }
        );
      });
    const out = await rpc(makeMcp(hanging, 15), {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'generate_image', arguments: { prompt: 'cat' } },
    });
    expect(aborted).toBe(true);
    expect(textOf(out)).toBe(IMAGE_GEN_BROKER_UNAVAILABLE_TEXT);
  });

  it('rejects bad tools/call params with -32602 without calling the broker', async () => {
    const { fetch, calls } = recordingFetch(() => jsonResponse({}));
    const mcp = makeMcp(fetch);
    const badParams: unknown[] = [
      undefined,
      'x',
      [],
      {},
      { name: '' },
      { name: 42 },
      { name: 'generate_image', arguments: 'x' },
      { name: 'generate_image', arguments: [] },
      { name: 'generate_image' },
      { name: 'generate_image', arguments: {} },
      { name: 'generate_image', arguments: { prompt: '   ' } },
      { name: 'generate_image', arguments: { prompt: 'x'.repeat(2001) } },
      { name: 'generate_image', arguments: { prompt: 'cat', size: '512x512' } },
      { name: 'generate_image', arguments: { prompt: 'cat', size: 1024 } },
      { name: 'generate_image', arguments: { prompt: 'cat', extra: true } },
      { name: 'other_tool', arguments: { prompt: 'cat' } },
    ];
    for (const params of badParams) {
      const out = await rpc(mcp, { jsonrpc: '2.0', id: 1, method: 'tools/call', params });
      expect(out.error?.code, JSON.stringify(params)).toBe(-32602);
      expect(out.result).toBeUndefined();
    }
    expect(calls).toHaveLength(0);
  });

  it('answers malformed JSON-RPC requests with the standard error codes', async () => {
    const mcp = makeMcp(async () => jsonResponse({}));
    const parse = (await mcp.handle('{not json')) as JsonRpcResponse;
    expect(parse).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: expect.any(String) } });
    for (const raw of ['[]', '42', '"text"', 'null']) {
      const r = (await mcp.handle(raw)) as JsonRpcResponse;
      expect(r, raw).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.any(String) } });
    }
    const withId = async (msg: unknown) => (await mcp.handle(msg)) as JsonRpcResponse;
    expect(await withId({ jsonrpc: '1.0', id: 4, method: 'ping' })).toMatchObject({ id: 4, error: { code: -32600 } });
    expect(await withId({ jsonrpc: '2.0', id: 4, method: '' })).toMatchObject({ id: 4, error: { code: -32600 } });
    expect(await withId({ jsonrpc: '2.0', id: 4 })).toMatchObject({ id: 4, error: { code: -32600 } });
    expect(await withId({ jsonrpc: '2.0', id: true, method: 'ping' })).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await withId({ jsonrpc: '2.0', id: 5, method: 'nope' })).toMatchObject({ id: 5, error: { code: -32601 } });
  });

  it('serializes concurrent handle() calls in arrival order', async () => {
    const order: string[] = [];
    const slowFetch: ImageGenFetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({});
    };
    const mcp = makeMcp(slowFetch);
    const first = mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'a' } } });
    const second = mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    await Promise.all([
      first.then(() => order.push('first')),
      second.then(() => order.push('second')),
    ]);
    expect(order).toEqual(['first', 'second']);
    // Even a failing call never breaks the chain or rejects.
    const failing = makeMcp(async () => {
      throw new Error('boom');
    });
    await expect(failing.handle({ jsonrpc: '2.0', id: 1, method: 'ping' })).resolves.toMatchObject({ result: {} });
  });
});
