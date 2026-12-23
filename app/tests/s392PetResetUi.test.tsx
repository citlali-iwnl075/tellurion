// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PetWidget } from '@/components/Pet';
import { PET_POS_KEY, resetPetPosition, usePetInlineDrag } from '@/lib/petInlineDrag';
import { SettingsScreen } from '@/screens/SettingsScreen';

function Inline() {
  const anchor = usePetInlineDrag();
  return <div ref={anchor} data-testid="anchor"><PetWidget defaultOpen mode="inline" onOpen={vi.fn()} onHide={vi.fn()} /></div>;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(PET_POS_KEY, JSON.stringify({ side: 'left', bottom: 95 }));
});
afterEach(() => {
  cleanup();
  delete window.tellurion;
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('preserves the chosen position until reset from the open panel, then springs back to CSS defaults', () => {
  render(<I18nProvider locale="zh-CN"><Inline /></I18nProvider>);
  const el = screen.getByTestId('anchor');
  expect(el.style.bottom).toBe('95px');
  expect(el.dataset.side).toBe('left');
  fireEvent.click(screen.getByRole('button', { name: '恢复默认位置' }));
  expect(localStorage.getItem(PET_POS_KEY)).toBeNull();
  expect(el.style.bottom).toBe('');
  expect(el.dataset.side).toBe('right');
  expect(el.classList.contains('pet-snapping')).toBe(true);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('resets from Appearance even if hidden; the visibility setting does not change', () => {
  render(<I18nProvider locale="zh-CN"><SettingsScreen /></I18nProvider>);
  fireEvent.click(screen.getByRole('button', { name: '外观' }));
  const toggle = screen.getByRole('switch', { name: /桌宠/ });
  if (toggle.getAttribute('aria-checked') === 'true') fireEvent.click(toggle);
  expect(localStorage.getItem(PET_POS_KEY)).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '恢复默认位置' }));
  expect(localStorage.getItem(PET_POS_KEY)).toBeNull();
  expect(toggle.getAttribute('aria-checked')).toBe('false');
});

it('honours both system and application reduced motion without touching another window’s inline position', () => {
  const resetPosition = vi.fn();
  window.tellurion = { pet: { resetPosition } } as never;
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  resetPetPosition();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  localStorage.setItem('tellurion.motion', 'reduce');
  resetPetPosition();
  localStorage.removeItem('tellurion.motion');
  resetPetPosition();
  expect(resetPosition.mock.calls).toEqual([[true], [true], [false]]);
  expect(localStorage.getItem(PET_POS_KEY)).not.toBeNull();
});

it('skips the inline spring when reduced motion is enabled', () => {
  localStorage.setItem('tellurion.motion', 'reduce');
  render(<I18nProvider locale="zh-CN"><Inline /></I18nProvider>);
  fireEvent.click(screen.getByRole('button', { name: '恢复默认位置' }));
  expect(screen.getByTestId('anchor').classList.contains('pet-snapping')).toBe(false);
});
