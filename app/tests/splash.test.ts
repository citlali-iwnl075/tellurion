import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installSplash,
  SPLASH_FADE_MS,
  SPLASH_MAX_WAIT_MS,
  SPLASH_MIN_SHOW_MS,
  SPLASH_SEEN_KEY,
  splashSkipped,
} from '@/lib/splash';

function mountSplash() {
  document.body.innerHTML =
    '<div id="tellurion-splash"><div class="ts-logo"></div><div class="ts-word">Tellurion</div></div><div id="root"></div>';
  return document.getElementById('tellurion-splash')!;
}

function go(url: string) {
  window.history.replaceState({}, '', url);
}

const origUa = navigator.userAgent;

describe('S168 #140 launch splash', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    go('/');
    delete window.__tellurionSplash;
    delete window.__tellurionSplashTiming;
    delete (navigator as { userAgent?: string }).userAgent;
  });
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
    document.body.innerHTML = '';
    go('/');
    sessionStorage.clear();
  });

  it('fades out right away when the boot already took the 0.8 s minimum', () => {
    const el = mountSplash();
    installSplash(window);
    expect(el.isConnected).toBe(true);
    vi.advanceTimersByTime(SPLASH_MIN_SHOW_MS + 100);
    window.__tellurionSplash?.();
    expect(el.classList.contains('ts-out')).toBe(true);
    vi.advanceTimersByTime(SPLASH_FADE_MS + 40);
    expect(document.getElementById('tellurion-splash')).toBeNull();
    const t = window.__tellurionSplashTiming!;
    expect(t.epochRemoved! - t.epochFade!).toBe(SPLASH_FADE_MS + 40);
  });

  it('pads a fast boot up to 0.8 s and then fades in about 0.4 s', () => {
    const el = mountSplash();
    installSplash(window);
    vi.advanceTimersByTime(200);
    window.__tellurionSplash?.();
    expect(el.classList.contains('ts-out')).toBe(false);
    vi.advanceTimersByTime(SPLASH_MIN_SHOW_MS - 200 - 1);
    expect(el.classList.contains('ts-out')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(el.classList.contains('ts-out')).toBe(true);
    expect(document.getElementById('tellurion-splash')).toBe(el);
    vi.advanceTimersByTime(SPLASH_FADE_MS + 40);
    expect(document.getElementById('tellurion-splash')).toBeNull();
    const t = window.__tellurionSplashTiming!;
    expect(t.epochFade! - t.epochShown).toBe(SPLASH_MIN_SHOW_MS);
    expect(t.epochRemoved! - t.epochShown).toBe(SPLASH_MIN_SHOW_MS + SPLASH_FADE_MS + 40);
  });

  it('works with the old fast flag: no minimum, straight to the fade', () => {
    const el = mountSplash();
    installSplash(window);
    vi.advanceTimersByTime(50);
    window.__tellurionSplash?.(true);
    expect(el.classList.contains('ts-out')).toBe(true);
    vi.advanceTimersByTime(SPLASH_FADE_MS + 40);
    expect(document.getElementById('tellurion-splash')).toBeNull();
  });

  it('ignores a second ready call (StrictMode double effect)', () => {
    const el = mountSplash();
    installSplash(window);
    vi.advanceTimersByTime(300);
    window.__tellurionSplash?.();
    window.__tellurionSplash?.();
    vi.advanceTimersByTime(SPLASH_MIN_SHOW_MS - 300);
    expect(el.classList.contains('ts-out')).toBe(true);
    vi.advanceTimersByTime(SPLASH_FADE_MS + 40);
    expect(document.getElementById('tellurion-splash')).toBeNull();
    expect(window.__tellurionSplashTiming!.epochReady).not.toBeNull();
  });

  it('skips at once when the mark is clicked', () => {
    const el = mountSplash();
    installSplash(window);
    vi.advanceTimersByTime(120);
    const hook = window.__tellurionSplash;
    el.click();
    expect(document.getElementById('tellurion-splash')).toBeNull();
    // S168 self-review (e): the hook no longer keeps the removed element alive
    expect(window.__tellurionSplash).not.toBe(hook);
    expect(typeof window.__tellurionSplash).toBe('function');
    expect(el.classList.contains('ts-out')).toBe(false);
    expect(window.__tellurionSplashTiming!.epochRemoved).not.toBeNull();
    // ready afterwards is harmless
    window.__tellurionSplash?.();
    vi.advanceTimersByTime(5000);
    expect(window.__tellurionSplashTiming!.epochFade).toBeNull();
  });

  it('shows once per window', () => {
    const first = mountSplash();
    installSplash(window);
    expect(sessionStorage.getItem(SPLASH_SEEN_KEY)).toBe('1');
    window.__tellurionSplash?.();
    vi.advanceTimersByTime(SPLASH_MIN_SHOW_MS);
    vi.advanceTimersByTime(SPLASH_FADE_MS + 40);
    expect(document.getElementById('tellurion-splash')).toBeNull();
    expect(first.isConnected).toBe(false);

    const second = mountSplash();
    installSplash(window);
    expect(second.isConnected).toBe(false);
    expect(splashSkipped(window)).toBe(true);
  });

  it('stays out of secondary windows', () => {
    go('/?window=share-card');
    const el = mountSplash();
    installSplash(window);
    expect(el.isConnected).toBe(false);
    expect(splashSkipped(window)).toBe(true);
    window.__tellurionSplash?.();
    vi.advanceTimersByTime(5000);
    expect(window.__tellurionSplashTiming!.epochFade).toBeNull();
  });

  it('stays out of screenshot runs (?guide=off / ?guide=open)', () => {
    go('/?guide=off&screen=team');
    const el = mountSplash();
    installSplash(window);
    expect(el.isConnected).toBe(false);
    go('/?guide=open');
    expect(splashSkipped(window)).toBe(true);
  });

  it('stays out of the phone shell', () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 TellurionApp/1.0',
      configurable: true,
    });
    const el = mountSplash();
    installSplash(window);
    expect(el.isConnected).toBe(false);
    expect(splashSkipped(window)).toBe(true);
  });

  it('gets out of the way even if the app never reports ready', () => {
    const el = mountSplash();
    installSplash(window);
    vi.advanceTimersByTime(SPLASH_MAX_WAIT_MS - 1);
    expect(el.classList.contains('ts-out')).toBe(false);
    vi.advanceTimersByTime(1);
    expect(el.classList.contains('ts-out')).toBe(true);
    vi.advanceTimersByTime(SPLASH_FADE_MS + 40);
    expect(document.getElementById('tellurion-splash')).toBeNull();
  });

  it('?splash=hold keeps the mark for screenshots', () => {
    go('/?splash=hold');
    const el = mountSplash();
    installSplash(window);
    window.__tellurionSplash?.();
    vi.advanceTimersByTime(SPLASH_MAX_WAIT_MS + 5000);
    expect(el.isConnected).toBe(true);
    expect(el.classList.contains('ts-out')).toBe(false);
  });

  it('plays normally when there is no splash element (unit tests, storybook pages)', () => {
    document.body.innerHTML = '<div id="root"></div>';
    installSplash(window);
    expect(typeof window.__tellurionSplash).toBe('function');
    expect(() => window.__tellurionSplash?.()).not.toThrow();
  });
});
