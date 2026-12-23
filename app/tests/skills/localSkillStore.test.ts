// @vitest-environment node
import * as fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_SKILLS_RECORD,
  LOCAL_SKILL_CONTENT_MAX_BYTES,
  LOCAL_SKILL_DESCRIPTION_MAX,
  LOCAL_SKILL_FILE,
  buildLocalSkillMarkdown,
  isValidLocalSkillName,
  localSkillId,
  parseLocalSkillId,
  utf8ByteLength,
  validateLocalSkillInput,
  type LocalSkillInput,
} from '../../src/shared/skills/localSkill';
import { getSkillEntry, SKILLS_DIR_NAME, skillEntryHash, type SkillCatalogEntry } from '../../src/main/skills/catalog';
import { createLocalSkillStore, localSkillDir } from '../../src/main/skills/localSkillStore';
import { createSkillStore, type SkillFs } from '../../src/main/skills/skillStore';
import { copySkillsInto } from '../../src/main/skills/skillDelivery';
import { createKnowledgeRoots } from '../../src/main/knowledge/rootsStore';
import { createToolDelivery, TOOL_DELIVERY_ENV, type ToolDeliveryOptions } from '../../src/main/toolDelivery';

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

const MERMAID = getSkillEntry('mermaid')!;
const DOCX = getSkillEntry('anthropic-docx')!;
const GOOD: LocalSkillInput = {
  name: 'weekly-report',
  description: '把一周的工作写成周报',
  content: '1. 先列出三件大事\n2. 每件一句话',
};

async function listTree(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    const absolute = join(dir, name);
    const relative = prefix === '' ? name : `${prefix}/${name}`;
    const stat = await fsp.lstat(absolute);
    if (stat.isDirectory()) {
      out.push(`${relative}/`);
      out.push(...(await listTree(absolute, relative)));
    } else {
      out.push(relative);
    }
  }
  return out;
}

async function makeLocalStore(options: { userData?: string; fs?: SkillFs; catalog?: readonly SkillCatalogEntry[]; randomName?: () => string } = {}) {
  const userData = options.userData ?? (await makeTemp('tellurion-local-skills-'));
  const skillsRoot = join(userData, SKILLS_DIR_NAME);
  const store = createLocalSkillStore({
    skillsRoot,
    fs: options.fs ?? (fsp as unknown as SkillFs),
    catalog: options.catalog ?? [MERMAID, DOCX],
    now: () => new Date('2026-12-18T08:00:00.000Z'),
    randomName: options.randomName ?? (() => 'fixed'),
  });
  return { userData, skillsRoot, store };
}

async function readIndex(skillsRoot: string): Promise<{ version: number; skills: Array<Record<string, unknown>> }> {
  return JSON.parse(await fsp.readFile(join(skillsRoot, LOCAL_SKILLS_RECORD), 'utf8')) as {
    version: number;
    skills: Array<Record<string, unknown>>;
  };
}

describe('localSkill shared helpers (S194)', () => {
  it('accepts a trimmed slug and rejects unsafe names', () => {
    expect(isValidLocalSkillName('weekly-report')).toBe(true);
    expect(isValidLocalSkillName('a1')).toBe(true);
    expect(isValidLocalSkillName('x'.repeat(40))).toBe(true);
    const bad = [
      '',
      'a',
      'x'.repeat(41),
      'Weekly-Report',
      'weekly report',
      '-weekly',
      'weekly-',
      'weekly--', // trailing hyphen
      '../weekly',
      'weekly/report',
      'weekly\\report',
      '.hidden',
      'weekly.report',
      'weekly_report',
      'weekly:report',
      '周报',
      'weekly\u0000',
    ];
    for (const name of bad) expect(isValidLocalSkillName(name), JSON.stringify(name)).toBe(false);
    expect(validateLocalSkillInput({ ...GOOD, name: '  weekly-report  ' })).toEqual({
      ok: true,
      draft: { ...GOOD, description: GOOD.description, content: GOOD.content },
    });
    for (const name of bad) {
      expect(validateLocalSkillInput({ ...GOOD, name }), JSON.stringify(name)).toEqual({
        ok: false,
        code: 'INVALID_NAME',
      });
    }
  });

  it('validates description and content limits', () => {
    expect(validateLocalSkillInput({ ...GOOD, description: '   ' })).toEqual({
      ok: false,
      code: 'INVALID_DESCRIPTION',
    });
    expect(validateLocalSkillInput({ ...GOOD, description: 'a'.repeat(LOCAL_SKILL_DESCRIPTION_MAX + 1) })).toEqual({
      ok: false,
      code: 'INVALID_DESCRIPTION',
    });
    expect(validateLocalSkillInput({ ...GOOD, description: '第一行\n第二行' })).toEqual({
      ok: false,
      code: 'INVALID_DESCRIPTION',
    });
    expect(validateLocalSkillInput({ ...GOOD, content: '  \n\t ' })).toEqual({
      ok: false,
      code: 'INVALID_CONTENT',
    });
    expect(validateLocalSkillInput({ ...GOOD, content: 42 as unknown as string })).toEqual({
      ok: false,
      code: 'INVALID_CONTENT',
    });
    // Size limit is in UTF-8 bytes, not characters.
    expect(validateLocalSkillInput({ ...GOOD, content: 'a'.repeat(LOCAL_SKILL_CONTENT_MAX_BYTES) }).ok).toBe(true);
    expect(validateLocalSkillInput({ ...GOOD, content: 'a'.repeat(LOCAL_SKILL_CONTENT_MAX_BYTES + 1) })).toEqual({
      ok: false,
      code: 'TOO_LARGE',
    });
    const cjk = '字'.repeat(Math.floor(LOCAL_SKILL_CONTENT_MAX_BYTES / 3) + 1);
    expect(cjk.length).toBeLessThan(LOCAL_SKILL_CONTENT_MAX_BYTES);
    expect(utf8ByteLength(cjk)).toBeGreaterThan(LOCAL_SKILL_CONTENT_MAX_BYTES);
    expect(validateLocalSkillInput({ ...GOOD, content: cjk })).toEqual({ ok: false, code: 'TOO_LARGE' });
  });

  it('round-trips local ids and only accepts safe names after the prefix', () => {
    expect(localSkillId('weekly-report')).toBe('local:weekly-report');
    expect(parseLocalSkillId('local:weekly-report')).toBe('weekly-report');
    for (const bad of ['weekly-report', 'local:', 'local:../x', 'local:A', 'local:a/b', 'local:a', null, 7, {}]) {
      expect(parseLocalSkillId(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('builds SKILL.md with frontmatter and LF-only body', () => {
    const checked = validateLocalSkillInput({ ...GOOD, content: '1. 一\r\n2. 二\r\n' });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(buildLocalSkillMarkdown(checked.draft)).toBe(
      '---\nname: weekly-report\ndescription: 把一周的工作写成周报\n---\n\n1. 一\n2. 二\n'
    );
  });
});

describe('createLocalSkillStore (S194)', () => {
  it('creates <skillsRoot>/<name>/SKILL.md plus an index record and lists it', async () => {
    const { userData, skillsRoot, store } = await makeLocalStore();
    expect(await store.create(GOOD)).toEqual({
      ok: true,
      data: { name: 'weekly-report', description: '把一周的工作写成周报', createdAt: '2026-12-18T08:00:00.000Z' },
    });
    expect(await listTree(userData)).toEqual([
      'skills/',
      'skills/local-skills.json',
      'skills/weekly-report/',
      'skills/weekly-report/SKILL.md',
    ]);
    expect(await fsp.readFile(join(skillsRoot, 'weekly-report', LOCAL_SKILL_FILE), 'utf8')).toBe(
      buildLocalSkillMarkdown(validateLocalSkillInput(GOOD).ok ? (validateLocalSkillInput(GOOD) as { ok: true; draft: LocalSkillInput }).draft : GOOD)
    );
    expect(await readIndex(skillsRoot)).toEqual({
      version: 1,
      skills: [{ name: 'weekly-report', description: '把一周的工作写成周报', createdAt: '2026-12-18T08:00:00.000Z' }],
    });
    expect(await store.list()).toEqual({
      ok: true,
      data: [{ name: 'weekly-report', description: '把一周的工作写成周报', createdAt: '2026-12-18T08:00:00.000Z' }],
    });
  });

  it('never writes outside the skills root for traversal-style names', async () => {
    const { userData, skillsRoot, store } = await makeLocalStore();
    for (const name of ['../evil', '..', 'a/b', 'a\\b', 'C:\\evil', '.hidden', 'sub/../../evil']) {
      expect(await store.create({ ...GOOD, name }), name).toEqual({ ok: false, code: 'INVALID_NAME' });
    }
    expect(localSkillDir(skillsRoot, '../evil')).toBeNull();
    expect(localSkillDir(skillsRoot, 'a/b')).toBeNull();
    expect(localSkillDir(skillsRoot, GOOD.name)).toBe(join(skillsRoot, GOOD.name));
    // Nothing was created anywhere (root itself is not even created).
    expect(await listTree(userData)).toEqual([]);
    expect(existsSync(join(dirname(skillsRoot), 'evil'))).toBe(false);
  });

  it('refuses names that collide with a catalogue skill, an existing folder or another local skill', async () => {
    const { skillsRoot, store } = await makeLocalStore();
    // Catalogue id / name (mermaid, anthropic-docx).
    expect(await store.create({ ...GOOD, name: 'mermaid' })).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await store.create({ ...GOOD, name: 'anthropic-docx' })).toEqual({ ok: false, code: 'CONFLICT' });
    // Stray folder that is not indexed.
    await fsp.mkdir(join(skillsRoot, 'stray-folder'), { recursive: true });
    await fsp.writeFile(join(skillsRoot, 'stray-folder', 'keep.txt'), 'keep me', 'utf8');
    expect(await store.create({ ...GOOD, name: 'stray-folder' })).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await fsp.readFile(join(skillsRoot, 'stray-folder', 'keep.txt'), 'utf8')).toBe('keep me');
    // Same local skill twice: second one keeps the first untouched.
    expect((await store.create(GOOD)).ok).toBe(true);
    expect(await store.create({ ...GOOD, content: '改写的内容' })).toEqual({ ok: false, code: 'CONFLICT' });
    const raw = await fsp.readFile(join(skillsRoot, GOOD.name, LOCAL_SKILL_FILE), 'utf8');
    expect(raw).toContain('1. 先列出三件大事');
    expect(raw).not.toContain('改写的内容');
  });

  it('rejects oversize / invalid input without touching the disk', async () => {
    const { userData, store } = await makeLocalStore();
    expect(await store.create({ ...GOOD, content: 'a'.repeat(LOCAL_SKILL_CONTENT_MAX_BYTES + 1) })).toEqual({
      ok: false,
      code: 'TOO_LARGE',
    });
    expect(await store.create({ ...GOOD, description: '' })).toEqual({ ok: false, code: 'INVALID_DESCRIPTION' });
    expect(await store.create(null)).toEqual({ ok: false, code: 'INVALID_NAME' });
    expect(await listTree(userData)).toEqual([]);
  });

  it('never overwrites a corrupt index (list/create/remove all answer STORAGE)', async () => {
    const { skillsRoot, store } = await makeLocalStore();
    await fsp.mkdir(skillsRoot, { recursive: true });
    const corrupt = '{not json';
    await fsp.writeFile(join(skillsRoot, LOCAL_SKILLS_RECORD), corrupt, 'utf8');
    expect(await store.list()).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.create(GOOD)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await store.remove(GOOD.name)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await fsp.readFile(join(skillsRoot, LOCAL_SKILLS_RECORD), 'utf8')).toBe(corrupt);
    // A structurally wrong index is treated the same way.
    const wrong = JSON.stringify({ version: 2, skills: [] });
    await fsp.writeFile(join(skillsRoot, LOCAL_SKILLS_RECORD), wrong, 'utf8');
    expect(await store.create(GOOD)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await fsp.readFile(join(skillsRoot, LOCAL_SKILLS_RECORD), 'utf8')).toBe(wrong);
  });

  it('rolls the new folder back when the index write fails', async () => {
    const userData = await makeTemp('tellurion-local-skills-');
    const skillsRoot = join(userData, SKILLS_DIR_NAME);
    const fsImpl = {
      mkdir: fsp.mkdir.bind(fsp),
      readdir: fsp.readdir.bind(fsp),
      readFile: fsp.readFile.bind(fsp),
      writeFile: fsp.writeFile.bind(fsp),
      rm: fsp.rm.bind(fsp),
      lstat: fsp.lstat.bind(fsp),
      rename: async (from: string, to: string): Promise<void> => {
        if (to.endsWith(LOCAL_SKILLS_RECORD)) throw new Error('disk full');
        await fsp.rename(from, to);
      },
    } as unknown as SkillFs;
    const store = createLocalSkillStore({
      skillsRoot,
      fs: fsImpl,
      catalog: [MERMAID],
      now: () => new Date('2026-12-18T08:00:00.000Z'),
      randomName: () => 'r1',
    });
    expect(await store.create(GOOD)).toEqual({ ok: false, code: 'STORAGE' });
    expect(await listTree(skillsRoot)).toEqual([]);
    expect(await store.list()).toEqual({ ok: true, data: [] });
  });

  it('removes the folder and the index entry, and reports unknown / invalid names', async () => {
    const { userData, skillsRoot, store } = await makeLocalStore();
    expect((await store.create(GOOD)).ok).toBe(true);
    expect(await store.remove(GOOD.name)).toEqual({ ok: true, data: { removed: true } });
    expect(await listTree(userData)).toEqual(['skills/', 'skills/local-skills.json']);
    expect(await readIndex(skillsRoot)).toEqual({ version: 1, skills: [] });
    expect(await store.list()).toEqual({ ok: true, data: [] });
    expect(await store.remove(GOOD.name)).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect(await store.remove('../evil')).toEqual({ ok: false, code: 'INVALID_NAME' });
    expect(await store.remove(null)).toEqual({ ok: false, code: 'INVALID_NAME' });
  });

  it('drops index entries whose folder or SKILL.md went missing, and refuses to publish a mounted SKILL.md', async () => {
    const { skillsRoot, store } = await makeLocalStore();
    expect((await store.create(GOOD)).ok).toBe(true);
    expect((await store.create({ ...GOOD, name: 'second-one' })).ok).toBe(true);
    // Second skill loses its SKILL.md → hidden from list.
    await fsp.rm(join(skillsRoot, 'second-one', LOCAL_SKILL_FILE));
    expect(await store.list()).toEqual({
      ok: true,
      data: [{ name: 'weekly-report', description: '把一周的工作写成周报', createdAt: '2026-12-18T08:00:00.000Z' }],
    });
    // Make the first skill's folder a symlink if the OS allows it → hidden, and remove never follows it.
    const realOutside = await makeTemp('tellurion-local-outside-');
    await fsp.writeFile(join(realOutside, LOCAL_SKILL_FILE), 'outside', 'utf8');
    const dir = join(skillsRoot, GOOD.name);
    await fsp.rm(dir, { recursive: true, force: true });
    let linked = false;
    try {
      await fsp.symlink(realOutside, dir, 'junction');
      linked = true;
    } catch {
      /* symlink privilege not available: skip the symlink half */
    }
    if (linked) {
      expect(await store.list()).toEqual({ ok: true, data: [] });
      expect(await store.remove(GOOD.name)).toEqual({ ok: true, data: { removed: false } });
      expect(await fsp.readFile(join(realOutside, LOCAL_SKILL_FILE), 'utf8')).toBe('outside');
    }
  });
});

describe('skillStore integration with local skills (S194)', () => {
  async function makeStore() {
    const userData = await makeTemp('tellurion-local-store-');
    const skillsRoot = join(userData, SKILLS_DIR_NAME);
    const store = createSkillStore({
      userDataPath: userData,
      catalog: [MERMAID, DOCX],
      randomName: () => 'r1',
    });
    return { userData, skillsRoot, store };
  }

  async function installCatalogSkill(skillsRoot: string, entry: SkillCatalogEntry): Promise<void> {
    const dir = join(skillsRoot, entry.name);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, LOCAL_SKILL_FILE), 'hello skill\n', 'utf8');
    await fsp.writeFile(
      join(dir, 'installed.json'),
      `${JSON.stringify({
        version: 1,
        id: entry.id,
        name: entry.name,
        commit: entry.commit,
        hash: skillEntryHash(entry),
        fileCount: 1,
        installedAt: '2026-12-16T00:00:00.000Z',
      })}\n`,
      'utf8'
    );
  }

  it('appends local skills to list() marked source: local, without touching catalogue entries', async () => {
    const { skillsRoot, store } = await makeStore();
    await fsp.mkdir(skillsRoot, { recursive: true });
    await installCatalogSkill(skillsRoot, MERMAID);
    const before = await store.list();
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    expect(before.data.map((entry) => entry.id)).toEqual(['mermaid', 'anthropic-docx']);
    for (const entry of before.data) {
      expect(entry.source).toBeUndefined();
      expect(entry.description).toBeUndefined();
    }
    expect(before.data[0].installed).toBe(true);
    expect(before.data[1].installed).toBe(false);

    expect(await store.createLocal(GOOD)).toEqual({
      ok: true,
      data: { name: 'weekly-report', description: '把一周的工作写成周报', createdAt: expect.any(String) },
    });
    const after = await store.list();
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.data).toEqual([
      { id: 'mermaid', name: 'mermaid', commit: MERMAID.commit, fileCount: Object.keys(MERMAID.files).length, installed: true },
      {
        id: 'anthropic-docx',
        name: 'docx',
        commit: DOCX.commit,
        fileCount: Object.keys(DOCX.files).length,
        installed: false,
      },
      {
        id: 'local:weekly-report',
        name: 'weekly-report',
        commit: '',
        fileCount: 1,
        installed: true,
        source: 'local',
        description: '把一周的工作写成周报',
      },
    ]);
  });

  it('removes local skills through remove("local:<name>") and leaves catalogue skills alone', async () => {
    const { skillsRoot, store } = await makeStore();
    await fsp.mkdir(skillsRoot, { recursive: true });
    await installCatalogSkill(skillsRoot, MERMAID);
    expect((await store.createLocal(GOOD)).ok).toBe(true);

    expect(await store.remove('local:weekly-report')).toEqual({
      ok: true,
      data: { id: 'local:weekly-report', removed: true },
    });
    expect(existsSync(join(skillsRoot, GOOD.name))).toBe(false);
    const listed = await store.list();
    expect(listed.ok && listed.data.map((entry) => entry.id)).toEqual(['mermaid', 'anthropic-docx']);
    // Catalogue removal still works and unknown local ids are reported as UNKNOWN_SKILL.
    expect(await store.remove('local:weekly-report')).toEqual({ ok: false, code: 'UNKNOWN_SKILL' });
    expect((await store.remove('mermaid')).ok).toBe(true);
    expect(existsSync(join(skillsRoot, 'mermaid'))).toBe(false);
  });

  it('createLocal surfaces the shared validation and collision codes', async () => {
    const { store } = await makeStore();
    expect(await store.createLocal({ ...GOOD, name: 'Bad Name' })).toEqual({ ok: false, code: 'INVALID_NAME' });
    expect(await store.createLocal({ ...GOOD, name: 'mermaid' })).toEqual({ ok: false, code: 'CONFLICT' });
    expect(await store.createLocal({ ...GOOD, content: '' })).toEqual({ ok: false, code: 'INVALID_CONTENT' });
    expect((await store.createLocal(GOOD)).ok).toBe(true);
    expect(await store.createLocal(GOOD)).toEqual({ ok: false, code: 'CONFLICT' });
  });
});

describe('delivery of local skills (S194)', () => {
  it('copies only SKILL.md for a local skill, to .claude/skills for claude and .agents/skills for codex', async () => {
    const { skillsRoot, store } = await makeLocalStore();
    expect((await store.create(GOOD)).ok).toBe(true);
    // Extra files in the folder are never copied.
    await fsp.writeFile(join(skillsRoot, GOOD.name, 'notes.txt'), 'not delivered', 'utf8');
    const expected = buildLocalSkillMarkdown(
      (validateLocalSkillInput(GOOD) as { ok: true; draft: LocalSkillInput }).draft
    );

    const claudeCwd = await makeTemp('tellurion-local-cwd-');
    const claude = await copySkillsInto({ cli: 'claude', taskCwd: claudeCwd, skillsRoot, names: [], localNames: ['weekly-report'] });
    expect(claude).toEqual({ copied: ['weekly-report'], skipped: [] });
    expect(await listTree(claudeCwd)).toEqual([
      '.claude/',
      '.claude/skills/',
      '.claude/skills/weekly-report/',
      '.claude/skills/weekly-report/SKILL.md',
    ]);
    expect(await fsp.readFile(join(claudeCwd, '.claude', 'skills', 'weekly-report', 'SKILL.md'), 'utf8')).toBe(expected);

    const codexCwd = await makeTemp('tellurion-local-cwd-');
    const codex = await copySkillsInto({ cli: 'codex', taskCwd: codexCwd, skillsRoot, names: [], localNames: ['weekly-report'] });
    expect(codex).toEqual({ copied: ['weekly-report'], skipped: [] });
    expect(await listTree(codexCwd)).toEqual([
      '.agents/',
      '.agents/skills/',
      '.agents/skills/weekly-report/',
      '.agents/skills/weekly-report/SKILL.md',
    ]);
  });

  it('skips unsafe / colliding / missing local names with a reason', async () => {
    const { skillsRoot, store } = await makeLocalStore();
    expect((await store.create(GOOD)).ok).toBe(true);
    // Index-listed name whose SKILL.md went missing.
    expect((await store.create({ ...GOOD, name: 'gone-one' })).ok).toBe(true);
    await fsp.rm(join(skillsRoot, 'gone-one', LOCAL_SKILL_FILE));
    // Index-listed name that collides with a catalogue name (hand-edited index).
    expect((await store.create({ ...GOOD, name: 'hand-made' })).ok).toBe(true);
    const index = await readIndex(skillsRoot);
    index.skills.push({ name: 'mermaid', description: '撞名', createdAt: '2026-12-18T00:00:00.000Z' });
    await fsp.writeFile(join(skillsRoot, LOCAL_SKILLS_RECORD), JSON.stringify(index), 'utf8');

    const cwd = await makeTemp('tellurion-local-cwd-');
    const result = await copySkillsInto({
      cli: 'claude',
      taskCwd: cwd,
      skillsRoot,
      names: [],
      localNames: ['../evil', 'weekly-report', 'gone-one', 'mermaid', 'no-such-local'],
    });
    expect(result.copied).toEqual(['weekly-report']);
    expect(result.skipped).toEqual([
      { name: '../evil', reason: 'INVALID_NAME' },
      { name: 'gone-one', reason: 'NOT_INSTALLED' },
      { name: 'mermaid', reason: 'NAME_CONFLICT' },
      { name: 'no-such-local', reason: 'NOT_INSTALLED' },
    ]);
    expect(await listTree(cwd)).toEqual([
      '.claude/',
      '.claude/skills/',
      '.claude/skills/weekly-report/',
      '.claude/skills/weekly-report/SKILL.md',
    ]);
  });

  it('refuses a symlinked SKILL.md inside a local skill folder when the OS allows symlinks', async () => {
    const { skillsRoot, store } = await makeLocalStore();
    expect((await store.create(GOOD)).ok).toBe(true);
    const outside = await makeTemp('tellurion-local-outside-');
    await fsp.writeFile(join(outside, 'real.md'), 'outside secret', 'utf8');
    const skillFile = join(skillsRoot, GOOD.name, LOCAL_SKILL_FILE);
    await fsp.rm(skillFile);
    try {
      await fsp.symlink(join(outside, 'real.md'), skillFile);
    } catch {
      return; // no symlink privilege here: nothing to assert
    }
    const cwd = await makeTemp('tellurion-local-cwd-');
    const result = await copySkillsInto({ cli: 'claude', taskCwd: cwd, skillsRoot, names: [], localNames: [GOOD.name] });
    expect(result).toEqual({ copied: [], skipped: [{ name: GOOD.name, reason: 'SOURCE_SYMLINK' }] });
    expect(existsSync(join(cwd, '.claude', 'skills', GOOD.name))).toBe(false);
  });

  it('toolDelivery.prepareRun delivers catalogue and local skills together for claude', async () => {
    const userData = await makeTemp('tellurion-local-tools-');
    const skillsRoot = join(userData, SKILLS_DIR_NAME);
    await fsp.mkdir(skillsRoot, { recursive: true });
    // Installed catalogue skill (same shape the real installer writes).
    const mermaidDir = join(skillsRoot, MERMAID.name);
    await fsp.mkdir(mermaidDir, { recursive: true });
    await fsp.writeFile(join(mermaidDir, 'SKILL.md'), 'hello skill\n', 'utf8');
    await fsp.writeFile(
      join(mermaidDir, 'installed.json'),
      `${JSON.stringify({
        version: 1,
        id: MERMAID.id,
        name: MERMAID.name,
        commit: MERMAID.commit,
        hash: skillEntryHash(MERMAID),
        fileCount: 1,
        installedAt: '2026-12-16T00:00:00.000Z',
      })}\n`,
      'utf8'
    );
    const skillStore = createSkillStore({ userDataPath: userData, catalog: [MERMAID, DOCX] });
    expect((await skillStore.createLocal(GOOD)).ok).toBe(true);

    const baseOptions = {
      userDataPath: userData,
      skillStore,
      rootsStore: createKnowledgeRoots({ userDataPath: userData }),
      isPackaged: false,
      execPath: process.execPath,
      resourcesPath: '',
      appPath: 'C:\\apps\\tellurion',
    } as unknown as ToolDeliveryOptions;
    const tool = createToolDelivery({ ...baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    const cwd = await makeTemp('tellurion-local-tools-cwd-');
    const prepared = await tool.prepareRun('claude', cwd);
    expect(prepared).not.toBeNull();
    expect(await listTree(join(cwd, '.claude', 'skills'))).toEqual([
      'mermaid/',
      'mermaid/SKILL.md',
      'weekly-report/',
      'weekly-report/SKILL.md',
    ]);
    const localMd = await fsp.readFile(join(cwd, '.claude', 'skills', GOOD.name, 'SKILL.md'), 'utf8');
    expect(localMd).toContain('name: weekly-report');
    expect(localMd).toContain('1. 先列出三件大事');
    // The index never leaks into the task folder.
    expect(existsSync(join(cwd, '.claude', 'skills', LOCAL_SKILLS_RECORD))).toBe(false);
    expect(existsSync(join(cwd, '.claude', 'skills', GOOD.name, 'installed.json'))).toBe(false);
  });
});
