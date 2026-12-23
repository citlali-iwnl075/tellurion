import { describe, expect, it } from 'vitest';
import {
  createTouchpad,
  PAD_BODY_MAX,
  parsePadEvents,
  type TouchpadExecutor,
} from '../../src/shared/control/remoteTouchpad';

describe('parsePadEvents', () => {
  it('accepts the known events and rounds the numbers', () => {
    expect(
      parsePadEvents(
        '[{"t":"move","dx":1.6,"dy":-2},{"t":"wheel","dy":-120},{"t":"click","b":"left","n":2},{"t":"down"},{"t":"up"}]'
      )
    ).toEqual([
      { t: 'move', dx: 2, dy: -2 },
      { t: 'wheel', dy: -120, dx: 0 },
      { t: 'click', b: 'left', n: 2 },
      { t: 'down' },
      { t: 'up' },
    ]);
  });

  it.each([
    ['not JSON', 'nope'],
    ['not a list', '{"t":"move","dx":1,"dy":1}'],
    ['an empty list', '[]'],
    ['an unknown event', '[{"t":"type","text":"rm -rf"}]'],
    ['a huge step', '[{"t":"move","dx":99999,"dy":0}]'],
    ['a missing number', '[{"t":"move","dx":1}]'],
    ['a middle click', '[{"t":"click","b":"middle","n":1}]'],
    ['a triple click', '[{"t":"click","b":"left","n":3}]'],
    ['too many events', JSON.stringify(Array.from({ length: 65 }, () => ({ t: 'up' })))],
    ['too long a body', `[${' '.repeat(PAD_BODY_MAX)}]`],
  ])('refuses %s', (_label, text) => {
    expect(parsePadEvents(text)).toBeUndefined();
  });
});

type Call = [string, Record<string, unknown>];

const recorder = () => {
  const calls: Call[] = [];
  let release: (() => void) | undefined;
  let hold = false;
  const call = (op: string, args: Record<string, unknown>) => {
    calls.push([op, args]);
    if (!hold) return Promise.resolve();
    return new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  const executor: TouchpadExecutor = {
    nudge: (dx, dy) => call('nudge', { dx, dy }),
    wheel: (dy, dx) => call('wheel', { dy, dx }),
    click: (button, count) => call('clickHere', { button, count }),
    button: (button, down) => call('button', { button, down }),
  };
  return {
    calls,
    executor,
    holdNext: () => {
      hold = true;
    },
    finish: () => {
      hold = false;
      release?.();
    },
  };
};
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('createTouchpad', () => {
  it('merges moves that pile up while Windows is busy', async () => {
    const r = recorder();
    const pad = createTouchpad(r.executor);
    r.holdNext();
    pad.push([{ t: 'move', dx: 1, dy: 1 }]);
    pad.push([{ t: 'move', dx: 2, dy: 0 }]);
    pad.push([
      { t: 'move', dx: 3, dy: -4 },
      { t: 'wheel', dy: -60, dx: 0 },
      { t: 'wheel', dy: -60, dx: 0 },
    ]);
    r.finish();
    await settle();
    expect(r.calls).toEqual([
      ['nudge', { dx: 1, dy: 1 }],
      ['nudge', { dx: 5, dy: -4 }],
      ['wheel', { dy: -120, dx: 0 }],
    ]);
  });

  it('keeps clicks and drags in order and ignores a release without a press', async () => {
    const r = recorder();
    const pad = createTouchpad(r.executor);
    pad.push([
      { t: 'up' },
      { t: 'click', b: 'left', n: 1 },
      { t: 'down' },
      { t: 'down' },
      { t: 'move', dx: 4, dy: 0 },
      { t: 'up' },
    ]);
    await settle();
    expect(r.calls).toEqual([
      ['clickHere', { button: 'left', count: 1 }],
      ['button', { button: 'left', down: true }],
      ['nudge', { dx: 4, dy: 0 }],
      ['button', { button: 'left', down: false }],
    ]);
  });

  it('lets go of a held button on close and takes nothing after that', async () => {
    const r = recorder();
    const pad = createTouchpad(r.executor);
    pad.push([{ t: 'down' }]);
    await pad.close();
    pad.push([{ t: 'move', dx: 1, dy: 1 }]);
    await settle();
    expect(r.calls).toEqual([
      ['button', { button: 'left', down: true }],
      ['button', { button: 'left', down: false }],
    ]);
  });

  it('lets go of the left button on close after the link dropped mid-press', async () => {
    const r = recorder();
    let live = true;
    const pad = createTouchpad(r.executor, () => live);
    pad.push([{ t: 'down' }]);
    await settle();
    live = false;
    await pad.close();
    expect(r.calls).toEqual([
      ['button', { button: 'left', down: true }],
      ['button', { button: 'left', down: false }],
    ]);
  });

  it('keeps going after a refused step', async () => {
    const calls: string[] = [];
    const executor: TouchpadExecutor = {
      nudge: async () => {
        calls.push('nudge');
      },
      wheel: () => {},
      click: async () => {
        calls.push('clickHere');
        throw new Error('refused');
      },
      button: () => {},
    };
    const pad = createTouchpad(executor);
    pad.push([
      { t: 'click', b: 'left', n: 1 },
      { t: 'move', dx: 1, dy: 0 },
    ]);
    await settle();
    expect(calls).toEqual(['clickHere', 'nudge']);
  });

  it('lets go after a press that was still on its way when it closed', async () => {
    const r = recorder();
    const pad = createTouchpad(r.executor);
    r.holdNext();
    pad.push([{ t: 'down' }, { t: 'up' }]);
    await settle();
    const closed = pad.close();
    r.finish();
    await closed;
    expect(r.calls).toEqual([
      ['button', { button: 'left', down: true }],
      ['button', { button: 'left', down: false }],
    ]);
  });

  it('tries the release once more when Windows refused it', async () => {
    let refuse = true;
    const calls: string[] = [];
    const executor: TouchpadExecutor = {
      nudge: () => {},
      wheel: () => {},
      click: () => {},
      button: async (_button, down) => {
        calls.push(`button:${String(down)}`);
        if (!down && refuse) {
          refuse = false;
          throw new Error('refused');
        }
      },
    };
    const pad = createTouchpad(executor);
    pad.push([{ t: 'down' }]);
    await settle();
    await pad.close();
    expect(calls).toEqual(['button:true', 'button:false', 'button:false']);
  });

  it('keeps working after a batch that adds no step', async () => {
    const r = recorder();
    const pad = createTouchpad(r.executor);
    pad.push([
      { t: 'move', dx: 0, dy: 0 },
      { t: 'up' },
    ]);
    await settle();
    pad.push([{ t: 'move', dx: 3, dy: 4 }]);
    await settle();
    expect(r.calls).toEqual([['nudge', { dx: 3, dy: 4 }]]);
  });

  it('never merges past the largest step, and drops moves (not button changes) when far behind', async () => {
    const r = recorder();
    const pad = createTouchpad(r.executor);
    r.holdNext();
    pad.push([{ t: 'click', b: 'left', n: 1 }]);
    pad.push([
      { t: 'move', dx: 3000, dy: 0 },
      { t: 'move', dx: 3000, dy: 0 },
    ]);
    await settle();
    const merged = r.calls.length;
    r.finish();
    await settle();
    expect(merged).toBe(1);
    expect(r.calls.slice(1)).toEqual([
      ['nudge', { dx: 3000, dy: 0 }],
      ['nudge', { dx: 3000, dy: 0 }],
    ]);

    const s = recorder();
    const slow = createTouchpad(s.executor);
    s.holdNext();
    slow.push([{ t: 'click', b: 'left', n: 1 }]);
    for (let i = 0; i < 200; i += 1) slow.push([{ t: 'click', b: 'left', n: 1 }]);
    slow.push([{ t: 'down' }]);
    s.finish();
    await settle();
    expect(s.calls.length).toBe(1 + 128 + 1);
    expect(s.calls.at(-1)).toEqual(['button', { button: 'left', down: true }]);
  });

  it('sends nothing but the release once it is no longer allowed', async () => {
    const r = recorder();
    let ok = true;
    const pad = createTouchpad(r.executor, () => ok);
    pad.push([{ t: 'down' }]);
    await settle();
    ok = false;
    pad.push([
      { t: 'move', dx: 5, dy: 0 },
      { t: 'click', b: 'right', n: 1 },
      { t: 'up' },
    ]);
    await settle();
    expect(r.calls).toEqual([
      ['button', { button: 'left', down: true }],
      ['button', { button: 'left', down: false }],
    ]);
  });
});
