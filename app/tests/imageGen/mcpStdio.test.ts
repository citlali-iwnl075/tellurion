// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  IMAGE_GEN_BROKER_ENV,
  IMAGE_GEN_LABEL,
  IMAGE_GEN_TOKEN_ENV,
  parseImageGenEnv,
  runImageGenMcpStdio,
} from '../../src/main/imageGen/mcpStdio';
import type { ImageGenFetch } from '../../src/main/imageGen/providerApi';

const TOKEN = 'token-0123456789abcdef0123456789';
const BROKER = 'http://127.0.0.1:43210';
const GOOD_ENV = { [IMAGE_GEN_BROKER_ENV]: BROKER, [IMAGE_GEN_TOKEN_ENV]: TOKEN };

async function* linesOf(lines: (string | Buffer)[]): AsyncIterable<Buffer | string> {
  for (const line of lines) yield typeof line === 'string' ? `${line}\n` : line;
}

function collector() {
  let text = '';
  return {
    writer: {
      write(chunk: string) {
        text += chunk;
        return true;
      },
    },
    text: () => text,
  };
}

function jsonLines(text: string): Record<string, unknown>[] {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function fakeBrokerFetch(body: unknown = { ok: true, data: { path: 'generated-images/a.png', size: '1024x1024', bytes: 5 } }) {
  return (async () => new Response(JSON.stringify(body), { status: 200 })) as ImageGenFetch;
}

describe('parseImageGenEnv (S195)', () => {
  it('accepts a loopback broker URL and an opaque token', () => {
    const env = parseImageGenEnv({ ...GOOD_ENV, [IMAGE_GEN_BROKER_ENV]: `  ${BROKER}  `, [IMAGE_GEN_TOKEN_ENV]: ` ${TOKEN} ` });
    expect(env).toEqual({ brokerUrl: BROKER, token: TOKEN });
  });

  it('rejects missing or non-loopback broker URLs', () => {
    expect(() => parseImageGenEnv({ [IMAGE_GEN_TOKEN_ENV]: TOKEN })).toThrow(/TELLURION_IMAGE_GEN_BROKER/);
    for (const bad of [
      'http://localhost:43210',
      'https://127.0.0.1:43210',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://127.0.0.1:70000',
      'http://127.0.0.1:43210/v1/generate',
      'http://example.com:43210',
    ]) {
      expect(() => parseImageGenEnv({ ...GOOD_ENV, [IMAGE_GEN_BROKER_ENV]: bad }), bad).toThrow(
        /TELLURION_IMAGE_GEN_BROKER/
      );
    }
  });

  it('rejects missing, short or spaced tokens', () => {
    expect(() => parseImageGenEnv({ [IMAGE_GEN_BROKER_ENV]: BROKER })).toThrow(/TELLURION_IMAGE_GEN_TOKEN/);
    for (const bad of ['short', 'x'.repeat(15), `has space ${'y'.repeat(20)}`, 'z'.repeat(257)]) {
      expect(() => parseImageGenEnv({ ...GOOD_ENV, [IMAGE_GEN_TOKEN_ENV]: bad }), bad).toThrow(/TELLURION_IMAGE_GEN_TOKEN/);
    }
    // Boundary lengths are accepted.
    expect(parseImageGenEnv({ ...GOOD_ENV, [IMAGE_GEN_TOKEN_ENV]: 'x'.repeat(16) }).token).toHaveLength(16);
    expect(parseImageGenEnv({ ...GOOD_ENV, [IMAGE_GEN_TOKEN_ENV]: 'z'.repeat(256) }).token).toHaveLength(256);
  });
});

describe('runImageGenMcpStdio (S195)', () => {
  it('exits 1 with a stderr complaint and no stdout when the environment is bad', async () => {
    const out = collector();
    const err = collector();
    const code = await runImageGenMcpStdio({
      env: { [IMAGE_GEN_TOKEN_ENV]: TOKEN },
      input: linesOf([]),
      output: out.writer,
      error: err.writer,
      fetch: fakeBrokerFetch(),
    });
    expect(code).toBe(1);
    expect(out.text()).toBe('');
    expect(err.text()).toContain(IMAGE_GEN_LABEL);
    expect(err.text()).toContain(IMAGE_GEN_BROKER_ENV);
  });

  it('answers initialize / notifications / tools/call over stdio line framing', async () => {
    const out = collector();
    const err = collector();
    const code = await runImageGenMcpStdio({
      env: GOOD_ENV,
      input: linesOf([
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'generate_image', arguments: { prompt: 'cat' } },
        }),
      ]),
      output: out.writer,
      error: err.writer,
      fetch: fakeBrokerFetch(),
    });
    expect(code).toBe(0);
    expect(err.text()).toBe('');
    const replies = jsonLines(out.text());
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } });
    expect(replies[1]).toMatchObject({ jsonrpc: '2.0', id: 2 });
    const result = replies[1].result as { content: { type: string; text: string }[] };
    expect(JSON.parse(result.content[0].text)).toEqual({
      path: 'generated-images/a.png',
      size: '1024x1024',
      bytes: 5,
    });
  });

  it('writes CRLF-ended lines and a final line without newline', async () => {
    const out = collector();
    const code = await runImageGenMcpStdio({
      env: GOOD_ENV,
      input: linesOf([
        `${JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'ping' })}\r`,
        Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'b', method: 'tools/list' }), 'utf8'),
      ]),
      output: out.writer,
      error: { write: () => undefined },
      fetch: fakeBrokerFetch(),
    });
    expect(code).toBe(0);
    const replies = jsonLines(out.text());
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ id: 'a', result: {} });
    expect(replies[1]).toMatchObject({ id: 'b' });
    expect((replies[1].result as { tools: { name: string }[] }).tools[0].name).toBe('generate_image');
  });

  it('survives a malformed line and keeps serving the next requests', async () => {
    const out = collector();
    const code = await runImageGenMcpStdio({
      env: GOOD_ENV,
      input: linesOf(['{broken json', '', JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })]),
      output: out.writer,
      error: { write: () => undefined },
      fetch: fakeBrokerFetch(),
    });
    expect(code).toBe(0);
    const replies = jsonLines(out.text());
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(replies[1]).toMatchObject({ id: 3, result: {} });
  });

  it('drops oversize lines with -32600 and writes to stderr', async () => {
    const out = collector();
    const err = collector();
    const code = await runImageGenMcpStdio({
      env: GOOD_ENV,
      input: linesOf([
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(200) } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      ]),
      output: out.writer,
      error: err.writer,
      maxLineBytes: 64,
      fetch: fakeBrokerFetch(),
    });
    expect(code).toBe(0);
    const replies = jsonLines(out.text());
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(replies[1]).toMatchObject({ id: 2, result: {} });
    expect(err.text()).toContain(IMAGE_GEN_LABEL);
    expect(err.text()).toContain('64');
  });

  it('reports broker failures as a tool-level isError result, not a crash', async () => {
    const out = collector();
    const code = await runImageGenMcpStdio({
      env: GOOD_ENV,
      input: linesOf([
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'generate_image', arguments: { prompt: 'cat' } },
        }),
      ]),
      output: out.writer,
      error: { write: () => undefined },
      fetch: async () => Promise.reject(new Error('refused')),
    });
    expect(code).toBe(0);
    const replies = jsonLines(out.text());
    expect(replies).toHaveLength(1);
    expect(replies[0].result).toMatchObject({ isError: true });
  });
});
