// @vitest-environment node
// S224 (#137): stdio framing for `tellurion_team` (env parsing + run over an async input).
// Reuses the knowledge MCP's connectMcpStdio framing; this file checks the peer-dispatch env
// contract and that bad env exits 1 without writing anything to stdout.
import { describe, expect, it } from 'vitest';
import {
  TEAM_DISPATCH_STDIO_LABEL,
  parseTeamDispatchEnv,
  runTeamDispatchMcpStdio,
} from '../../src/main/teamDispatch/mcpStdio';
import type { TeamDispatchFetch } from '../../src/main/teamDispatch/mcpServer';
import { TEAM_DISPATCH_BROKER_ENV, TEAM_DISPATCH_TOKEN_ENV } from '../../src/shared/teamDispatch/tool';
import { CWD } from './harness';

const TOKEN = 'b'.repeat(64);
const GOOD = { [TEAM_DISPATCH_BROKER_ENV]: 'http://127.0.0.1:23456', [TEAM_DISPATCH_TOKEN_ENV]: TOKEN };

function writer() {
  let text = '';
  return {
    write(chunk: string | Uint8Array) {
      text += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    },
    get text() {
      return text;
    },
  };
}

async function* inputOf(lines: string[]) {
  for (const line of lines) yield `${line}\n`;
}

describe('parseTeamDispatchEnv', () => {
  it('accepts the two required variables', () => {
    expect(parseTeamDispatchEnv(GOOD)).toEqual({
      brokerUrl: 'http://127.0.0.1:23456',
      token: TOKEN,
    });
  });

  it('rejects missing or malformed values', () => {
    const bad: Record<string, string | undefined>[] = [
      {},
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: undefined },
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: '' },
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: 'http://example.com:23456' },
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: 'https://127.0.0.1:23456' },
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: 'http://127.0.0.1:0' },
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: 'http://127.0.0.1:70000' },
      { ...GOOD, [TEAM_DISPATCH_BROKER_ENV]: 'http://127.0.0.1:23456/send' },
      { ...GOOD, [TEAM_DISPATCH_TOKEN_ENV]: undefined },
      { ...GOOD, [TEAM_DISPATCH_TOKEN_ENV]: '' },
      { ...GOOD, [TEAM_DISPATCH_TOKEN_ENV]: 'short' },
      { ...GOOD, [TEAM_DISPATCH_TOKEN_ENV]: 'has space in the token value' },
    ];
    for (const env of bad) expect(() => parseTeamDispatchEnv(env)).toThrow();
  });
});

describe('runTeamDispatchMcpStdio', () => {
  it('reports bad env on stderr, writes nothing to stdout and returns 1', async () => {
    const out = writer();
    const err = writer();
    const code = await runTeamDispatchMcpStdio({
      env: { [TEAM_DISPATCH_BROKER_ENV]: 'http://example.com:1', [TEAM_DISPATCH_TOKEN_ENV]: TOKEN },
      input: inputOf([]),
      output: out,
      error: err,
    });
    expect(code).toBe(1);
    expect(out.text).toBe('');
    expect(err.text).toContain(`${TEAM_DISPATCH_STDIO_LABEL}:`);
    expect(err.text).toContain(TEAM_DISPATCH_BROKER_ENV);
    expect(err.text).not.toContain(TOKEN);
  });

  it('serves JSON-RPC lines and exits 0 when input closes', async () => {
    const out = writer();
    const err = writer();
    const calls: any[] = [];
    const fetchFn: TeamDispatchFetch = async (_url, init) => {
      calls.push(JSON.parse(String(init?.body ?? '{}')));
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ ok: true, data: { queued: [{ partnerId: 'p2', name: '二号' }], picked: null } }),
      };
    };
    const code = await runTeamDispatchMcpStdio({
      env: GOOD,
      cwd: CWD,
      fetch: fetchFn,
      input: inputOf([
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'send_message', arguments: { to: 'auto', message: '帮我看一下表格' } },
        }),
      ]),
      output: out,
      error: err,
    });
    expect(code).toBe(0);
    expect(err.text).toBe('');
    const lines = out.text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    // Only the two requests get responses; the notification produces no line and nothing non-JSON is printed.
    expect(lines).toHaveLength(2);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-03-26', serverInfo: { name: 'tellurion_team' } },
    });
    expect(parsed[1].id).toBe(2);
    expect(parsed[1].result.isError).toBeUndefined();
    expect(parsed[1].result.content[0].text).toContain('已排队给二号');
    expect(calls).toEqual([{ cwd: CWD, to: 'auto', message: '帮我看一下表格' }]);
  });
});
