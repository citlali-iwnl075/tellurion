// S362: the in-app capsule (phones, tablets, browser) can be pulled anywhere along the screen edge.
// It follows the finger, buzzes lightly when picked up, then springs to the nearest side and
// buzzes again when it lands. The desktop pet is its own window and is not
// affected. Position is remembered per device: `tellurion.petInline.pos.v1`.

import { useCallback, useRef } from 'react';
import { haptic } from './haptics';
import { host } from './host';
import { motionReduced } from './motion';

export const PAUSE_KEY = 'tellurion.pet.paused';
const RESET = 'tellurion:reset-pet-position';

export const PET_POS_KEY = 'tellurion.petInline.pos.v1';
const EDGE = 4;
const MOVE_THRESHOLD = 6;
const TOP_GAP = 64;

export interface PetPos {
  side: 'left' | 'right';
  /** px from the bottom of the window to the bottom of the anchor. */
  bottom: number;
}

export function readPetPos(): PetPos | null {
  try {
    const raw = JSON.parse(localStorage.getItem(PET_POS_KEY) ?? 'null') as Partial<PetPos> | null;
    if (!raw || (raw.side !== 'left' && raw.side !== 'right') || typeof raw.bottom !== 'number' || !Number.isFinite(raw.bottom)) return null;
    return { side: raw.side, bottom: Math.max(0, Math.round(raw.bottom)) };
  } catch {
    return null;
  }
}

/** Where a drop lands: nearest side, height kept inside the window. Pure for tests. */
export function snapPetPos(rect: { left: number; width: number; bottom: number; height: number }, viewport: { width: number; height: number }, minBottom: number): PetPos {
  const side = rect.left + rect.width / 2 < viewport.width / 2 ? 'left' : 'right';
  const max = Math.max(minBottom, viewport.height - rect.height - TOP_GAP);
  const bottom = Math.min(max, Math.max(minBottom, Math.round(viewport.height - rect.bottom)));
  return { side, bottom };
}

function apply(el: HTMLElement, pos: PetPos | null) {
  el.dataset.side = pos?.side ?? 'right';
  if (!pos) {
    el.style.removeProperty('left');
    el.style.removeProperty('right');
    el.style.removeProperty('bottom');
    return;
  }
  el.style.left = pos.side === 'left' ? `${EDGE}px` : 'auto';
  el.style.right = pos.side === 'right' ? `${EDGE}px` : 'auto';
  el.style.bottom = `${pos.bottom}px`;
}

export function resetPetPosition() {
  let reduced = motionReduced();
  try { reduced ||= localStorage.getItem(PAUSE_KEY) === 'true'; } catch { /* use the OS preference */ }
  const bridge = host();
  if (bridge) {
    bridge.pet.resetPosition?.(reduced);
    return;
  }
  try { localStorage.removeItem(PET_POS_KEY); } catch { /* reset for this session */ }
  window.dispatchEvent(new CustomEvent(RESET, { detail: reduced }));
}

// FLIP from the visible position to the CSS anchor. Use the capsule itself
// when resetting an open panel that changes sides.
function spring(el: HTMLElement, visual: DOMRect, target: Element = el) {
  const settled = target.getBoundingClientRect();
  el.style.transform = `translate(${visual.left - settled.left}px, ${visual.top - settled.top}px)`;
  void el.offsetWidth;
  el.classList.add('pet-snapping');
  el.style.transform = '';
  const done = () => el.classList.remove('pet-snapping');
  el.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 700);
}

/** Ref callback for `.pet-inline-anchor`. */
export function usePetInlineDrag() {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;
    apply(el, readPetPos());

    let start: { x: number; y: number; id: number; minBottom: number } | null = null;
    let dragging = false;
    let swallowClick = false;

    const down = (e: PointerEvent) => {
      if (e.button !== 0 || !(e.target as Element | null)?.closest('.pet-capsule')) return;
      // The default CSS bottom (above the phone tab bar) is the lowest a drop may land.
      // The phone app has no tab bar and starts at the top.
      const minBottom = readPetPos() || el.classList.contains('phone-capsule-anchor') ? 8 : Math.max(8, Math.round(window.innerHeight - el.getBoundingClientRect().bottom));
      start = { x: e.clientX, y: e.clientY, id: e.pointerId, minBottom };
      dragging = false;
    };
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (!dragging) {
        if (Math.hypot(dx, dy) < MOVE_THRESHOLD) return;
        dragging = true;
        el.classList.remove('pet-snapping');
        el.classList.add('pet-dragging');
        haptic('light');
      }
      el.style.transform = `translate(${dx}px, ${dy}px)`;
    };
    const up = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      const { minBottom } = start;
      start = null;
      if (!dragging) return;
      dragging = false;
      swallowClick = true;
      setTimeout(() => { swallowClick = false; }, 0);
      const visual = el.getBoundingClientRect();
      const pos = snapPetPos(visual, { width: window.innerWidth, height: window.innerHeight }, minBottom);
      el.classList.remove('pet-dragging');
      el.style.transform = '';
      apply(el, pos);
      try {
        localStorage.setItem(PET_POS_KEY, JSON.stringify(pos));
      } catch {
        /* keep for this session only */
      }
      haptic('snap');
      if (!motionReduced()) spring(el, visual);
    };
    const cancel = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      start = null;
      if (!dragging) return;
      dragging = false;
      el.classList.remove('pet-dragging');
      el.style.transform = '';
    };
    const click = (e: MouseEvent) => {
      if (!swallowClick) return;
      e.stopPropagation();
      e.preventDefault();
    };

    const reset = (e: Event) => {
      const target = el.querySelector('.pet-dock') ?? el;
      const visual = target.getBoundingClientRect();
      dragging = false;
      start = null;
      el.classList.remove('pet-dragging', 'pet-snapping');
      el.style.transform = '';
      apply(el, null);
      if (!(e as CustomEvent<boolean>).detail) spring(el, visual, target);
    };
    window.addEventListener(RESET, reset);
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    el.addEventListener('click', click, true);
    cleanup.current = () => {
      window.removeEventListener(RESET, reset);
      el.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      el.removeEventListener('click', click, true);
    };
  }, []);
}
