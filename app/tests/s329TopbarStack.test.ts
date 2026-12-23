// S329: in frosted mode backdrop-filter turns the title bar into its own stacking context, so the
// partner card opened from a team chip could never rise above later blurred cards in .main
// (quota board, feed) and showed the chat through it. The bar itself must sit above the content,
// and still below modals (--z-modal) so dialogs keep covering it.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');

describe('S329 title bar stacking', () => {
  it('lifts .topbar and the phone team row above the content', () => {
    const m = css.match(/\.topbar,\s*\[data-device="phone"\] \.team-top \{([^}]*)\}/);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/position:\s*relative/);
    expect(m![1]).toMatch(/z-index:\s*var\(--z-sticky\)/);
  });

  it('keeps the bar below modals', () => {
    const num = (name: string) => Number(css.match(new RegExp(`--${name}:\\s*(\\d+)`))![1]);
    expect(num('z-sticky')).toBeGreaterThan(num('z-dropdown'));
    expect(num('z-sticky')).toBeLessThan(num('z-modal'));
  });
});
