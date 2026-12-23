// S195 (#56): loopback broker that lets the `tellurion_image_gen` MCP child ask the main
// process to generate an image WITHOUT ever seeing the API key.
//
// Threat model / design:
// - The main process listens on 127.0.0.1 with an ephemeral port. The MCP child only gets
//   the loopback URL and a random per-run token (via env). The token is NOT the API key: it
//   can only ask "generate an image into the cwd this token was issued for". There is no
//   endpoint to read settings or keys, and error replies never contain upstream bodies.
// - `toolDelivery` issues a token for a run's cwd only while image generation is enabled
//   with complete settings (vendor + model + origin + a stored key). Every request is
//   re-checked against the current settings/key store, so turning image generation off
//   stops an already running child from spending more.
// - The API key is decrypted in the main process (`getForMain`) and only passed to
//   `generateImageWithVendor`, which sends it to the whitelisted vendor origin (S190) and
//   nowhere else. Generated files are written below the token's cwd, never elsewhere.
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { imageGenConfigFrom } from '../../shared/imageGen/config';
import {
  IMAGE_OUTPUT_DIR,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_REQUEST_BYTES,
  normalizeImagePrompt,
  normalizeImageToolSize,
  type ImageToolSize,
} from '../../shared/imageGen/tool';
import { createImageKeyStore, type ImageKeyStore } from './keyStore';
import { createImageSettingsStore, type ImageSettingsStore } from './settingsStore';
import { generateImageWithVendor, type GeneratedImage, type ImageApiCode, type ImageGenFetch } from './providerApi';

export type ImageBrokerCode =
  | 'UNAUTHORIZED'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'BAD_REQUEST'
  | 'INVALID_PROMPT'
  | 'INVALID_SIZE'
  | 'PAYLOAD_TOO_LARGE'
  | 'NOT_READY'
  | 'KEY_UNAVAILABLE'
  | 'STORAGE'
  | 'INTERNAL'
  | ImageApiCode;

export interface ImageBrokerOutput {
  /** Path relative to the token's cwd, using `/` separators, e.g. `generated-images/image-...png`. */
  path: string;
  bytes: number;
  mime: string;
  size: ImageToolSize;
}

export type ImageBrokerResult =
  | { ok: true; data: ImageBrokerOutput }
  | { ok: false; code: ImageBrokerCode };

export interface ImageGenBrokerOptions {
  userDataPath: string;
  /** Defaults to `globalThis.fetch`; tests inject a fake. */
  fetch?: ImageGenFetch;
  /** Defaults to `createImageSettingsStore({ userDataPath })`. */
  settingsStore?: Pick<ImageSettingsStore, 'read'>;
  /** Defaults to `createImageKeyStore({ userDataPath })`. */
  keyStore?: Pick<ImageKeyStore, 'getForMain'>;
  maxImageBytes?: number;
  timeoutMs?: number;
  now?: () => number;
  randomToken?: () => string;
  randomName?: () => string;
  /** How long an issued token stays valid; defaults to `IMAGE_BROKER_TOKEN_TTL_MS` (6 h). */
  tokenTtlMs?: number;
  /** Maximum number of simultaneously valid tokens; defaults to `IMAGE_BROKER_MAX_TOKENS` (32). */
  maxTokens?: number;
}

export interface ImageGenBroker {
  /** Base URL (`http://127.0.0.1:<port>`) once the loopback server is up; null before start. */
  readonly url: string | null;
  /** Start listening on 127.0.0.1:0 (idempotent); resolves with the base URL. */
  start(): Promise<string>;
  /** Mint a random token bound to an absolute cwd. Requires `start()` first for delivery. */
  issue(cwd: string): string;
  revoke(token: string): void;
  /** Close the server and forget all tokens. */
  dispose(): Promise<void>;
}

export const IMAGE_BROKER_GENERATE_PATH = '/v1/generate';
// Tokens are written into the run's `tellurion.mcp.json` (claude) or command-line `-c`
// overrides (codex), which may be committed or shared with the working folder. Keep them
// short-lived and bounded: an expired token answers 401 and is pruned; issuing more than
// the cap evicts the oldest token; re-issuing for the same cwd revokes the previous one.
export const IMAGE_BROKER_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
export const IMAGE_BROKER_MAX_TOKENS = 32;

const TOKEN_RE = /^\S{16,256}$/;
const NAME_RE = /^[a-z0-9]{1,32}$/i;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

function statusFor(code: ImageBrokerCode): number {
  switch (code) {
    case 'UNAUTHORIZED':
      return 401;
    case 'NOT_FOUND':
      return 404;
    case 'METHOD_NOT_ALLOWED':
      return 405;
    case 'BAD_REQUEST':
    case 'INVALID_PROMPT':
    case 'INVALID_SIZE':
      return 400;
    case 'PAYLOAD_TOO_LARGE':
    case 'IMAGE_TOO_LARGE':
      return 413;
    case 'NOT_READY':
    case 'INVALID_CONFIG':
    case 'ORIGIN_NOT_ALLOWED':
      return 409;
    case 'KEY_UNAVAILABLE':
      return 503;
    case 'PROVIDER_RATE_LIMIT':
      return 429;
    case 'PROVIDER_TIMEOUT':
      return 504;
    case 'PROVIDER_AUTH':
    case 'PROVIDER_ERROR':
    case 'BAD_RESPONSE':
    case 'UNSUPPORTED_IMAGE':
      return 502;
    default:
      return 500;
  }
}

function fail(res: ServerResponse, code: ImageBrokerCode): void {
  sendJson(res, statusFor(code), { ok: false, code });
}

/** Read the request body as UTF-8, resolving null as soon as it exceeds `max` bytes. */
function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > max) {
        settled = true;
        resolveBody(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    });
  });
}

const ALLOWED_BODY_KEYS = new Set(['prompt', 'size']);

export function createImageGenBroker(options: ImageGenBrokerOptions): ImageGenBroker {
  if (!options || typeof options.userDataPath !== 'string' || !options.userDataPath.trim()) {
    throw new TypeError('userDataPath is required');
  }
  const fetchImpl = options.fetch ?? (globalThis.fetch as unknown as ImageGenFetch);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch is required');
  const settings = options.settingsStore ?? createImageSettingsStore({ userDataPath: options.userDataPath });
  const keys = options.keyStore ?? createImageKeyStore({ userDataPath: options.userDataPath });
  const maxImageBytes = options.maxImageBytes ?? MAX_IMAGE_BYTES;
  const timeoutMs = options.timeoutMs;
  const now = options.now ?? (() => Date.now());
  const randomToken = options.randomToken ?? (() => randomBytes(32).toString('hex'));
  const randomName = options.randomName ?? (() => randomBytes(4).toString('hex'));
  const tokenTtlMs = options.tokenTtlMs ?? IMAGE_BROKER_TOKEN_TTL_MS;
  const maxTokens = options.maxTokens ?? IMAGE_BROKER_MAX_TOKENS;
  if (typeof tokenTtlMs !== 'number' || !Number.isFinite(tokenTtlMs) || tokenTtlMs <= 0) {
    throw new TypeError('tokenTtlMs must be a positive number');
  }
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new TypeError('maxTokens must be a positive integer');
  }

  const tokens = new Map<string, { cwd: string; issuedAt: number }>();

  /** Drop every token whose age reached `tokenTtlMs` (Map preserves insertion order). */
  function pruneTokens(at: number): void {
    for (const [hash, entry] of tokens) {
      if (at - entry.issuedAt >= tokenTtlMs) tokens.delete(hash);
    }
  }
  let server: Server | null = null;
  let baseUrl: string | null = null;
  let starting: Promise<string> | null = null;

  async function saveImage(cwd: string, image: GeneratedImage, size: ImageToolSize): Promise<ImageBrokerOutput | null> {
    const dir = join(cwd, IMAGE_OUTPUT_DIR);
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch {
      return null;
    }
    const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const raw = String(randomName());
      const suffix = NAME_RE.test(raw) ? raw : `img${attempt}`;
      const name = `image-${stamp}-${suffix}.${image.ext}`;
      try {
        await fs.writeFile(join(dir, name), image.bytes, { flag: 'wx', mode: 0o600 });
        return { path: `${IMAGE_OUTPUT_DIR}/${name}`, bytes: image.bytes.length, mime: image.mime, size };
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') continue;
        return null;
      }
    }
    return null;
  }

  async function generateForCwd(cwd: string, prompt: string, size: ImageToolSize): Promise<ImageBrokerResult> {
    let st: Awaited<ReturnType<ImageSettingsStore['read']>>;
    try {
      st = await settings.read();
    } catch {
      return { ok: false, code: 'NOT_READY' };
    }
    if (!st.ok || !st.data.enabled || !st.data.vendor) return { ok: false, code: 'NOT_READY' };

    let keyResult: Awaited<ReturnType<ImageKeyStore['getForMain']>>;
    try {
      keyResult = await keys.getForMain(st.data.vendor);
    } catch {
      return { ok: false, code: 'KEY_UNAVAILABLE' };
    }
    if (!keyResult.ok) return { ok: false, code: 'KEY_UNAVAILABLE' };
    if (!keyResult.data) return { ok: false, code: 'NOT_READY' };

    const config = imageGenConfigFrom(st.data, keyResult.data);
    if (!config) return { ok: false, code: 'NOT_READY' };

    const api = await generateImageWithVendor({ config, prompt, size }, { fetch: fetchImpl, maxImageBytes, timeoutMs });
    if (!api.ok) {
      return { ok: false, code: api.code === 'INVALID_CONFIG' ? 'NOT_READY' : api.code };
    }
    const saved = await saveImage(cwd, api.image, size);
    if (!saved) return { ok: false, code: 'STORAGE' };
    return { ok: true, data: saved };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url || '').split('?')[0];
    if (path !== IMAGE_BROKER_GENERATE_PATH) return fail(res, 'NOT_FOUND');
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return fail(res, 'METHOD_NOT_ALLOWED');
    }

    const auth = req.headers.authorization;
    const match = typeof auth === 'string' ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
    // Expired tokens are deleted here so they can never be used again and stop counting
    // against the cap.
    pruneTokens(now());
    const entry = match ? tokens.get(hashToken(match[1])) : undefined;
    if (!entry) {
      // Drain a bounded amount so a rejected client still gets its reply.
      req.resume();
      return fail(res, 'UNAUTHORIZED');
    }

    let text: string | null;
    try {
      text = await readBody(req, MAX_IMAGE_REQUEST_BYTES);
    } catch {
      return fail(res, 'BAD_REQUEST');
    }
    if (text === null) {
      fail(res, 'PAYLOAD_TOO_LARGE');
      req.resume();
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return fail(res, 'BAD_REQUEST');
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail(res, 'BAD_REQUEST');
    const obj = payload as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_BODY_KEYS.has(key)) return fail(res, 'BAD_REQUEST');
    }

    const prompt = normalizeImagePrompt(obj.prompt);
    if (!prompt) return fail(res, 'INVALID_PROMPT');
    const size = normalizeImageToolSize(obj.size);
    if (!size) return fail(res, 'INVALID_SIZE');

    const result = await generateForCwd(entry.cwd, prompt, size);
    if (result.ok) return sendJson(res, 200, result);
    return fail(res, result.code);
  }

  const start = (): Promise<string> => {
    if (baseUrl) return Promise.resolve(baseUrl);
    if (starting) return starting;
    const pending = new Promise<string>((resolveStart, rejectStart) => {
      const s = createServer((req, res) => {
        void handle(req, res).catch(() => {
          if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'INTERNAL' });
          else if (!res.writableEnded) res.end();
        });
      });
      const onError = (err: Error) => {
        starting = null;
        rejectStart(err);
      };
      s.once('error', onError);
      s.listen(0, '127.0.0.1', () => {
        s.off('error', onError);
        s.on('error', () => undefined);
        const address = s.address();
        if (!address || typeof address === 'string') {
          starting = null;
          s.close();
          rejectStart(new Error('image broker failed to listen'));
          return;
        }
        server = s;
        baseUrl = `http://127.0.0.1:${address.port}`;
        starting = null;
        resolveStart(baseUrl);
      });
    });
    starting = pending;
    pending.catch(() => {
      if (starting === pending) starting = null;
    });
    return pending;
  };

  const issue = (cwd: string): string => {
    if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) {
      throw new TypeError('cwd must be an absolute path');
    }
    const at = now();
    pruneTokens(at);
    const target = resolve(cwd);
    // A fresh token for the same cwd supersedes any older one for that cwd.
    for (const [hash, entry] of tokens) {
      if (entry.cwd === target) tokens.delete(hash);
    }
    const token = randomToken();
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
      throw new TypeError('token generator returned an invalid token');
    }
    tokens.set(hashToken(token), { cwd: target, issuedAt: at });
    // Cap the number of live tokens: evict the oldest (first inserted) until within limit.
    while (tokens.size > maxTokens) {
      const oldest = tokens.keys().next();
      if (oldest.done) break;
      tokens.delete(oldest.value);
    }
    return token;
  };

  const revoke = (token: string): void => {
    if (typeof token === 'string') tokens.delete(hashToken(token));
  };

  const dispose = async (): Promise<void> => {
    tokens.clear();
    const s = server;
    server = null;
    baseUrl = null;
    starting = null;
    if (!s) return;
    await new Promise<void>((resolveClose) => {
      s.close(() => resolveClose());
      const closeAll = (s as Server & { closeAllConnections?: () => void }).closeAllConnections;
      if (typeof closeAll === 'function') closeAll.call(s);
    });
  };

  return {
    get url() {
      return baseUrl;
    },
    start,
    issue,
    revoke,
    dispose,
  };
}
