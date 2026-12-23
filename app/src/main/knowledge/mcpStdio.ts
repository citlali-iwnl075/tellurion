import type { KnowledgeIndex } from '../../shared/knowledge/types';
import {
  createKnowledgeMcp,
  validateMcpRoots,
  type JsonRpcResponse,
  type KnowledgeMcp,
  type McpRoot,
} from './mcpServer';
import { localPath } from './paths';

/**
 * Newline-delimited JSON-RPC over stdio for the knowledge MCP server.
 * Only JSON-RPC responses are written to stdout; diagnostics go to stderr.
 */

/** A single request line may not exceed 1 MiB; longer lines are dropped with an error. */
export const MAX_MCP_LINE_BYTES = 1024 * 1024;

export const ROOTS_ENV = 'TELLURION_KNOWLEDGE_ROOTS';
export const USERDATA_ENV = 'TELLURION_USERDATA';

export interface TextWriter {
  write(chunk: string): unknown;
}

export interface KnowledgeMcpConfig {
  roots: McpRoot[];
  userDataPath: string;
}

/**
 * Read TELLURION_KNOWLEDGE_ROOTS (JSON: [{ id, name, dir }]) and
 * TELLURION_USERDATA. Throws an Error with a plain-language reason (no paths)
 * when the environment is missing or malformed.
 */
export function parseMcpEnv(env: Record<string, string | undefined>): KnowledgeMcpConfig {
  const rawUserData = env[USERDATA_ENV];
  if (typeof rawUserData !== 'string' || rawUserData.trim().length === 0) {
    throw new Error(`${USERDATA_ENV} is not set`);
  }
  const userDataPath = rawUserData.trim();
  if (!localPath(userDataPath)) throw new Error(`${USERDATA_ENV} must be an absolute local path`);

  const rawRoots = env[ROOTS_ENV];
  if (typeof rawRoots !== 'string' || rawRoots.trim().length === 0) {
    throw new Error(`${ROOTS_ENV} is not set`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawRoots);
  } catch {
    throw new Error(`${ROOTS_ENV} is not valid JSON`);
  }
  const roots = validateMcpRoots(parsed, ROOTS_ENV);
  return { roots, userDataPath };
}

function writeResponse(output: TextWriter, response: JsonRpcResponse | undefined): void {
  if (response === undefined) return;
  output.write(`${JSON.stringify(response)}\n`);
}

/**
 * Read `input` one newline-delimited line at a time, pass each line to
 * `mcp.handle`, and write each response as one line on `output`.
 *
 * Lines longer than `maxLineBytes` are dropped as soon as the limit is
 * crossed (the bytes are never kept in memory) and answered with one JSON-RPC
 * error; reading then resumes at the next line. A UTF-8 line may be split
 * across arbitrary chunks.
 */
/** Anything that turns one JSON-RPC message into one response (knowledge MCP, team status MCP, ...). */
export interface McpMessageHandler {
  handle(message: unknown): Promise<JsonRpcResponse | undefined>;
}

/** Generic newline-delimited JSON-RPC framing; `label` prefixes stderr diagnostics only. */
export async function connectMcpStdio(
  mcp: McpMessageHandler,
  input: AsyncIterable<Buffer | string>,
  output: TextWriter,
  error: TextWriter = { write: () => undefined },
  maxLineBytes: number = MAX_MCP_LINE_BYTES,
  label: string = 'tellurion-mcp'
): Promise<void> {
  const onOversize = (): void => {
    error.write(`${label}: dropped a request line larger than ${maxLineBytes} bytes\n`);
    writeResponse(output, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: `Request line exceeds ${maxLineBytes} bytes` },
    });
  };

  const onLine = async (line: string): Promise<void> => {
    if (line.trim().length === 0) return;
    writeResponse(output, await mcp.handle(line));
  };

  let buffer: Buffer = Buffer.alloc(0);
  let discarding = false;

  for await (const chunk of input) {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    let start = 0;
    while (start < data.length) {
      if (discarding) {
        const nl = data.indexOf(0x0a, start);
        if (nl === -1) break;
        discarding = false;
        start = nl + 1;
        continue;
      }
      const nl = data.indexOf(0x0a, start);
      if (nl === -1) {
        const tail = data.subarray(start);
        buffer = buffer.length === 0 ? Buffer.from(tail) : Buffer.concat([buffer, tail]);
        if (buffer.length > maxLineBytes) {
          buffer = Buffer.alloc(0);
          discarding = true;
          onOversize();
        }
        break;
      }
      const piece = data.subarray(start, nl);
      const lineBuffer = buffer.length === 0 ? piece : Buffer.concat([buffer, piece]);
      buffer = Buffer.alloc(0);
      start = nl + 1;
      if (lineBuffer.length > maxLineBytes) {
        onOversize();
        continue;
      }
      let line = lineBuffer.toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      await onLine(line);
    }
  }

  if (!discarding && buffer.length > 0) {
    if (buffer.length > maxLineBytes) {
      onOversize();
    } else {
      let line = buffer.toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      await onLine(line);
    }
  }
}

/** Knowledge MCP stdio framing (same as connectMcpStdio, labeled `tellurion-knowledge`). */
export async function connectKnowledgeMcpStdio(
  mcp: KnowledgeMcp,
  input: AsyncIterable<Buffer | string>,
  output: TextWriter,
  error: TextWriter = { write: () => undefined },
  maxLineBytes: number = MAX_MCP_LINE_BYTES
): Promise<void> {
  await connectMcpStdio(mcp, input, output, error, maxLineBytes, 'tellurion-knowledge');
}

export interface KnowledgeMcpStdioOptions {
  env?: Record<string, string | undefined>;
  input?: AsyncIterable<Buffer | string>;
  output?: TextWriter;
  error?: TextWriter;
  index?: KnowledgeIndex;
  maxLineBytes?: number;
}

/**
 * Start the stdio server using `env` (default process.env). Bad configuration
 * is reported on `error` (stderr) and yields exit code 1 without writing to
 * stdout. Resolves with 0 when input closes.
 */
export async function runKnowledgeMcpStdio(options: KnowledgeMcpStdioOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? (process.stdin as unknown as AsyncIterable<Buffer | string>);
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;

  let config: KnowledgeMcpConfig;
  try {
    config = parseMcpEnv(env);
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid environment';
    error.write(`tellurion-knowledge: ${reason}\n`);
    return 1;
  }

  const mcp = createKnowledgeMcp({
    roots: config.roots,
    userDataPath: config.userDataPath,
    index: options.index,
  });
  await connectKnowledgeMcpStdio(mcp, input, output, error, options.maxLineBytes ?? MAX_MCP_LINE_BYTES);
  return 0;
}

/** Entry point for the main process: sets process.exitCode = 1 on bad config. */
export async function main(): Promise<void> {
  const code = await runKnowledgeMcpStdio();
  if (code !== 0) process.exitCode = code;
}
