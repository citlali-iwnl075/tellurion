import { useSyncExternalStore } from 'react';

/**
 * S158 (#127): "reduce motion" preference.
 * The OS setting already applies through CSS (@media prefers-reduced-motion);
 * the Settings -> Appearance switch adds data-motion="reduce" on <html> so the
 * same CSS rules also apply when Windows is not set to reduce animations.
 */
const MOTION_KEY = 'tellurion.motion';
export const REDUCE_QUERY = '(prefers-reduced-motion: reduce)';

/** Manual switch: true when the user turned it on in Settings. */
export function readMotionReduce(): boolean {
  try {
    return localStorage.getItem(MOTION_KEY) === 'reduce';
  } catch {
    return false;
  }
}

/** OS / browser preference (Windows "reduce animations"). */
export function osReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(REDUCE_QUERY).matches;
  } catch {
    return false;
  }
}

/** Mirror the manual switch onto <html data-motion="reduce">; call once at startup. */
export function applyMotion(): void {
  if (typeof document === 'undefined') return;
  if (readMotionReduce()) document.documentElement.dataset.motion = 'reduce';
  else delete document.documentElement.dataset.motion;
}

export function writeMotionReduce(on: boolean): void {
  try {
    if (on) localStorage.setItem(MOTION_KEY, 'reduce');
    else localStorage.removeItem(MOTION_KEY);
  } catch {
    // Storage full or disabled: keep the in-memory state, the setting just won't stick.
  }
  applyMotion();
  emit();
}

/** CSS follows the media query and the data attribute; JS animations ask this. */
export function motionReduced(): boolean {
  return readMotionReduce() || osReducedMotion();
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function onStorage(e: StorageEvent): void {
  if (e.key === null || e.key === MOTION_KEY) {
    applyMotion();
    emit();
  }
}

function mediaQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  try {
    return window.matchMedia(REDUCE_QUERY);
  } catch {
    return null;
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    if (listeners.size === 1) mediaQuery()?.addEventListener?.('change', emit);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
      mediaQuery()?.removeEventListener?.('change', emit);
    }
  };
}

/** Subscribe to manual + OS reduced-motion changes (for JS animation loops). */
export function subscribeMotion(fn: () => void): () => void {
  return subscribe(fn);
}

/** Settings switch state: [manual preference, setter]. */
export function useMotionReduce(): [boolean, (on: boolean) => void] {
  const reduce = useSyncExternalStore(subscribe, readMotionReduce, () => false);
  return [reduce, writeMotionReduce];
}

/** True while the OS asks for reduced motion; the Settings switch shows as on and disabled. */
export function useOsReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, osReducedMotion, () => false);
}
