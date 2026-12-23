// @vitest-environment node
// S206 (#123) B3: stdio framing + env for the `tellurion_cross_team` MCP child.
import { describe, expect, it } from 'vitest';
import {
  CROSS_TEAM_STDIO_LABEL,
  parseCrossTeamEnv,
  runCrossTeamMcpStdio,
} from '../../src/main/crossTeam/mcpStdio';
import {
  CROSS_TEAM_BROKER_ENV,
  CROSS_TEAM_MCP_SERVER_NAME,
  CROSS_TEAM_TOKEN_ENV,
  CROSS_TEAM_TOOL_LIST_TEAMS,
} from '../../src/shared/crossTeam/tool';
import type { CrossTeamFetch } from '../../src/main/crossTeam/mcpServer';

const TOKEN = 'token-0123456789abcdef0123456789';
const BROKER = 'http://127.0.0.1:43210';
const GOOD_ENV = { [CROSS_TEAM_BROKER_ENV]: BROKER, [CROSS_TEAM_TOKEN_ENV]: TOKEN };
const TEAM_A = '11111111-1111-4111-8111-111111111111';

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

function jsonLines(text: string): Record<string, any>[] {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function fakeFetch(body: unknown = { ok: true, data: { teams: [{ id: TEAM_A, name: 'Alpha' }] } }): CrossTeamFetch {
  return async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
}

describe('parseCrossTeamEnv (S206)', () => {
  it('accepts a loopback broker URL and an opaque token, trimming whitespace', () => {
    const env = parseCrossTeamEnv({
      ...GOOD_ENV,
      [CROSS_TEAM_BROKER_ENV]: `  ${BROKER}  `,
      [CROSS_TEAM_TOKEN_ENV]: ` ${TOKEN} `,
    });
    expect(env).toEqual({ brokerUrl: BROKER, token: TOKEN });
  });

  it('rejects missing or non-loopback broker URLs', () => {
    expect(() => parseCrossTeamEnv({ [CROSS_TEAM_TOKEN_ENV]: TOKEN })).toThrow(/TELLURION_CROSS_TEAM_BROKER/);
    for (const bad of [
      '',
      'http://localhost:43210',
      'https://127.0.0.1:43210',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://127.0.0.1:70000',
      'http://127.0.0.1:43210/v1/send',
      'http://example.com:43210',
    ]) {
      expect(() => parseCrossTeamEnv({ ...GOOD_ENV, [CROSS_TEAM_BROKER_ENV]: bad }), bad).toThrow(
        /TELLURION_CROSS_TEAM_BROKER/
      );
    }
  });

  it('rejects missing, short or spaced tokens', () => {
    expect(() => parseCrossTeamEnv({ [CROSS_TEAM_BROKER_ENV]: BROKER })).toThrow(/TELLURION_CROSS_TEAM_TOKEN/);
    for (const bad of ['short', 'x'.repeat(15), `has space ${'y'.repeat(20)}`, 'z'.repeat(257)]) {
      expect(() => parseCrossTeamEnv({ ...GOOD_ENV, [CROSS_TEAM_TOKEN_ENV]: bad }), bad).toThrow(
        /TELLURION_CROSS_TEAM_TOKEN/
      );
    }
    expect(parseCrossTeamEnv({ ...GOOD_ENV, [CROSS_TEAM_TOKEN_ENV]: 'x'.repeat(16) }).token).toHaveLength(16);
    expect(parseCrossTeamEnv({ ...GOOD_ENV, [CROSS_TEAM_TOKEN_ENV]: 'z'.repeat(256) }).token).toHaveLength(256);
  });

  it('uses the shared server name as its stderr label', () => {
    expect(CROSS_TEAM_STDIO_LABEL).toBe(CROSS_TEAM_MCP_SERVER_NAME);
  });
});

describe('runCrossTeamMcpStdio (S206)', () => {
  it('exits 1 with a stderr complaint and no stdout when the environment is bad', async () => {
    const out = collector();
    const err = collector();
    const code = await runCrossTeamMcpStdio({
      env: { [CROSS_TEAM_TOKEN_ENV]: TOKEN },
      input: linesOf([]),
      output: out.writer,
      error: err.writer,
      fetch: fakeFetch(),
    });
    expect(code).toBe(1);
    expect(out.text()).toBe('');
    expect(err.text()).toContain(CROSS_TEAM_STDIO_LABEL);
    expect(err.text()).toContain('TELLURION_CROSS_TEAM_BROKER');
    expect(err.text()).not.toContain(TOKEN);
  });

  it('answers initialize, tools/list and tools/call with one JSON line per request', async () => {
    const out = collector();
    const err = collector();
    const code = await runCrossTeamMcpStdio({
      env: { ...GOOD_ENV, ELECTRON_RUN_AS_NODE: '1' },
      input: linesOf([
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: CROSS_TEAM_TOOL_LIST_TEAMS, arguments: {} } }),
      ]),
      output: out.writer,
      error: err.writer,
      cwd: 'C:\\work\\run-1',
      fetch: fakeFetch(),
    });
    expect(code).toBe(0);
    expect(err.text()).toBe('');
    const lines = jsonLines(out.text());
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({ id: 1, result: { serverInfo: { name: CROSS_TEAM_MCP_SERVER_NAME } } });
    expect(lines[1].result.tools.map((t: { name: string }) => t.name)).toEqual(['list_teams', 'send_team_message']);
    expect(lines[2].result.content[0].type).toBe('text');
    expect(JSON.parse(lines[2].result.content[0].text)).toEqual({ teams: [{ id: TEAM_A, name: 'Alpha' }] });
  });

  it('turns malformed JSON lines into parse-error responses and keeps going', async () => {
    const out = collector();
    const err = collector();
    const code = await runCrossTeamMcpStdio({
      env: GOOD_ENV,
      input: linesOf(['{oops', JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' })]),
      output: out.writer,
      error: err.writer,
      cwd: 'C:\\work\\run-1',
      fetch: fakeFetch(),
    });
    expect(code).toBe(0);
    const lines = jsonLines(out.text());
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(lines[1]).toEqual({ jsonrpc: '2.0', id: 4, result: {} });
  });

  it('drops oversized lines with -32600 without writing anything else to stdout', async () => {
    const out = collector();
    const err = collector();
    const code = await runCrossTeamMcpStdio({
      env: GOOD_ENV,
      input: linesOf(['x'.repeat(300), JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' })]),
      output: out.writer,
      error: err.writer,
      cwd: 'C:\\work\\run-1',
      fetch: fakeFetch(),
      maxLineBytes: 100,
    });
    expect(code).toBe(0);
    const lines = jsonLines(out.text());
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(lines[1]).toEqual({ jsonrpc: '2.0', id: 5, result: {} });
  });

  it('resolves with 0 when input closes without messages', async () => {
    const out = collector();
    const err = collector();
    const code = await runCrossTeamMcpStdio({
      env: GOOD_ENV,
      input: linesOf([]),
      output: out.writer,
      error: err.writer,
      fetch: fakeFetch(),
    });
    expect(code).toBe(0);
    expect(out.text()).toBe('');
    expect(err.text()).toBe('');
  });
});
