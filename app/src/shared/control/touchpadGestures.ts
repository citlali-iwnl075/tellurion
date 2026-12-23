// 改写自旧版 desktop/packages/desktop/src/renderer/pages/devices/touchpadGestures.ts
/**
 * Turns finger touches on the phone into pointer events for the computer:
 *  - one finger moves the pointer (faster swipes go further);
 *  - a quick tap is a left click, a quick two-finger tap a right click (only when both fingers came down
 *    together, not a second finger added during a move or drag);
 *  - two fingers moving scroll (both ways);
 *  - holding one finger still, then moving it, drags (left button held until the finger lifts).
 * Pure: times and positions come from the caller, events go to `emit`.
 */

export type PadOut =
  | { t: 'move'; dx: number; dy: number }
  | { t: 'click'; b: 'left' | 'right'; n: 1 }
  | { t: 'down' }
  | { t: 'up' }
  | { t: 'wheel'; dy: number; dx: number };

export type Point = { id: number; x: number; y: number };

const TAP_MS = 280;
const SLOP = 8;
const HOLD_MS = 450;
/** Wheel units (120 = one notch) per CSS pixel of a two-finger swipe. */
const WHEEL_PER_PX = 4;
/** The computer refuses a batch with a bigger step (remoteTouchpad.ts MAX_STEP / MAX_WHEEL). */
export const MAX_STEP = 4000;
export const MAX_WHEEL = 2400;

/** Slow moves stay precise; quick flicks cover more of the screen. */
export function speedUp(distance: number): number {
  return 1.4 * (1 + Math.min(distance / 14, 1.6));
}

export class TouchpadGestures {
  private mode: 'idle' | 'one' | 'two' = 'idle';
  private startAt = 0;
  private start = { x: 0, y: 0 };
  private last = { x: 0, y: 0 };
  private moved = false;
  private dragging = false;
  /** The two-finger touch may still count as a right click. */
  private twoTap = false;
  private rest = { x: 0, y: 0 };
  private wheelRest = { x: 0, y: 0 };

  constructor(private readonly emit: (event: PadOut) => void) {}

  /** Touches now on the pad, after a finger landed. */
  down(touches: Point[], now: number): void {
    if (touches.length === 1 && this.mode === 'idle') {
      this.mode = 'one';
      this.begin(touches[0], now);
    } else if (touches.length >= 2 && this.mode !== 'two') {
      this.twoTap = this.mode === 'idle' || (this.mode === 'one' && !this.moved && !this.dragging);
      this.letGo();
      this.mode = 'two';
      this.begin(center(touches), now);
    }
  }

  move(touches: Point[], now: number): void {
    if (this.mode === 'one' && touches.length >= 1) {
      const p = touches[0];
      if (!this.moved && Math.hypot(p.x - this.start.x, p.y - this.start.y) > SLOP) {
        this.moved = true;
        if (now - this.startAt >= HOLD_MS) {
          this.dragging = true;
          this.emit({ t: 'down' });
        }
      }
      if (!this.moved) return;
      const dx = p.x - this.last.x;
      const dy = p.y - this.last.y;
      this.last = { x: p.x, y: p.y };
      const k = speedUp(Math.hypot(dx, dy));
      this.rest.x += dx * k;
      this.rest.y += dy * k;
      const ix = Math.trunc(this.rest.x);
      const iy = Math.trunc(this.rest.y);
      this.rest.x -= ix;
      this.rest.y -= iy;
      if (ix !== 0 || iy !== 0) this.emit({ t: 'move', dx: ix, dy: iy });
    } else if (this.mode === 'two' && touches.length >= 2) {
      const c = center(touches);
      if (!this.moved && Math.hypot(c.x - this.start.x, c.y - this.start.y) > SLOP) this.moved = true;
      const dx = c.x - this.last.x;
      const dy = c.y - this.last.y;
      this.last = c;
      if (!this.moved) return;
      // Content follows the fingers: up scrolls down (negative wheel), left scrolls right (positive tilt).
      this.wheelRest.y += dy * WHEEL_PER_PX;
      this.wheelRest.x -= dx * WHEEL_PER_PX;
      const wy = Math.trunc(this.wheelRest.y);
      const wx = Math.trunc(this.wheelRest.x);
      this.wheelRest.y -= wy;
      this.wheelRest.x -= wx;
      if (wy !== 0 || wx !== 0) this.emit({ t: 'wheel', dy: wy, dx: wx });
    }
  }

  /** Touches still on the pad, after a finger lifted. */
  up(touches: Point[], now: number): void {
    if (touches.length > 0) return;
    const quick = !this.moved && now - this.startAt < TAP_MS;
    if (this.mode === 'one') {
      if (this.dragging) this.letGo();
      else if (quick) this.emit({ t: 'click', b: 'left', n: 1 });
    } else if (this.mode === 'two' && quick && this.twoTap) {
      this.emit({ t: 'click', b: 'right', n: 1 });
    }
    this.mode = 'idle';
  }

  /** The touch was taken away (e.g. a system gesture): let go of a held button. */
  cancel(): void {
    this.letGo();
    this.mode = 'idle';
  }

  private begin(p: { x: number; y: number }, now: number) {
    this.startAt = now;
    this.start = { x: p.x, y: p.y };
    this.last = { x: p.x, y: p.y };
    this.moved = false;
    this.rest = { x: 0, y: 0 };
    this.wheelRest = { x: 0, y: 0 };
  }

  private letGo() {
    if (!this.dragging) return;
    this.dragging = false;
    this.emit({ t: 'up' });
  }
}

const center = (touches: Point[]) => ({
  x: (touches[0].x + touches[1].x) / 2,
  y: (touches[0].y + touches[1].y) / 2,
});

/**
 * Collects events and sends them in small batches (one per frame), merging moves and wheel turns, so a
 * fast swipe does not flood the connection.
 */
export function createPadSender(send: (batch: string) => void, schedule: (flush: () => void) => void) {
  let batch: PadOut[] = [];
  let waiting = false;
  const flush = () => {
    waiting = false;
    if (batch.length === 0) return;
    const out = batch;
    batch = [];
    send(JSON.stringify(out));
  };
  return (event: PadOut) => {
    const last = batch[batch.length - 1];
    const max = event.t === 'move' ? MAX_STEP : MAX_WHEEL;
    const out =
      event.t === 'move' || event.t === 'wheel'
        ? { ...event, dx: clamp(event.dx, max), dy: clamp(event.dy, max) }
        : event;
    if (
      last &&
      (out.t === 'move' || out.t === 'wheel') &&
      last.t === out.t &&
      Math.abs(last.dx + out.dx) <= max &&
      Math.abs(last.dy + out.dy) <= max
    ) {
      last.dx += out.dx;
      last.dy += out.dy;
    } else {
      batch.push({ ...out });
    }
    if (batch.length >= 48) flush();
    else if (!waiting) {
      waiting = true;
      schedule(flush);
    }
  };
}

const clamp = (value: number, max: number) => Math.max(-max, Math.min(max, value));
