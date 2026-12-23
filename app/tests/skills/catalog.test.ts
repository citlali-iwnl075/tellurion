// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  DOWNLOAD_TIMEOUT_MS,
  INSTALLED_RECORD_NAME,
  MAX_FILES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  SKILL_CATALOG_BY_ID,
  SKILL_CATALOG_ENTRIES,
  STAGING_PREFIX,
  getSkillEntry,
  isAllowedDownloadUrl,
  isSafePathSegment,
  isSafeRelativePath,
  parseRepo,
  skillEntryHash,
  skillFileUrl,
  validateCatalog,
  type SkillCatalogEntry,
} from '../../src/main/skills/catalog';
import { SKILL_CATALOG } from '../../src/shared/batch8/skillCatalog';
import rawCatalog from '../../src/main/skills/catalog.json';

function cloneRaw(): Record<string, Record<string, unknown>> {
  return JSON.parse(JSON.stringify(rawCatalog)) as Record<string, Record<string, unknown>>;
}

function expectValid(entry: SkillCatalogEntry): void {
  for (const relative of Object.keys(entry.files)) {
    const url = skillFileUrl(entry, relative);
    expect(url.startsWith('https://raw.githubusercontent.com/')).toBe(true);
    expect(isAllowedDownloadUrl(url)).toBe(true);
  }
}

describe('pinned skill catalog (real catalog.json)', () => {
  it('has exactly the same ids and display names as shared/batch8/skillCatalog.ts', () => {
    expect(SKILL_CATALOG_ENTRIES.map((entry) => entry.id)).toEqual(SKILL_CATALOG.map((item) => item.id));
    expect(SKILL_CATALOG_ENTRIES).toHaveLength(14);
    for (const shared of SKILL_CATALOG) {
      const entry = getSkillEntry(shared.id);
      expect(entry).not.toBeNull();
      expect(entry?.name).toBe(shared.skillName);
    }
  });

  it('pins a 40-hex commit, safe subdir and 64-hex sha256 for every file', () => {
    for (const entry of SKILL_CATALOG_ENTRIES) {
      expect(entry.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(parseRepo(entry.repo)).not.toBeNull();
      expect(entry.subdir === '' || isSafeRelativePath(entry.subdir)).toBe(true);
      expect(isSafePathSegment(entry.name)).toBe(true);
      expect(entry.license.length).toBeGreaterThan(0);
      expect(Object.keys(entry.files).length).toBeGreaterThan(0);
      expect(Object.keys(entry.files).length).toBeLessThanOrEqual(MAX_FILES);
      for (const [relative, hash] of Object.entries(entry.files)) {
        expect(isSafeRelativePath(relative)).toBe(true);
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
      }
      expectValid(entry);
    }
  });

  it('derives raw URLs under the pinned commit and subdir; root LICENSE stays at repo root', () => {
    const docx = getSkillEntry('anthropic-docx');
    expect(docx).not.toBeNull();
    expect(skillFileUrl(docx!, 'SKILL.md')).toBe(
      `https://raw.githubusercontent.com/${docx!.repo}/${docx!.commit}/skills/docx/SKILL.md`
    );

    const rooted = SKILL_CATALOG_ENTRIES.find(
      (entry) => entry.rootLicense && entry.subdir !== '' && entry.files['LICENSE'] !== undefined
    );
    expect(rooted).toBeDefined();
    expect(skillFileUrl(rooted!, 'LICENSE')).toBe(
      `https://raw.githubusercontent.com/${rooted!.repo}/${rooted!.commit}/LICENSE`
    );
    expect(skillFileUrl(rooted!, 'SKILL.md')).toBe(
      `https://raw.githubusercontent.com/${rooted!.repo}/${rooted!.commit}/${rooted!.subdir}/SKILL.md`
    );
  });

  it('keeps every non-root entry file under subdir and every entry free of unsafe paths', () => {
    for (const entry of SKILL_CATALOG_ENTRIES) {
      for (const relative of Object.keys(entry.files)) {
        const url = skillFileUrl(entry, relative);
        if (entry.rootLicense && relative === 'LICENSE') continue;
        const repoPath = entry.subdir === '' ? relative : `${entry.subdir}/${relative}`;
        expect(url.endsWith(`/${entry.commit}/${repoPath}`)).toBe(true);
      }
    }
  });

  it('exports the legacy size limits and record names', () => {
    expect(MAX_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_TOTAL_BYTES).toBe(50 * 1024 * 1024);
    expect(MAX_FILES).toBe(500);
    expect(DOWNLOAD_TIMEOUT_MS).toBe(60_000);
    expect(STAGING_PREFIX).toBe('.tmp-');
    expect(INSTALLED_RECORD_NAME).toBe('installed.json');
    expect(SKILL_CATALOG_BY_ID.size).toBe(14);
  });
});

describe('validateCatalog rejects tampered catalogs', () => {
  it('rejects a missing shared id and an unknown id', () => {
    const missing = cloneRaw();
    delete missing['mermaid'];
    expect(() => validateCatalog(missing)).toThrow(/missing id: mermaid/);

    const extra = cloneRaw();
    extra['not-in-shared'] = { ...extra['mermaid']! };
    expect(() => validateCatalog(extra)).toThrow(/unknown id: not-in-shared/);
  });

  it('rejects a name that does not match the shared skillName or is unsafe', () => {
    const mismatch = cloneRaw();
    mismatch['mermaid']!['name'] = 'other';
    expect(() => validateCatalog(mismatch)).toThrow(/name must match shared skillName/);

    const unsafe = cloneRaw();
    unsafe['mermaid']!['name'] = '../mermaid';
    expect(() => validateCatalog(unsafe)).toThrow();
  });

  it('rejects bad commits, repos and subdirs', () => {
    for (const commit of ['A'.repeat(40), 'a'.repeat(39), 'a'.repeat(41), 'g'.repeat(40), '', null]) {
      const raw = cloneRaw();
      raw['mermaid']!['commit'] = commit;
      expect(() => validateCatalog(raw)).toThrow(/commit must be 40 lowercase hex/);
    }
    for (const repo of ['https://evil.example/x', 'owner', 'a/b/c', 'owner/..', 'own er/repo', '']) {
      const raw = cloneRaw();
      raw['mermaid']!['repo'] = repo;
      expect(() => validateCatalog(raw)).toThrow(/invalid repo/);
    }
    for (const subdir of ['../outside', 'skills/../x', 'skills\\x', '/abs', 'skills//x', 'skills/']) {
      const raw = cloneRaw();
      raw['mermaid']!['subdir'] = subdir;
      expect(() => validateCatalog(raw)).toThrow(/invalid subdir/);
    }
  });

  it('rejects traversal, absolute, backslash and reserved file paths', () => {
    const badPaths = [
      '../escape.md',
      'scripts/../../escape.md',
      '/etc/passwd',
      'scripts\\run.sh',
      'C:/windows/x',
      'scripts//x',
      'scripts/./x',
      'scripts/',
      '',
      'CON',
      'scripts/NUL.txt',
      'trailing.',
      'has space.md',
    ];
    for (const bad of badPaths) {
      const raw = cloneRaw();
      raw['mermaid']!['files'] = { [bad]: 'a'.repeat(64) };
      expect(() => validateCatalog(raw), bad).toThrow(/unsafe file path/);
    }
  });

  it('rejects bad sha256, duplicate (case-insensitive) paths and unknown fields', () => {
    const upper = cloneRaw();
    upper['mermaid']!['files'] = { 'SKILL.md': 'A'.repeat(64) };
    expect(() => validateCatalog(upper)).toThrow(/invalid sha256/);

    const short = cloneRaw();
    short['mermaid']!['files'] = { 'SKILL.md': 'a'.repeat(63) };
    expect(() => validateCatalog(short)).toThrow(/invalid sha256/);

    const dup = cloneRaw();
    dup['mermaid']!['files'] = { 'SKILL.md': 'a'.repeat(64), 'skill.md': 'b'.repeat(64) };
    expect(() => validateCatalog(dup)).toThrow(/duplicate file path/);

    const unknown = cloneRaw();
    unknown['mermaid']!['url'] = 'https://evil.example/SKILL.md';
    expect(() => validateCatalog(unknown)).toThrow(/unknown field url/);

    const noFiles = cloneRaw();
    noFiles['mermaid']!['files'] = {};
    expect(() => validateCatalog(noFiles)).toThrow(/files must not be empty/);
  });

  it('rejects non-boolean flags', () => {
    const raw = cloneRaw();
    raw['mermaid']!['root_license'] = 'yes';
    expect(() => validateCatalog(raw)).toThrow(/root_license/);
    const raw2 = cloneRaw();
    raw2['mermaid']!['individual_files'] = 1;
    expect(() => validateCatalog(raw2)).toThrow(/individual_files/);
  });
});

describe('download URL allowlist (only GitHub raw at the pinned commit)', () => {
  const commit = 'a'.repeat(40);
  const good = `https://raw.githubusercontent.com/anthropics/skills/${commit}/skills/docx/SKILL.md`;

  it('accepts exactly the expected raw URL shape', () => {
    expect(isAllowedDownloadUrl(good)).toBe(true);
  });

  it('rejects another scheme, host, port, userinfo, query, fragment and weird paths', () => {
    const bad = [
      good.replace('https:', 'http:'),
      good.replace('raw.githubusercontent.com', 'raw.githubusercontent.com.evil.example'),
      good.replace('raw.githubusercontent.com', 'evil.example'),
      good.replace('raw.githubusercontent.com', 'raw.githubusercontent.com:8443'),
      good.replace('https://', 'https://user@'),
      `${good}?download=1`,
      `${good}#frag`,
      good.replace('SKILL.md', 'SKILL.md%00.txt'),
      good.replace('SKILL.md', '%2e%2e/SKILL.md'),
      good.replace('SKILL.md', 'a\\b.md'),
      good.replace(commit, 'a'.repeat(39)),
      good.replace(commit, 'A'.repeat(40)),
      `https://raw.githubusercontent.com/anthropics/skills/${commit}`,
      `https://raw.githubusercontent.com/anthropics/skills/${commit}/`,
      `https://raw.githubusercontent.com/anthropics/skills/${commit}/../x`,
      '',
      'not a url',
    ];
    for (const url of bad) expect(isAllowedDownloadUrl(url), url).toBe(false);
  });
});

describe('path helpers', () => {
  it('isSafePathSegment', () => {
    expect(isSafePathSegment('SKILL.md')).toBe(true);
    expect(isSafePathSegment('.claude')).toBe(true);
    expect(isSafePathSegment('..')).toBe(false);
    expect(isSafePathSegment('.')).toBe(false);
    expect(isSafePathSegment('a/b')).toBe(false);
    expect(isSafePathSegment('a\\b')).toBe(false);
    expect(isSafePathSegment('NUL.txt')).toBe(false);
    expect(isSafePathSegment('com1')).toBe(false);
    expect(isSafePathSegment('trailing.')).toBe(false);
    expect(isSafePathSegment('')).toBe(false);
  });

  it('isSafeRelativePath', () => {
    expect(isSafeRelativePath('SKILL.md')).toBe(true);
    expect(isSafeRelativePath('.claude/skills/mermaid/SKILL.md')).toBe(true);
    expect(isSafeRelativePath('scripts/__init__.py')).toBe(true);
    for (const bad of ['', '.', '..', 'a/../b', '/a', 'a/', 'a//b', 'a\\b', 'C:/a', 'a/./b', 'a /b', 'a/b.']) {
      expect(isSafeRelativePath(bad), bad).toBe(false);
    }
  });

  it('parseRepo requires exactly owner/repo with safe segments', () => {
    expect(parseRepo('anthropics/skills')).toEqual({ owner: 'anthropics', name: 'skills' });
    for (const bad of ['', 'owner', 'owner/', '/repo', 'a/b/c', 'a/../b', 'a/b\\c', 'a/b?x', 'own er/repo', 'https://github.com/a/b']) {
      expect(parseRepo(bad), bad).toBeNull();
    }
  });

  it('skillFileUrl refuses unsafe relative paths and bad entries', () => {
    const entry = getSkillEntry('anthropic-docx')!;
    expect(() => skillFileUrl(entry, '../x')).toThrow(/Unsafe skill file path/);
    expect(() => skillFileUrl(entry, 'a\\b')).toThrow(/Unsafe skill file path/);
    expect(() => skillFileUrl({ ...entry, commit: 'xyz' }, 'SKILL.md')).toThrow(/Unsafe skill commit/);
    expect(() => skillFileUrl({ ...entry, repo: 'a/b/c' }, 'SKILL.md')).toThrow(/Unsafe skill repo/);
    expect(() => skillFileUrl({ ...entry, subdir: '../x' }, 'SKILL.md')).toThrow(/Unsafe skill subdir/);
  });
});

describe('skillEntryHash', () => {
  it('is stable across key order and changes when a hash or path changes', () => {
    const entry = getSkillEntry('mermaid')!;
    const keys = Object.keys(entry.files);
    const reversed: Record<string, string> = {};
    for (const key of [...keys].reverse()) reversed[key] = entry.files[key]!;
    expect(skillEntryHash({ ...entry, files: reversed })).toBe(skillEntryHash(entry));

    const changed = { ...entry, files: { ...entry.files, [keys[0]!]: 'b'.repeat(64) } };
    expect(skillEntryHash(changed)).not.toBe(skillEntryHash(entry));
    expect(skillEntryHash(entry)).toMatch(/^[0-9a-f]{64}$/);
  });
});
