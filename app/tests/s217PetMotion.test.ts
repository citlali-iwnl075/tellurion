import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// S334: the capsule retains the original S217 motion guarantees without a rotating SVG.
const root = resolve(__dirname, '..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf-8');
const pet = read('src/renderer/src/components/Pet.tsx');
const appCss = read('src/renderer/src/styles/app.css').replace(/\r\n/g, '\n');
const designCss = read('src/renderer/src/styles/tellurion.css');

describe('S334 composited capsule activity', () => {
  it('uses an HTML layer for a working avatar only and keeps the badge static', () => {
    expect(pet).toContain("p.status === 'working' && <span className=\"pet-glow\"");
    expect(pet).toContain('className="pet-count num"');
    expect(pet).not.toMatch(/pet-orb|pet-planet/);
    expect(appCss).toContain('.pet-capsule.paused .pet-glow { animation-play-state: paused; }');
    const glow = appCss.slice(appCss.indexOf('@keyframes pet-pulse'), appCss.indexOf('.pet-count {'));
    expect(glow).toContain('transform: scale');
    expect(glow).toContain('opacity:');
    expect(glow).not.toMatch(/filter|width|left|color/);
    expect(appCss.match(/\.pet-count \{[^}]*\}/)?.[0]).not.toMatch(/filter|animation/);
  });
});

describe('S217 effort orbit on the HTML wrapper', () => {
  it('tellurion.css spins .effort-orbit itself (a 16px inline-flex span), not its inner svg', () => {
    expect(designCss).toContain('.effort-orbit { animation: spinSlow var(--dur-orbit) linear infinite; }');
    expect(designCss).not.toContain('.effort-orbit svg { animation: spinSlow');
  });

  it('app.css sets the per-effort durations on .effort-orbit and disables it for prefers-reduced-motion', () => {
    const expected = [
      '.effort-orbit.effort-low { animation-duration: 4.2s; }',
      '.effort-orbit.effort-medium { animation-duration: 2.6s; }',
      '.effort-orbit.effort-high { animation-duration: 1.5s; }',
      '.effort-orbit.effort-none, .effort-orbit.effort-minimal { animation-duration: 6s; }',
      '.effort-orbit.effort-xhigh { animation-duration: 1.15s; }',
      '.effort-orbit.effort-max { animation-duration: 0.9s; }',
      '.effort-orbit.effort-ultra { animation-duration: 0.7s; }',
      '.effort-orbit.effort-persistent, .effort-orbit.effort-ultracode { animation-duration: 0.55s; }',
      '  .effort-orbit { animation: none; }',
    ];
    for (const line of expected) expect(appCss).toContain(line);
    expect(appCss).not.toMatch(/\.effort-orbit\.effort-\w+(, \.effort-orbit\.effort-\w+)? svg \{ animation-duration/);
  });
});

describe('S217 pause + reduce-motion wiring', () => {
  it('pauses pet + effort animations with the aurora pause signal (window blurred / hidden)', () => {
    expect(appCss).toContain('html[data-aurora="paused"] .pet-glow,\nhtml[data-aurora="paused"] .effort-orbit { animation-play-state: paused; }');
  });

  it('turns all of them off for prefers-reduced-motion and the in-app reduce switch', () => {
    expect(appCss).toContain('@media (prefers-reduced-motion: reduce) {\n  .pet-glow { animation: none; }');
    expect(appCss).toContain('.pet-glow, .pv-spinner, .rb-dot, .voice-btn.on svg, .effort-orbit svg, .effort-orbit { animation: none !important; }');
    expect(appCss).toContain(':root[data-motion="reduce"] .pet-glow,');
  });

  it('auroraPause.ts still maintains the shared data-aurora signal on blur/focus/visibility', () => {
    const aurora = read('src/renderer/src/lib/auroraPause.ts');
    expect(aurora).toContain('dataset.aurora');
    expect(aurora).toContain('visibilitychange');
    expect(aurora).toContain('blur');
    expect(aurora).toContain('pageshow');
  });
});
