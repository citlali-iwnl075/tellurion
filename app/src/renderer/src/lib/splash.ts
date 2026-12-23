/**
 * S168 (#140): launch animation — the Tellurion mark (#tellurion-splash in index.html).
 * Re-timed for a tool opened many times a day: as soon as the first screen is up the mark fades out
 * (0.4 s), and only a very fast boot is padded up to the 0.8 s minimum.
 * Skipped in secondary windows (?window=…), automated screenshot runs (?guide=…), the phone shell, and
 * after the first show in the same window (sessionStorage). A click skips it right away.
 * `?splash=hold` is a preview/screenshot hook: keep the mark up until the window closes.
 */
export const SPLASH_MIN_SHOW_MS = 800;
export const SPLASH_FADE_MS = 400;
export const SPLASH_MAX_WAIT_MS = 8000;
export const SPLASH_SEEN_KEY = 'tellurion.splash.seen';
const MOBILE_UA = /TellurionApp|HousematesApp/i;
const OUT_CLASS = 'ts-out';

export interface SplashTiming {
  epochShown: number;
  epochReady: number | null;
  epochFade: number | null;
  epochRemoved: number | null;
}

declare global {
  interface Window {
    __tellurionSplash?: (fast?: boolean) => void;
    __tellurionSplashTiming?: SplashTiming;
  }
}

function searchOf(win: Window): URLSearchParams {
  return new URLSearchParams(win.location ? win.location.search : '');
}

/** No splash: secondary windows, screenshot runs, the phone shell, or a window that already showed it. */
export function splashSkipped(win: Window): boolean {
  const params = searchOf(win);
  if (params.has('window') || params.has('guide')) return true;
  if (MOBILE_UA.test(win.navigator.userAgent || '')) return true;
  try {
    if (win.sessionStorage.getItem(SPLASH_SEEN_KEY) === '1') return true;
  } catch {
    /* storage unavailable: play it anyway */
  }
  return false;
}

export function installSplash(win: Window = window): void {
  const doc = win.document;
  const el = doc.getElementById('tellurion-splash');
  const timing: SplashTiming = { epochShown: Date.now(), epochReady: null, epochFade: null, epochRemoved: null };
  win.__tellurionSplashTiming = timing;

  if (!el || splashSkipped(win)) {
    el?.remove();
    win.__tellurionSplash = () => undefined;
    return;
  }
  if (searchOf(win).get('splash') === 'hold') {
    // Preview / screenshots: leave the mark up until the window is closed.
    timing.epochRemoved = null;
    win.__tellurionSplash = () => undefined;
    return;
  }
  try {
    win.sessionStorage.setItem(SPLASH_SEEN_KEY, '1');
  } catch {
    /* ignore */
  }

  let fadeTimer: ReturnType<typeof setTimeout> | undefined;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let guard: ReturnType<typeof setTimeout> | undefined;

  const remove = () => {
    if (timing.epochRemoved !== null) return;
    if (fadeTimer) clearTimeout(fadeTimer);
    if (waitTimer) clearTimeout(waitTimer);
    if (guard) clearTimeout(guard);
    timing.epochRemoved = Date.now();
    el.remove();
    win.__tellurionSplash = () => undefined;
  };
  const fadeOut = () => {
    if (timing.epochRemoved !== null || timing.epochFade !== null) return;
    if (waitTimer) clearTimeout(waitTimer);
    if (guard) clearTimeout(guard);
    timing.epochFade = Date.now();
    el.classList.add(OUT_CLASS);
    fadeTimer = setTimeout(remove, SPLASH_FADE_MS + 40);
  };
  const ready = (fast?: boolean) => {
    if (timing.epochRemoved !== null || timing.epochReady !== null) return;
    timing.epochReady = Date.now();
    const left = fast ? 0 : SPLASH_MIN_SHOW_MS - (Date.now() - timing.epochShown);
    if (left > 0) waitTimer = setTimeout(fadeOut, left);
    else fadeOut();
  };

  // A click skips the whole thing.
  el.addEventListener('click', remove);
  // If the app never reports itself ready, do not keep the mark in the way.
  guard = setTimeout(fadeOut, SPLASH_MAX_WAIT_MS);
  win.__tellurionSplash = ready;
}
