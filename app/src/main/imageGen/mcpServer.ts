// S195 (#56): minimal MCP server for the partner tool `generate_image`.
//
// Same shape as the team status MCP core (teamStatus/mcpServer.ts): stdio line framing lives
// in mcpStdio.ts, this file only turns one JSON-RPC message into one response. It never
// sees the API key or the settings: it just posts `{ prompt, size }` to the main-process
// loopback broker (ephemeral 127.0.0.1 URL + random per-run token from env) and returns
// the relative path the broker saved the image to.
import {
  IMAGE_GEN_TOOL_NAME,
  IMAGE_TOOL_SIZES,
  MAX_IMAGE_PROMPT_CHARS,
  normalizeImagePrompt,
  normalizeImageToolSize,
  type ImageToolSize,
} from '../../shared/imageGen/tool';
import type { ImageGenFetch } from './providerApi';

export const IMAGE_GEN_SERVER_INFO_NAME = 'tellurion-image-gen';
export const IMAGE_GEN_SERVER_VERSION = '0.1.0';

/** Protocol revisions we speak, newest first. */
export const IMAGE_GEN_PROTOCOL_VERSIONS: readonly string[] = ['2025-06-18', '2025-03-26', '2024-11-05'];
export const IMAGE_GEN_LATEST_PROTOCOL_VERSION = IMAGE_GEN_PROTOCOL_VERSIONS[0];

export const IMAGE_GEN_BROKER_UNAVAILABLE_TEXT =
  'The Tellurion main process did not answer. Ask the user to make sure Tellurion is still running, then try again.';

/** Plain-language error text per fixed broker code; anything unknown uses the default. */
export const IMAGE_GEN_ERROR_TEXTS: Readonly<Record<string, string>> = {
  NOT_READY:
    'Image generation is not enabled or is not fully configured. Ask the user to check the image generation settings.',
  INVALID_PROMPT: `The prompt must be a non-empty string of at most ${MAX_IMAGE_PROMPT_CHARS} characters.`,
  INVALID_SIZE: `size must be one of ${IMAGE_TOOL_SIZES.join(', ')}.`,
  PAYLOAD_TOO_LARGE: 'The request is too large. Try a shorter prompt.',
  IMAGE_TOO_LARGE: 'The generated image is larger than the size limit and was not saved.',
  PROVIDER_AUTH: 'The provider rejected the saved API key. Ask the user to check the image generation settings.',
  PROVIDER_RATE_LIMIT: 'The provider is rate limiting requests or out of quota. Try again later.',
  PROVIDER_TIMEOUT: 'The provider took too long to respond. Try again later.',
  PROVIDER_ERROR: 'The provider failed to generate the image. Try again later.',
  BAD_RESPONSE: 'The provider returned an unusable response.',
  UNSUPPORTED_IMAGE: 'The provider returned an image format that is not supported (PNG, JPEG, WebP and GIF only).',
  STORAGE: 'The image could not be saved in the task folder. Check disk space and permissions.',
  KEY_UNAVAILABLE: 'The saved API key cannot be read right now. Ask the user to save the API key again.',
  UNAUTHORIZED: 'This task is no longer authorized to generate images. Start the task again.',
  ORIGIN_NOT_ALLOWED: 'The configured API URL is not an allowed provider URL. Ask the user to check the image generation settings.',
  INVALID_CONFIG: 'Image generation is not fully configured. Ask the user to check the image generation settings.',
};
export const IMAGE_GEN_DEFAULT_ERROR_TEXT = 'Image generation failed. Please try again later.';

export type JsonRpcId = string | number | null;

export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };

export interface ImageGenMcpOptions {
  /** Loopback broker base URL (`http://127.0.0.1:<port>`). */
  brokerUrl: string;
  /** Random per-run token (NOT the API key). */
  token: string;
  /** Injectable for tests; defaults to globalThis.fetch. */
  fetch?: ImageGenFetch;
  /** Timeout for the loopback broker call; defaults to 150 s (the provider call times out at 120 s). */
  timeoutMs?: number;
}

export interface ImageGenMcp {
  /**
   * Handle one JSON-RPC message (raw JSON text or an already parsed value).
   * Returns the response object, or undefined when nothing must be sent (notifications).
   * Never throws.
   */
  handle(message: unknown): Promise<JsonRpcResponse | undefined>;
}

type ToolTextContent = { type: 'text'; text: string };
type ToolCallResult = { content: ToolTextContent[]; isError?: true };

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;

const BROKER_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const TOKEN_RE = /^\S{16,256}$/;
const REL_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const DEFAULT_BROKER_TIMEOUT_MS = 150_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ok(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function textResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(text: string): ToolCallResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The single tool this server exposes. */
export function imageGenToolDefinitions(): Record<string, unknown>[] {
  return [
    {
      name: IMAGE_GEN_TOOL_NAME,
      description:
        'Generate one image from a text prompt with the image provider configured in Tellurion settings and save ' +
        'it inside the task working folder. Returns the relative path of the saved image. Generating an image ' +
        'costs money on the user provider account, so only call this when the user asks for an image.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: `What the image should show (1-${MAX_IMAGE_PROMPT_CHARS} characters).`,
          },
          size: {
            type: 'string',
            enum: [...IMAGE_TOOL_SIZES],
            description: 'Image dimensions; defaults to 1024x1024.',
          },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
  ];
}

export function createImageGenMcp(options: ImageGenMcpOptions): ImageGenMcp {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (typeof options.brokerUrl !== 'string' || !BROKER_URL_RE.test(options.brokerUrl)) {
    throw new TypeError('brokerUrl must be a loopback http://127.0.0.1:<port> URL');
  }
  if (typeof options.token !== 'string' || !TOKEN_RE.test(options.token)) {
    throw new TypeError('token must be a non-empty opaque string');
  }
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as ImageGenFetch);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS;
  const brokerUrl = options.brokerUrl;
  const token = options.token;

  function initializeResult(params: unknown): Record<string, unknown> {
    const requested =
      isPlainObject(params) && typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined;
    const protocolVersion =
      requested !== undefined && IMAGE_GEN_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : IMAGE_GEN_LATEST_PROTOCOL_VERSION;
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: IMAGE_GEN_SERVER_INFO_NAME, version: IMAGE_GEN_SERVER_VERSION },
    };
  }

  async function callBroker(prompt: string, size: ImageToolSize): Promise<ToolCallResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(`${brokerUrl}/v1/generate`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ prompt, size }),
        signal: controller.signal,
        redirect: 'error',
      });
    } catch {
      return errorResult(IMAGE_GEN_BROKER_UNAVAILABLE_TEXT);
    } finally {
      clearTimeout(timer);
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      return errorResult(IMAGE_GEN_DEFAULT_ERROR_TEXT);
    }
    if (!isPlainObject(payload)) return errorResult(IMAGE_GEN_DEFAULT_ERROR_TEXT);

    if (payload.ok === true && isPlainObject(payload.data)) {
      const { path, size: outSize, bytes } = payload.data;
      if (
        typeof path === 'string' &&
        path.length > 0 &&
        path.length <= 512 &&
        !path.includes('..') &&
        REL_PATH_RE.test(path) &&
        typeof outSize === 'string' &&
        (IMAGE_TOOL_SIZES as readonly string[]).includes(outSize) &&
        typeof bytes === 'number' &&
        Number.isFinite(bytes) &&
        bytes > 0
      ) {
        return textResult(JSON.stringify({ path, size: outSize, bytes }));
      }
      return errorResult(IMAGE_GEN_DEFAULT_ERROR_TEXT);
    }

    const code = typeof payload.code === 'string' ? payload.code : '';
    return errorResult(IMAGE_GEN_ERROR_TEXTS[code] ?? IMAGE_GEN_DEFAULT_ERROR_TEXT);
  }

  async function callTool(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    if (!isPlainObject(params)) return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: expected an object');
    const name = params.name;
    if (typeof name !== 'string' || name.length === 0) {
      return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: tool name must be a string');
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: arguments must be an object');
    }
    if (name !== IMAGE_GEN_TOOL_NAME) return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: unknown tool');
    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
    for (const key of Object.keys(args)) {
      if (key !== 'prompt' && key !== 'size') {
        return fail(id, JSON_RPC_INVALID_PARAMS, 'Invalid params: unknown argument');
      }
    }
    const prompt = normalizeImagePrompt(args.prompt);
    if (!prompt) {
      return fail(
        id,
        JSON_RPC_INVALID_PARAMS,
        `Invalid params: prompt must be a non-empty string of at most ${MAX_IMAGE_PROMPT_CHARS} characters`
      );
    }
    const size = normalizeImageToolSize(args.size);
    if (!size) {
      return fail(id, JSON_RPC_INVALID_PARAMS, `Invalid params: size must be one of ${IMAGE_TOOL_SIZES.join(', ')}`);
    }
    return ok(id, await callBroker(prompt, size));
  }

  async function dispatch(input: unknown): Promise<JsonRpcResponse | undefined> {
    let message: unknown;
    if (typeof input === 'string') {
      try {
        message = JSON.parse(input);
      } catch {
        return fail(null, JSON_RPC_PARSE_ERROR, 'Parse error');
      }
    } else {
      message = input;
    }
    if (!isPlainObject(message)) return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    let id: JsonRpcId = null;
    if (hasId) {
      const rawId = message.id;
      if (!(typeof rawId === 'string' || typeof rawId === 'number' || rawId === null)) {
        return fail(null, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
      }
      id = rawId;
    }
    if (message.jsonrpc !== '2.0') return fail(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    const method = message.method;
    if (typeof method !== 'string' || method.length === 0) {
      return fail(id, JSON_RPC_INVALID_REQUEST, 'Invalid Request');
    }

    // Notifications (no `id` member) never get a response.
    if (!hasId) return undefined;

    try {
      switch (method) {
        case 'initialize':
          return ok(id, initializeResult(message.params));
        case 'notifications/initialized':
          return ok(id, {});
        case 'ping':
          return ok(id, {});
        case 'tools/list':
          return ok(id, { tools: imageGenToolDefinitions() });
        case 'tools/call':
          return await callTool(id, message.params);
        default:
          return fail(id, JSON_RPC_METHOD_NOT_FOUND, 'Method not found');
      }
    } catch {
      return fail(id, JSON_RPC_INTERNAL_ERROR, 'Internal error');
    }
  }

  // Requests are handled one at a time, in arrival order.
  let chain: Promise<unknown> = Promise.resolve();
  return {
    handle(message: unknown): Promise<JsonRpcResponse | undefined> {
      const run = chain.then(() => dispatch(message));
      chain = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}
