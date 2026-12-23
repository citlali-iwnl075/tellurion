import { useSyncExternalStore } from 'react';

/** S475: follow the system, or stay light / dark. Every window of the app shares the stored choice. */
export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'tellurion.theme';
const listeners = new Set<() => void>();

export function readTheme(): ThemeChoice {
  try {
    const value = localStorage.getItem(KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

export function writeTheme(choice: ThemeChoice): void {
  try {
    if (choice === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch {
    // Storage full or disabled: the choice cannot be kept.
  }
  for (const fn of listeners) fn();
}

/** Before the first render, so the launch mark already has the chosen colours. */
export function applyTheme(): void {
  const choice = readTheme();
  if (choice !== 'system') document.documentElement.dataset['theme'] = choice;
}

function onStorage(e: StorageEvent): void {
  if (e.key === null || e.key === KEY) for (const fn of listeners) fn();
}

function subscribe(fn: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('storage', onStorage);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) window.removeEventListener('storage', onStorage);
  };
}

export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, readTheme, () => 'system');
}
