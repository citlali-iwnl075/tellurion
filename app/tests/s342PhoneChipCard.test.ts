// S342: on the phone (width < 700 -> html[data-device="phone"]) the team avatar strip scrolls
// sideways (.partner-chip-bar has overflow-x: auto), so the partner card anchored inside
// .partner-chip-wrap (position: absolute) was clipped to the strip height and tapping a partner
// name only showed the dark scrim. The team header card needs the same fixed dialog rule as the
// home composer and the parallel-view card, with its menus put into the dialog flow.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');

/** Body of the first rule whose selector list starts with `selector`. */
function ruleBody(selector: string): string | null {
  const at = css.indexOf(selector);
  if (at < 0) return null;
  const open = css.indexOf('{', at);
  const close = css.indexOf('}', open + 1);
  if (open < 0 || close < 0) return null;
  return css.slice(open + 1, close);
}

describe('S342 phone team header partner card', () => {
  it('gives the team header card the same phone fixed-dialog rule as the other two', () => {
    const body = ruleBody('[data-device="phone"] .partner-chip-wrap .partner-card {');
    expect(body).not.toBeNull();
    expect(body).toMatch(/position:\s*fixed/);
    expect(body).toMatch(/left:\s*12px/);
    expect(body).toMatch(/right:\s*12px/);
    expect(body).toMatch(/top:\s*76px/);
    expect(body).toMatch(/width:\s*auto/);
    expect(body).toMatch(/max-height:\s*calc\(100vh - 92px\)/);
    expect(body).toMatch(/overflow-y:\s*auto/);
    expect(body).toMatch(/z-index:\s*60/);
  });

  it('puts the team header card menus into the phone dialog flow', () => {
    const body = ruleBody('[data-device="phone"] .partner-chip-wrap .pc-menu,');
    expect(body).not.toBeNull();
    expect(body).toMatch(/position:\s*static/);
    expect(css).toContain('[data-device="phone"] .partner-chip-wrap .pc-sub {');
  });

  it('keeps the new rule inside the S205 block (scoped phone-only) and before the S211 block', () => {
    const rule = css.indexOf('[data-device="phone"] .partner-chip-wrap .partner-card {');
    const s205 = css.indexOf('S205: phone-only layout');
    const s211 = css.indexOf('S211: light-theme contrast fixes');
    expect(rule).toBeGreaterThan(s205);
    expect(s211).toBeGreaterThan(rule);
  });

  it('drops the frosted header blur while the team card is open so the fixed dialog is viewport-anchored', () => {
    // backdrop-filter on .team-top would make it the containing block for fixed children.
    const body = ruleBody('html[data-glass="on"][data-device="phone"] .team-top:has(.partner-card-scrim) {');
    expect(body).not.toBeNull();
    expect(body).toMatch(/backdrop-filter:\s*none/);
  });
});
