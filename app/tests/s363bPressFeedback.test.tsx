import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { I18nProvider } from '@/i18n';
import { BottomNav } from '@/components/Navigation';

afterEach(() => {
  cleanup();
  Object.defineProperty(navigator, 'vibrate', { value: undefined, configurable: true });
});

it('buzzes lightly when switching pages from the bottom nav, not when tapping the current page', () => {
  const vibrate = vi.fn(() => true);
  Object.defineProperty(navigator, 'vibrate', { value: vibrate, configurable: true });
  const go = vi.fn();
  render(<I18nProvider locale="zh-CN"><BottomNav screen="home" onNavigate={go} teamBadge={0} /></I18nProvider>);
  const nav = screen.getByRole('navigation');
  const [home, team] = nav.querySelectorAll('button');
  fireEvent.click(home);
  expect(vibrate).not.toHaveBeenCalled();
  fireEvent.click(team);
  expect(vibrate).toHaveBeenCalledTimes(1);
  expect(go).toHaveBeenLastCalledWith('team');
});

it('turns the press spring off for reduced motion (system and in-app setting)', () => {
  const css = readFileSync(join(__dirname, '../src/renderer/src/styles/pressFeedback.css'), 'utf8');
  expect(css).toMatch(/prefers-reduced-motion: reduce/);
  expect(css).toMatch(/html\[data-motion="reduce"\][^{]*:active[^{]*\{ transform: none; \}/);
});
