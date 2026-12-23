import { brokerEnv } from '../brokerTokenFile';
import { connectMcpStdio, MAX_MCP_LINE_BYTES, type TextWriter } from '../knowledge/mcpStdio';
import {
  CROSS_TEAM_BROKER_ENV,
  CROSS_TEAM_MCP_SERVER_NAME,
  CROSS_TEAM_TOKEN_ENV,
} from '../../shared/crossTeam/tool';
import { createCrossTeamMcp, type CrossTeamFetch } from './mcpServer';

/**
 * S206 (#123): newline-delimited JSON-RPC over stdio for the `tellurion_cross_team`
 * MCP server (`list_teams`, `send_team_message`). Framing (1 MiB line limit, stdout =
 * JSON only, diagnostics on stderr) reuses connectMcpStdio.
 *
 * Environment (only these two values besides ELECTRON_RUN_AS_NODE):
 * - TELLURION_CROSS_TEAM_BROKER: loopback broker URL (`http://127.0.0.1:<port>`)
 * - TELLURION_CROSS_TEAM_TOKEN:  random per-run token bound to { cwd, runId, channelId, partnerId }
 */
export const CROSS_TEAM_STDIO_LABEL = CROSS_TEAM_MCP_SERVER_NAME;

export interface CrossTeamMcpConfig {
  brokerUrl: string;
  token: string;
}

const BROKER_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const TOKEN_RE = /^\S{16,256}$/;

export function parseCrossTeamEnv(env: Record<string, string | undefined>): CrossTeamMcpConfig {
  const rawUrl = env[CROSS_TEAM_BROKER_ENV];
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error(`${CROSS_TEAM_BROKER_ENV} is not set`);
  }
  const brokerUrl = rawUrl.trim();
  const urlMatch = BROKER_URL_RE.exec(brokerUrl);
  const port = urlMatch ? Number(urlMatch[1]) : 0;
  if (!urlMatch || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${CROSS_TEAM_BROKER_ENV} must be a loopback http://127.0.0.1:<port> URL`);
  }
  const rawToken = env[CROSS_TEAM_TOKEN_ENV];
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_RE.test(token)) {
    throw new Error(`${CROSS_TEAM_TOKEN_ENV} is missing or malformed`);
  }
  return { brokerUrl, token };
}

export interface CrossTeamMcpStdioOptions {
  env?: Record<string, string | undefined>;
  input?: AsyncIterable<Buffer | string>;
  output?: TextWriter;
  error?: TextWriter;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: CrossTeamFetch;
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
export async function runCrossTeamMcpStdio(options: CrossTeamMcpStdioOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? (process.stdin as unknown as AsyncIterable<Buffer | string>);
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;

  let config: CrossTeamMcpConfig;
  try {
    config = parseCrossTeamEnv(await brokerEnv(env, CROSS_TEAM_TOKEN_ENV, options.cwd));
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid environment';
    error.write(`${CROSS_TEAM_STDIO_LABEL}: ${reason}\n`);
    return 1;
  }

  const mcp = createCrossTeamMcp({
    brokerUrl: config.brokerUrl,
    token: config.token,
    cwd: options.cwd,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  await connectMcpStdio(mcp, input, output, error, options.maxLineBytes ?? MAX_MCP_LINE_BYTES, CROSS_TEAM_STDIO_LABEL);
  return 0;
}

/** Entry point: sets process.exitCode = 1 on bad config. */
export async function main(): Promise<void> {
  const code = await runCrossTeamMcpStdio();
  if (code !== 0) process.exitCode = code;
}
