// S385: motion maths for things the user can grab (like Apple's system controls).
// Springs use Apple's two knobs: damping ratio (1 = no overshoot) and response (seconds).

export interface SpringSpec {
  damping: number;
  response: number;
}

/** Follows the finger with a hint of liquid lag. */
export const FOLLOW: SpringSpec = { damping: 1, response: 0.12 };
/** Moves to a new place by itself. */
export const MOVE: SpringSpec = { damping: 0.82, response: 0.36 };
/** Let go after a pull: visible bounce, because the hand gave it momentum. */
export const RELEASE: SpringSpec = { damping: 0.55, response: 0.38 };

const STEP = 1 / 240;

export class Spring {
  value: number;
  target: number;
  velocity = 0;
  spec: SpringSpec;

  constructor(value: number, spec: SpringSpec = MOVE) {
    this.value = value;
    this.target = value;
    this.spec = spec;
  }

  /** Retarget from wherever it is now, keeping the current speed unless one is handed over. */
  to(target: number, spec: SpringSpec = this.spec, velocity = this.velocity): void {
    this.target = target;
    this.spec = spec;
    this.velocity = velocity;
  }

  jump(value: number): void {
    this.value = value;
    this.target = value;
    this.velocity = 0;
  }

  /** Advance by `dt` seconds; returns true while still moving. */
  step(dt: number, precision = 0.05): boolean {
    const w = (2 * Math.PI) / this.spec.response;
    let left = Math.min(dt, 0.064); // a stalled frame must not catapult anything
    while (left > 0) {
      const h = Math.min(STEP, left);
      this.velocity += (-w * w * (this.value - this.target) - 2 * this.spec.damping * w * this.velocity) * h;
      this.value += this.velocity * h;
      left -= h;
    }
    if (Math.abs(this.value - this.target) < precision && Math.abs(this.velocity) < precision * 20) {
      this.jump(this.target);
      return false;
    }
    return true;
  }
}

/** Progressive resistance: the further past the edge, the less it follows. Never exceeds `dimension`. */
export function rubberBand(overshoot: number, dimension: number, constant = 0.55): number {
  if (dimension <= 0) return 0;
  const d = Math.abs(overshoot);
  return Math.sign(overshoot) * (1 - 1 / ((d * constant) / dimension + 1)) * dimension;
}

/** Free inside [min, max], rubber-banded outside. */
export function bounded(value: number, min: number, max: number, dimension: number): number {
  if (value < min) return min + rubberBand(value - min, dimension);
  if (value > max) return max + rubberBand(value - max, dimension);
  return value;
}

/** How far a flick would still travel (px/s in, px out). */
export function project(velocity: number, deceleration = 0.99): number {
  return ((velocity / 1000) * deceleration) / (1 - deceleration);
}

/** Release speed from the last ~80 ms of pointer samples. */
export class VelocityTracker {
  private samples: { t: number; x: number; y: number }[] = [];

  add(t: number, x: number, y: number): void {
    this.samples.push({ t, x, y });
    while (this.samples.length > 2 && t - this.samples[0]!.t > 80) this.samples.shift();
  }

  read(now: number): { x: number; y: number } {
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    // Held still before letting go = no throw.
    if (!first || !last || now - last.t > 80 || last.t <= first.t) return { x: 0, y: 0 };
    const s = (last.t - first.t) / 1000;
    return { x: (last.x - first.x) / s, y: (last.y - first.y) / s };
  }
}

/** One rAF loop per moving thing: stops itself when `tick` returns false. */
export class Loop {
  private id = 0;
  private last = 0;
  constructor(private readonly tick: (dt: number) => boolean) {}

  start(): void {
    if (this.id) return;
    this.last = performance.now();
    const frame = (now: number) => {
      const dt = Math.max(0, (now - this.last) / 1000);
      this.last = now;
      this.id = this.tick(dt) ? requestAnimationFrame(frame) : 0;
    };
    this.id = requestAnimationFrame(frame);
  }

  stop(): void {
    if (this.id) cancelAnimationFrame(this.id);
    this.id = 0;
  }
}
