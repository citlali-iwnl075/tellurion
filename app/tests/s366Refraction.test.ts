// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GLASS_PANELS } from '@/lib/fluid/panels';
import { installRefraction, refractionSupported, REFRACT_FILTER_ID, REFRACT_MAP_URL } from '@/lib/refraction';

const ELECTRON_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Tellurion/0.1 Chrome/140.0.0.0 Electron/38.0.0 Safari/537.36';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 15; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36';
const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const IOS_CHROME_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0 Mobile/15E148 Safari/604.1';
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';

describe('S366 refraction support check', () => {
  it('turns on for Chromium renderers only', () => {
    expect(refractionSupported(ELECTRON_UA)).toBe(true);
    expect(refractionSupported(ANDROID_UA)).toBe(true);
    expect(refractionSupported(IOS_UA)).toBe(false);
    expect(refractionSupported(IOS_CHROME_UA)).toBe(false);
    expect(refractionSupported(FIREFOX_UA)).toBe(false);
  });
});

describe('S366 installRefraction', () => {
  afterEach(() => {
    document.getElementById(REFRACT_FILTER_ID)?.closest('svg')?.remove();
    delete document.documentElement.dataset.refract;
  });

  it('injects one hidden filter and flags <html> on Chromium', () => {
    const undo = installRefraction({ ua: ELECTRON_UA });
    const filter = document.getElementById(REFRACT_FILTER_ID);
    expect(filter?.tagName.toLowerCase()).toBe('filter');
    expect(filter?.closest('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(filter?.querySelector('feImage')?.getAttribute('href')).toBe(REFRACT_MAP_URL);
    expect(filter?.querySelector('feDisplacementMap')?.getAttribute('in2')).toBe('map');
    expect(document.documentElement.dataset.refract).toBe('on');

    installRefraction({ ua: ELECTRON_UA });
    expect(document.querySelectorAll(`#${REFRACT_FILTER_ID}`)).toHaveLength(1);

    undo();
    expect(document.getElementById(REFRACT_FILTER_ID)).toBeNull();
    expect(document.documentElement.dataset.refract).toBeUndefined();
  });

  it('does nothing on WebKit (iPhone) so the plain frosted glass stays', () => {
    installRefraction({ ua: IOS_UA });
    expect(document.getElementById(REFRACT_FILTER_ID)).toBeNull();
    expect(document.documentElement.dataset.refract).toBeUndefined();
  });

  it('displacement map is a valid svg data url with both channels', () => {
    const svg = decodeURIComponent(REFRACT_MAP_URL.split(',')[1]);
    expect(svg).toContain('<svg');
    expect(svg).toContain('linearGradient id="x"');
    expect(svg).toContain('linearGradient id="y"');
  });
});

describe('S366 refraction.css gating', () => {
  const css = readFileSync(resolve(__dirname, '../src/renderer/src/styles/refraction.css'), 'utf8');
  const main = readFileSync(resolve(__dirname, '../src/renderer/src/main.tsx'), 'utf8');

  it('only applies with glass on, refraction supported and motion not reduced', () => {
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    const selectors = css.match(/html\[data-glass="on"\][^{,]*/g) ?? [];
    expect(selectors.length).toBeGreaterThanOrEqual(1);
    for (const s of selectors) {
      expect(s).toContain('[data-refract="on"]');
      expect(s).toContain(':not([data-motion="reduce"])');
    }
  });

  it('bends before frosting on the goal panel', () => {
    expect(css).toContain('url(#tl-refract) blur(var(--glass-blur-thick)) saturate(150%)');
  });

  it('S380/S385: page cards, columns and settings cards never run a refraction filter', () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const name of ['card,', '.s-card', '.t-card', '.p-card', '.pv-col', '.q-card', '.team-drawer']) expect(rules).not.toContain(name);
    expect(GLASS_PANELS.split(', ')).toEqual(['.dock', '.bottom-nav', '.spotlight-box', '.composer-inner', '.modal', '.sp-panel']);
  });

  it('S385: the bending layer sits apart from the outer shadow, which would shift its map', () => {
    const fluid = readFileSync(resolve(__dirname, '../src/renderer/src/styles/fluid.css'), 'utf8');
    for (const [, selector] of fluid.matchAll(/([^{}]*)\{[^{}]*backdrop-filter: var\(--(?:panel-)?lens/g)) expect(selector).toMatch(/::before\s*$/);
  });

  it('is wired at startup', () => {
    expect(main).toContain("import '@/styles/refraction.css';");
    expect(main).toContain('installRefraction();');
  });
});
