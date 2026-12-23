// S215: liquid-glass aurora power —
//  (1) the aurora drift only repaints once per second (steps(42, end) over 42s) instead of every frame,
//  (2) it pauses while the window is unfocused or the document is hidden (html[data-aurora="paused"]),
//  (3) prefers-reduced-motion (and the in-app reduce-motion switch) keep the aurora static.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installAuroraPause } from '@/lib/auroraPause';

const root = resolve(process.cwd(), 'src/renderer/src/styles');
const tell = readFileSync(resolve(root, 'tellurion.css'), 'utf8');
const app = readFileSync(resolve(root, 'app.css'), 'utf8');

describe('S215 aurora animation cost in CSS', () => {
  it('steps the glass aurora drift (one repaint per second) instead of repainting every frame', () => {
    const rule = /html\[data-glass="on"\] \.app \{([^}]*)\}/.exec(tell);
    expect(rule).toBeTruthy();
    const body = rule![1]!;
    expect(body).toContain('animation: glass-aurora-drift 42s steps(42, end) infinite alternate;');
    expect(body).not.toContain('ease-in-out');
    // The keyframes themselves are unchanged (same start / end positions and timing).
    expect(tell).toContain('@keyframes glass-aurora-drift');
    expect(tell).toMatch(/@keyframes glass-aurora-drift \{\s*from \{ background-position: 0% 0%, 100% 0%, 50% 100%, 0 0; \}\s*to \{ background-position: 16% 10%, 84% 14%, 42% 86%, 0 0; \}\s*\}/);
  });

  it('keeps the OS reduced-motion block static and adds an explicit pause + in-app reduce-motion rule', () => {
    const media = /@media \(prefers-reduced-motion: reduce\) \{\s*html\[data-glass="on"\] \.app \{([\s\S]*?)\n\s*\}\s*\n\}/.exec(tell);
    expect(media).toBeTruthy();
    const body = media![1]!;
    expect(body).toContain('animation: none;');
    expect(body).toContain('background-position: 0% 0%, 100% 0%, 50% 100%, 0 0;');

    // S215 block lives at the end of app.css (app.css is loaded after tellurion.css and wins on specificity).
    const s215 = app.slice(app.indexOf('S215: glass aurora power'));
    expect(s215).toContain('html[data-aurora="paused"][data-glass="on"] .app { animation-play-state: paused; }');
    expect(s215).toContain('html[data-motion="reduce"][data-glass="on"] .app { animation: none; }');
    // The generic reduce-motion rule (all animations) is still in place for the in-app switch.
    expect(app).toMatch(/:root\[data-motion="reduce"\] \*|html\[data-motion="reduce"\] \*/);
  });
});

describe('S215 installAuroraPause', () => {
  const el = document.documentElement;
  const hasFocus = vi.spyOn(document, 'hasFocus');
  let visibility: DocumentVisibilityState = 'visible';

  const setVisibility = (v: DocumentVisibilityState) => {
    visibility = v;
    document.dispatchEvent(new Event('visibilitychange'));
  };

  afterEach(() => {
    delete el.dataset.aurora;
    hasFocus.mockReset();
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  const stubVisibility = () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  };

  it('pauses on blur / hidden and resumes on focus when visible again; cleanup removes listeners', () => {
    stubVisibility();
    hasFocus.mockReturnValue(true);
    const stop = installAuroraPause();
    expect(el.dataset.aurora).toBeUndefined();

    // window loses focus → paused
    hasFocus.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    expect(el.dataset.aurora).toBe('paused');

    // window focused again → running
    hasFocus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(el.dataset.aurora).toBeUndefined();

    // document hidden (minimised) → paused even though focus says true
    setVisibility('hidden');
    expect(el.dataset.aurora).toBe('paused');

    // visible again while focused → running
    setVisibility('visible');
    expect(el.dataset.aurora).toBeUndefined();

    // cleanup: removes the attribute and stops reacting
    hasFocus.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    expect(el.dataset.aurora).toBe('paused');
    stop();
    expect(el.dataset.aurora).toBeUndefined();
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('blur'));
    expect(el.dataset.aurora).toBeUndefined();
  });

  it('starts paused when the page is already hidden or unfocused', () => {
    stubVisibility();
    hasFocus.mockReturnValue(false);
    const stop = installAuroraPause();
    expect(el.dataset.aurora).toBe('paused');
    stop();
    expect(el.dataset.aurora).toBeUndefined();

    visibility = 'hidden';
    hasFocus.mockReturnValue(true);
    const stop2 = installAuroraPause();
    expect(el.dataset.aurora).toBe('paused');
    stop2();
  });
});
