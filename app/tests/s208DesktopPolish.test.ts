// S208: desktop / tablet polish after the dark & glass audit —
//  (1) every rule in the S208 block is scoped to non-phone (html:not([data-device="phone"])),
//      dark theme ([data-theme="dark"]) or the standalone pet window (html.pet-window),
//  (2) sub-28px desktop tap targets are lifted to >=28px, the 38x22 switch gets a transparent 30px hit band,
//  (3) dark contrast fixes use tokens only (badges on --danger, danger-soft label, script timestamps, pet dock pill).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');
const s207Start = css.lastIndexOf('/*', css.indexOf('S207: phone follow-ups'));
const s208Start = css.lastIndexOf('/*', css.indexOf('S208: desktop / tablet'));
const s211Start = css.lastIndexOf('/*', css.indexOf('S211: light-theme contrast fixes'));
const block = s208Start > 0 ? css.slice(s208Start, s211Start > s208Start ? s211Start : undefined) : '';
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const flat = stripComments(block).replace(/\s+/g, ' ').trim();

describe('S208 CSS: desktop / tablet polish block', () => {
  it('is appended after S207 and scoped to non-phone, dark theme, or the pet window only', () => {
    expect(s207Start).toBeGreaterThan(0);
    expect(s208Start).toBeGreaterThan(s207Start);
    expect(block).not.toMatch(/@media/);
    expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    const rules = [...stripComments(block).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    expect(rules.length).toBeGreaterThanOrEqual(10);
    for (const [, sel, body] of rules) {
      for (const part of sel.split(',')) {
        const s = part.trim();
        if (!s) continue;
        const ok =
          s.startsWith('html:not([data-device="phone"])') ||
          s.startsWith('[data-theme="dark"]') ||
          s.startsWith('html.pet-window');
        expect(ok, `unexpected selector: ${s}`).toBe(true);
      }
      expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    }
  });

  it('lifts sub-28px desktop controls to >=28px without touching phone rules', () => {
    for (const sel of ['.btn.sm', '.dock-btn', '.ps-name', '.es-model-btn']) {
      expect(flat, sel).toContain(`html:not([data-device="phone"]) ${sel} { min-height: 28px; }`);
    }
    expect(flat).toContain('html:not([data-device="phone"]) .target-chip, html:not([data-device="phone"]) .effort-chip { min-height: 28px; }');
    expect(flat).toContain('html:not([data-device="phone"]) .seg { display: inline-flex; align-items: center; justify-content: center; min-height: 28px; }');
    expect(flat).toContain('html:not([data-device="phone"]) .sendto-trigger { height: auto; min-height: 28px; }');
    for (const sel of ['.link-btn', '.summary-toggle', '.team-steps-toggle', '.pv-queue-chip']) {
      expect(flat, sel).toContain(`html:not([data-device="phone"]) ${sel}`);
    }
    // the group of inline controls shares one declaration that gives them 28px of height
    expect(flat).toContain('{ display: inline-flex; align-items: center; min-height: 28px; }');
  });

  it('keeps the 38x22 switch look and widens its clickable band to 30px via a transparent pseudo-element', () => {
    expect(flat).toContain('html:not([data-device="phone"]) button[role="switch"] { position: relative; }');
    expect(flat).toContain('html:not([data-device="phone"]) button[role="switch"]::after { content: ""; position: absolute; left: 0; right: 0; top: -4px; bottom: -4px; }');
  });

  it('gives the standalone pet dock status pill a real surface instead of the transparent window', () => {
    expect(flat).toContain('html.pet-window .pet-dock .ds-window { background: var(--bg-surface); }');
  });

  it('fixes dark contrast with tokens only (badges, danger-soft, timestamps)', () => {
    expect(flat).toContain('[data-theme="dark"] .dock-badge, [data-theme="dark"] .bnav-badge, [data-theme="dark"] .pet-count { color: var(--on-brand); }');
    expect(flat).toContain('[data-theme="dark"] .btn.danger-soft { color: color-mix(in srgb, var(--danger) 55%, var(--text-1)); }');
    expect(flat).toContain('[data-theme="dark"] .script-time { color: var(--text-2); }');
  });

  it('never overrides a phone rule from the S208 block', () => {
    const rules = [...stripComments(block).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    for (const [, sel] of rules) {
      for (const part of sel.split(',')) {
        const s = part.trim();
        if (!s) continue;
        expect(s.startsWith('html:not([data-device="phone"])') || s.startsWith('[data-theme="dark"]') || s.startsWith('html.pet-window')).toBe(true);
      }
    }
  });
});
