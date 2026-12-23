// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { startTouchWorker, TOUCH_WORKER } from '../src/main/control/touchWorker';
import { HELPER_BOOTSTRAP, helperScriptLine } from '../src/main/control/windowsHelper';
import { remoteInputs } from '../src/main/remoteInput';

function child() {
  const it = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, kill: vi.fn() });
  const lines: string[] = [];
  it.stdin.setEncoding('utf8').on('data', (d: string) => { lines.push(...d.split('\n').filter(Boolean)); })
    .on('end', () => { it.exitCode = 0; it.emit('exit'); it.emit('close'); });
  return { it, lines, say: (l: string) => { it.stdout.write(`${l}\n`); } };
}
const tick = () => new Promise(r => { setTimeout(r, 5); });

describe('S408 pointer worker', () => {
  it('works only after it is watching for the real mouse, and one step at a time', async () => {
    const c = child();
    const lost = vi.fn();
    const starting = startTouchWorker(lost, () => c.it as never);
    c.say('READY');
    const w = await starting;
    const moved = w.nudge(3, -4);
    await tick();
    expect(c.lines).toEqual(['M 3 -4']);
    c.say('OK');
    await moved;
    const click = w.click('left', 2);
    c.say('OWN');
    await expect(click).rejects.toThrow('OWN');
    const held = w.button('left', true);
    c.say('TAKE');
    await expect(held).rejects.toThrow();
    await tick();
    expect(lost).toHaveBeenCalledExactlyOnceWith('taken');
    expect(w.alive()).toBe(false);
    await expect(w.nudge(1, 1)).rejects.toThrow();
    // The pipe is closed, so the worker let go by itself; releasing again waits for that and succeeds.
    await w.button('left', false);
  });

  it('refuses to start when it cannot watch, and stops on output it does not know', async () => {
    const a = child();
    const none = startTouchWorker(vi.fn(), () => a.it as never);
    a.it.emit('exit');
    await expect(none).rejects.toThrow('UNAVAILABLE');
    const b = child();
    const lost = vi.fn();
    const starting = startTouchWorker(lost, () => b.it as never);
    b.say('READY');
    await starting;
    b.say('HELLO');
    await tick();
    expect(lost).toHaveBeenCalledExactlyOnceWith('gone');
  });

  it('keeps no keyboard hook, fits the helper bootstrap, and lets go on every exit', () => {
    expect(TOUCH_WORKER).toContain('SetWindowsHookEx(14,');
    expect(TOUCH_WORKER).not.toContain('SetWindowsHookEx(13,');
    expect(TOUCH_WORKER).toMatch(/finally \{ if \(!Release\(\)\) Release\(\); \}/);
    expect(helperScriptLine(TOUCH_WORKER)).toBeTruthy();
    expect(HELPER_BOOTSTRAP).not.toContain('TouchWorker');
  });
});

describe('S408 one grant', () => {
  const worker = () => ({ alive: () => true, close: vi.fn(async () => {}), nudge: vi.fn(), wheel: vi.fn(), click: vi.fn(), button: vi.fn() });
  it('gives control back when the worker cannot start, and never starts a finished session again', async () => {
    const back = vi.fn();
    const start = vi.fn(async () => { throw Error('UNAVAILABLE'); });
    const inputs = remoteInputs(back, start);
    expect(await inputs.begin('s1')).toBe(false);
    expect(back).toHaveBeenCalledExactlyOnceWith('s1');
    await inputs.stop('s1');
    expect(await inputs.begin('s1')).toBe(false);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('stops a worker that is still starting, and leaves another session alone', async () => {
    const w = worker();
    let ready!: (value: typeof w) => void;
    const inputs = remoteInputs(vi.fn(), () => new Promise(r => { ready = r; }));
    const begun = inputs.begin('s1');
    await tick();
    expect(await inputs.stop('other')).toBe(true);
    const stopped = inputs.stop('s1');
    expect(inputs.push('s1', [{ t: 'down' }])).toBe(false);
    ready(w);
    expect(await begun).toBe(false);
    expect(await stopped).toBe(true);
    expect(w.close).toHaveBeenCalled();
    expect(w.button).not.toHaveBeenCalled();
  });
});
