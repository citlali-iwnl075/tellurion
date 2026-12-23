// 改写自旧版 desktop/packages/desktop/src/process/utils/remoteTouchpad.ts
/**
 * The phone as a touchpad for this computer. The phone sends small batches of pointer events over the
 * live view's data channel; they arrive here in order. Moves and wheel turns that pile up while the
 * computer is still busy with the previous step are merged, so the pointer follows the finger instead
 * of lagging behind. Execution goes through a `TouchpadExecutor` interface: tests pass a fake one.
 */

export type PadEvent =
  | { t: 'move'; dx: number; dy: number }
  | { t: 'click'; b: 'left' | 'right'; n: 1 | 2 }
  | { t: 'down' }
  | { t: 'up' }
  | { t: 'wheel'; dy: number; dx: number };

/** Largest batch body the phone page forwards, in characters. */
export const PAD_BODY_MAX = 8000;
const MAX_EVENTS = 64;
const MAX_STEP = 4000;
const MAX_WHEEL = 2400;

const int = (value: unknown, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= max ? Math.round(value) : undefined;

/** A batch from the phone, or undefined when any part of it is not one of the known events. */
export function parsePadEvents(text: string): PadEvent[] | undefined {
  if (text.length > PAD_BODY_MAX) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_EVENTS) return undefined;
  const events: PadEvent[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return undefined;
    const e = item as Record<string, unknown>;
    if (e.t === 'move') {
      const dx = int(e.dx, MAX_STEP);
      const dy = int(e.dy, MAX_STEP);
      if (dx === undefined || dy === undefined) return undefined;
      events.push({ t: 'move', dx, dy });
    } else if (e.t === 'wheel') {
      const dy = int(e.dy ?? 0, MAX_WHEEL);
      const dx = int(e.dx ?? 0, MAX_WHEEL);
      if (dx === undefined || dy === undefined) return undefined;
      events.push({ t: 'wheel', dy, dx });
    } else if (e.t === 'click') {
      if ((e.b !== 'left' && e.b !== 'right') || (e.n !== 1 && e.n !== 2)) return undefined;
      events.push({ t: 'click', b: e.b, n: e.n });
    } else if (e.t === 'down' || e.t === 'up') {
      events.push({ t: e.t });
    } else {
      return undefined;
    }
  }
  return events;
}

/** What the touchpad asks the computer to do. The app supplies the real one; tests supply a fake. */
export interface TouchpadExecutor {
  /** Move the pointer by (dx, dy). */
  nudge(dx: number, dy: number): Promise<unknown> | void;
  /** Turn the wheel by (dy, dx). */
  wheel(dy: number, dx: number): Promise<unknown> | void;
  /** Click where the pointer is, left or right, once or twice. */
  click(button: 'left' | 'right', count: 1 | 2): Promise<unknown> | void;
  /** Press or release the left button. */
  button(button: 'left', down: boolean): Promise<unknown> | void;
}

type Step =
  | { op: 'nudge'; dx: number; dy: number }
  | { op: 'wheel'; dy: number; dx: number }
  | { op: 'click'; button: 'left' | 'right'; count: 1 | 2 }
  | { op: 'button'; button: 'left'; down: boolean };

export type Touchpad = {
  push: (events: PadEvent[]) => void;
  /**
   * Stop taking events. The step already on its way finishes, then a button the computer still holds is
   * let go. Resolves once that is done.
   */
  close: () => Promise<void>;
};

/** Steps waiting at most; past this, moves, wheel turns and clicks are dropped (button changes never are). */
const MAX_QUEUE = 128;
const RELEASE: Step = { op: 'button', button: 'left', down: false };

/**
 * `live` is asked right before each step goes to the computer; once it says no, only letting go of the
 * button still runs (switched off, unpaired or the view ended between the phone's touch and the computer).
 */
export function createTouchpad(executor: TouchpadExecutor, live: () => boolean = () => true): Touchpad {
  const queue: Step[] = [];
  let running: Promise<void> | undefined;
  /** What the phone's events say (keeps out a second down or an up without a down). */
  let held = false;
  /** What the computer may have been told: set as a press starts, cleared once a release went through. */
  let pressed = false;
  let closed = false;
  let closing: Promise<void> | undefined;

  const run = async (step: Step): Promise<void> => {
    if (step.op === 'button' && !step.down) {
      if (!pressed) return;
      await executor.button('left', false);
      pressed = false;
      return;
    }
    if (!live()) return;
    if (step.op === 'nudge') await executor.nudge(step.dx, step.dy);
    else if (step.op === 'wheel') await executor.wheel(step.dy, step.dx);
    else if (step.op === 'click') await executor.click(step.button, step.count);
    else {
      pressed = true;
      await executor.button('left', true);
    }
  };

  const pump = (): Promise<void> => {
    if (running) return running;
    if (queue.length === 0) return Promise.resolve();
    const job = (async () => {
      while (queue.length > 0) {
        const step = queue.shift() as Step;
        try {
          await run(step);
        } catch {
          // One refused step (e.g. an elevated window in front) must not stop the touchpad.
        }
      }
    })().finally(() => {
      if (running === job) running = undefined;
    });
    running = job;
    return job;
  };

  const add = (step: Step) => {
    const last = queue[queue.length - 1];
    if (last && last.op === 'nudge' && step.op === 'nudge') {
      if (Math.abs(last.dx + step.dx) <= MAX_STEP && Math.abs(last.dy + step.dy) <= MAX_STEP) {
        last.dx += step.dx;
        last.dy += step.dy;
        return;
      }
    } else if (last && last.op === 'wheel' && step.op === 'wheel') {
      if (Math.abs(last.dx + step.dx) <= MAX_WHEEL && Math.abs(last.dy + step.dy) <= MAX_WHEEL) {
        last.dx += step.dx;
        last.dy += step.dy;
        return;
      }
    }
    if (queue.length >= MAX_QUEUE && step.op !== 'button') return;
    queue.push(step);
  };

  return {
    push(events) {
      if (closed) return;
      for (const e of events) {
        if (e.t === 'move') {
          if (e.dx !== 0 || e.dy !== 0) add({ op: 'nudge', dx: e.dx, dy: e.dy });
        } else if (e.t === 'wheel') {
          if (e.dx !== 0 || e.dy !== 0) add({ op: 'wheel', dy: e.dy, dx: e.dx });
        } else if (e.t === 'click') {
          add({ op: 'click', button: e.b, count: e.n });
        } else if (e.t === 'down') {
          if (held) continue;
          held = true;
          add({ op: 'button', button: 'left', down: true });
        } else if (!held) {
          continue;
        } else {
          held = false;
          add(RELEASE);
        }
      }
      void pump();
    },
    close() {
      closed = true;
      queue.length = 0;
      closing ??= (async () => {
        await running;
        if (!pressed) return;
        queue.push(RELEASE);
        await pump();
        // The computer refused the first release (e.g. the helper restarted): one more try.
        if (pressed) {
          queue.push(RELEASE);
          await pump();
        }
      })();
      return closing;
    },
  };
}
