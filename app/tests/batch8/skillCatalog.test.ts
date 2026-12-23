import { describe, expect, it } from 'vitest';
import {
  formatSkillStars,
  formatStarsAsOf,
  SKILL_CATALOG,
  SKILL_CATALOG_CATEGORIES,
  SKILL_STARS_AS_OF,
  type SkillCatalogEntry,
} from '../../src/shared/batch8/skillCatalog';
import rawCatalog from '../../src/main/skills/catalog.json';

describe('skillCatalog', () => {
  it('lists unique catalog ids and install names', () => {
    const ids = SKILL_CATALOG.map((entry) => entry.id);
    const names = SKILL_CATALOG.map((entry) => entry.skillName);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(names).size).toBe(names.length);
    expect(SKILL_CATALOG.length).toBeGreaterThan(0);
  });

  it('keeps every entry inside the advertised categories and shape', () => {
    for (const entry of SKILL_CATALOG as SkillCatalogEntry[]) {
      expect(SKILL_CATALOG_CATEGORIES).toContain(entry.category);
      expect(entry.id).toMatch(/^[a-z0-9-]+$/);
      expect(entry.skillName).toMatch(/^[a-z0-9-]+$/);
      expect(['MIT', 'Apache-2.0']).toContain(entry.license);
      expect(entry.repoUrl).toMatch(/^https:\/\/github\.com\//);
      expect(Array.isArray(entry.needs)).toBe(true);
    }
  });

  it('contains the office and data entries carried over from the old catalog', () => {
    const byId = new Map(SKILL_CATALOG.map((entry) => [entry.id, entry]));
    expect(byId.get('anthropic-docx')).toMatchObject({ skillName: 'docx', category: 'office', license: 'Apache-2.0' });
    expect(byId.get('slide-maker')).toMatchObject({
      license: 'MIT',
      repoUrl: 'https://github.com/addsumtech/slides_maker',
    });
    expect(byId.get('planning-with-files')?.skillName).toBe('planning-with-files-zh');
    expect(SKILL_CATALOG_CATEGORIES).toEqual(['office', 'data', 'plan', 'dev']);
  });

  it('adds a star snapshot and a scripts flag that matches catalog.json', () => {
    const SCRIPT_EXT = /\.(?:py|js|mjs|cjs|ts|sh|ps1|bat|cmd)$/i;
    const catalog = rawCatalog as Record<string, { files: Record<string, string> }>;
    expect(SKILL_STARS_AS_OF).toBe('2026-12-18');
    for (const entry of SKILL_CATALOG) {
      expect(Number.isInteger(entry.stars), entry.id).toBe(true);
      expect(entry.stars, entry.id).toBeGreaterThan(0);
      const files = Object.keys(catalog[entry.id].files);
      expect(entry.scripts, entry.id).toBe(files.some((file) => SCRIPT_EXT.test(file)));
    }
    const byId = new Map(SKILL_CATALOG.map((entry) => [entry.id, entry]));
    for (const id of ['anthropic-docx', 'planning-with-files', 'waza-write', 'mcp-builder']) expect(byId.get(id)?.scripts, id).toBe(true);
    for (const id of ['mermaid', 'writing-plans', 'frontend-design']) expect(byId.get(id)?.scripts, id).toBe(false);
  });

  it('pins the GitHub star snapshot per repository', () => {
    const starsByRepo: Record<string, number> = {
      'https://github.com/anthropics/skills': 209284,
      'https://github.com/addsumtech/slides_maker': 744,
      'https://github.com/alchaincyf/huashu-excel': 497,
      'https://github.com/cabbage2000-lab/data-analysis-skills': 29,
      'https://github.com/WH-2099/mermaid-skill': 307,
      'https://github.com/OthmanAdi/planning-with-files': 28662,
      'https://github.com/obra/superpowers': 340207,
      'https://github.com/tw93/Waza': 7743,
    };
    for (const entry of SKILL_CATALOG) {
      expect(starsByRepo[entry.repoUrl], entry.id).toBeTypeOf('number');
      expect(entry.stars, entry.id).toBe(starsByRepo[entry.repoUrl]);
    }
    expect(new Set(SKILL_CATALOG.map((entry) => entry.repoUrl)).size).toBe(8);
  });

  it('formats star counts compactly', () => {
    expect(formatSkillStars(0)).toBe('0');
    expect(formatSkillStars(-5)).toBe('0');
    expect(formatSkillStars(Number.NaN)).toBe('0');
    expect(formatSkillStars(29)).toBe('29');
    expect(formatSkillStars(744)).toBe('744');
    expect(formatSkillStars(999)).toBe('999');
    expect(formatSkillStars(1000)).toBe('1k');
    expect(formatSkillStars(7743)).toBe('7.7k');
    expect(formatSkillStars(28662)).toBe('28.7k');
    expect(formatSkillStars(209284)).toBe('209k');
    expect(formatSkillStars(340207)).toBe('340k');
  });

  it('labels the star snapshot date as month/day', () => {
    expect(formatStarsAsOf()).toBe('12/18');
    expect(formatStarsAsOf('2026-12-18')).toBe('12/18');
    expect(formatStarsAsOf('2026-01-05')).toBe('1/5');
    expect(formatStarsAsOf('bad')).toBe('bad');
  });
});
