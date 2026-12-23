import { createHash, randomBytes } from 'node:crypto';
import type { LocalClient } from '../../../../protocol/local.mjs';
import { validTransferId } from '../../shared/phone/files';
import {
  SCREEN_ASK_MS, SCREEN_BYTES, SCREEN_MAX_WIDTH, SCREEN_MIN_WIDTH,
  type PadReply, type ScreenReply, type ScreenRequest, type ScreenState,
} from '../../shared/phone/screen';
import { parsePadEvents, type PadEvent } from '../../shared/control/remoteTouchpad';

type Service = Pick<LocalClient, 'request'>;
/** One picture of the approved session, or null while there is none. Must refuse any other session id. */
export type Screening = {
  capture(sessionId: string, width: number): Promise<{ data: Uint8Array; width: number; height: number } | null>;
  /** S408: absent where this computer has no pointer executor. */
  pointer?: {
    begin(sessionId: string): Promise<boolean>;
    push(sessionId: string, events: PadEvent[]): boolean;
    stop(sessionId: string): Promise<unknown>;
  };
};

/** A phone that stops asking for this long has left; its permission ends with it. */
export const SCREEN_IDLE_MS = 8000;
/** How long one request waits for the picture to change. */
const HOLD_MS = 900;
const STEP_MS = 120;
const no = (): never => { throw Error('SCREEN_UNAVAILABLE'); };

export function parseScreen(input: unknown): ScreenRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).join(',') !== 'direction' ||
      (input as ScreenRequest).direction !== 'screen') return no();
  return { direction: 'screen' };
}

type Gate = { device: string; generation: number; peer: string; check: () => Promise<boolean> };
type View = Gate & {
  token: string; connection: string; seen: number; busy: boolean; asked: number; askedControl: number;
  watched: boolean; held: boolean; returned: boolean; refused: boolean; session?: string; padding: boolean; seq: number; digest?: string;
};

/**
 * S407: permission lives in the service (protocol/remote-session.md). Each start is a new connection
 * that must be allowed on the computer again; this file only carries it over the phone's link.
 */
export function screens(c: Service, screening?: Screening, pause = (ms: number) => new Promise<void>(r => { setTimeout(r, ms); })) {
  const views = new Map<string, View>();
  let closed = false;
  const valid = (v: View) => !closed && views.get(v.token) === v;
  const path = (v: View) => `/v1/internal/remote/connections/${v.connection}` as const;

  function dispose(v: View) {
    if (!views.delete(v.token)) return Promise.resolve();
    v.digest = undefined;
    if (v.session) void screening?.pointer?.stop(v.session);
    // The service drops the card, the session and any control of this connection only.
    return c.request(`${path(v)}/close`, 'POST', {}).then(() => {}, () => {});
  }
  const clear = (device?: string) =>
    Promise.all([...views.values()].filter(v => !device || v.device === device).map(dispose)).then(() => {});
  const timer = setInterval(() => {
    for (const v of [...views.values()]) if (Date.now() - v.seen > SCREEN_IDLE_MS) void dispose(v);
  }, 1000);
  timer.unref();

  async function begin(gate: Gate) {
    if (closed || !screening || !await gate.check() || closed) return no();
    await clear(gate.device);
    if (closed || views.size >= 4) return no();
    const connection = await c.request('/v1/internal/remote/connections', 'POST', { deviceId: gate.device, generation: gate.generation });
    const now = Date.now();
    const v: View = { ...gate, connection, token: randomBytes(32).toString('hex'), seen: now, busy: false, asked: now, askedControl: 0,
      watched: false, held: false, returned: false, refused: false, padding: false, seq: 0 };
    views.set(v.token, v);
    try {
      if (closed) return no();
      for (let tries = 0; ; tries++) {
        try { await c.request(`${path(v)}/ask`, 'POST', { control: false }); break; }
        catch (e) {
          // The previous session is still being torn down on this computer. Wait for that, never skip it.
          if ((e as { status?: number })?.status !== 409 || tries >= 8 || !valid(v)) throw e;
          await pause(300);
        }
      }
      v.asked = v.seen = Date.now();
      if (!valid(v)) return no();
    } catch { await dispose(v); return no(); }
    return { token: v.token };
  }

  async function read(v: View): Promise<{ state: ScreenState; session: string | null }> {
    const s = await c.request(`${path(v)}/state`);
    if (s.sessionId) { v.watched = true; v.session = s.sessionId; }
    if (s.control) v.held = true;
    const late = (at: number) => Date.now() - at >= SCREEN_ASK_MS - 500;
    const left = (at: number) => Math.max(0, SCREEN_ASK_MS - (Date.now() - at));
    if (!s.sessionId) {
      if (s.asking === 'view') return { session: null, state: { phase: 'asking', control: 'none', left: left(v.asked) } };
      return { session: null, state: { phase: 'ended', control: 'none', end: v.watched ? 'stopped' : late(v.asked) ? 'expired' : 'denied' } };
    }
    // Control only counts once this computer can also notice someone taking it back.
    const on = s.control && valid(v) && await screening!.pointer?.begin(s.sessionId) === true;
    const state: ScreenState = { phase: 'viewing', ...(screening!.pointer ? { pointer: true as const } : {}), control: on ? 'on' : s.asking === 'control' ? 'asking' : s.usedControl ? 'spent' : 'none' };
    if (state.control === 'asking') state.left = left(v.askedControl);
    if (state.control === 'spent' && !v.returned) state.note = v.held ? 'takenBack' : late(v.askedControl) ? 'expired' : 'denied';
    if (state.control === 'none' && v.refused) state.note = 'busy';
    return { session: s.sessionId, state };
  }

  async function picture(v: View, session: string, width: number, live: () => boolean): Promise<ScreenReply['picture']> {
    const end = Date.now() + HOLD_MS;
    for (;;) {
      const shot = await screening!.capture(session, width);
      if (!valid(v) || !live()) return no();
      if (shot && shot.data.length > 0 && shot.data.length <= SCREEN_BYTES) {
        const digest = createHash('sha256').update(shot.data).digest('hex');
        if (digest !== v.digest) {
          v.digest = digest;
          return { seq: ++v.seq, image: Buffer.from(shot.data).toString('base64'), width: shot.width, height: shot.height };
        }
      }
      if (Date.now() + STEP_MS >= end) return undefined;
      await pause(STEP_MS);
    }
  }

  /** Nothing moves before the service approved exactly this batch for this session. */
  async function pad(input: Record<string, unknown>, peer: string, live: () => boolean): Promise<PadReply> {
    const { token, seq, events: raw } = input;
    if (Object.keys(input).sort().join(',') !== 'events,seq,token' || !Number.isSafeInteger(seq) || (seq as number) < 1) return no();
    const v = validTransferId(token) ? views.get(token) : undefined;
    if (!v || !valid(v) || v.peer !== peer || !live() || v.padding) return no();
    const session = v.session;
    if (!session || !v.held || !screening?.pointer) return { accepted: false };
    v.padding = true;
    v.seen = Date.now();
    try {
      if (!await v.check()) { await dispose(v); return no(); }
      const events = parsePadEvents(JSON.stringify(raw) ?? '');
      if (!valid(v) || !live()) return no();
      const verdict = await c.request(`${path(v)}/input`, 'POST', {
        sessionId: session, seq: seq as number, count: events?.length ?? 0, valid: !!events })
        .catch((e: { status?: number }) => { if (e?.status === 409 || e?.status === 404) return 'revoked' as const; throw e; });
      if (verdict === 'revoked') { void screening.pointer.stop(session); return { accepted: false }; }
      if (!valid(v)) return no();
      // From here on the batch is spent. Run it even if the reply cannot be delivered any more,
      // or a lost "finger up" would leave the button down.
      return { accepted: verdict === 'duplicate' || (!!events && screening.pointer.push(session, events)) };
    } finally { v.padding = false; v.seen = Date.now(); }
  }

  async function act(v: View, what: 'control' | 'back') {
    if (what === 'back') {
      v.returned = true;
      if (v.session) void screening?.pointer?.stop(v.session);
      await c.request(`${path(v)}/give-back`, 'POST', {}).catch(() => {});
      return;
    }
    if (!screening?.pointer) return no();
    v.askedControl = Date.now();
    v.refused = false;
    // Refused while an AI partner is using the pointer: that does not use up the one request.
    try { await c.request(`${path(v)}/ask`, 'POST', { control: true }); } catch { v.refused = true; }
  }

  async function step(input: Record<string, unknown>, peer: string, live: () => boolean): Promise<ScreenReply> {
    const { token, act: what, after, width } = input;
    const next = what === 'next';
    if (Object.keys(input).sort().join(',') !== (next ? 'act,after,token,width' : 'act,token') ||
        !['next', 'close', 'control', 'back'].includes(what as string)) return no();
    if (next && (!Number.isSafeInteger(after) || (after as number) < 0 || !Number.isSafeInteger(width) ||
        (width as number) < SCREEN_MIN_WIDTH || (width as number) > SCREEN_MAX_WIDTH)) return no();
    const v = validTransferId(token) ? views.get(token) : undefined;
    if (!v || !valid(v) || v.peer !== peer || !live()) return no();
    if (what === 'close') { await dispose(v); return { state: { phase: 'ended', control: 'none' } }; }
    // Not behind `busy`: a running picture request must not delay asking or handing back.
    if (what === 'control' || what === 'back') {
      if (!await v.check()) { await dispose(v); return no(); }
      if (!valid(v) || !live()) return no();
      await act(v, what);
      const { state } = await read(v);
      return valid(v) && live() ? { state } : no();
    }
    if (v.busy) return no();
    v.busy = true;
    v.seen = Date.now();
    try {
      if (!await v.check()) { await dispose(v); return no(); }
      if (!valid(v) || !live()) return no();
      const { state, session } = await read(v);
      if (!valid(v) || !live()) return no();
      if (state.phase === 'ended') { await dispose(v); return { state }; }
      if (!session) return { state };
      // A lost reply left the phone without the last picture: send the current one again.
      if (after !== v.seq) v.digest = undefined;
      const shown = await picture(v, session, width as number, live);
      return { state, ...(shown ? { picture: shown } : {}) };
    } finally { v.busy = false; v.seen = Date.now(); }
  }

  return { begin, step, pad, clear, ready: () => !closed && !!screening,
    async close() { closed = true; clearInterval(timer); await clear(); } };
}
