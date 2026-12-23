import { brokerEnv } from '../brokerTokenFile';
import { connectMcpStdio, MAX_MCP_LINE_BYTES, type TextWriter } from '../knowledge/mcpStdio';
import {
  TEAM_DISPATCH_BROKER_ENV,
  TEAM_DISPATCH_MCP_SERVER_NAME,
  TEAM_DISPATCH_TOKEN_ENV,
} from '../../shared/teamDispatch/tool';
import { createTeamDispatchMcp, type TeamDispatchFetch } from './mcpServer';

/**
 * S224 (#137): newline-delimited JSON-RPC over stdio for the `tellurion_team` MCP server
 * (`send_message`). Framing (1 MiB line limit, stdout = JSON only, diagnostics on stderr)
 * reuses connectMcpStdio exactly like the cross-team and knowledge MCP children.
 *
 * Environment (only these two values besides ELECTRON_RUN_AS_NODE):
 * - TELLURION_TEAM_DISPATCH_BROKER: loopback broker URL (`http://127.0.0.1:<port>`)
 * - TELLURION_TEAM_DISPATCH_TOKEN:  random per-run token bound to { cwd, runId, channelId, partnerId }
 */
export const TEAM_DISPATCH_STDIO_LABEL = TEAM_DISPATCH_MCP_SERVER_NAME;

export interface TeamDispatchMcpConfig {
  brokerUrl: string;
  token: string;
}

const BROKER_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const TOKEN_RE = /^\S{16,256}$/;

export function parseTeamDispatchEnv(env: Record<string, string | undefined>): TeamDispatchMcpConfig {
  const rawUrl = env[TEAM_DISPATCH_BROKER_ENV];
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error(`${TEAM_DISPATCH_BROKER_ENV} is not set`);
  }
  const brokerUrl = rawUrl.trim();
  const urlMatch = BROKER_URL_RE.exec(brokerUrl);
  const port = urlMatch ? Number(urlMatch[1]) : 0;
  if (!urlMatch || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${TEAM_DISPATCH_BROKER_ENV} must be a loopback http://127.0.0.1:<port> URL`);
  }
  const rawToken = env[TEAM_DISPATCH_TOKEN_ENV];
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_RE.test(token)) {
    throw new Error(`${TEAM_DISPATCH_TOKEN_ENV} is missing or malformed`);
  }
  return { brokerUrl, token };
}

export interface TeamDispatchMcpStdioOptions {
  env?: Record<string, string | undefined>;
  input?: AsyncIterable<Buffer | string>;
  output?: TextWriter;
  error?: TextWriter;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: TeamDispatchFetch;
  /** The cwd to report to the broker; defaults to process.cwd(). */
  cwd?: string;
  timeoutMs?: number;
  maxLineBytes?: number;
}

/**
 * Start the stdio server using `env` (default process.env). Bad configuration is reported
 * on `error` (stderr) and yields exit code 1 without writing to stdout. Resolves with 0
 * when input closes.
 */
export async function runTeamDispatchMcpStdio(options: TeamDispatchMcpStdioOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? (process.stdin as unknown as AsyncIterable<Buffer | string>);
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;

  let config: TeamDispatchMcpConfig;
  try {
    config = parseTeamDispatchEnv(await brokerEnv(env, TEAM_DISPATCH_TOKEN_ENV, options.cwd));
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid environment';
    error.write(`${TEAM_DISPATCH_STDIO_LABEL}: ${reason}\n`);
    return 1;
  }

  const mcp = createTeamDispatchMcp({
    brokerUrl: config.brokerUrl,
    token: config.token,
    cwd: options.cwd,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  await connectMcpStdio(mcp, input, output, error, options.maxLineBytes ?? MAX_MCP_LINE_BYTES, TEAM_DISPATCH_STDIO_LABEL);
  return 0;
}

/** Entry point: sets process.exitCode = 1 on bad config. */
export async function main(): Promise<void> {
  const code = await runTeamDispatchMcpStdio();
  if (code !== 0) process.exitCode = code;
}
