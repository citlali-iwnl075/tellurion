import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { applyGlass, readGlass, subscribeGlass, writeGlass } from '@/lib/glass';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

const ui = (locale: 'zh-CN' | 'zh-TW' | 'en' | 'ja' = 'zh-CN') => {
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>,
  );
  fireEvent.click(document.querySelector('[data-settings-category="appearance"]')!);
};

describe('liquid glass preference (S188 #143)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.glass;
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    delete window.tellurion;
    delete document.documentElement.dataset.glass;
  });

  it('defaults to off and mirrors the saved switch onto <html data-glass="on">', () => {
    expect(readGlass()).toBe(false);
    expect(document.documentElement.dataset.glass).toBeUndefined();

    writeGlass(true);
    expect(localStorage.getItem('tellurion.glass')).toBe('on');
    expect(document.documentElement.dataset.glass).toBe('on');

    // Startup restore reads the stored value.
    delete document.documentElement.dataset.glass;
    applyGlass();
    expect(document.documentElement.dataset.glass).toBe('on');

    writeGlass(false);
    expect(localStorage.getItem('tellurion.glass')).toBeNull();
    expect(document.documentElement.dataset.glass).toBeUndefined();
    expect(readGlass()).toBe(false);
  });

  it('notifies subscribers and follows storage events from other windows', () => {
    let calls = 0;
    const stop = subscribeGlass(() => {
      calls += 1;
    });
    writeGlass(true);
    expect(calls).toBe(1);
    expect(document.documentElement.dataset.glass).toBe('on');

    // Another window turned it off: the storage event re-applies the attribute.
    localStorage.removeItem('tellurion.glass');
    window.dispatchEvent(new StorageEvent('storage', { key: 'tellurion.glass' }));
    expect(document.documentElement.dataset.glass).toBeUndefined();
    expect(calls).toBe(2);

    // Unrelated keys are ignored.
    window.dispatchEvent(new StorageEvent('storage', { key: 'tellurion.motion' }));
    expect(calls).toBe(2);

    stop();
    writeGlass(true);
    expect(calls).toBe(2);
    writeGlass(false);
  });

  it('works in a plain browser preview without the desktop bridge', () => {
    delete window.tellurion;
    writeGlass(true);
    expect(document.documentElement.dataset.glass).toBe('on');
    expect(localStorage.getItem('tellurion.glass')).toBe('on');
    writeGlass(false);
    expect(document.documentElement.dataset.glass).toBeUndefined();
  });

  it('Settings switch toggles the preference', () => {
    ui();
    const sw = screen.getByRole('switch', { name: '液态玻璃' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.getAttribute('aria-disabled')).toBeNull();
    fireEvent.click(sw);
    expect(localStorage.getItem('tellurion.glass')).toBe('on');
    expect(document.documentElement.dataset.glass).toBe('on');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    expect(localStorage.getItem('tellurion.glass')).toBeNull();
    expect(document.documentElement.dataset.glass).toBeUndefined();
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  it('starts checked when the preference was saved earlier', () => {
    localStorage.setItem('tellurion.glass', 'on');
    applyGlass();
    ui();
    const sw = screen.getByRole('switch', { name: '液态玻璃' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.dataset.glass).toBe('on');
  });

  it('is searchable from the settings search box and explains the GPU cost', () => {
    ui();
    const box = screen.getByRole('searchbox', { name: /搜索设置项|Search settings/ });
    fireEvent.change(box, { target: { value: '玻璃' } });
    expect(screen.getByText('液态玻璃')).toBeTruthy();
    expect(screen.getByText('半透明的卡片和缓慢流动的背景，会多用一些显卡')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });

  it('has a switch label and hint in all four languages', () => {
    const all: Array<[string, Record<string, string>]> = [
      ['zh-CN', zhCN as unknown as Record<string, string>],
      ['zh-TW', zhTW as unknown as Record<string, string>],
      ['en', en as unknown as Record<string, string>],
      ['ja', ja as unknown as Record<string, string>],
    ];
    for (const [name, messages] of all) {
      expect(typeof messages['settings.glass.show'], name).toBe('string');
      expect(messages['settings.glass.show'].length, name).toBeGreaterThan(0);
      expect(typeof messages['settings.glass.hint'], name).toBe('string');
      expect(messages['settings.glass.hint'].length, name).toBeGreaterThan(0);
    }
    ui('en');
    expect(screen.getByRole('switch', { name: 'Liquid glass' })).toBeTruthy();
  });

  it('matches the existing glass CSS selector without touching the stylesheet', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');
    expect(css).toContain('html[data-glass="on"]');
    writeGlass(true);
    expect(document.documentElement.outerHTML).toContain('data-glass="on"');
    writeGlass(false);
    expect(document.documentElement.outerHTML).not.toContain('data-glass="on"');
  });
});
