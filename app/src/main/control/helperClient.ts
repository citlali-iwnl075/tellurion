// 改写自旧版 process/resources/builtinMcp/desktopControl/helperClient.ts
/**
 * Read-only client for the fixed Windows helper process.
 *
 * The process factory (`spawn`) and the authorization check (`stillWanted`) are injected by the
 * main process. Only two read-only requests exist: `windows` (enumerate allowed windows) and
 * `look` (UIA control summary of one allowed window). No write, input, clipboard, screenshot or
 * shell operation can be reached from here. Native window identities (`{hwnd, pid, stamp}`) stay
 * between the main process and the helper; a later layer maps them to short-lived IDs.
 *
 * The fixed script is handed over in memory as the first base64 line on stdin to a fixed
 * bootstrap command; request lines follow on the same pipe. Nothing is written to disk.
 */

import {
  HELPER_BOOTSTRAP,
  helperScriptLine,
  isSensitiveWindow,
  MAX_LINE_BYTES,
  MAX_REQUEST_MS,
  sanitizeLook,
  sanitizeWindows,
  WINDOWS_POWERSHELL,
  type HelperControl,
  type HelperWindow,
} from './windowsHelper';
import { readIdentity, sameIdentity, type HelperIdentity } from './windowIdentity';

export interface HelperWritable {
  write(chunk: string, callback?: (error?: Error | null) => void): unknown;
  on?(event: 'error' | 'close', listener: (...args: unknown[]) => void): unknown;
}

export interface HelperReadable {
  setEncoding(encoding: 'utf8'): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  on(event: 'end' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface HelperChild {
  stdin: HelperWritable;
  stdout: HelperReadable;
  stderr?: HelperReadable;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
  kill(): unknown;
}

export interface HelperSpawnOptions {
  windowsHide: true;
  shell: false;
  stdio: ['pipe', 'pipe', 'pipe'];
}

export type HelperSpawn = (
  program: string,
  args: readonly string[],
  options: HelperSpawnOptions
) => HelperChild;

export type HelperRequest =
  | { requestId: string; deadline: number; allowed: readonly HelperIdentity[]; op: 'windows' }
  | {
      requestId: string;
      deadline: number;
      allowed: readonly HelperIdentity[];
      op: 'look';
      target: HelperIdentity;
    };

export type HelperErrorCode =
  | 'INVALID'
  | 'DENIED'
  | 'BUSY'
  | 'CANCELLED'
  | 'STALE'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'UNKNOWN_RESULT';

export type HelperResponse =
  | { ok: true; op: 'windows'; windows: HelperWindow[] }
  | { ok: true; op: 'look'; window: HelperWindow; controls: HelperControl[] }
  | { ok: false; code: HelperErrorCode };

export interface HelperClientOptions {
  spawn: HelperSpawn;
  stillWanted: () => boolean;
}

export interface HelperClient {
  request(request: HelperRequest): Promise<HelperResponse>;
  stop(): void;
}

const HELPER_ARGS = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', HELPER_BOOTSTRAP] as const;
const SCRIPT_LINE = helperScriptLine();
const MAX_REQUEST_ID = 128;
const MAX_ALLOWED = 1024;

type ValidRequest =
  | {
      op: 'windows';
      requestId: string;
      deadline: number;
      allowed: HelperIdentity[];
      scope: Map<string, HelperIdentity>;
    }
  | {
      op: 'look';
      requestId: string;
      deadline: number;
      allowed: HelperIdentity[];
      scope: Map<string, HelperIdentity>;
      target: HelperIdentity;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(input: unknown): ValidRequest | undefined {
  if (!isRecord(input)) return undefined;
  const op = input.op;
  if (op !== 'windows' && op !== 'look') return undefined;
  const expected =
    op === 'look'
      ? ['allowed', 'deadline', 'op', 'requestId', 'target']
      : ['allowed', 'deadline', 'op', 'requestId'];
  const keys = Object.keys(input);
  if (keys.length !== expected.length || !keys.every((key) => expected.includes(key))) return undefined;
  const { requestId, deadline, allowed: allowedRaw } = input;
  if (
    typeof requestId !== 'string' ||
    requestId.length === 0 ||
    requestId.length > MAX_REQUEST_ID ||
    /[\u0000-\u001f\u007f]/.test(requestId)
  )
    return undefined;
  if (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= 0) return undefined;
  if (!Array.isArray(allowedRaw) || allowedRaw.length > MAX_ALLOWED) return undefined;
  const allowed: HelperIdentity[] = [];
  const scope = new Map<string, HelperIdentity>();
  for (const item of allowedRaw) {
    const identity = readIdentity(item);
    if (!identity) return undefined;
    const existing = scope.get(identity.hwnd);
    if (existing !== undefined) {
      if (!sameIdentity(existing, identity)) return undefined;
      continue;
    }
    scope.set(identity.hwnd, identity);
    allowed.push(identity);
  }
  if (op === 'look') {
    const target = readIdentity(input.target);
    if (!target) return undefined;
    return { op, requestId, deadline, allowed, scope, target };
  }
  return { op, requestId, deadline, allowed, scope };
}

interface ChildState {
  child: HelperChild;
  ready: boolean;
  buffer: string;
  dead: boolean;
}

interface PendingToken {
  op: 'windows' | 'look';
  requestId: string;
  deadline: number;
  effectiveDeadline: number;
  allowed: HelperIdentity[];
  scope: Map<string, HelperIdentity>;
  target?: HelperIdentity;
  phase: 'starting' | 'waiting';
  timer?: NodeJS.Timeout;
  resolve: (response: HelperResponse) => void;
  child: ChildState | null;
}

export function createHelperClient(options: HelperClientOptions): HelperClient {
  const { spawn } = options;
  let pending: PendingToken | null = null;
  let current: ChildState | null = null;

  const authorized = (): boolean => {
    try {
      return options.stillWanted() === true;
    } catch {
      return false;
    }
  };

  const settle = (token: PendingToken, outcome: HelperResponse): void => {
    if (pending !== token) return;
    pending = null;
    if (token.timer) clearTimeout(token.timer);
    token.resolve(outcome);
  };

  const discard = (state: ChildState): void => {
    if (state.dead) return;
    state.dead = true;
    if (current === state) current = null;
    try {
      state.child.kill();
    } catch {
      // The process is already unusable either way.
    }
  };

  /** A broken, timed-out or misbehaving helper is closed and its waiting request ends once. */
  const crash = (state: ChildState, code: HelperErrorCode): void => {
    const token = pending && pending.child === state ? pending : null;
    discard(state);
    if (token) settle(token, { ok: false, code });
  };

  /** STALE when the authorization deadline passed, TIMEOUT when the 3 s cap passed first. */
  const expiryCode = (token: PendingToken): HelperErrorCode | undefined => {
    const now = Date.now();
    if (now >= token.deadline) return 'STALE';
    if (now >= token.effectiveDeadline) return 'TIMEOUT';
    return undefined;
  };

  const handleLine = (state: ChildState, line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      crash(state, 'UNAVAILABLE');
      return;
    }
    if (!isRecord(parsed)) {
      crash(state, 'UNAVAILABLE');
      return;
    }
    if (parsed.ready === true) {
      const token = pending;
      if (state.ready || !token || token.child !== state || token.phase !== 'starting') {
        crash(state, 'UNAVAILABLE');
        return;
      }
      state.ready = true;
      dispatch(state, token);
      return;
    }
    const token = pending;
    if (!token || token.child !== state || token.phase !== 'waiting') {
      crash(state, 'UNAVAILABLE');
      return;
    }
    if (parsed.id !== token.requestId) {
      crash(state, 'UNAVAILABLE');
      return;
    }
    const expired = expiryCode(token);
    if (expired) {
      crash(state, expired);
      return;
    }
    if (typeof parsed.ok !== 'boolean') {
      crash(state, 'UNAVAILABLE');
      return;
    }
    if (!parsed.ok) {
      const code: HelperErrorCode =
        parsed.error === 'expired' ? 'STALE' : parsed.error === 'denied' ? 'DENIED' : 'UNAVAILABLE';
      settle(token, { ok: false, code });
      return;
    }
    if (token.op === 'windows') {
      const windows = sanitizeWindows(parsed.windows, token.scope);
      if (!windows) {
        crash(state, 'UNAVAILABLE');
        return;
      }
      if (!authorized()) {
        discard(state);
        settle(token, { ok: false, code: 'CANCELLED' });
        return;
      }
      settle(token, { ok: true, op: 'windows', windows });
      return;
    }
    const target = token.target;
    const look =
      target === undefined ? undefined : sanitizeLook(parsed.window, parsed.controls, target, token.scope);
    if (!look) {
      crash(state, 'UNAVAILABLE');
      return;
    }
    if (isSensitiveWindow(look.window)) {
      settle(token, { ok: false, code: 'DENIED' });
      return;
    }
    if (!authorized()) {
      discard(state);
      settle(token, { ok: false, code: 'CANCELLED' });
      return;
    }
    settle(token, { ok: true, op: 'look', window: look.window, controls: look.controls });
  };

  const onData = (state: ChildState, chunk: string): void => {
    state.buffer += chunk;
    while (!state.dead) {
      const at = state.buffer.indexOf('\n');
      if (at < 0) break;
      const raw = state.buffer.slice(0, at);
      state.buffer = state.buffer.slice(at + 1);
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
        crash(state, 'UNAVAILABLE');
        return;
      }
      if (line.trim().length === 0) continue;
      handleLine(state, line);
    }
    if (!state.dead && Buffer.byteLength(state.buffer, 'utf8') > MAX_LINE_BYTES) {
      crash(state, 'UNAVAILABLE');
    }
  };

  const dispatch = (state: ChildState, token: PendingToken): void => {
    if (!authorized()) {
      crash(state, 'DENIED');
      return;
    }
    const expired = expiryCode(token);
    if (expired) {
      crash(state, expired);
      return;
    }
    const wire: Record<string, unknown> = {
      id: token.requestId,
      op: token.op,
      deadline: token.effectiveDeadline,
      allowed: token.allowed,
    };
    if (token.op === 'look' && token.target) {
      wire.target = token.target;
    }
    const line = `${JSON.stringify(wire)}\n`;
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      crash(state, 'INVALID');
      return;
    }
    token.phase = 'waiting';
    try {
      state.child.stdin.write(line, (error?: Error | null) => {
        if (error && !state.dead) crash(state, 'UNAVAILABLE');
      });
    } catch {
      crash(state, 'UNAVAILABLE');
    }
  };

  const begin = (state: ChildState, token: PendingToken): void => {
    if (!authorized()) {
      crash(state, 'DENIED');
      return;
    }
    const expired = expiryCode(token);
    if (expired) {
      crash(state, expired);
      return;
    }
    if (SCRIPT_LINE === undefined) {
      crash(state, 'UNAVAILABLE');
      return;
    }
    try {
      state.child.stdin.write(SCRIPT_LINE, (error?: Error | null) => {
        if (error && !state.dead) crash(state, 'UNAVAILABLE');
      });
    } catch {
      crash(state, 'UNAVAILABLE');
    }
  };

  const spawnChild = (): ChildState => {
    const child = spawn(WINDOWS_POWERSHELL, [...HELPER_ARGS], {
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const state: ChildState = { child, ready: false, buffer: '', dead: false };
    const live = (): boolean => !state.dead && current === state;
    const broken = (): void => {
      if (live()) crash(state, 'UNAVAILABLE');
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (live()) onData(state, chunk);
    });
    child.stdout.on('error', broken);
    child.stdout.on('end', broken);
    child.stdout.on('close', broken);
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', () => {
        // Consumed and discarded; helper diagnostics are never printed or returned.
      });
      child.stderr.on('error', broken);
    }
    child.on('error', broken);
    child.on('exit', broken);
    if (typeof child.stdin.on === 'function') {
      child.stdin.on('error', broken);
      child.stdin.on('close', broken);
    }
    current = state;
    return state;
  };

  const request = (input: HelperRequest): Promise<HelperResponse> => {
    const checked = validateRequest(input as unknown);
    if (!checked) return Promise.resolve({ ok: false, code: 'INVALID' });
    if (pending) return Promise.resolve({ ok: false, code: 'BUSY' });
    if (!authorized()) return Promise.resolve({ ok: false, code: 'DENIED' });
    if (checked.scope.size === 0) return Promise.resolve({ ok: false, code: 'DENIED' });
    if (checked.op === 'look' && !sameIdentity(checked.scope.get(checked.target.hwnd), checked.target)) {
      return Promise.resolve({ ok: false, code: 'DENIED' });
    }
    const startedAt = Date.now();
    if (startedAt >= checked.deadline) return Promise.resolve({ ok: false, code: 'STALE' });
    if (SCRIPT_LINE === undefined) return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    const effectiveDeadline = Math.min(checked.deadline, startedAt + MAX_REQUEST_MS);

    return new Promise<HelperResponse>((resolve) => {
      const token: PendingToken = {
        op: checked.op,
        requestId: checked.requestId,
        deadline: checked.deadline,
        effectiveDeadline,
        allowed: checked.allowed,
        scope: checked.scope,
        ...(checked.op === 'look' ? { target: checked.target } : {}),
        phase: 'starting',
        resolve,
        child: null,
      };
      pending = token;
      const remaining = Math.max(0, effectiveDeadline - startedAt);
      token.timer = setTimeout(() => {
        if (pending !== token) return;
        const code = expiryCode(token) ?? 'TIMEOUT';
        if (token.child) discard(token.child);
        settle(token, { ok: false, code });
      }, remaining);

      if (current && current.ready && !current.dead) {
        token.child = current;
        dispatch(current, token);
        return;
      }
      if (current) discard(current);
      let state: ChildState;
      try {
        state = spawnChild();
      } catch {
        settle(token, { ok: false, code: 'UNAVAILABLE' });
        return;
      }
      token.child = state;
      token.phase = 'starting';
      begin(state, token);
    });
  };

  const stop = (): void => {
    const token = pending;
    if (token) settle(token, { ok: false, code: 'CANCELLED' });
    if (token?.child) discard(token.child);
    if (current) discard(current);
  };

  return { request, stop };
}
