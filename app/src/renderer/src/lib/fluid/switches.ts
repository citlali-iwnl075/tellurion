// S385: every on/off switch can be thrown, not only clicked. Holding it lifts the knob into a
// clear lens; dragging moves the knob with the finger; letting go decides by where it was heading.
// Works on any <button role="switch" class="dc-switch"><span/></button> through one set of listeners.

import { haptic } from '@/lib/haptics';
import { motionReduced } from '@/lib/motion';
import { lensFilter } from './lensMap';
import { bounded, project, VelocityTracker } from './physics';

const THRESHOLD = 3;

export function installSwitches(doc: Document = document): () => void {
  let held: {
    el: HTMLButtonElement; knob: HTMLElement; id: number; startX: number; from: number; travel: number; on: boolean; dragging: boolean; speed: VelocityTracker;
  } | null = null;
  let swallow: HTMLElement | null = null;

  const release = (el: HTMLElement) => {
    delete el.dataset.held;
    delete el.dataset.dragging;
    delete el.dataset.side;
    // Dropping the variable lets the CSS spring carry on from the current spot.
    el.style.removeProperty('--knob');
  };
  /** Let go without switching: a second finger, a cancelled touch, or the window lost focus. */
  const cancel = () => {
    if (held) release(held.el);
    held = null;
  };

  const down = (e: PointerEvent) => {
    cancel();
    const el = (e.target as Element | null)?.closest<HTMLButtonElement>('button.dc-switch[role="switch"]');
    const knob = el?.querySelector<HTMLElement>(':scope > span');
    if (!el || !knob || e.button !== 0 || el.disabled || el.getAttribute('aria-disabled') === 'true') return;
    const on = el.getAttribute('aria-checked') === 'true';
    const travel = Math.max(1, el.clientWidth - knob.offsetWidth - 2 * knob.offsetLeft);
    const filter = lensFilter({ width: knob.offsetWidth, height: knob.offsetHeight, radius: knob.offsetHeight / 2, bevel: 8, depth: 7 });
    if (filter) knob.style.setProperty('--lens', filter);
    if (!motionReduced()) el.dataset.held = '';
    held = { el, knob, id: e.pointerId, startX: e.clientX, from: on ? travel : 0, travel, on, dragging: false, speed: new VelocityTracker() };
    held.speed.add(e.timeStamp, e.clientX, 0);
  };
  const move = (e: PointerEvent) => {
    if (!held || e.pointerId !== held.id) return;
    held.speed.add(e.timeStamp, e.clientX, 0);
    const dx = e.clientX - held.startX;
    if (!held.dragging) {
      if (Math.abs(dx) < THRESHOLD) return;
      held.dragging = true;
      held.el.dataset.dragging = '';
      haptic('light');
    }
    const at = bounded(held.from + dx, 0, held.travel, 10);
    held.el.style.setProperty('--knob', `${at.toFixed(2)}px`);
    held.el.dataset.side = at > held.travel / 2 ? 'on' : 'off';
  };
  const up = (e: PointerEvent) => {
    if (!held || e.pointerId !== held.id) return;
    if (e.type === 'pointercancel') return cancel();
    const { el, from, travel, startX, on, dragging, speed } = held;
    held = null;
    release(el);
    if (!dragging) return;
    swallow = el;
    setTimeout(() => { swallow = null; }, 0);
    const end = from + (e.clientX - startX) + project(speed.read(e.timeStamp).x);
    if ((end > travel / 2) !== on) {
      haptic('snap');
      el.click();
    }
  };
  const click = (e: MouseEvent) => {
    // detail 0 is a click from the keyboard or from code, never the drag's leftover.
    if (!swallow || e.detail === 0 || !(e.target instanceof Node) || !swallow.contains(e.target)) return;
    swallow = null;
    e.stopPropagation();
    e.preventDefault();
  };

  const win = doc.defaultView ?? window;
  doc.addEventListener('pointerdown', down);
  win.addEventListener('pointermove', move);
  win.addEventListener('pointerup', up);
  win.addEventListener('pointercancel', up);
  win.addEventListener('blur', cancel);
  doc.addEventListener('click', click, true);
  return () => {
    doc.removeEventListener('pointerdown', down);
    win.removeEventListener('pointermove', move);
    win.removeEventListener('pointerup', up);
    win.removeEventListener('pointercancel', up);
    win.removeEventListener('blur', cancel);
    cancel();
    doc.removeEventListener('click', click, true);
  };
}
