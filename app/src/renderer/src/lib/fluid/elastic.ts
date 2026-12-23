// S385: things give when pulled and spring back when let go.
// - Buttons and chips: a few px toward the finger, stretched along the pull, lit from under it.
// - Dialogs: grab the title area; the sheet follows with growing resistance, then returns.

import { haptic } from '@/lib/haptics';
import { motionReduced } from '@/lib/motion';
import { FOLLOW, Loop, RELEASE, rubberBand, Spring, VelocityTracker, type SpringSpec } from './physics';

export const ELASTIC_BUTTONS = '.btn, .icon-btn, .partner-chip, .target-chip, .effort-chip, .cmd-pill';
const NOT_BUTTONS = '[data-glide], [role="switch"], :disabled';
const CONTROLS = 'button, a, input, textarea, select, label, summary, [contenteditable], [role="button"], [role="slider"]';
const HANDLE_PX = 64;

class Pulled {
  readonly x = new Spring(0);
  readonly y = new Spring(0);
  private readonly loop: Loop;

  constructor(readonly el: HTMLElement, private readonly stretch: number, done: () => void) {
    this.loop = new Loop((dt) => {
      const a = this.x.step(dt);
      const b = this.y.step(dt);
      if (!a && !b && this.x.target === 0 && this.y.target === 0) {
        this.clear();
        done();
        return false;
      }
      this.draw();
      return a || b;
    });
  }

  to(x: number, y: number, spec: SpringSpec, v?: { x: number; y: number }): void {
    this.x.to(x, spec, v?.x);
    this.y.to(y, spec, v?.y);
    this.loop.start();
  }

  private draw(): void {
    const { el, stretch } = this;
    el.style.translate = `${this.x.value.toFixed(2)}px ${this.y.value.toFixed(2)}px`;
    if (!stretch) return;
    const sx = Math.abs(this.x.value) * stretch;
    const sy = Math.abs(this.y.value) * stretch;
    el.style.scale = `${(1 + sx - sy * 0.5).toFixed(4)} ${(1 + sy - sx * 0.5).toFixed(4)}`;
  }

  clear(): void {
    this.loop.stop();
    this.el.style.translate = '';
    this.el.style.scale = '';
  }
}

export function installElastic(doc: Document = document, buttons: string = ELASTIC_BUTTONS): () => void {
  const live = new Map<HTMLElement, Pulled>();
  let grab: { pulled: Pulled; id: number; x: number; y: number; fromX: number; fromY: number; sheet: boolean; moved: boolean; speed: VelocityTracker } | null = null;

  const pick = (el: HTMLElement, stretch: number) => {
    let p = live.get(el);
    if (!p) {
      p = new Pulled(el, stretch, () => live.delete(el));
      live.set(el, p);
    }
    return p;
  };

  /** Spring back without a throw: a second finger, or the window lost focus mid-pull. */
  const cancel = () => {
    if (!grab) return;
    const { pulled, moved } = grab;
    grab = null;
    delete pulled.el.dataset.pulling;
    if (moved || pulled.x.value !== 0 || pulled.y.value !== 0) pulled.to(0, 0, RELEASE);
    else live.delete(pulled.el);
  };

  const down = (e: PointerEvent) => {
    cancel();
    if (e.button !== 0 || motionReduced() || !(e.target instanceof Element)) return;
    const button = e.target.closest<HTMLElement>(buttons);
    let sheet: HTMLElement | null = null;
    if (!button && !e.target.closest(CONTROLS)) {
      sheet = e.target.closest<HTMLElement>('.modal');
      if (sheet && !e.target.closest('.modal-title') && e.clientY - sheet.getBoundingClientRect().top > HANDLE_PX) sheet = null;
    }
    const el = button && !button.matches(NOT_BUTTONS) && !button.closest('[data-glide]') ? button : sheet;
    if (!el) return;
    if (button) {
      const r = el.getBoundingClientRect();
      el.style.setProperty('--px', `${(e.clientX - r.left).toFixed(0)}px`);
      el.style.setProperty('--py', `${(e.clientY - r.top).toFixed(0)}px`);
    }
    const pulled = pick(el, sheet ? 0 : 0.012);
    grab = { pulled, id: e.pointerId, x: e.clientX, y: e.clientY, fromX: pulled.x.value, fromY: pulled.y.value, sheet: !!sheet, moved: false, speed: new VelocityTracker() };
    grab.speed.add(e.timeStamp, e.clientX, e.clientY);
  };
  const move = (e: PointerEvent) => {
    if (!grab || e.pointerId !== grab.id) return;
    grab.speed.add(e.timeStamp, e.clientX, e.clientY);
    const dx = e.clientX - grab.x;
    const dy = e.clientY - grab.y;
    if (!grab.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      grab.moved = true;
      if (grab.sheet) {
        grab.pulled.el.dataset.pulling = '';
        haptic('light');
      }
    }
    // Sheets travel far; small controls only lean toward the finger.
    const reach = grab.sheet ? 320 : 14;
    const give = grab.sheet ? 0.8 : 0.3;
    grab.pulled.to(grab.fromX + rubberBand(dx, reach, give), grab.fromY + rubberBand(dy, reach, give), FOLLOW);
  };
  const up = (e: PointerEvent) => {
    if (!grab || e.pointerId !== grab.id) return;
    const { pulled, sheet, moved, speed } = grab;
    grab = null;
    delete pulled.el.dataset.pulling;
    if (!moved && pulled.x.value === 0 && pulled.y.value === 0) {
      live.delete(pulled.el);
      return;
    }
    const v = sheet ? speed.read(e.timeStamp) : undefined;
    pulled.to(0, 0, sheet ? { damping: 0.68, response: 0.42 } : RELEASE, v && { x: v.x * 0.5, y: v.y * 0.5 });
  };

  const win = doc.defaultView ?? window;
  doc.addEventListener('pointerdown', down);
  win.addEventListener('pointermove', move);
  win.addEventListener('pointerup', up);
  win.addEventListener('pointercancel', up);
  win.addEventListener('blur', cancel);
  return () => {
    doc.removeEventListener('pointerdown', down);
    win.removeEventListener('pointermove', move);
    win.removeEventListener('pointerup', up);
    win.removeEventListener('pointercancel', up);
    win.removeEventListener('blur', cancel);
    if (grab) delete grab.pulled.el.dataset.pulling;
    grab = null;
    for (const p of live.values()) p.clear();
    live.clear();
  };
}
