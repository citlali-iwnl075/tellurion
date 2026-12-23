// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bounded, project, rubberBand, Spring, VelocityTracker } from '@/lib/fluid/physics';
import { lensPixels, rimShift } from '@/lib/fluid/lensMap';
import { attachGlide } from '@/lib/fluid/glide';
import { installSwitches } from '@/lib/fluid/switches';
import { installElastic } from '@/lib/fluid/elastic';

const run = (s: Spring, seconds: number) => {
  let peak = -Infinity;
  for (let t = 0; t < seconds; t += 1 / 60) { s.step(1 / 60); peak = Math.max(peak, s.value); }
  return peak;
};
const pointer = (type: string, x: number, y = 10, t = 0) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
  Object.defineProperties(e, { pointerId: { value: 1 }, pointerType: { value: 'mouse' }, timeStamp: { value: t } });
  return e;
};
const box = (el: HTMLElement, left: number, width: number, height = 30) => {
  for (const [k, v] of Object.entries({ offsetLeft: left, offsetTop: 0, offsetWidth: width, offsetHeight: height, clientWidth: width }))
    Object.defineProperty(el, k, { configurable: true, value: v });
};

describe('fluid physics (S385)', () => {
  it('damping 1 never overshoots, less damping bounces, both settle exactly', () => {
    const calm = new Spring(0, { damping: 1, response: 0.3 });
    calm.to(100);
    expect(run(calm, 2)).toBeLessThanOrEqual(100.01);
    expect(calm.value).toBe(100);
    const lively = new Spring(0, { damping: 0.55, response: 0.3 });
    lively.to(100);
    expect(run(lively, 3)).toBeGreaterThan(105);
    expect(lively.value).toBe(100);
  });

  it('keeps value and speed when retargeted mid-flight', () => {
    const s = new Spring(0);
    s.to(100);
    for (let i = 0; i < 6; i++) s.step(1 / 60);
    const { value, velocity } = s;
    s.to(0);
    expect([s.value, s.velocity]).toEqual([value, velocity]);
  });

  it('survives a stalled frame', () => {
    const s = new Spring(0);
    s.to(100);
    s.step(5);
    expect(Math.abs(s.value)).toBeLessThan(200);
  });

  it('resists progressively past the edge and never runs away', () => {
    expect(rubberBand(10, 100)).toBeLessThan(10);
    expect(rubberBand(200, 100) - rubberBand(190, 100)).toBeLessThan(rubberBand(20, 100) - rubberBand(10, 100));
    expect(rubberBand(1e6, 100)).toBeLessThan(100);
    expect(rubberBand(-50, 100)).toBe(-rubberBand(50, 100));
    expect(bounded(50, 0, 100, 40)).toBe(50);
  });

  it('a flick projects forward, a pause before letting go does not', () => {
    expect(project(1000)).toBeCloseTo(99, 0);
    const v = new VelocityTracker();
    v.add(0, 0, 0); v.add(40, 40, 0);
    expect(v.read(45).x).toBeCloseTo(1000);
    expect(v.read(400).x).toBe(0);
  });
});

describe('lens map (S385)', () => {
  it('bends hardest at the rim and leaves the middle alone', () => {
    expect(rimShift(0.05, 12, 10)).toBeGreaterThan(rimShift(0.5, 12, 10));
    expect(rimShift(1, 12, 10)).toBe(0);
    const m = lensPixels({ width: 80, height: 36, radius: 18, bevel: 12, depth: 10 });
    const at = (x: number, y: number) => [...m.data.slice((y * 80 + x) * 4, (y * 80 + x) * 4 + 2)];
    expect(at(40, 18)).toEqual([128, 128]);
    expect(at(1, 18)[0]).toBeGreaterThan(160); // left rim samples from the right
    expect(at(78, 18)[0]).toBeLessThan(96);
    expect(at(40, 1)[1]).toBeGreaterThan(160);
    expect(at(0, 0)).toEqual([128, 128]); // outside the rounded corner
  });
});

describe('sliding lens (S385)', () => {
  let track: HTMLElement;
  let off: () => void;
  const picked = vi.fn();
  beforeEach(() => {
    picked.mockClear();
    track = document.createElement('nav');
    ['a', 'b', 'c'].forEach((name, i) => {
      const b = document.createElement('button');
      b.textContent = name;
      if (i === 0) b.className = 'active';
      box(b, i * 60, 60);
      b.addEventListener('click', () => {
        picked(name);
        for (const o of track.querySelectorAll('button')) o.classList.toggle('active', o === b);
      });
      track.append(b);
    });
    document.body.append(track);
    off = attachGlide(track);
  });
  afterEach(() => { off(); track.remove(); localStorage.clear(); });

  it('starts under the active item', () => {
    expect((track.querySelector('.glide-lens') as HTMLElement).style.transform).toContain('translate(0px, 0px)');
  });

  it('a drag selects the item it is dropped on, once', () => {
    const a = track.querySelector('button')!;
    a.dispatchEvent(pointer('pointerdown', 30, 10, 0));
    window.dispatchEvent(pointer('pointermove', 90, 10, 100));
    window.dispatchEvent(pointer('pointermove', 150, 10, 200));
    window.dispatchEvent(pointer('pointermove', 150, 10, 400));
    // rAF has not moved the lens in jsdom time; the throw decides from the lens itself.
    window.dispatchEvent(pointer('pointerup', 150, 10, 410));
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); // stray browser click is swallowed
    expect(picked.mock.calls.length).toBeLessThanOrEqual(1);
    expect(picked).not.toHaveBeenCalledWith('a');
  });

  it('a plain click is untouched', () => {
    const b = track.querySelectorAll('button')[1]!;
    b.dispatchEvent(pointer('pointerdown', 90));
    window.dispatchEvent(pointer('pointerup', 90, 10, 50));
    b.click();
    expect(picked.mock.calls).toEqual([['b']]);
  });

  it('does not drag with reduced motion, and cleans up after itself', () => {
    localStorage.setItem('tellurion.motion', 'reduce');
    const a = track.querySelector('button')!;
    a.dispatchEvent(pointer('pointerdown', 30));
    window.dispatchEvent(pointer('pointermove', 150, 10, 50));
    expect(track.hasAttribute('data-gliding')).toBe(false);
    off();
    expect(track.querySelector('.glide-lens')).toBeNull();
    expect(track.hasAttribute('data-glide')).toBe(false);
  });
});

describe('throwable switches (S385)', () => {
  let off: () => void;
  let sw: HTMLButtonElement;
  const toggled = vi.fn();
  beforeEach(() => {
    toggled.mockClear();
    sw = document.createElement('button');
    sw.className = 'dc-switch';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', 'false');
    const knob = document.createElement('span');
    sw.append(knob);
    box(sw, 0, 48, 26);
    box(knob, 2, 26, 22);
    sw.addEventListener('click', toggled);
    document.body.append(sw);
    off = installSwitches();
  });
  afterEach(() => { off(); sw.remove(); });
  const drag = (to: number) => {
    sw.dispatchEvent(pointer('pointerdown', 10, 10, 0));
    window.dispatchEvent(pointer('pointermove', to, 10, 100));
    const mid = sw.style.getPropertyValue('--knob');
    window.dispatchEvent(pointer('pointermove', to, 10, 300));
    window.dispatchEvent(pointer('pointerup', to, 10, 500));
    sw.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    return mid;
  };

  it('dragging across flips it exactly once', () => {
    expect(drag(28)).toBe('18.00px');
    expect(toggled).toHaveBeenCalledTimes(1);
    expect(sw.style.getPropertyValue('--knob')).toBe('');
  });
  it('dragging back a little leaves it as it was', () => {
    drag(15);
    expect(toggled).not.toHaveBeenCalled();
  });
  it('a plain click still toggles; a disabled switch cannot be dragged', () => {
    sw.dispatchEvent(pointer('pointerdown', 10));
    window.dispatchEvent(pointer('pointerup', 10));
    sw.click();
    expect(toggled).toHaveBeenCalledTimes(1);
    sw.disabled = true;
    drag(28);
    expect(sw.style.getPropertyValue('--knob')).toBe('');
  });
});

describe('elastic pull (S385)', () => {
  let off: () => void;
  beforeEach(() => { vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] }); off = installElastic(); });
  afterEach(() => { off(); vi.useRealTimers(); document.body.innerHTML = ''; });

  it('a dialog follows its title with resistance and returns to where it was', () => {
    document.body.innerHTML = '<div class="modal"><h2 class="modal-title">标题</h2><input></div>';
    const modal = document.querySelector<HTMLElement>('.modal')!;
    document.querySelector('h2')!.dispatchEvent(pointer('pointerdown', 0, 10));
    window.dispatchEvent(pointer('pointermove', 200, 10, 50));
    vi.advanceTimersByTime(600);
    const x = parseFloat(modal.style.translate);
    expect(x).toBeGreaterThan(40);
    expect(x).toBeLessThan(200);
    window.dispatchEvent(pointer('pointerup', 200, 10, 700));
    vi.advanceTimersByTime(4000);
    expect(modal.style.translate).toBe('');
  });

  it('never grabs a dialog by its fields, so typing and selecting text still work', () => {
    document.body.innerHTML = '<div class="modal"><input></div>';
    document.querySelector('input')!.dispatchEvent(pointer('pointerdown', 0, 10));
    window.dispatchEvent(pointer('pointermove', 200, 10, 50));
    vi.advanceTimersByTime(300);
    expect(document.querySelector<HTMLElement>('.modal')!.style.translate).toBe('');
  });

  it('a pulled button leans a few px and springs back', () => {
    document.body.innerHTML = '<button class="btn">发送</button>';
    const b = document.querySelector<HTMLElement>('.btn')!;
    b.dispatchEvent(pointer('pointerdown', 0, 10));
    window.dispatchEvent(pointer('pointermove', 300, 10, 50));
    vi.advanceTimersByTime(600);
    expect(parseFloat(b.style.translate)).toBeGreaterThan(5);
    expect(parseFloat(b.style.translate)).toBeLessThan(14);
    window.dispatchEvent(pointer('pointerup', 300, 10, 700));
    vi.advanceTimersByTime(4000);
    expect(b.style.translate).toBe('');
    expect(b.style.scale).toBe('');
  });
});
