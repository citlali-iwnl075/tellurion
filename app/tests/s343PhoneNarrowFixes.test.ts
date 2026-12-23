// S343: two narrow-window fixes found while reviewing S342.
// 1. Parallel view: .pv-col keeps its backdrop blur; with a partner card open on a 360x640 phone
//    window the fixed dialog was trapped inside that column, so its last two rows sat under the
//    bottom dock. Drop the blur only for the column holding the open card (same approach as S342
//    for .team-top), and only on the phone; closed state and other columns keep the blur.
// 2. English at 320px: the DeepSeek hours pill (.ds-window) shared the .partner-card-head title
//    row with the avatar and .partner-card-id, squeezing the identity column to 0px and breaking
//    the status text into 23 lines. On the phone give the pill its own row below and let the
//    identity take the remaining space beside the avatar.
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

describe('S343 narrow-window phone fixes', () => {
  it('drops the parallel-view column blur only while that column holds the open partner card', () => {
    const selector = 'html[data-glass="on"][data-device="phone"] .pv-col:has(.partner-card-scrim) {';
    const body = ruleBody(selector);
    expect(body).not.toBeNull();
    expect(body).toMatch(/backdrop-filter:\s*none/);
    expect(body).toMatch(/-webkit-backdrop-filter:\s*none/);
    // The base frosted .pv-col rule stays untouched, so the closed state and other columns keep it.
    expect(css).toContain('html[data-glass="on"] .pv-col,');
  });

  it('places the parallel-view blur override inside the glass block and before the S205 block', () => {
    const rule = css.indexOf('html[data-glass="on"][data-device="phone"] .pv-col:has(.partner-card-scrim) {');
    const s186 = css.indexOf('S186 液态玻璃');
    const s205 = css.indexOf('S205: phone-only layout');
    expect(rule).toBeGreaterThan(s186);
    expect(rule).toBeLessThan(s205);
    // Later in the sheet than the base frosted .pv-col declaration, and later than the S342 rule.
    expect(rule).toBeGreaterThan(css.indexOf('html[data-glass="on"] .pv-col,'));
    expect(rule).toBeGreaterThan(css.indexOf('.team-top:has(.partner-card-scrim) {'));
  });

  it('lets the phone card title row wrap and gives the DeepSeek hours pill its own row', () => {
    const head = ruleBody('[data-device="phone"] .partner-card-head {');
    expect(head).not.toBeNull();
    expect(head).toMatch(/flex-wrap:\s*wrap/);

    const id = ruleBody('[data-device="phone"] .partner-card-head .partner-card-id {');
    expect(id).not.toBeNull();
    expect(id).toMatch(/flex:\s*1 1 0/);
    expect(id).toMatch(/min-width:\s*0/);

    const pill = ruleBody('[data-device="phone"] .partner-card-head .ds-window {');
    expect(pill).not.toBeNull();
    expect(pill).toMatch(/flex:\s*0 0 100%/);
    expect(pill).toMatch(/margin-left:\s*0/);
  });

  it('keeps the card title-row rules inside the S205 block and before the S207 and S211 blocks', () => {
    const rules = [
      '[data-device="phone"] .partner-card-head {',
      '[data-device="phone"] .partner-card-head .partner-card-id {',
      '[data-device="phone"] .partner-card-head .ds-window {',
    ];
    const s205 = css.indexOf('S205: phone-only layout');
    const s207 = css.indexOf('S207: phone follow-ups');
    const s211 = css.indexOf('S211: light-theme contrast fixes');
    for (const sel of rules) {
      const at = css.indexOf(sel);
      expect(at, sel).toBeGreaterThan(s205);
      expect(at, sel).toBeLessThan(s207);
      expect(at, sel).toBeLessThan(s211);
    }
  });
});
