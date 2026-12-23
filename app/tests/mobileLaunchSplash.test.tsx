import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { LaunchSplash, SPLASH_FADE_MS, SPLASH_MAX_MS, SPLASH_MIN_MS } from '@/mobile/LaunchSplash';
import { MobileRoot } from '@/mobile/MobileRoot';
import { REDUCE_QUERY } from '@/lib/motion';

const KEY = 'tellurion.motion';

function stubMatchMedia(matches: boolean) {
  const list = {
    matches,
    media: REDUCE_QUERY,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn(() => list),
  });
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.removeItem(KEY);
  document.documentElement.removeAttribute('data-motion');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.removeItem(KEY);
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-motion');
  try {
    delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  } catch {
    // ignore
  }
  document.getElementById('tellurion-splash')?.remove();
});

describe('mobile launch splash (S296)', () => {
  it('renders a text-free overlay with the brand mark and orbiting dots', () => {
    render(<LaunchSplash ready={false} />);
    const el = screen.getByTestId('launch-splash');
    expect(el.className).toContain('launch-anim');
    expect(el.textContent).toBe('');
    expect(el.getAttribute('aria-hidden')).toBe('true');
    expect(el.querySelectorAll('svg.launch-mark')).toHaveLength(1);
    expect(el.querySelectorAll('.launch-dot')).toHaveLength(4);
  });

  it('removes the static index.html splash once committed', () => {
    const staticSplash = document.createElement('div');
    staticSplash.id = 'tellurion-splash';
    document.body.appendChild(staticSplash);
    render(<LaunchSplash ready={false} />);
    expect(document.getElementById('tellurion-splash')).toBeNull();
  });

  it('stays for one turn of the orbit, then fades out and removes itself', () => {
    const { rerender } = render(<LaunchSplash ready={false} />);
    expect(screen.getByTestId('launch-splash')).toBeTruthy();

    rerender(<LaunchSplash ready={true} />);
    advance(SPLASH_MIN_MS - 1);
    expect(screen.getByTestId('launch-splash').className).not.toContain('is-leaving');
    advance(1);
    const leaving = screen.getByTestId('launch-splash');
    expect(leaving.className).toContain('is-leaving');

    advance(SPLASH_FADE_MS - 1);
    expect(screen.getByTestId('launch-splash')).toBeTruthy();
    advance(1);
    expect(screen.queryByTestId('launch-splash')).toBeNull();
  });

  it('is always gone after 2.6 s even if the app never reports ready', () => {
    expect(SPLASH_MAX_MS).toBe(2600);
    render(<LaunchSplash ready={false} />);
    advance(SPLASH_MAX_MS - 1);
    expect(screen.getByTestId('launch-splash')).toBeTruthy();
    advance(1);
    expect(screen.queryByTestId('launch-splash')).toBeNull();
  });

  it('starts fading even if ready arrives late but before the cap', () => {
    const { rerender } = render(<LaunchSplash ready={false} />);
    advance(SPLASH_MIN_MS + 200);
    rerender(<LaunchSplash ready={true} />);
    advance(SPLASH_FADE_MS);
    expect(screen.queryByTestId('launch-splash')).toBeNull();
  });

  it('leaves at once when tapped', () => {
    render(<LaunchSplash ready={false} />);
    fireEvent.click(screen.getByTestId('launch-splash'));
    expect(screen.getByTestId('launch-splash').className).toContain('is-leaving');
    advance(SPLASH_FADE_MS);
    expect(screen.queryByTestId('launch-splash')).toBeNull();
  });

  it('has no animation class when the manual reduce-motion switch is on', () => {
    localStorage.setItem(KEY, 'reduce');
    render(<LaunchSplash ready={false} />);
    const el = screen.getByTestId('launch-splash');
    expect(el.className).not.toContain('launch-anim');
    expect(el.className).toContain('launch-splash');
  });

  it('has no animation class when the OS prefers reduced motion', () => {
    stubMatchMedia(true);
    const { rerender } = render(<LaunchSplash ready={false} />);
    const el = screen.getByTestId('launch-splash');
    expect(el.className).not.toContain('launch-anim');
    // still fades out and is removed right after ready
    rerender(<LaunchSplash ready={true} />);
    advance(SPLASH_FADE_MS);
    expect(screen.queryByTestId('launch-splash')).toBeNull();
  });

  it('MobileRoot tells the splash it has painted on first commit', () => {
    const onReady = vi.fn();
    render(<MobileRoot locale="zh-CN" onReady={onReady} />);
    expect(onReady).toHaveBeenCalledTimes(1);
  });
});
