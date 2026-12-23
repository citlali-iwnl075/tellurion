// S203: two small follow-ups.
// 1) Home sidebar recent teams use a first-character square glyph (teamGlyph) instead of a shared folder icon.
// 2) Team title-bar slot hides partner-chip model names by CSS; the model stays in the chip's title.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { teamGlyph } from '@/components/HomeSidebar';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');

describe('S203 small fixes', () => {
  it('teamGlyph returns the first character of the team name (upper-cased for latin letters)', () => {
    expect(teamGlyph('设计组')).toBe('设');
    expect(teamGlyph('  design team')).toBe('D');
    expect(teamGlyph('')).toBe('#');
    expect(teamGlyph('   ')).toBe('#');
    expect(teamGlyph('🎨 group')).toBe('🎨');
  });

  it('hides the chip model only inside the title-bar slot (.tb-team) and adds no new color literals', () => {
    expect(css).toContain('.tb-team .team-top .partner-chip-model { display: none; }');
    // The phone rule in app.css is untouched; this only adds a scoped hide inside .tb-team.
    const line = css.split('\n').find((l) => l.includes('.tb-team .team-top .partner-chip-model'))!;
    expect(line).not.toMatch(/#[0-9a-f]{3,8}|rgb|hsl/i);
  });
});
