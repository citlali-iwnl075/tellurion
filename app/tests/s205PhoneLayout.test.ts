// S205: phone-only layout & tap-target rules appended to tellurion.css.
// Everything in the S205 block must be scoped to [data-device="phone"] so desktop and tablet stay identical,
// and it must not introduce any new color literals (tokens only).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');
const start = css.lastIndexOf('/*', css.indexOf('S205: phone-only layout'));
// S207 (later block) has its own test file; cut the S205 slice where S207 starts.
const s207Start = css.indexOf('/* ---------- S207:');
const block = start >= 0 ? css.slice(start, s207Start > start ? s207Start : undefined) : '';

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');

describe('S205 phone layout rules', () => {
  it('appends a scoped S205 block and every rule is gated on data-device="phone"', () => {
    expect(start).toBeGreaterThan(0);
    expect(s207Start).toBeGreaterThan(start);
    const rules = [...stripComments(block).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    expect(rules.length).toBeGreaterThan(15);
    for (const [, sel, body] of rules) {
      for (const part of sel.split(',')) {
        expect(part.trim(), `unscoped selector: ${part.trim()}`).toMatch(/^\[data-device="phone"\][\s\S]*$/);
      }
      expect(body).not.toMatch(/@media/);
    }
  });

  it('fixes the 360-wide overflows: partner grid/cards, partner dialog, video-gen grid, DeepSeek window tag', () => {
    const flat = stripComments(block).replace(/\s+/g, ' ');
    expect(flat).toContain('[data-device="phone"] .partner-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }');
    expect(flat).toContain('[data-device="phone"] .p-card { min-width: 0; }');
    expect(flat).toContain('[data-device="phone"] .p-card-head { flex-wrap: wrap; row-gap: var(--space-4); }');
    expect(flat).toContain('[data-device="phone"] .effort-chip-wrap .partner-card, [data-device="phone"] .pv-card-anchor .partner-card { position: fixed;');
    expect(flat).toContain('[data-device="phone"] .vg-grid { grid-template-columns: minmax(0, 1fr); }');
    expect(flat).toMatch(/\[data-device="phone"\] \.vg-grid \.skills-hint \{[^}]*overflow-wrap: anywhere;/);
    expect(flat).toMatch(/\[data-device="phone"\] \.ds-window \{[^}]*white-space: normal;/);
  });

  it('enlarges tap targets to at least 32px on the phone (buttons, chips, links, selects, switches)', () => {
    const flat = stripComments(block).replace(/\s+/g, ' ');
    expect(flat).toMatch(/\[data-device="phone"\] \.btn, \[data-device="phone"\] \.btn\.sm, \[data-device="phone"\] \.cal-nav \.btn \{ min-height: 32px; \}/);
    expect(flat).toContain('[data-device="phone"] .icon-btn.sm { width: 32px; height: 32px; }');
    expect(flat).toContain('[data-device="phone"] .team-top .team-new { width: 32px; height: 32px; min-width: 32px; }');
    expect(flat).toMatch(/\[data-device="phone"\] \.link-btn, \[data-device="phone"\] \.summary-toggle/);
    expect(flat).toContain('[data-device="phone"] select { min-height: 32px; }');
    expect(flat).toContain('[data-device="phone"] .page-wrap .card a { display: inline-flex; align-items: center; min-height: 32px; }');
    // 38x22 switch pills keep their visual size; a transparent pseudo-element widens the clickable band to 32px.
    expect(flat).toContain('[data-device="phone"] button[role="switch"]::after { content: ""; position: absolute; left: 0; right: 0; top: -5px; bottom: -5px; }');
    // EffortSlider buttons now carry stable classes (S207); no CSS Modules attribute selectors.
    expect(flat).toContain('[data-device="phone"] .es-model-btn { min-height: 32px; }');
    expect(flat).toContain('[data-device="phone"] .es-icon-btn { min-width: 32px; min-height: 32px; }');
    expect(flat).not.toMatch(/class\*=/);
  });

  it('adds no color literals to the S205 block', () => {
    expect(stripComments(block)).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
  });
});
