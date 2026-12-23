// 第 6 批 · 远程画面, phone side (protocol/remote-session.md). The phone asks to see the computer's
// screen, then, separately, to control it; the computer's owner answers both on the computer. Every
// connection starts with nothing: a reconnect asks to see again, and once control was refused, timed
// out or taken back, this connection cannot ask for it again.
//
// The transport (WebRTC over Tailscale) does not exist yet, so the page talks to a `RemoteLink`.
// `createDemoLink` pretends to be the computer for the preview and tests; the real link comes with S16.

export type ViewPhase = 'idle' | 'askView' | 'viewing' | 'ended';
/** `spent`: this connection already used its one control request (refused, timed out or taken back). */
export type ControlPhase = 'none' | 'asking' | 'on' | 'spent';
export type EndReason = 'denied' | 'expired' | 'stopped' | 'lost';
export type ControlNote = 'denied' | 'expired' | 'takenBack';

export type ViewState = {
  phase: ViewPhase;
  control: ControlPhase;
  /** When the pending request runs out (ms since epoch), or null. */
  deadline: number | null;
  startedAt: number | null;
  endReason: EndReason | null;
  controlNote: ControlNote | null;
  /** The computer's pointer, as a fraction of its screen (0..1). */
  cursor: { x: number; y: number };
};

export interface RemoteLink {
  state(): ViewState;
  subscribe(listener: () => void): () => void;
  connect(): void;
  askControl(): void;
  /** The phone hands control back and keeps watching. */
  giveBack(): void;
  disconnect(): void;
  /** One batch from createPadSender (JSON of PadOut[]). */
  sendPad(batch: string): void;
}

export const ASK_MS = 30_000;

export const IDLE: ViewState = {
  phase: 'idle',
  control: 'none',
  deadline: null,
  startedAt: null,
  endReason: null,
  controlNote: null,
  cursor: { x: 0.5, y: 0.5 },
};

export type DemoAnswer = 'allow' | 'deny' | 'silent';

export type DemoOptions = {
  view?: DemoAnswer;
  control?: DemoAnswer;
  /** How long the pretend owner takes to answer. */
  answerMs?: number;
  /** Pixels of the pretend screen, for turning pointer steps into a fraction. */
  screen?: { w: number; h: number };
};

/** A pretend computer for the preview and tests. Timers are real timers, so tests can fake them. */
export function createDemoLink(options: DemoOptions = {}): RemoteLink & {
  /** What the computer's owner can do from the computer's side. */
  owner: { takeBack(): void; stop(): void };
  /** Pad batches received while controlling, in order. */
  received: unknown[][];
} {
  const { view = 'allow', control = 'allow', answerMs = 1200, screen = { w: 2560, h: 1600 } } = options;
  let state: ViewState = IDLE;
  const listeners = new Set<() => void>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const received: unknown[][] = [];

  const set = (next: Partial<ViewState>) => {
    state = { ...state, ...next };
    listeners.forEach((l) => l());
  };
  const later = (ms: number, run: () => void) => {
    const id = setTimeout(() => {
      timers.delete(id);
      run();
    }, ms);
    timers.add(id);
  };
  const clearTimers = () => {
    timers.forEach(clearTimeout);
    timers.clear();
  };
  // Each request is answered (or runs out) at most once; a stale timer from an earlier request is ignored.
  let ticket = 0;
  const answer = (kind: DemoAnswer, onAllow: () => void, onDeny: () => void, onExpire: () => void) => {
    const mine = ++ticket;
    const once = (run: () => void) => () => {
      if (mine !== ticket) return;
      ticket++;
      run();
    };
    if (kind === 'allow') later(answerMs, once(onAllow));
    if (kind === 'deny') later(answerMs, once(onDeny));
    later(ASK_MS, once(onExpire));
  };
  const end = (reason: EndReason) => {
    ticket++;
    clearTimers();
    set({ phase: 'ended', control: 'none', deadline: null, endReason: reason, controlNote: null });
  };

  return {
    received,
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect() {
      if (state.phase === 'askView' || state.phase === 'viewing') return;
      clearTimers();
      set({ ...IDLE, phase: 'askView', deadline: Date.now() + ASK_MS });
      answer(
        view,
        () => set({ phase: 'viewing', deadline: null, startedAt: Date.now() }),
        () => end('denied'),
        () => end('expired'),
      );
    },
    askControl() {
      if (state.phase !== 'viewing' || state.control !== 'none') return;
      set({ control: 'asking', deadline: Date.now() + ASK_MS });
      const spent = (note: ControlNote) => () => set({ control: 'spent', deadline: null, controlNote: note });
      answer(control, () => set({ control: 'on', deadline: null }), spent('denied'), spent('expired'));
    },
    giveBack() {
      if (state.control !== 'on') return;
      // Handing it back yourself also uses up this connection's control (the computer will not ask again).
      set({ control: 'spent', controlNote: null });
    },
    disconnect() {
      if (state.phase === 'idle' || state.phase === 'ended') return;
      ticket++;
      clearTimers();
      set({ ...IDLE });
    },
    sendPad(batch) {
      if (state.control !== 'on') return;
      const events = JSON.parse(batch) as { t: string; dx?: number; dy?: number }[];
      received.push(events);
      let { x, y } = state.cursor;
      for (const e of events) {
        if (e.t !== 'move') continue;
        x = Math.min(1, Math.max(0, x + (e.dx ?? 0) / screen.w));
        y = Math.min(1, Math.max(0, y + (e.dy ?? 0) / screen.h));
      }
      set({ cursor: { x, y } });
    },
    owner: {
      takeBack() {
        if (state.control === 'on' || state.control === 'asking') {
          ticket++;
          set({ control: 'spent', deadline: null, controlNote: 'takenBack' });
        }
      },
      stop() {
        if (state.phase === 'askView' || state.phase === 'viewing') end('stopped');
      },
    },
  };
}
