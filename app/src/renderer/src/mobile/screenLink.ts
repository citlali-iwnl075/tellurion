import { call, startTransfer, type Binding, type PhoneBridge } from './link';
import { validTransferId } from '../../../shared/phone/files';
import { createPadSender, type PadOut } from '../../../shared/control/touchpadGestures';
import { SCREEN_ASK_MS, SCREEN_MAX_WIDTH, SCREEN_MIN_WIDTH, validScreen, type ScreenPicture, type ScreenState } from '../../../shared/phone/screen';

export type WatchState = {
  phase: 'idle' | 'starting' | ScreenState['phase'];
  end?: ScreenState['end'] | 'lost';
  control: ScreenState['control'];
  note?: ScreenState['note'];
  /** S408: this computer can be controlled from here. */
  pointer?: boolean;
  /** When the card on the computer runs out. */
  deadline?: number;
  picture?: ScreenPicture;
};
export interface ScreenLink {
  state(): WatchState;
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  /** Picture width in device pixels, for the next request. */
  want(width: number): void;
  /** Ask for the pointer (a second card on the computer), or hand it back. */
  control(): void;
  back(): void;
  pad(event: PadOut): void;
}

const WAIT = 700;
const RETRY = 500;
const TRIES = 3;
/** Touch events gathered into one request while none is on its way. */
const GATHER = 16;

/** S407: pulls pictures one after another. Every start asks at the computer again. */
export function screenLink(bridge: PhoneBridge, target: Binding, active: () => boolean,
  pause = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); })): ScreenLink {
  let state: WatchState = { phase: 'idle', control: 'none' };
  let width = 1080;
  let run = 0;
  let open: string | undefined;
  const listeners = new Set<() => void>();
  let queue: string[] = [];
  let seq = 0;
  let sending = false;
  let waiting: (() => void) | undefined;
  const set = (next: WatchState) => { state = next; listeners.forEach((l) => l()); };

  function leave() {
    const token = open;
    open = undefined;
    // Best effort: the computer also ends it by itself a few seconds after the last request.
    if (token) void call(bridge, target, () => true, { op: 'screen', token, act: 'close' }).catch(() => {});
  }

  function release() { queue = []; seq = 0; waiting = undefined; }

  /** One batch at a time, in order. The same number is retried, so a lost reply cannot repeat a click. */
  async function drain(mine: number) {
    if (sending) return;
    sending = true;
    const on = () => mine === run && active() && state.control === 'on' && !!open;
    try {
      while (on()) {
        if (!queue.length) { const flush = waiting; waiting = undefined; flush?.(); }
        const batch = queue.shift();
        if (!batch) break;
        seq++;
        for (let failed = 0; ;) {
          try {
            const reply = await call(bridge, target, on, { op: 'pad', token: open, seq, events: JSON.parse(batch) }) as { accepted?: unknown };
            if (reply?.accepted !== true) return;
            break;
          } catch (e) {
            if (!on()) return;
            // The computer may still hold the button: give up control rather than guess.
            if (++failed >= TRIES) { act('back'); return; }
            await pause(60);
          }
        }
      }
    } finally {
      sending = false;
      if (mine !== run || state.control !== 'on') release();
      else if (queue.length) void drain(mine);
    }
  }
  const pad = createPadSender((batch) => { queue.push(batch); void drain(run); },
    (flush) => { if (sending) waiting = flush; else setTimeout(flush, GATHER); });

  function act(what: 'control' | 'back') {
    const mine = run;
    if (!open || state.phase !== 'viewing') return;
    const on = () => mine === run && active();
    void call(bridge, target, on, { op: 'screen', token: open, act: what }).then((reply) => {
      if (on() && validScreen(reply) && state.phase === 'viewing' && reply.state.phase === 'viewing') apply(reply.state);
    }).catch(() => { /* the next picture request reports the state */ });
  }

  function apply(next: ScreenState, picture?: ScreenPicture) {
    if (next.control !== 'on') release();
    set({ phase: next.phase, control: next.control, note: next.note, pointer: next.pointer, picture: next.phase === 'viewing' ? picture ?? state.picture : undefined,
      ...(next.left !== undefined ? { deadline: Date.now() + Math.min(next.left, SCREEN_ASK_MS) } : {}) });
  }

  async function follow(mine: number) {
    const on = () => mine === run && active();
    try {
      const handle = await startTransfer(bridge, target, { direction: 'screen' }, on);
      if (!validTransferId(handle?.token)) throw Error('INVALID');
      if (!on()) { open = handle.token; leave(); return; }
      open = handle.token;
      let failed = 0;
      while (on()) {
        let reply: unknown;
        try {
          reply = await call(bridge, target, on, { op: 'screen', token: open, act: 'next', after: state.picture?.seq ?? 0, width });
          if (!validScreen(reply)) throw Error('INVALID');
          failed = 0;
        } catch (e) {
          if (!on() || ++failed >= TRIES) throw e;
          await pause(RETRY);
          continue;
        }
        const { state: next, picture } = reply;
        if (next.phase === 'ended') { open = undefined; set({ phase: 'ended', control: 'none', end: next.end ?? 'stopped' }); return; }
        apply(next, picture);
        if (next.phase === 'asking') await pause(WAIT);
      }
    } catch { /* reported below */ }
    if (mine !== run) return;
    leave();
    set({ phase: 'ended', control: 'none', end: 'lost' });
  }

  return {
    control: () => act('control'),
    back: () => act('back'),
    pad: (event) => { if (state.control === 'on') pad(event); },
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    want(next) { width = Math.max(SCREEN_MIN_WIDTH, Math.min(SCREEN_MAX_WIDTH, Math.round(next))); },
    start() {
      if (state.phase !== 'idle' && state.phase !== 'ended') return;
      release();
      set({ phase: 'starting', control: 'none' });
      void follow(++run);
    },
    stop() {
      run++;
      release();
      leave();
      if (state.phase !== 'idle') set({ phase: 'idle', control: 'none' });
    },
  };
}
