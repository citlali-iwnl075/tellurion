import { brokerEnv } from '../brokerTokenFile';
import { connectMcpStdio, MAX_MCP_LINE_BYTES, type TextWriter } from '../knowledge/mcpStdio';
import { createImageGenMcp } from './mcpServer';
import type { ImageGenFetch } from './providerApi';

/**
 * S195 (#56): newline-delimited JSON-RPC over stdio for the `tellurion_image_gen`
 * MCP server (`generate_image`).
 *
 * The framing (1 MiB line limit, stdout = JSON only, diagnostics on stderr) is the same
 * connectMcpStdio used by the knowledge and team status MCP servers. Environment:
 * - TELLURION_IMAGE_GEN_BROKER: loopback broker URL (`http://127.0.0.1:<port>`)
 * - TELLURION_IMAGE_GEN_TOKEN:  random per-run token bound to the run's cwd
 * Never the API key; the key is decrypted only in the main process.
 */

export const IMAGE_GEN_BROKER_ENV = 'TELLURION_IMAGE_GEN_BROKER';
export const IMAGE_GEN_TOKEN_ENV = 'TELLURION_IMAGE_GEN_TOKEN';
export const IMAGE_GEN_LABEL = 'tellurion-image-gen';

export interface ImageGenMcpConfig {
  brokerUrl: string;
  token: string;
}

const BROKER_URL_RE = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
const TOKEN_RE = /^\S{16,256}$/;

export function parseImageGenEnv(env: Record<string, string | undefined>): ImageGenMcpConfig {
  const rawUrl = env[IMAGE_GEN_BROKER_ENV];
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error(`${IMAGE_GEN_BROKER_ENV} is not set`);
  }
  const brokerUrl = rawUrl.trim();
  const urlMatch = BROKER_URL_RE.exec(brokerUrl);
  const port = urlMatch ? Number(urlMatch[1]) : 0;
  if (!urlMatch || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${IMAGE_GEN_BROKER_ENV} must be a loopback http://127.0.0.1:<port> URL`);
  }
  const rawToken = env[IMAGE_GEN_TOKEN_ENV];
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!TOKEN_RE.test(token)) {
    throw new Error(`${IMAGE_GEN_TOKEN_ENV} is missing or malformed`);
  }
  return { brokerUrl, token };
}

export interface ImageGenMcpStdioOptions {
  env?: Record<string, string | undefined>;
  input?: AsyncIterable<Buffer | string>;
  output?: TextWriter;
  error?: TextWriter;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: ImageGenFetch;
  timeoutMs?: number;
  maxLineBytes?: number;
}

/**
 * Start the stdio server using `env` (default process.env). Bad configuration is reported
 * on `error` (stderr) and yields exit code 1 without writing to stdout. Resolves with 0
 * when input closes.
 */
export async function runImageGenMcpStdio(options: ImageGenMcpStdioOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const input = options.input ?? (process.stdin as unknown as AsyncIterable<Buffer | string>);
  const output = options.output ?? process.stdout;
  const error = options.error ?? process.stderr;

  let config: ImageGenMcpConfig;
  try {
    config = parseImageGenEnv(await brokerEnv(env, IMAGE_GEN_TOKEN_ENV));
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'invalid environment';
    error.write(`${IMAGE_GEN_LABEL}: ${reason}\n`);
    return 1;
  }

  const mcp = createImageGenMcp({
    brokerUrl: config.brokerUrl,
    token: config.token,
    fetch: options.fetch,
    timeoutMs: options.timeoutMs,
  });
  await connectMcpStdio(mcp, input, output, error, options.maxLineBytes ?? MAX_MCP_LINE_BYTES, IMAGE_GEN_LABEL);
  return 0;
}

/** Entry point: sets process.exitCode = 1 on bad config. */
export async function main(): Promise<void> {
  const code = await runImageGenMcpStdio();
  if (code !== 0) process.exitCode = code;
}
