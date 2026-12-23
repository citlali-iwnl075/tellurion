import { brokerEnv } from '../brokerTokenFile';
import { MCP_PROTOCOL_VERSIONS } from '../knowledge/mcpServer';
import type { McpMessageHandler } from '../knowledge/mcpStdio';
import { APP_SERVER, APP_TOOLS, BROKER_ENV, TOKEN_ENV, parseAction, record } from '../../shared/appTools/tool';

export interface HostTools {
  server: string;
  tools: readonly { name: string }[];
  /** Main parses again; this only spares a round trip for malformed calls. */
  accepts(name: string, args: unknown): boolean;
  timeoutMs: number;
}

export const createAppMcp = (env = process.env, cwd = process.cwd()) => createHostMcp({
  server: APP_SERVER, tools: APP_TOOLS, accepts: (name, args) => parseAction(name, args) !== null, timeoutMs: 15000,
}, env, cwd);

/** Tools that the main process carries out for one run (see runBroker.ts). */
export async function createHostMcp(host: HostTools, env = process.env, cwd = process.cwd()): Promise<McpMessageHandler> {
  const endpoint = env[BROKER_ENV] ?? '';
  const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(endpoint);
  const token = (await brokerEnv(env, TOKEN_ENV, cwd))[TOKEN_ENV] ?? '';
  if (!port || Number(port[1]) > 65535 || !/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid app broker');

  async function invoke(name: string, args: unknown) {
    try {
      const res = await fetch(endpoint + '/call', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(host.server === APP_SERVER && name === 'office_create' ? 620000 : host.timeoutMs),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify({ cwd, name, arguments: args }),
      });
      const out: unknown = await res.json();
      if (record(out) && typeof out.ok === 'boolean' && out.ok === res.ok) return out;
    } catch { /* The CLI only sees a fixed code. */ }
    return { ok: false, code: 'UNAVAILABLE' };
  }

  return {
    async handle(msg) {
      if (typeof msg === 'string') {
        try { msg = JSON.parse(msg); } catch {
          return { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
        }
      }
      if (!record(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string'
        || ('id' in msg && typeof msg.id !== 'number' && typeof msg.id !== 'string')) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
      }
      if (!('id' in msg)) return undefined; // Notifications never cause side effects.
      const id = msg.id as string | number;
      const ok = (result: unknown) => ({ jsonrpc: '2.0' as const, id, result });
      const params = record(msg.params) ? msg.params : {};
      switch (msg.method) {
        case 'initialize': {
          const v = params.protocolVersion;
          return ok({
            protocolVersion: typeof v === 'string' && MCP_PROTOCOL_VERSIONS.includes(v) ? v : MCP_PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} }, serverInfo: { name: host.server, version: '0.1.0' },
          });
        }
        case 'ping': return ok({});
        case 'tools/list': return ok({ tools: host.tools });
        case 'tools/call': {
          const args = params.arguments === undefined ? {} : params.arguments;
          const result = typeof params.name === 'string' && host.accepts(params.name, args)
            ? await invoke(params.name, args) : { ok: false, code: 'INVALID' };
          return ok({ isError: !result.ok, content: [{ type: 'text', text: JSON.stringify(result) }] });
        }
        default: return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
      }
    },
  };
}
