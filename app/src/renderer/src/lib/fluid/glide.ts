// S385: segmented controls and tab bars share one sliding piece of glass. At rest it is a quiet
// filled pill behind the active item. Press and it lifts into a clear lens; drag and it follows
// the finger, stretches with speed, resists past the ends, and springs onto the item it is thrown
// at. Clicking an item still works exactly as before, and the lens glides over.

import { haptic } from '@/lib/haptics';
import { motionReduced } from '@/lib/motion';
import { lensFilter } from './lensMap';
import { bounded, FOLLOW, Loop, MOVE, project, rubberBand, Spring, VelocityTracker } from './physics';

export const GLIDE_TRACKS = '.dock, .bottom-nav, .seg-group, .view-toggle, .drawer-tabs';
const DRAG_THRESHOLD = 4;
const SETTLE_MS = 140;

/** The drawer's tab row also holds its collapse button; that one is not a stop. */
const isItem = (el: Element): el is HTMLButtonElement =>
  el instanceof HTMLButtonElement && (el.classList.contains('dtab') || !el.parentElement?.classList.contains('drawer-tabs'));
const isActive = (el: HTMLElement) =>
  el.classList.contains('active') || el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true';

interface Box { x: number; y: number; w: number; h: number }

export function attachGlide(track: HTMLElement): () => void {
  const lens = document.createElement('span');
  lens.className = 'glide-lens';
  lens.setAttribute('aria-hidden', 'true');
  track.append(lens);
  track.dataset.glide = '';

  const x = new Spring(0);
  const y = new Spring(0);
  const w = new Spring(0);
  const h = new Spring(0);
  const lift = new Spring(0, { damping: 0.7, response: 0.28 });
  const pull = new Spring(0, { damping: 0.6, response: 0.4 });
  let placed = false;
  let settleTimer = 0;
  let grab: { id: number; startX: number; startY: number; offset: number; dragging: boolean; speed: VelocityTracker } | null = null;
  let swallow = false;

  const items = () => Array.from(track.children).filter(isItem).filter((el) => el.offsetWidth > 0);
  /** Dragging needs two or more stops on one line; a wrapped group is click-only. */
  const row = (all: HTMLButtonElement[]) => all.length > 1 && all.every((el) => Math.abs(el.offsetTop - all[0]!.offsetTop) < el.offsetHeight / 2);
  const boxOf = (el: HTMLElement): Box => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });

  const draw = () => {
    const stretch = Math.min(Math.abs(x.velocity) / 5200, 0.22);
    const up = lift.value;
    const sx = 1 + stretch + up * 0.08;
    const sy = 1 - stretch * 0.55 + up * 0.16;
    lens.style.width = `${Math.max(0, w.value)}px`;
    lens.style.height = `${Math.max(0, h.value)}px`;
    lens.style.transform = `translate(${x.value}px, ${y.value}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`;
    // The whole control gives a little when the lens is dragged past an end.
    track.style.translate = Math.abs(pull.value) > 0.05 ? `${pull.value.toFixed(2)}px 0` : '';
  };
  const loop = new Loop((dt) => {
    let moving = false;
    for (const s of [x, y, w, h, pull]) moving = s.step(dt) || moving;
    moving = lift.step(dt, 0.002) || moving;
    draw();
    return moving;
  });

  const setLift = (on: boolean) => {
    window.clearTimeout(settleTimer);
    if (on) {
      const filter = lensFilter({ width: w.target, height: h.target, radius: h.target / 2, bevel: Math.min(13, Math.round(h.target / 2.6)), depth: 9 });
      if (filter) lens.style.setProperty('--lens', filter);
      lens.dataset.lift = '';
    } else delete lens.dataset.lift;
    lift.to(on ? 1 : 0);
  };

  /** Send the lens to the active item. */
  const settle = (velocity?: number) => {
    const active = items().find(isActive);
    lens.hidden = !active;
    if (!active) {
      placed = false;
      return;
    }
    const b = boxOf(active);
    if (!placed || motionReduced()) {
      placed = true;
      loop.stop();
      x.jump(b.x); y.jump(b.y); w.jump(b.w); h.jump(b.h); pull.jump(0); lift.jump(0);
      delete lens.dataset.lift;
      draw();
      return;
    }
    const moved = Math.abs(b.x - x.target) > 1 || Math.abs(b.y - y.target) > 1;
    x.to(b.x, MOVE, velocity ?? x.velocity);
    y.to(b.y, MOVE);
    w.to(b.w, MOVE);
    h.to(b.h, MOVE);
    pull.to(0);
    if (moved && !lens.hasAttribute('data-lift')) setLift(true);
    window.clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => { if (!grab) { setLift(false); loop.start(); } }, SETTLE_MS);
    loop.start();
  };

  /** Drop the gesture without choosing anything; the lens returns to the active item. */
  const cancel = () => {
    if (!grab) return;
    grab = null;
    delete track.dataset.gliding;
    setLift(false);
    settle(0);
  };

  const down = (e: PointerEvent) => {
    cancel(); // a second finger, or a release this window never saw
    if (e.button !== 0 || motionReduced() || !row(items())) return;
    const item = (e.target as Element | null)?.closest('button');
    if (!item || item.parentElement !== track || !isItem(item) || item.disabled || !placed || lens.hidden) return;
    const left = track.getBoundingClientRect().left + track.clientLeft;
    const at = e.clientX - left;
    // Grabbed the lens itself: keep the spot under the finger. Elsewhere: it will come to the finger.
    const on = at >= x.value && at <= x.value + w.value;
    grab = { id: e.pointerId, startX: e.clientX, startY: e.clientY, offset: on ? at - x.value : w.value / 2, dragging: false, speed: new VelocityTracker() };
    grab.speed.add(e.timeStamp, e.clientX, e.clientY);
    if (on) { setLift(true); loop.start(); }
  };
  const move = (e: PointerEvent) => {
    if (!grab || e.pointerId !== grab.id) return;
    grab.speed.add(e.timeStamp, e.clientX, e.clientY);
    const dx = e.clientX - grab.startX;
    if (!grab.dragging) {
      if (Math.abs(dx) < DRAG_THRESHOLD || Math.abs(dx) < Math.abs(e.clientY - grab.startY)) return;
      grab.dragging = true;
      track.dataset.gliding = '';
      setLift(true);
      haptic('light');
    }
    const all = items();
    if (!row(all)) return cancel();
    const first = boxOf(all[0]!);
    const last = boxOf(all[all.length - 1]!);
    const left = track.getBoundingClientRect().left + track.clientLeft - pull.value;
    const raw = e.clientX - left - grab.offset;
    const max = last.x + last.w - w.value;
    x.to(bounded(raw, first.x, max, 40), FOLLOW);
    const over = raw < first.x ? raw - first.x : raw > max ? raw - max : 0;
    pull.to(rubberBand(over, 14), FOLLOW);
    const under = nearest(all, x.target + w.value / 2);
    w.to(boxOf(under).w, MOVE);
    loop.start();
  };
  const nearest = (all: HTMLButtonElement[], center: number) =>
    all.reduce((best, el) => {
      const d = (n: HTMLElement) => Math.abs(n.offsetLeft + n.offsetWidth / 2 - center);
      return !el.disabled && (best.disabled || d(el) < d(best)) ? el : best;
    }, all[0]!);
  const up = (e: PointerEvent) => {
    if (!grab || e.pointerId !== grab.id) return;
    const all = items();
    if (e.type === 'pointercancel' || (grab.dragging && !row(all))) return cancel();
    const { dragging, speed } = grab;
    grab = null;
    delete track.dataset.gliding;
    if (!dragging) {
      settleTimer = window.setTimeout(() => { setLift(false); loop.start(); }, SETTLE_MS);
      return;
    }
    const v = speed.read(e.timeStamp).x;
    const goal = nearest(all, x.value + w.value / 2 + project(v));
    if (!isActive(goal)) {
      haptic('snap');
      goal.click();
    }
    // The browser may still send its own click to whatever sits under the finger.
    swallow = true;
    window.setTimeout(() => { swallow = false; }, 0);
    settle(v);
  };
  const click = (e: MouseEvent) => {
    if (!swallow || e.detail === 0) return; // detail 0: keyboard or code, never the drag's leftover
    swallow = false;
    e.stopPropagation();
    e.preventDefault();
  };

  track.addEventListener('pointerdown', down);
  track.addEventListener('click', click, true);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
  window.addEventListener('blur', cancel);

  let queued = 0;
  const later = () => {
    if (queued) return;
    queued = requestAnimationFrame(() => { queued = 0; if (!grab?.dragging) settle(); });
  };
  const watch = new MutationObserver((records) => {
    if (records.some((r) => r.target !== lens && r.target !== track)) return later();
    if (records.some((r) => r.type === 'childList')) later();
  });
  watch.observe(track, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-current', 'aria-checked', 'aria-selected', 'aria-pressed'] });
  const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    // A resize is not a gesture: stay glued instead of sliding.
    if (grab) cancel();
    const active = items().find(isActive);
    if (!active) return settle();
    const b = boxOf(active);
    if (Math.abs(b.x - x.target) > 0.5 || Math.abs(b.w - w.target) > 0.5 || Math.abs(b.h - h.target) > 0.5 || lens.hidden) { placed = false; settle(); }
  });
  resized?.observe(track);
  settle();

  return () => {
    window.clearTimeout(settleTimer);
    cancelAnimationFrame(queued);
    loop.stop();
    watch.disconnect();
    resized?.disconnect();
    track.removeEventListener('pointerdown', down);
    track.removeEventListener('click', click, true);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    window.removeEventListener('blur', cancel);
    track.style.translate = '';
    delete track.dataset.glide;
    delete track.dataset.gliding;
    lens.remove();
  };
}
