import { describe, expect, it } from 'vitest';
import {
  createPadSender,
  speedUp,
  TouchpadGestures,
  type PadOut,
  type Point,
} from '../../src/shared/control/touchpadGestures';

const one = (x: number, y: number): Point[] => [{ id: 1, x, y }];
const two = (x: number, y: number): Point[] => [
  { id: 1, x: x - 20, y },
  { id: 2, x: x + 20, y },
];
const record = () => {
  const out: PadOut[] = [];
  return { out, pad: new TouchpadGestures((event) => out.push(event)) };
};

describe('TouchpadGestures', () => {
  it('a quick tap clicks; a slow touch without moving does nothing', () => {
    const { out, pad } = record();
    pad.down(one(50, 50), 0);
    pad.up([], 120);
    pad.down(one(50, 50), 1000);
    pad.up([], 1600);
    expect(out).toEqual([{ t: 'click', b: 'left', n: 1 }]);
  });

  it('moves only past a small wobble, and faster swipes go further', () => {
    const { out, pad } = record();
    pad.down(one(0, 0), 0);
    pad.move(one(3, 2), 10);
    expect(out).toEqual([]);
    pad.move(one(23, 2), 20);
    pad.up([], 30);
    const moved = out.reduce((sum, e) => sum + (e.t === 'move' ? e.dx : 0), 0);
    expect(moved).toBeGreaterThan(20 * 1.4);
    expect(out.some((e) => e.t === 'click')).toBe(false);
    expect(speedUp(40)).toBeGreaterThan(speedUp(2));
  });

  it('drags after holding still: presses, moves, lets go when the finger lifts', () => {
    const { out, pad } = record();
    pad.down(one(0, 0), 0);
    pad.move(one(1, 0), 300);
    pad.move(one(20, 0), 600);
    pad.up([], 700);
    expect(out[0]).toEqual({ t: 'down' });
    expect(out.slice(1, -1).every((e) => e.t === 'move')).toBe(true);
    expect(out.at(-1)).toEqual({ t: 'up' });
  });

  it('a quick two-finger tap is a right click', () => {
    const { out, pad } = record();
    pad.down(one(50, 50), 0);
    pad.down(two(50, 50), 20);
    pad.up(one(30, 50), 120);
    pad.up([], 130);
    expect(out).toEqual([{ t: 'click', b: 'right', n: 1 }]);
  });

  it('two fingers moving up scroll down, and moving left scrolls right', () => {
    const { out, pad } = record();
    pad.down(two(100, 100), 0);
    pad.move(two(100, 70), 30);
    pad.move(two(70, 70), 60);
    pad.up([], 90);
    const wheel = out.filter((e): e is Extract<PadOut, { t: 'wheel' }> => e.t === 'wheel');
    expect(wheel.reduce((sum, e) => sum + e.dy, 0)).toBeLessThan(0);
    expect(wheel.reduce((sum, e) => sum + e.dx, 0)).toBeGreaterThan(0);
    expect(out.some((e) => e.t === 'click')).toBe(false);
  });

  it('a cancelled touch lets go of a held button', () => {
    const { out, pad } = record();
    pad.down(one(0, 0), 0);
    pad.move(one(30, 0), 600);
    pad.cancel();
    expect(out[0]).toEqual({ t: 'down' });
    expect(out.at(-1)).toEqual({ t: 'up' });
  });

  it('a second finger added during a drag ends the drag without a right click', () => {
    const { out, pad } = record();
    pad.down(one(0, 0), 0);
    pad.move(one(30, 0), 500);
    pad.down(two(30, 0), 600);
    pad.up(one(30, 0), 650);
    pad.up([], 700);
    expect(out[0]).toEqual({ t: 'down' });
    expect(out).toContainEqual({ t: 'up' });
    expect(out.some((e) => e.t === 'click')).toBe(false);
  });

  it('two fingers landing a moment apart still right-click', () => {
    const { out, pad } = record();
    pad.down(one(50, 50), 0);
    pad.down(two(50, 50), 30);
    pad.up([], 150);
    expect(out).toEqual([{ t: 'click', b: 'right', n: 1 }]);
  });
});

describe('createPadSender', () => {
  it('splits a batch rather than merge past the largest step the computer takes', () => {
    const sent: string[] = [];
    let flush: () => void = () => {};
    const push = createPadSender(
      (batch) => sent.push(batch),
      (f) => {
        flush = f;
      }
    );
    push({ t: 'move', dx: 2200, dy: 0 });
    push({ t: 'move', dx: 2200, dy: 0 });
    push({ t: 'wheel', dy: -9000, dx: 0 });
    push({ t: 'up' });
    flush();
    expect(JSON.parse(sent[0])).toEqual([
      { t: 'move', dx: 2200, dy: 0 },
      { t: 'move', dx: 2200, dy: 0 },
      { t: 'wheel', dy: -2400, dx: 0 },
      { t: 'up' },
    ]);
  });

  it('sends one batch per frame, merging moves and wheel turns', () => {
    const sent: string[] = [];
    let flush: () => void = () => {};
    const push = createPadSender(
      (batch) => sent.push(batch),
      (f) => {
        flush = f;
      }
    );
    push({ t: 'move', dx: 1, dy: 2 });
    push({ t: 'move', dx: 3, dy: -1 });
    push({ t: 'click', b: 'left', n: 1 });
    push({ t: 'wheel', dy: -40, dx: 0 });
    push({ t: 'wheel', dy: -80, dx: 0 });
    expect(sent).toEqual([]);
    flush();
    expect(sent.map((b) => JSON.parse(b))).toEqual([
      [
        { t: 'move', dx: 4, dy: 1 },
        { t: 'click', b: 'left', n: 1 },
        { t: 'wheel', dy: -120, dx: 0 },
      ],
    ]);
  });
});
