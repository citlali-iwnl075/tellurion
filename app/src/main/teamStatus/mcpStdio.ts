import { connectMcpStdio, MAX_MCP_LINE_BYTES, type TextWriter } from '../knowledge/mcpStdio';
import { localPath } from '../knowledge/paths';
import { createTeamStatusMcp } from './mcpServer';
import { createTeamStatusStore } from './snapshot';
import type { TeamStatusSnapshot } from './status';

/**
 * S187 (#29): newline-delimited JSON-RPC over stdio for the read-only team
 * status MCP server (`tellurion_team_status`).
 *
 * The framing (1 MiB line limit, stdout = JSON only, diagnostics on stderr) is
 * the same connectMcpStdio used by the knowledge MCP server. Environment:
 * only TELLURION_USERDATA (the snapshot lives at <userData>/team-status/status.json).
 */

export const TEAM_STATUS_USERDATA_ENV = 'TELLURION_USERDATA';
export const TEAM_STATUS_LABEL = 'tellurion-team-status';

export interface TeamStatusMcpConfig {
  userDataPath: string;
}

export function parseTeamStatusEnv(env: Record<string, string | undefined>): TeamStatusMcpConfig {
  const raw = env[TEAM_STATUS_USERDATA_ENV];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`${TEAM_STATUS_USERDATA_ENV} is not set`);
  }
  const userDataPath = raw.trim();
  if (!localPath(userDataPath)) throw new Error(`${TEAM_STATUS_USERDATA_ENV} must be an absolute local path`);
  return { userDataPath };
}

export interface TeamStatusMcpStdioOptions {
  env?: Record<string, string | undefined>;
  input?: AsyncIterable<Buffer | string>;
  output?: TextWriter;
  error?: TextWriter;
  /** Tests may inject the snapshot reader instead of a real file. */
  readSnapshot?: () => Promise<TeamStatusSnapshot | null>;
  now?: () => number;
  maxLineBytes?: number;
}

/**
 * Start the stdio server using `env` (default process.env). Bad configuration
 * is reported on `error` (stderr) and yields exit code 1 without writing to
 * stdout. Resolves with 0 when input closes.
 */
export async function runTeamStatusMcpStdio(options: TeamStatusMcpStdioOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? (process.stdin as unknown as AsyncIterable<Buffer | string>);
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;

  let config: TeamStatusMcpConfig;
  try {
    config = parseTeamStatusEnv(env);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid environment';
    error.write(`${TEAM_STATUS_LABEL}: ${reason}\n`);
    return 1;
  }

  const store = createTeamStatusStore({ userDataPath: config.userDataPath });
  const mcp = createTeamStatusMcp({
    readSnapshot: options.readSnapshot ?? (() => store.read()),
    now: options.now,
  });
  await connectMcpStdio(
    mcp,
    input,
    output,
    error,
    options.maxLineBytes ?? MAX_MCP_LINE_BYTES,
    TEAM_STATUS_LABEL
  );
  return 0;
}

/** Entry point: sets process.exitCode = 1 on bad config. */
export async function main(): Promise<void> {
  const code = await runTeamStatusMcpStdio();
  if (code !== 0) process.exitCode = code;
}
