// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyTheme, readTheme, useThemeChoice, writeTheme } from '@/lib/theme';
import { useSystemTheme } from '@/lib/useDevice';

let osDark = false;
let changed: (() => void) | undefined;
beforeEach(() => {
  osDark = false;
  localStorage.clear();
  delete document.documentElement.dataset['theme'];
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return osDark; },
    addEventListener: (_: string, fn: () => void) => { changed = fn; },
    removeEventListener: () => undefined,
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Probe() {
  const choice = useThemeChoice();
  return <button onClick={() => writeTheme('dark')}>{`${choice}/${useSystemTheme()}`}</button>;
}
const shown = () => document.documentElement.dataset['theme'];

it('follows the system until a theme is chosen, then ignores it', () => {
  render(<Probe />);
  expect(shown()).toBe('light');
  act(() => { osDark = true; changed?.(); });
  expect(shown()).toBe('dark');
  act(() => { osDark = false; changed?.(); });
  fireEvent.click(screen.getByRole('button'));
  expect(shown()).toBe('dark');
  expect(readTheme()).toBe('dark');
  act(() => writeTheme('light'));
  act(() => { osDark = true; changed?.(); });
  expect(shown()).toBe('light');
  act(() => writeTheme('system'));
  expect(shown()).toBe('dark');
});

it('takes over a change made in another window', () => {
  render(<Probe />);
  act(() => {
    localStorage.setItem('tellurion.theme', 'dark');
    window.dispatchEvent(new StorageEvent('storage', { key: 'tellurion.theme' }));
  });
  expect(shown()).toBe('dark');
});

it('sets a chosen theme before the first render and ignores unknown values', () => {
  localStorage.setItem('tellurion.theme', 'neon');
  applyTheme();
  expect(shown()).toBeUndefined();
  localStorage.setItem('tellurion.theme', 'dark');
  applyTheme();
  expect(shown()).toBe('dark');
});
