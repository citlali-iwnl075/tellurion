// S195 (#56): the one place that actually calls an image provider. Runs in the main process
// only (the MCP child never sees the API key; it asks the loopback broker instead).
// Every request URL is built from `config.origin`, which is validated against the S190
// vendor-origin whitelist before anything is sent. `fetch` is injectable so offline tests
// never touch the network.
import { imageApiOrigin, imageModelSpec } from '../../shared/imageGen/config';
import type { ImageGenConfig } from '../../shared/imageGen/types';
import { DEFAULT_IMAGE_TOOL_SIZE, MAX_IMAGE_BYTES, type ImageToolSize } from '../../shared/imageGen/tool';

export type ImageGenFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type ImageApiCode =
  | 'INVALID_CONFIG'
  | 'ORIGIN_NOT_ALLOWED'
  | 'PROVIDER_AUTH'
  | 'PROVIDER_RATE_LIMIT'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ERROR'
  | 'BAD_RESPONSE'
  | 'IMAGE_TOO_LARGE'
  | 'UNSUPPORTED_IMAGE';

export interface GeneratedImage {
  bytes: Uint8Array;
  mime: string;
  ext: 'png' | 'jpg' | 'webp' | 'gif';
}

export type ImageApiResult = { ok: true; image: GeneratedImage } | { ok: false; code: ImageApiCode };

export interface ImageApiRequestSpec {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface ImageApiDeps {
  fetch: ImageGenFetch;
  /** Per-image decoded byte cap; defaults to MAX_IMAGE_BYTES. */
  maxImageBytes?: number;
  /** Provider request timeout; defaults to 120 s. */
  timeoutMs?: number;
}

const MINIMAX_ASPECT: Record<ImageToolSize, string> = {
  '1024x1024': '1:1',
  '1536x1024': '3:2',
  '1024x1536': '2:3',
};

const DALL_E_SIZE: Record<ImageToolSize, string> = {
  '1024x1024': '1024x1024',
  '1536x1024': '1792x1024',
  '1024x1536': '1024x1792',
};

const MINIMAX_PROMPT_CHARS = 1500;
const DEFAULT_TIMEOUT_MS = 120_000;
const RESPONSE_SLACK_CHARS = 64 * 1024;

/**
 * Build the provider request for one validated config + prompt + size.
 * Returns null when the config does not match the catalogue or the origin whitelist.
 */
export function buildImageRequest(
  config: ImageGenConfig,
  prompt: string,
  size: ImageToolSize = DEFAULT_IMAGE_TOOL_SIZE
): ImageApiRequestSpec | null {
  if (!config || typeof config !== 'object') return null;
  const spec = imageModelSpec(config.model);
  if (!spec) return null;
  const api = imageApiOrigin(config.origin);
  if (!api || api.vendor !== spec.vendor) return null;
  const key = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  if (!key) return null;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  const origin = api.origin;
  const model = spec.id;

  if (spec.vendor === 'minimax') {
    if (model === 'image-01') {
      return {
        url: `${origin}/v1/image_generation`,
        headers,
        body: {
          model,
          prompt: prompt.slice(0, MINIMAX_PROMPT_CHARS),
          n: 1,
          response_format: 'base64',
          aspect_ratio: MINIMAX_ASPECT[size],
        },
      };
    }
    // minimax-h3-image: OpenAI-shaped images API, always base64 JSON.
    return {
      url: `${origin}/v1/images/generations`,
      headers,
      body: {
        model,
        prompt: prompt.slice(0, MINIMAX_PROMPT_CHARS),
        n: 1,
        size,
        response_format: 'b64_json',
      },
    };
  }

  if (spec.vendor === 'ark') {
    return {
      url: `${origin}/api/v3/images/generations`,
      headers,
      body: {
        model: config.endpoint || model,
        prompt,
        size,
        response_format: 'b64_json',
        watermark: false,
      },
    };
  }

  // openai
  const body: Record<string, unknown> = {
    model,
    prompt,
    n: 1,
    size: model === 'dall-e-3' ? DALL_E_SIZE[size] : size,
  };
  if (model === 'dall-e-3') body.response_format = 'b64_json';
  return { url: `${origin}/v1/images/generations`, headers, body };
}

function extractBase64(json: unknown, model: string): string | null {
  const obj = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : null;
  if (!obj) return null;
  if (model === 'image-01') {
    const data = obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : null;
    const raw = data?.image_base64;
    const first = Array.isArray(raw) ? raw[0] : raw;
    return typeof first === 'string' && first.length > 0 ? first : null;
  }
  const data = Array.isArray(obj.data) ? obj.data : null;
  const first = data && data[0] && typeof data[0] === 'object' ? (data[0] as Record<string, unknown>) : null;
  const b64 = first?.b64_json;
  return typeof b64 === 'string' && b64.length > 0 ? b64 : null;
}

function sniffImage(bytes: Uint8Array): { mime: string; ext: GeneratedImage['ext'] } | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  return null;
}

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeImage(b64: string, maxBytes: number): ImageApiResult {
  if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) return { ok: false, code: 'BAD_RESPONSE' };
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  const estimate = (b64.length / 4) * 3 - padding;
  if (estimate > maxBytes) return { ok: false, code: 'IMAGE_TOO_LARGE' };
  const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
  if (bytes.length === 0) return { ok: false, code: 'BAD_RESPONSE' };
  if (bytes.length > maxBytes) return { ok: false, code: 'IMAGE_TOO_LARGE' };
  const kind = sniffImage(bytes);
  if (!kind) return { ok: false, code: 'UNSUPPORTED_IMAGE' };
  return { ok: true, image: { bytes, mime: kind.mime, ext: kind.ext } };
}

/** Read a response body as text, stopping with null once it exceeds `maxChars`. */
async function readTextCapped(res: Response, maxChars: number): Promise<string | null> {
  const body = (res as { body?: ReadableStream<Uint8Array> | null }).body;
  if (body && typeof (body as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let out = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      out += decoder.decode(chunk.value, { stream: true });
      if (out.length > maxChars) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
    }
    out += decoder.decode();
    return out;
  }
  const text = await res.text();
  return text.length > maxChars ? null : text;
}

/**
 * Call the configured provider once and return the decoded image bytes.
 * Never throws and never includes the API key or upstream body in the result.
 */
export async function generateImageWithVendor(
  request: { config: ImageGenConfig; prompt: string; size?: ImageToolSize },
  deps: ImageApiDeps
): Promise<ImageApiResult> {
  const size = request.size ?? DEFAULT_IMAGE_TOOL_SIZE;
  const spec = imageModelSpec(request.config?.model);
  if (!spec) return { ok: false, code: 'INVALID_CONFIG' };
  const requestSpec = buildImageRequest(request.config, request.prompt, size);
  if (!requestSpec) {
    return { ok: false, code: imageApiOrigin(request.config?.origin) ? 'INVALID_CONFIG' : 'ORIGIN_NOT_ALLOWED' };
  }

  const maxBytes = deps.maxImageBytes ?? MAX_IMAGE_BYTES;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await deps.fetch(requestSpec.url, {
      method: 'POST',
      headers: requestSpec.headers,
      body: JSON.stringify(requestSpec.body),
      signal: controller.signal,
      redirect: 'error',
    });
  } catch {
    return { ok: false, code: controller.signal.aborted ? 'PROVIDER_TIMEOUT' : 'PROVIDER_ERROR' };
  } finally {
    clearTimeout(timer);
  }

  if (!res || typeof res !== 'object') return { ok: false, code: 'PROVIDER_ERROR' };
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { ok: false, code: 'PROVIDER_AUTH' };
    if (res.status === 429) return { ok: false, code: 'PROVIDER_RATE_LIMIT' };
    return { ok: false, code: 'PROVIDER_ERROR' };
  }

  const maxChars = Math.ceil(maxBytes / 3) * 4 + RESPONSE_SLACK_CHARS;
  let text: string | null;
  try {
    text = await readTextCapped(res, maxChars);
  } catch {
    return { ok: false, code: 'PROVIDER_ERROR' };
  }
  if (text === null) return { ok: false, code: 'IMAGE_TOO_LARGE' };

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, code: 'BAD_RESPONSE' };
  }

  if (spec.vendor === 'minimax' && spec.id === 'image-01') {
    const baseResp = json && typeof json === 'object' ? (json as { base_resp?: { status_code?: unknown } }).base_resp : null;
    if (baseResp && typeof baseResp.status_code === 'number' && baseResp.status_code !== 0) {
      return { ok: false, code: 'PROVIDER_ERROR' };
    }
  }

  const b64 = extractBase64(json, spec.id);
  if (!b64) return { ok: false, code: 'BAD_RESPONSE' };
  return decodeImage(b64, maxBytes);
}
