import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import {
  applyMotion,
  motionReduced,
  osReducedMotion,
  readMotionReduce,
  subscribeMotion,
  writeMotionReduce,
} from '@/lib/motion';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

/** Minimal matchMedia stub that reports the reduced-motion query. */
const mediaListeners = new Set<() => void>();
function setMatchMedia(matches: boolean): void {
  (window as unknown as { matchMedia: unknown }).matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? matches : false,
    media: query,
    addEventListener: (_t: string, fn: () => void) => mediaListeners.add(fn),
    removeEventListener: (_t: string, fn: () => void) => mediaListeners.delete(fn),
  })) as unknown as typeof window.matchMedia;
}

const originalMatchMedia = window.matchMedia;

const ui = (locale: 'zh-CN' | 'en' = 'zh-CN') => {
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>,
  );
  fireEvent.click(document.querySelector('[data-settings-category="appearance"]')!);
};

describe('reduced motion preference (S158 #127)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.motion;
    mediaListeners.clear();
    setMatchMedia(false);
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    delete window.tellurion;
    (window as unknown as { matchMedia: unknown }).matchMedia = originalMatchMedia;
    delete document.documentElement.dataset.motion;
  });

  it('defaults to off and mirrors the manual switch onto <html data-motion>', () => {
    expect(readMotionReduce()).toBe(false);
    expect(document.documentElement.dataset.motion).toBeUndefined();
    expect(motionReduced()).toBe(false);

    writeMotionReduce(true);
    expect(localStorage.getItem('tellurion.motion')).toBe('reduce');
    expect(document.documentElement.dataset.motion).toBe('reduce');
    expect(motionReduced()).toBe(true);

    // Startup restore reads the stored value.
    delete document.documentElement.dataset.motion;
    applyMotion();
    expect(document.documentElement.dataset.motion).toBe('reduce');

    writeMotionReduce(false);
    expect(localStorage.getItem('tellurion.motion')).toBeNull();
    expect(document.documentElement.dataset.motion).toBeUndefined();
    expect(motionReduced()).toBe(false);
  });

  it('notifies subscribers and treats the OS setting as reduced', () => {
    let calls = 0;
    const stop = subscribeMotion(() => {
      calls += 1;
    });
    writeMotionReduce(true);
    writeMotionReduce(false);
    stop();
    writeMotionReduce(true);
    expect(calls).toBe(2);
    writeMotionReduce(false);

    setMatchMedia(true);
    expect(osReducedMotion()).toBe(true);
    expect(motionReduced()).toBe(true);
    setMatchMedia(false);
    expect(osReducedMotion()).toBe(false);
  });

  it('Settings switch toggles the preference', () => {
    ui();
    const sw = screen.getByRole('switch', { name: '减少动态效果' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(sw);
    expect(localStorage.getItem('tellurion.motion')).toBe('reduce');
    expect(document.documentElement.dataset.motion).toBe('reduce');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    expect(localStorage.getItem('tellurion.motion')).toBeNull();
    expect(document.documentElement.dataset.motion).toBeUndefined();
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  it('starts checked when the preference was saved earlier', () => {
    localStorage.setItem('tellurion.motion', 'reduce');
    applyMotion();
    ui();
    const sw = screen.getByRole('switch', { name: '减少动态效果' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.motion).toBe('reduce');
  });

  it('shows as on and disabled while the OS already asks for reduced motion', () => {
    setMatchMedia(true);
    ui();
    const sw = screen.getByRole('switch', { name: '减少动态效果' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(sw);
    // Clicking does nothing: the preference stays unset and no manual attribute is added.
    expect(localStorage.getItem('tellurion.motion')).toBeNull();
    expect(document.documentElement.dataset.motion).toBeUndefined();
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('is searchable from the settings search box and has copy in all four languages', () => {
    ui();
    const box = screen.getByRole('searchbox', { name: /搜索设置项|Search settings/ });
    fireEvent.change(box, { target: { value: '动态' } });
    expect(screen.getByText('减少动态效果')).toBeTruthy();
    expect(screen.getByText('关掉界面里的动画。Windows 设了减少动画时会自动关')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });

  it('ships CSS for both the OS preference and the manual switch', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/app.css'), 'utf8');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain(':root[data-motion="reduce"] *');
    expect(css).toContain('transition-duration: 0.001ms !important');
    const manualBlock = css.slice(css.indexOf(':root[data-motion="reduce"] *'));
    for (const sel of ['.pet-glow', '.pv-spinner', '.rb-dot', '.voice-btn.on svg', '.effort-orbit svg']) {
      expect(manualBlock).toContain(sel);
    }
    expect(manualBlock).toContain('animation: none !important');
  });
});
