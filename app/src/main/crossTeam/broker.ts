// S206 (#123): loopback broker for the `tellurion_cross_team` MCP child.
//
// Same threat model as the image-generation broker (S195):
// - The main process listens on 127.0.0.1 with an ephemeral port. The stdio child only gets
//   the loopback URL and a random per-run token through its environment. The token is bound
//   to { cwd, runId, channelId, partnerId }; every request must repeat the cwd it believes
//   it runs in, and a mismatch answers 403.
// - Every request re-reads the per-partner tool switches from `toolDeliverySettings`; if
//   cross-team messaging was switched off (or the file became unreadable) the broker answers
//   `UNAVAILABLE` immediately.
// - The child can only list the *other* teams ({ id, name } only) and ask to send a single
//   message to one team. It never sees channel content, run ids or tokens of other runs.
// - B3 note: actually handing a message to the Rust service is B2. Until then the default
//   `send` returns the explicit error code `NOT_IMPLEMENTED` (never a fake success). The
//   service call itself lives in `createServiceCrossTeamSend` and is exercised with an
//   injected fake `request` so B2 only has to switch the wiring in service.ts.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isAbsolute, resolve } from 'node:path';
import {
  CROSS_TEAM_MESSAGE_MAX,
  CROSS_TEAM_PARTNER_NAME_MAX,
  CROSS_TEAM_TEAM_ID_MAX,
  CROSS_TEAM_TEAM_ID_RE,
  isCrossTeamErrorCode,
  type CrossTeamErrorCode,
} from '../../shared/crossTeam/tool';
import { isToolDeliveryPartner } from '../../shared/toolDelivery/types';
import type { ToolDeliverySettingsStore } from '../toolDeliverySettings';

export const CROSS_TEAM_BROKER_LIST_PATH = '/v1/list-teams';
export const CROSS_TEAM_BROKER_SEND_PATH = '/v1/send';
export const CROSS_TEAM_BROKER_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;
export const CROSS_TEAM_BROKER_MAX_TOKENS = 32;
export const CROSS_TEAM_BROKER_MAX_BODY_BYTES = 8 * 1024;

export type CrossTeamBrokerCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'BAD_REQUEST'
  | 'PAYLOAD_TOO_LARGE'
  | 'INTERNAL'
  | CrossTeamErrorCode;

export interface CrossTeamIssueContext {
  cwd: string;
  runId: string;
  channelId: string;
  partnerId: string;
}

export interface CrossTeamTeamCandidate {
  id: string;
  name: string;
  /** Channel id of that team's team channel; used to hide the caller's own team. */
  channelId?: string;
}

export interface CrossTeamPublicTeam {
  id: string;
  name: string;
}

export interface CrossTeamSendInput {
  runId: string;
  channelId: string;
  partnerId: string;
  targetTeamId: string;
  message: string;
  /** Display name to wake, or null when the message is delivered without waking anyone. */
  toPartnerName: string | null;
}

export interface CrossTeamSendData {
  teamId: string;
  teamName: string;
  woke: boolean;
  wokePartner: string | null;
}

export type CrossTeamSendOutcome =
  | { ok: true; data: CrossTeamSendData }
  | { ok: false; code: CrossTeamErrorCode };

/** Injectable seam for tests (and B2). */
export type CrossTeamSend = (input: CrossTeamSendInput) => Promise<CrossTeamSendOutcome>;

/** `(path, method, body) => Promise<json>`; in service.ts this lazily reads the current client. */
export type CrossTeamRequest = (path: string, method: string, body: unknown) => Promise<unknown>;

export interface CrossTeamBrokerOptions {
  /** Lazy service read (`GET /v1/channels` → team channels). Called on every list_teams request. */
  listTeams: () => Promise<CrossTeamTeamCandidate[]>;
  /** Re-read on every request; `partner(partnerId).crossTeam` must be true. */
  settings: Pick<ToolDeliverySettingsStore, 'partner'>;
  /** Default: explicit `NOT_IMPLEMENTED` until B2. Tests inject a fake. */
  send?: CrossTeamSend;
  now?: () => number;
  randomToken?: () => string;
  tokenTtlMs?: number;
  maxTokens?: number;
}

export interface CrossTeamBroker {
  /** Base URL (`http://127.0.0.1:<port>`) once the loopback server is up; null before start. */
  readonly url: string | null;
  /** Start listening on 127.0.0.1:0 (idempotent); resolves with the base URL. */
  start(): Promise<string>;
  /** Mint a random token bound to the run context. Requires `start()` first for delivery. */
  issue(ctx: CrossTeamIssueContext): string;
  revoke(token: string): void;
  dispose(): Promise<void>;
}

const TOKEN_RE = /^\S{16,256}$/;
const ID_RE = /^\S{1,128}$/;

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

function statusFor(code: CrossTeamBrokerCode): number {
  switch (code) {
    case 'UNAUTHORIZED':
      return 401;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
    case 'UNKNOWN_TEAM':
    case 'UNKNOWN_PARTNER':
      return 404;
    case 'METHOD_NOT_ALLOWED':
      return 405;
    case 'BAD_REQUEST':
    case 'INVALID_ARGS':
      return 400;
    case 'PAYLOAD_TOO_LARGE':
      return 413;
    case 'RATE_LIMITED':
      return 429;
    case 'NOT_IMPLEMENTED':
      return 501;
    case 'UNAVAILABLE':
      return 503;
    case 'SAME_TEAM':
    case 'SAME_PARTNER':
    case 'LOOP_LIMIT':
      return 409;
    default:
      return 500;
  }
}

function fail(res: ServerResponse, code: CrossTeamBrokerCode): void {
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

const LIST_BODY_KEYS = new Set(['cwd']);
const SEND_BODY_KEYS = new Set(['cwd', 'teamId', 'message', 'toPartnerName']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate and normalise the optional `toPartnerName`. undefined → null. */
export function normalizeCrossTeamToPartner(value: unknown): string | null | 'INVALID' {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return 'INVALID';
  const trimmed = value.trim();
  if (trimmed.length === 0) return 'INVALID';
  if (trimmed.length > CROSS_TEAM_PARTNER_NAME_MAX) return 'INVALID';
  return trimmed;
}

export function normalizeCrossTeamTeamId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > CROSS_TEAM_TEAM_ID_MAX) return null;
  if (!CROSS_TEAM_TEAM_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function normalizeCrossTeamMessage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > CROSS_TEAM_MESSAGE_MAX) return null;
  return trimmed;
}

/**
 * S206/S219: the public team list seen by a caller inside `ownChannelId` — valid id+name only,
 * the caller's own team hidden, deduplicated by id (first wins). Shared by the MCP broker and
 * the API partner tools so both expose exactly the same list.
 */
export function publicCrossTeamTeams(raw: unknown, ownChannelId: string): CrossTeamPublicTeam[] {
  if (!Array.isArray(raw)) throw new Error('bad teams');
  const out: CrossTeamPublicTeam[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = normalizeCrossTeamTeamId(item.id);
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!id || !name || name.length > 128) continue;
    if (typeof item.channelId === 'string' && item.channelId === ownChannelId) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

function mapServiceError(err: unknown): CrossTeamErrorCode {
  const raw =
    typeof err === 'object' && err !== null
      ? ((err as { code?: unknown }).code ?? (err as { message?: unknown }).message)
      : err;
  const name = typeof raw === 'string' ? raw.trim() : '';
  switch (name) {
    case 'INVALID':
    case 'INVALID_ARGS':
      return 'INVALID_ARGS';
    case 'TARGET_NOT_FOUND':
    case 'UNKNOWN_TEAM':
      return 'UNKNOWN_TEAM';
    case 'SAME_TEAM':
      return 'SAME_TEAM';
    case 'TARGET_PARTNER_NOT_FOUND':
    case 'UNKNOWN_PARTNER':
      return 'UNKNOWN_PARTNER';
    case 'SAME_PARTNER':
      return 'SAME_PARTNER';
    case 'RATE_LIMITED':
      return 'RATE_LIMITED';
    case 'LOOP_LIMIT':
      return 'LOOP_LIMIT';
    case 'UNAVAILABLE':
      return 'UNAVAILABLE';
    case 'NOT_IMPLEMENTED':
      return 'NOT_IMPLEMENTED';
    default: {
      const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined;
      if (status === 429) return 'RATE_LIMITED';
      if (status === 400) return 'INVALID_ARGS';
      return 'UNAVAILABLE';
    }
  }
}

/**
 * The real B2 call: `POST /v1/internal/cross-team/send` with the six contract fields.
 * Exported now so the mapping is unit-tested with a fake `request`; service.ts switches
 * its `send` to this once the Rust route exists.
 */
export function createServiceCrossTeamSend(request: CrossTeamRequest): CrossTeamSend {
  return async (input) => {
    let raw: unknown;
    try {
      raw = await request('/v1/internal/cross-team/send', 'POST', {
        runId: input.runId,
        channelId: input.channelId,
        partnerId: input.partnerId,
        targetTeamId: input.targetTeamId,
        message: input.message,
        toPartnerName: input.toPartnerName,
      });
    } catch (err) {
      return { ok: false, code: mapServiceError(err) };
    }
    if (!isPlainObject(raw)) return { ok: false, code: 'UNAVAILABLE' };
    const { teamId, teamName, woke } = raw;
    if (typeof teamId !== 'string' || teamId.length === 0 || typeof teamName !== 'string' || typeof woke !== 'boolean') {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    const rawPartner = raw.wokePartnerName;
    const wokePartner = woke && typeof rawPartner === 'string' && rawPartner.length > 0 ? rawPartner : null;
    return { ok: true, data: { teamId, teamName, woke, wokePartner } };
  };
}

export function createCrossTeamBroker(options: CrossTeamBrokerOptions): CrossTeamBroker {
  if (!isPlainObject(options)) throw new TypeError('options must be an object');
  if (typeof options.listTeams !== 'function') throw new TypeError('listTeams is required');
  if (!options.settings || typeof options.settings.partner !== 'function') {
    throw new TypeError('settings.partner is required');
  }
  const listTeams = options.listTeams;
  const settings = options.settings;
  const send: CrossTeamSend = options.send ?? (async () => ({ ok: false, code: 'NOT_IMPLEMENTED' }));
  const now = options.now ?? (() => Date.now());
  const randomToken = options.randomToken ?? (() => randomBytes(32).toString('hex'));
  const tokenTtlMs = options.tokenTtlMs ?? CROSS_TEAM_BROKER_TOKEN_TTL_MS;
  const maxTokens = options.maxTokens ?? CROSS_TEAM_BROKER_MAX_TOKENS;
  if (typeof tokenTtlMs !== 'number' || !Number.isFinite(tokenTtlMs) || tokenTtlMs <= 0) {
    throw new TypeError('tokenTtlMs must be a positive number');
  }
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new TypeError('maxTokens must be a positive integer');
  }

  const tokens = new Map<string, { cwd: string; runId: string; channelId: string; partnerId: string; issuedAt: number }>();
  let server: Server | null = null;
  let baseUrl: string | null = null;
  let starting: Promise<string> | null = null;

  /** Drop every token whose age reached `tokenTtlMs` (Map preserves insertion order). */
  function pruneTokens(at: number): void {
    for (const [hash, entry] of tokens) {
      if (at - entry.issuedAt >= tokenTtlMs) tokens.delete(hash);
    }
  }

  /** Re-read the switches on every request; unreadable settings mean "off". */
  async function crossTeamEnabled(partnerId: string): Promise<boolean> {
    try {
      const switches = await settings.partner(partnerId);
      return switches?.crossTeam === true;
    } catch {
      return false;
    }
  }

  async function publicTeams(entry: { channelId: string }): Promise<CrossTeamPublicTeam[]> {
    return publicCrossTeamTeams(await listTeams(), entry.channelId);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url || '').split('?')[0];
    if (path !== CROSS_TEAM_BROKER_LIST_PATH && path !== CROSS_TEAM_BROKER_SEND_PATH) {
      return fail(res, 'NOT_FOUND');
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return fail(res, 'METHOD_NOT_ALLOWED');
    }

    const auth = req.headers.authorization;
    const match = typeof auth === 'string' ? /^Bearer\s+(\S+)$/i.exec(auth.trim()) : null;
    pruneTokens(now());
    const entry = match ? tokens.get(hashToken(match[1])) : undefined;
    if (!entry) {
      req.resume();
      return fail(res, 'UNAUTHORIZED');
    }

    let text: string | null;
    try {
      text = await readBody(req, CROSS_TEAM_BROKER_MAX_BODY_BYTES);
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
    if (!isPlainObject(payload)) return fail(res, 'BAD_REQUEST');

    const allowed = path === CROSS_TEAM_BROKER_LIST_PATH ? LIST_BODY_KEYS : SEND_BODY_KEYS;
    for (const key of Object.keys(payload)) {
      if (!allowed.has(key)) return fail(res, 'BAD_REQUEST');
    }

    // The request must repeat the cwd it believes it runs in and it must match the token.
    if (typeof payload.cwd !== 'string' || !payload.cwd.trim() || !isAbsolute(payload.cwd)) {
      return fail(res, 'BAD_REQUEST');
    }
    if (resolve(payload.cwd) !== entry.cwd) return fail(res, 'FORBIDDEN');

    if (!(await crossTeamEnabled(entry.partnerId))) return fail(res, 'UNAVAILABLE');

    if (path === CROSS_TEAM_BROKER_LIST_PATH) {
      let teams: CrossTeamPublicTeam[];
      try {
        teams = await publicTeams(entry);
      } catch {
        return fail(res, 'UNAVAILABLE');
      }
      return sendJson(res, 200, { ok: true, data: { teams } });
    }

    const teamId = normalizeCrossTeamTeamId(payload.teamId);
    const message = normalizeCrossTeamMessage(payload.message);
    const toPartnerName = normalizeCrossTeamToPartner(payload.toPartnerName);
    if (!teamId || !message || toPartnerName === 'INVALID') return fail(res, 'INVALID_ARGS');

    let outcome: CrossTeamSendOutcome;
    try {
      outcome = await send({
        runId: entry.runId,
        channelId: entry.channelId,
        partnerId: entry.partnerId,
        targetTeamId: teamId,
        message,
        toPartnerName,
      });
    } catch {
      return fail(res, 'UNAVAILABLE');
    }
    if (!outcome || typeof outcome !== 'object') return fail(res, 'UNAVAILABLE');
    if (outcome.ok === true) {
      const data = outcome.data;
      if (
        !data ||
        typeof data.teamId !== 'string' ||
        typeof data.teamName !== 'string' ||
        typeof data.woke !== 'boolean' ||
        (data.wokePartner !== null && typeof data.wokePartner !== 'string')
      ) {
        return fail(res, 'UNAVAILABLE');
      }
      return sendJson(res, 200, {
        ok: true,
        data: { teamId: data.teamId, teamName: data.teamName, woke: data.woke, wokePartner: data.wokePartner },
      });
    }
    if (outcome.ok === false && isCrossTeamErrorCode(outcome.code)) return fail(res, outcome.code);
    return fail(res, 'UNAVAILABLE');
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
          rejectStart(new Error('cross-team broker failed to listen'));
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

  const issue = (ctx: CrossTeamIssueContext): string => {
    if (!isPlainObject(ctx)) throw new TypeError('context is required');
    const { cwd, runId, channelId, partnerId } = ctx;
    if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) {
      throw new TypeError('cwd must be an absolute path');
    }
    if (typeof runId !== 'string' || !ID_RE.test(runId)) throw new TypeError('runId is invalid');
    if (typeof channelId !== 'string' || !ID_RE.test(channelId)) throw new TypeError('channelId is invalid');
    if (!isToolDeliveryPartner(partnerId)) throw new TypeError('partnerId is invalid');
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
    tokens.set(hashToken(token), { cwd: target, runId, channelId, partnerId, issuedAt: at });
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
