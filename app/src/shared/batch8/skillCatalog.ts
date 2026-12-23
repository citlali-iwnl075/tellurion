/**
 * Skills offered for download on the Assistants page.
 *
 * Display data only. The backend keeps its own trusted copy of each entry
 * (repository, pinned commit, folder, file hashes) and installs by `id` alone,
 * so nothing here decides what gets downloaded.
 */

export type SkillCatalogCategory = 'office' | 'data' | 'plan' | 'dev';

export type SkillCatalogEntry = {
  /** Sent to the backend as `catalog_id`. */
  id: string;
  /** Name the skill has once installed (from its SKILL.md). */
  skillName: string;
  category: SkillCatalogCategory;
  author: string;
  license: 'MIT' | 'Apache-2.0';
  /** Repository page, shown as the source link. */
  repoUrl: string;
  /** What the skill expects on the computer. Product names, not translated. */
  needs: readonly string[];
  /** GitHub stars snapshot (read from the GitHub API on SKILL_STARS_AS_OF). */
  stars: number;
  /** True when the pinned catalog ships scripts (Python / Node / shell / PowerShell). */
  scripts: boolean;
};

/** Date the `stars` counts were read from the GitHub API (`stargazers_count`). */
export const SKILL_STARS_AS_OF = '2026-12-18';

/** Compact GitHub-style star count: `744`, `7.7k`, `28.7k`, `209k`. */
export function formatSkillStars(stars: number): string {
  if (!Number.isFinite(stars) || stars <= 0) return '0';
  const n = Math.round(stars);
  if (n < 1000) return String(n);
  if (n < 100000) {
    const k = (n / 1000).toFixed(1);
    return `${k.endsWith('.0') ? k.slice(0, -2) : k}k`;
  }
  return `${Math.round(n / 1000)}k`;
}

/** Short month/day for the snapshot date so the card can say "as of 12/18": `'2026-12-18'` -> `'12/18'`. */
export function formatStarsAsOf(date: string = SKILL_STARS_AS_OF): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  return m ? `${Number(m[1])}/${Number(m[2])}` : date;
}

const ANTHROPIC = 'https://github.com/anthropics/skills';

export const SKILL_CATALOG_CATEGORIES: readonly SkillCatalogCategory[] = ['office', 'data', 'plan', 'dev'];

export const SKILL_CATALOG: readonly SkillCatalogEntry[] = [
  {
    id: 'anthropic-docx',
    skillName: 'docx',
    category: 'office',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: ['Python', 'LibreOffice'],
    stars: 209284,
    scripts: true,
  },
  {
    id: 'anthropic-pptx',
    skillName: 'pptx',
    category: 'office',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: ['Python', 'Node.js', 'LibreOffice'],
    stars: 209284,
    scripts: true,
  },
  {
    id: 'anthropic-xlsx',
    skillName: 'xlsx',
    category: 'office',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: ['Python', 'LibreOffice'],
    stars: 209284,
    scripts: true,
  },
  {
    id: 'anthropic-pdf',
    skillName: 'pdf',
    category: 'office',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: ['Python'],
    stars: 209284,
    scripts: true,
  },
  {
    id: 'slide-maker',
    skillName: 'slide-maker',
    category: 'office',
    author: 'addsumtech',
    license: 'MIT',
    repoUrl: 'https://github.com/addsumtech/slides_maker',
    needs: ['Python'],
    stars: 744,
    scripts: true,
  },
  {
    id: 'huashu-excel',
    skillName: 'huashu-excel',
    category: 'data',
    author: 'alchaincyf',
    license: 'MIT',
    repoUrl: 'https://github.com/alchaincyf/huashu-excel',
    needs: ['Python'],
    stars: 497,
    scripts: true,
  },
  {
    id: 'data-analysis',
    skillName: 'data-analysis-skills',
    category: 'data',
    author: 'cabbage2000-lab',
    license: 'MIT',
    repoUrl: 'https://github.com/cabbage2000-lab/data-analysis-skills',
    needs: ['Python'],
    stars: 29,
    scripts: true,
  },
  {
    id: 'mermaid',
    skillName: 'mermaid',
    category: 'data',
    author: 'WH-2099',
    license: 'MIT',
    repoUrl: 'https://github.com/WH-2099/mermaid-skill',
    needs: [],
    stars: 307,
    scripts: false,
  },
  {
    id: 'planning-with-files',
    skillName: 'planning-with-files-zh',
    category: 'plan',
    author: 'OthmanAdi',
    license: 'MIT',
    repoUrl: 'https://github.com/OthmanAdi/planning-with-files',
    needs: [],
    stars: 28662,
    scripts: true,
  },
  {
    id: 'writing-plans',
    skillName: 'writing-plans',
    category: 'plan',
    author: 'obra',
    license: 'MIT',
    repoUrl: 'https://github.com/obra/superpowers',
    needs: [],
    stars: 340207,
    scripts: false,
  },
  {
    id: 'waza-write',
    skillName: 'write',
    category: 'plan',
    author: 'tw93',
    license: 'MIT',
    repoUrl: 'https://github.com/tw93/Waza',
    needs: [],
    stars: 7743,
    scripts: true,
  },
  {
    id: 'frontend-design',
    skillName: 'frontend-design',
    category: 'dev',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: [],
    stars: 209284,
    scripts: false,
  },
  {
    id: 'webapp-testing',
    skillName: 'webapp-testing',
    category: 'dev',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: ['Python', 'Playwright'],
    stars: 209284,
    scripts: true,
  },
  {
    id: 'mcp-builder',
    skillName: 'mcp-builder',
    category: 'dev',
    author: 'Anthropic',
    license: 'Apache-2.0',
    repoUrl: ANTHROPIC,
    needs: ['Python / Node.js'],
    stars: 209284,
    scripts: true,
  },
];
