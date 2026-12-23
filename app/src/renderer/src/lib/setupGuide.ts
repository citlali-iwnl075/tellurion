import { useSyncExternalStore } from 'react';

// The setup assistant: a first-run walk-through that pops up once, takes the user
// through the basic settings, then steps aside. Settings has a button to run it again.

const DONE_KEY = 'tellurion.setupDone';

let open = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export function isSetupDone(): boolean {
  try {
    return globalThis.localStorage?.getItem(DONE_KEY) === '1';
  } catch {
    return false;
  }
}

export function openSetupGuide() {
  open = true;
  emit();
}

/** Closing in any way (finish, skip, Esc) counts as done, so it never nags on the next launch. */
export function closeSetupGuide() {
  open = false;
  try {
    globalThis.localStorage?.setItem(DONE_KEY, '1');
  } catch {
    // Private mode or storage full: it may show once more next time, which is harmless.
  }
  emit();
}

/** For tests. */
export function resetSetupGuide() {
  open = false;
  globalThis.localStorage?.removeItem(DONE_KEY);
  emit();
}

export function useSetupGuideOpen(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => open,
  );
}

/**
 * Should the guide open by itself on start? Only in the real app and only the first time.
 * `?guide=off` keeps it shut (automated screenshots), `?guide=open` forces it (its own screenshot).
 */
export function shouldAutoOpen(isRealApp: boolean, search: string): boolean {
  const param = new URLSearchParams(search).get('guide');
  if (param === 'off') return false;
  if (param === 'open') return true;
  return isRealApp && !isSetupDone();
}
