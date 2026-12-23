import { useSyncExternalStore } from 'react';

/**
 * S188 (#143): "liquid glass" preference.
 * The glass styles in tellurion.css only match html[data-glass="on"];
 * the Settings -> Appearance switch mirrors the stored preference onto <html>.
 */
const GLASS_KEY = 'tellurion.glass';

/** True when the user turned liquid glass on in Settings. */
export function readGlass(): boolean {
  try {
    return localStorage.getItem(GLASS_KEY) === 'on';
  } catch {
    return false;
  }
}

/** Mirror the switch onto <html data-glass="on">; call once at startup. */
export function applyGlass(): void {
  if (typeof document === 'undefined') return;
  if (readGlass()) document.documentElement.dataset.glass = 'on';
  else delete document.documentElement.dataset.glass;
}

export function writeGlass(on: boolean): void {
  try {
    if (on) localStorage.setItem(GLASS_KEY, 'on');
    else localStorage.removeItem(GLASS_KEY);
  } catch {
    // Storage full or disabled: keep the in-memory state, the setting just won't stick.
  }
  applyGlass();
  emit();
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

function onStorage(e: StorageEvent): void {
  if (e.key === null || e.key === GLASS_KEY) {
    applyGlass();
    emit();
  }
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

/** Subscribe to preference changes (switch, other windows via the storage event). */
export function subscribeGlass(fn: () => void): () => void {
  return subscribe(fn);
}

/** Settings switch state: [preference, setter]. */
export function useGlass(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribe, readGlass, () => false);
  return [on, writeGlass];
}
