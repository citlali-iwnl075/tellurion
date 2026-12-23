/**
 * Imperative animation + pointer engine behind {@link EffortSlider}.
 *
 * Per-frame state (knob position, smoothed heat, particles) lives in refs and
 * is written straight to the DOM / canvas, so dragging and the particle loop
 * never re-render React. React only hears about level changes.
 *
 * Budget rules from the spec: cap at 60 fps even on high-refresh screens,
 * pause while the document is hidden or the track is off-screen, and under
 * `prefers-reduced-motion` stop the loop and paint a static gradient.
 */

import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import type { EffortBrand } from './effortBrands';
import { createEffortPainter, type EffortPainter } from './effortPainters';
import { motionReduced, subscribeMotion } from '@/lib/motion';

const FRAME_MS = 1000 / 60;
const SNAP_MS = 320;
const FAST_BOOST = 1.5;
/** Pointer-down within this distance of the knob grabs it without jumping. */
const KNOB_GRAB_RADIUS = 17;

export type EffortEngineOptions = {
  brand: EffortBrand;
  levelCount: number;
  /** Level the knob rests on (local, possibly optimistic, selection). */
  selectedIndex: number;
  /** Level currently under the knob (differs from selected while dragging). */
  shownIndex: number;
  /** Index whose level gets the GPT lightning effect, or -1. */
  lightningIndex: number;
  fast: boolean;
  disabled: boolean;
  /** The knob crossed into another level while dragging. */
  onScrub: (index: number) => void;
  /** The pointer was released (or cancelled) on a level. */
  onRelease: (index: number) => void;
};

type EngineState = {
  painter: EffortPainter;
  width: number;
  height: number;
  knobX: number;
  startX: number;
  /** Snap animation progress, 1 = settled. */
  snap: number;
  target: number;
  pointer: number | null;
  offset: number;
  scrubIndex: number;
  heat: number;
  special: number;
  lightning: number;
  boost: number;
  elapsed: number;
  lastTime: number;
  nextPaint: number;
  frame: number;
  visible: boolean;
  reduce: boolean;
  glow: string;
};

const clamp = (x: number, min: number, max: number) => Math.max(min, Math.min(max, x));

export function useEffortSliderEngine(options: EffortEngineOptions) {
  const trackRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  // Latest props for the animation loop, which outlives individual renders.
  const live = useRef(options);
  live.current = options;

  const stateRef = useRef<EngineState | null>(null);
  if (!stateRef.current) {
    const last = Math.max(1, options.levelCount - 1);
    stateRef.current = {
      painter: createEffortPainter(options.brand),
      width: 0,
      height: 0,
      knobX: 0,
      startX: 0,
      snap: 1,
      target: options.selectedIndex,
      pointer: null,
      offset: 0,
      scrubIndex: options.selectedIndex,
      heat: options.selectedIndex / last,
      special: 0,
      lightning: 0,
      boost: options.fast ? FAST_BOOST : 1,
      elapsed: 0,
      lastTime: 0,
      nextPaint: 0,
      frame: 0,
      visible: true,
      reduce: false,
      glow: '',
    };
  }
  const s = stateRef.current;

  const lastIndex = () => Math.max(0, live.current.levelCount - 1);

  const center = (index: number) => {
    const last = lastIndex();
    if (last === 0) return s.height / 2;
    return s.height / 2 + (index * (s.width - s.height)) / last;
  };

  const place = (x: number) => {
    s.knobX = clamp(x, s.height / 2, Math.max(s.height / 2, s.width - s.height / 2));
    trackRef.current?.style.setProperty('--effort-knob-x', `${s.knobX}px`);
    if (fillRef.current) fillRef.current.style.width = `${s.knobX + s.height / 2}px`;
  };

  const goals = () => {
    const { shownIndex, lightningIndex } = live.current;
    const last = lastIndex();
    const span = s.width - s.height;
    return {
      heat: span > 0 ? clamp((s.knobX - s.height / 2) / span, 0, 1) : 0,
      special: last > 0 && shownIndex === last ? 1 : 0,
      lightning: shownIndex === lightningIndex ? 1 : 0,
    };
  };

  const paint = (dt: number, animate: boolean) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !s.width) return;
    const ratio = canvas.width / s.width;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, s.width, s.height);
    s.painter.paint({
      ctx,
      width: s.width,
      height: s.height,
      knobX: s.knobX,
      fillRight: s.knobX + s.height / 2,
      heat: s.heat,
      special: s.special,
      lightning: s.lightning,
      dt: dt / 1000,
      elapsed: s.elapsed,
      speedBoost: s.boost,
      animate,
    });
    const glow = s.painter.glow(s.heat, s.special);
    if (glow !== s.glow && fillRef.current) {
      s.glow = glow;
      fillRef.current.style.boxShadow = glow;
    }
  };

  const scheduleRef = useRef<() => void>(() => {});

  const animate = (now: number) => {
    s.frame = 0;
    // High-refresh screens can ask for several frames per 60 Hz step.
    if (now + 0.5 < s.nextPaint) {
      scheduleRef.current();
      return;
    }
    s.nextPaint = (now - s.nextPaint >= FRAME_MS ? now : s.nextPaint) + FRAME_MS;
    const dt = s.lastTime ? Math.min(now - s.lastTime, 50) : 0;
    s.lastTime = now;
    s.elapsed += dt / 1000;

    if (s.snap < 1) {
      // Ease-out with a small overshoot: the knob "clicks" into its level.
      s.snap = clamp(s.snap + dt / SNAP_MS, 0, 1);
      const t = s.snap - 1;
      const ease = 1 + 1.85 * t ** 3 + 0.85 * t ** 2;
      place(s.startX + (center(s.target) - s.startX) * ease);
    }
    const goal = goals();
    const k = Math.min(1, (dt / 1000) * 8);
    s.heat += (goal.heat - s.heat) * k;
    s.special += (goal.special - s.special) * Math.min(1, (dt / 1000) * 5);
    s.lightning += (goal.lightning - s.lightning) * Math.min(1, (dt / 1000) * 5);
    s.boost += ((live.current.fast ? FAST_BOOST : 1) - s.boost) * Math.min(1, dt / 260);
    paint(dt, true);
    scheduleRef.current();
  };

  const schedule = () => {
    if (s.reduce || document.hidden || !s.visible) {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
      s.lastTime = 0;
      s.nextPaint = 0;
      if (s.reduce) {
        // Static frame: settle everything immediately and drop the particles.
        s.snap = 1;
        if (s.pointer === null) place(center(s.target));
        const goal = goals();
        s.heat = goal.heat;
        s.special = goal.special;
        s.lightning = goal.lightning;
        paint(0, false);
      }
    } else if (!s.frame && s.width) {
      s.frame = requestAnimationFrame(animate);
    }
  };
  scheduleRef.current = schedule;

  const resize = () => {
    const track = trackRef.current;
    const canvas = canvasRef.current;
    if (!track || !canvas) return;
    s.width = track.clientWidth;
    s.height = track.clientHeight;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(s.width * ratio);
    canvas.height = Math.round(s.height * ratio);
    s.snap = 1;
    place(s.pointer === null ? center(s.target) : s.knobX);
    if (s.pointer === null) s.heat = goals().heat;
    schedule();
  };

  // Lifecycle: observers, visibility, reduced-motion. Re-created per brand so
  // each skin starts with a fresh particle state.
  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    s.painter = createEffortPainter(options.brand);
    s.glow = '';
    // S158 (#127): the Settings switch stops the loop too, not only the OS preference.
    s.reduce = motionReduced();
    const onReduce = () => {
      s.reduce = motionReduced();
      scheduleRef.current();
    };
    const onVisibility = () => scheduleRef.current();
    const stopMotion = subscribeMotion(onReduce);
    document.addEventListener('visibilitychange', onVisibility);

    const sizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => resize());
    sizeObserver?.observe(track);
    const viewObserver =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(([entry]) => {
            s.visible = entry.isIntersecting;
            scheduleRef.current();
          });
    viewObserver?.observe(track);
    resize();

    return () => {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
      stopMotion();
      document.removeEventListener('visibilitychange', onVisibility);
      sizeObserver?.disconnect();
      viewObserver?.disconnect();
    };
    // resize/schedule read live refs; only the brand needs a fresh painter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.brand]);

  // Level-count changes (model switched) need new geometry; level changes
  // need a repaint under reduced motion and a running loop otherwise.
  useEffect(() => {
    resize();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.levelCount]);
  useEffect(() => {
    scheduleRef.current();
  }, [options.shownIndex, options.selectedIndex, options.fast]);

  /** Animate the knob to rest on `index`. Stable identity across renders. */
  const snapToRef = useRef((index: number) => {
    const state = stateRef.current;
    if (!state) return;
    state.target = index;
    state.scrubIndex = index;
    if (state.pointer !== null) return;
    state.startX = state.knobX;
    state.snap = 0;
    scheduleRef.current();
  });

  const scrub = (clientX: number) => {
    const track = trackRef.current;
    if (!track) return;
    place(clientX - track.getBoundingClientRect().left - s.offset);
    const last = lastIndex();
    const span = s.width - s.height;
    const index = span > 0 ? Math.round(((s.knobX - s.height / 2) * last) / span) : 0;
    if (index !== s.scrubIndex) {
      s.scrubIndex = index;
      live.current.onScrub(index);
    }
    scheduleRef.current();
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (live.current.disabled || event.button !== 0 || s.pointer !== null) return;
    const track = trackRef.current;
    if (!track) return;
    track.focus({ preventScroll: true });
    try {
      track.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic or already-released pointers cannot be captured; dragging
      // still works while the pointer stays over the track.
    }
    s.pointer = event.pointerId;
    s.snap = 1;
    const dx = event.clientX - track.getBoundingClientRect().left - s.knobX;
    s.offset = Math.abs(dx) <= KNOB_GRAB_RADIUS ? dx : 0;
    setDragging(true);
    scrub(event.clientX);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId === s.pointer) scrub(event.clientX);
  };

  const release = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerId !== s.pointer) return;
    const accepted = event.type === 'pointerup';
    if (accepted) scrub(event.clientX);
    s.pointer = null;
    setDragging(false);
    live.current.onRelease(accepted ? s.scrubIndex : live.current.selectedIndex);
  };

  return {
    trackRef,
    canvasRef,
    fillRef,
    dragging,
    snapTo: snapToRef.current,
    trackHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: release,
      onPointerCancel: release,
      onLostPointerCapture: release,
    },
  };
}
