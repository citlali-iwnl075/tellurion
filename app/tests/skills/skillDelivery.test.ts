// @vitest-environment node
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getSkillEntry, skillEntryHash, type SkillCatalogEntry } from '../../src/main/skills/catalog';
import {
  copySkillsInto,
  skillTargetDir,
  type SkillDeliveryFs,
} from '../../src/main/skills/skillDelivery';

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeEnv(): Promise<{ skillsRoot: string; taskCwd: string }> {
  const userData = await makeTemp('tellurion-delivery-data-');
  const skillsRoot = join(userData, 'skills');
  await fsp.mkdir(skillsRoot, { recursive: true });
  const taskCwd = await makeTemp('tellurion-delivery-task-');
  return { skillsRoot, taskCwd };
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

const MERMAID = getSkillEntry('mermaid')!;
const DOCX = getSkillEntry('anthropic-docx')!;
const DEFAULT_FILES: Record<string, string | Uint8Array> = {
  'SKILL.md': 'hello skill\n',
  'scripts/run.sh': 'echo hi\n',
};

function recordFor(entry: SkillCatalogEntry, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id: entry.id,
    name: entry.name,
    commit: entry.commit,
    hash: skillEntryHash(entry),
    fileCount: 2,
    installedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

async function writeSkillTree(
  dir: string,
  files: Record<string, string | Uint8Array>
): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const dest = join(dir, ...relative.split('/'));
    await fsp.mkdir(dirname(dest), { recursive: true });
    await fsp.writeFile(dest, content);
  }
}

async function makeInstalledSkill(
  skillsRoot: string,
  entry: SkillCatalogEntry,
  files: Record<string, string | Uint8Array> = DEFAULT_FILES,
  recordOverrides: Record<string, unknown> = {}
): Promise<string> {
  const dir = join(skillsRoot, entry.name);
  await fsp.mkdir(dir, { recursive: true });
  await writeSkillTree(dir, files);
  await fsp.writeFile(
    join(dir, 'installed.json'),
    `${JSON.stringify(recordFor(entry, recordOverrides), null, 2)}\n`
  );
  return dir;
}

async function listFilesRecursive(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const dirent of await fsp.readdir(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
    if (dirent.isDirectory()) out.push(...(await listFilesRecursive(join(dir, dirent.name), relative)));
    else out.push(relative);
  }
  return out.sort();
}

async function linkDir(targetDir: string, linkPath: string): Promise<void> {
  await fsp.symlink(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function realFs(overrides: Partial<SkillDeliveryFs> = {}): SkillDeliveryFs {
  const base: SkillDeliveryFs = {
    lstat: async (path) => {
      const stat = await fsp.lstat(path);
      return { isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
    },
    readdir: (path) => fsp.readdir(path),
    mkdir: (path, options) => fsp.mkdir(path, options),
    readFile: (path, encoding) => fsp.readFile(path, encoding),
    copyFile: (source, destination) => fsp.copyFile(source, destination),
    rm: (path, options) => fsp.rm(path, options),
  };
  return { ...base, ...overrides };
}

describe('skillTargetDir', () => {
  const taskCwd = join(tmpdir(), 'tellurion-target-dir-test');

  it('maps claude to .claude/skills and codex/agy to .agents/skills', () => {
    expect(skillTargetDir('claude', taskCwd)).toBe(join(taskCwd, '.claude', 'skills'));
    expect(skillTargetDir('codex', taskCwd)).toBe(join(taskCwd, '.agents', 'skills'));
    expect(skillTargetDir('agy', taskCwd)).toBe(join(taskCwd, '.agents', 'skills'));
    // `gemini` is Tellurion's partner id for the Antigravity (agy) CLI.
    expect(skillTargetDir('gemini', taskCwd)).toBe(join(taskCwd, '.agents', 'skills'));
  });

  it('returns null for unsupported partners and non-absolute taskCwd', () => {
    for (const cli of ['deepseek', 'custom-123', 'unknown', '', 'Claude']) {
      expect(skillTargetDir(cli, taskCwd), cli).toBeNull();
    }
    for (const badCwd of ['relative/task', '', 'task']) {
      expect(skillTargetDir('claude', badCwd), badCwd).toBeNull();
    }
  });
});

describe('copySkillsInto: targets for the three CLIs', () => {
  it.each([
    ['claude', ['.claude', 'skills']],
    ['codex', ['.agents', 'skills']],
    ['agy', ['.agents', 'skills']],
  ] as const)('copies into the %s folder and leaves installed.json behind', async (cli, segments) => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);

    const result = await copySkillsInto({ cli, taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({ copied: ['mermaid'], skipped: [] });

    const targetDir = join(taskCwd, ...segments, 'mermaid');
    expect(await listFilesRecursive(targetDir)).toEqual(['SKILL.md', 'scripts/run.sh']);
    expect(await fsp.readFile(join(targetDir, 'SKILL.md'), 'utf8')).toBe('hello skill\n');
    expect(await fsp.readFile(join(targetDir, 'scripts', 'run.sh'), 'utf8')).toBe('echo hi\n');
    await expect(fsp.lstat(join(targetDir, 'installed.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    // The source library still has its record.
    expect(await listFilesRecursive(join(skillsRoot, 'mermaid'))).toEqual([
      'SKILL.md',
      'installed.json',
      'scripts/run.sh',
    ]);
  });

  it('returns UNSUPPORTED_CLI without touching taskCwd for other partners', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    for (const cli of ['deepseek', 'custom-abc', 'nope']) {
      const result = await copySkillsInto({ cli, taskCwd, skillsRoot, names: ['mermaid'] });
      expect(result, cli).toEqual({
        copied: [],
        skipped: [{ name: 'mermaid', reason: 'UNSUPPORTED_CLI' }],
      });
    }
    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });
});

describe('copySkillsInto: installed/verified check reuses skillStore', () => {
  it('skips uninstalled, unknown and invalid names without creating target folders', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    const result = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot,
      names: ['mermaid', 'not-a-skill', '../escape', 'a/b', 'a\\b', '', '.', '..', 'CON', 'a b'],
    });
    expect(result.copied).toEqual([]);
    expect(result.skipped).toEqual([
      { name: 'mermaid', reason: 'NOT_INSTALLED' },
      { name: 'not-a-skill', reason: 'UNKNOWN_SKILL' },
      { name: '../escape', reason: 'INVALID_NAME' },
      { name: 'a/b', reason: 'INVALID_NAME' },
      { name: 'a\\b', reason: 'INVALID_NAME' },
      { name: '', reason: 'INVALID_NAME' },
      { name: '.', reason: 'INVALID_NAME' },
      { name: '..', reason: 'INVALID_NAME' },
      { name: 'CON', reason: 'INVALID_NAME' },
      { name: 'a b', reason: 'INVALID_NAME' },
    ]);
    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });

  it('skips skills whose installed.json hash or commit no longer matches', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID, DEFAULT_FILES, { hash: 'f'.repeat(64) });
    const badHash = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(badHash).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'NOT_VERIFIED' }],
    });

    await fsp.writeFile(
      join(skillsRoot, 'mermaid', 'installed.json'),
      JSON.stringify(recordFor(MERMAID, { commit: 'd'.repeat(40) }))
    );
    const badCommit = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(badCommit).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'NOT_VERIFIED' }],
    });

    await fsp.writeFile(join(skillsRoot, 'mermaid', 'installed.json'), '{broken');
    const corrupt = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(corrupt).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'NOT_VERIFIED' }],
    });

    await fsp.rm(join(skillsRoot, 'mermaid', 'installed.json'));
    const missingRecord = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(missingRecord).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'NOT_VERIFIED' }],
    });

    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });

  it('copies a mix and reports each skipped entry separately', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    await makeInstalledSkill(skillsRoot, DOCX);

    const result = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot,
      names: ['mermaid', 'missing', 'anthropic-docx'],
    });
    expect(result).toEqual({
      copied: ['mermaid', 'anthropic-docx'],
      skipped: [{ name: 'missing', reason: 'UNKNOWN_SKILL' }],
    });
    const skillsDir = join(taskCwd, '.claude', 'skills');
    expect((await fsp.readdir(skillsDir)).sort()).toEqual(['docx', 'mermaid']);
    expect(await fsp.readFile(join(skillsDir, 'docx', 'SKILL.md'), 'utf8')).toBe('hello skill\n');
  });

  it('accepts the skill folder name as well as the catalogue id', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, DOCX);

    const byId = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['anthropic-docx'] });
    expect(byId).toEqual({ copied: ['anthropic-docx'], skipped: [] });
    expect(await fsp.readFile(join(taskCwd, '.claude', 'skills', 'docx', 'SKILL.md'), 'utf8')).toBe(
      'hello skill\n'
    );

    const taskCwd2 = await makeTemp('tellurion-delivery-task-');
    const byName = await copySkillsInto({ cli: 'claude', taskCwd: taskCwd2, skillsRoot, names: ['docx'] });
    expect(byName).toEqual({ copied: ['docx'], skipped: [] });
    expect(await fsp.readFile(join(taskCwd2, '.claude', 'skills', 'docx', 'SKILL.md'), 'utf8')).toBe(
      'hello skill\n'
    );
  });
});

describe('copySkillsInto: byte-for-byte copy', () => {
  it('copies nested folders, binary bytes and empty files exactly', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    const binary = new Uint8Array([0, 1, 2, 255, 254, 128, 0, 10, 13]);
    const files: Record<string, string | Uint8Array> = {
      'SKILL.md': 'hello skill\n',
      'empty.txt': new Uint8Array(0),
      'assets/logo.bin': binary,
      'scripts/deep/nested/run.sh': 'echo hi\n',
    };
    await makeInstalledSkill(skillsRoot, MERMAID, files);

    const result = await copySkillsInto({ cli: 'codex', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({ copied: ['mermaid'], skipped: [] });

    const targetDir = join(taskCwd, '.agents', 'skills', 'mermaid');
    expect(await listFilesRecursive(targetDir)).toEqual([
      'SKILL.md',
      'assets/logo.bin',
      'empty.txt',
      'scripts/deep/nested/run.sh',
    ]);
    const copiedBinary = await fsp.readFile(join(targetDir, 'assets', 'logo.bin'));
    expect(Buffer.compare(copiedBinary, Buffer.from(binary))).toBe(0);
    expect((await fsp.readFile(join(targetDir, 'empty.txt'))).byteLength).toBe(0);
    expect(await fsp.readFile(join(targetDir, 'scripts', 'deep', 'nested', 'run.sh'), 'utf8')).toBe(
      'echo hi\n'
    );
  });
});

describe('copySkillsInto: input validation and containment', () => {
  it('rejects relative, missing, non-directory and symlinked taskCwd', async () => {
    const { skillsRoot } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    const base = await makeTemp('tellurion-delivery-cwd-');
    const realTask = join(base, 'real-task');
    await fsp.mkdir(realTask);
    const fileTask = join(base, 'file-task');
    await fsp.writeFile(fileTask, 'not a dir');
    const linkTask = join(base, 'link-task');
    await linkDir(realTask, linkTask);

    const cases = ['relative/task', join(base, 'missing'), fileTask, linkTask];
    for (const taskCwd of cases) {
      const result = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
      expect(result, taskCwd).toEqual({
        copied: [],
        skipped: [{ name: 'mermaid', reason: 'INVALID_TASK_CWD' }],
      });
    }
    expect(await fsp.readdir(realTask)).toEqual([]);
  });

  it('rejects relative or missing skillsRoot and a symlinked skillsRoot', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);

    const relativeRoot = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot: 'relative/skills',
      names: ['mermaid'],
    });
    expect(relativeRoot).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'INVALID_SKILLS_ROOT' }],
    });

    const missingRoot = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot: join(tmpdir(), 'tellurion-delivery-does-not-exist-xyz'),
      names: ['mermaid'],
    });
    expect(missingRoot).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'NOT_INSTALLED' }],
    });

    const userData2 = await makeTemp('tellurion-delivery-data2-');
    const linkedRoot = join(userData2, 'skills');
    await linkDir(skillsRoot, linkedRoot);
    const symlinkedRoot = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot: linkedRoot,
      names: ['mermaid'],
    });
    expect(symlinkedRoot).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'SOURCE_SYMLINK' }],
    });
    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });

  it('blocks a tampered catalog name that tries to leave skills/ or the target folder', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    const victim = join(skillsRoot, '..', 'victim');
    await fsp.mkdir(victim, { recursive: true });
    await fsp.writeFile(join(victim, 'keep.txt'), 'keep');
    const evil: SkillCatalogEntry = {
      id: 'evil',
      name: '../victim',
      repo: 'example/repo',
      commit: 'a'.repeat(40),
      subdir: '',
      license: 'MIT',
      rootLicense: false,
      individualFiles: false,
      files: { 'SKILL.md': 'a'.repeat(64) },
    };
    const result = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot,
      names: ['evil'],
      catalog: [evil],
    });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'evil', reason: 'UNSAFE_SOURCE' }],
    });
    expect(await fsp.readFile(join(victim, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });

  it('refuses to overwrite an existing destination folder', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    const targetDir = join(taskCwd, '.claude', 'skills', 'mermaid');
    await fsp.mkdir(targetDir, { recursive: true });
    await fsp.writeFile(join(targetDir, 'keep.txt'), 'keep');

    const result = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'TARGET_EXISTS' }],
    });
    expect(await fsp.readFile(join(targetDir, 'keep.txt'), 'utf8')).toBe('keep');
  });
});

describe('copySkillsInto: symlinks are refused on both sides', () => {
  it('skips a skill whose source folder is a symlink (and does not read through it)', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    const outside = await makeTemp('tellurion-delivery-outside-');
    await makeInstalledSkill(outside, MERMAID);
    await linkDir(join(outside, 'mermaid'), join(skillsRoot, 'mermaid'));

    const result = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'SOURCE_SYMLINK' }],
    });
    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });

  it('skips a skill containing a symlinked subfolder before creating anything in taskCwd', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    const skillDir = await makeInstalledSkill(skillsRoot, MERMAID, { 'SKILL.md': 'hello skill\n' });
    const outside = await makeTemp('tellurion-delivery-outside-');
    await fsp.writeFile(join(outside, 'secret.txt'), 'secret');
    await linkDir(outside, join(skillDir, 'scripts'));

    const result = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'SOURCE_SYMLINK' }],
    });
    expect(await fsp.readdir(taskCwd)).toEqual([]);
  });

  it('skips when the target .claude folder is a symlink', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    const outside = await makeTemp('tellurion-delivery-outside-');
    await linkDir(outside, join(taskCwd, '.claude'));

    const result = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'TARGET_SYMLINK' }],
    });
    expect(await fsp.readdir(outside)).toEqual([]);
  });

  it('skips when the target skills folder (.agents/skills) is a symlink', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    const outside = await makeTemp('tellurion-delivery-outside-');
    await fsp.mkdir(join(taskCwd, '.agents'));
    await linkDir(outside, join(taskCwd, '.agents', 'skills'));

    const result = await copySkillsInto({ cli: 'codex', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'TARGET_SYMLINK' }],
    });
    expect(await fsp.readdir(outside)).toEqual([]);
  });

  it('skips when the destination skill folder itself is a symlink', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID);
    const base = join(taskCwd, '.claude', 'skills');
    await fsp.mkdir(base, { recursive: true });
    const outside = await makeTemp('tellurion-delivery-outside-');
    await fsp.writeFile(join(outside, 'keep.txt'), 'keep');
    await linkDir(outside, join(base, 'mermaid'));

    const result = await copySkillsInto({ cli: 'claude', taskCwd, skillsRoot, names: ['mermaid'] });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'TARGET_SYMLINK' }],
    });
    expect(await fsp.readdir(outside)).toEqual(['keep.txt']);
  });
});

describe('copySkillsInto: fs injection and failure cleanup', () => {
  it('removes the partially copied destination and reports COPY_FAILED when a copy fails', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID, { 'a.txt': 'a', 'b.txt': 'b' });
    let copies = 0;
    const failingFs = realFs({
      copyFile: async (source, destination) => {
        copies += 1;
        if (copies === 2) throw new Error('disk full');
        await fsp.copyFile(source, destination);
      },
    });

    const result = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot,
      names: ['mermaid'],
      fs: failingFs,
    });
    expect(result).toEqual({
      copied: [],
      skipped: [{ name: 'mermaid', reason: 'COPY_FAILED' }],
    });
    expect(await fsp.readdir(join(taskCwd, '.claude', 'skills'))).toEqual([]);
    await expect(fsp.lstat(join(taskCwd, '.claude', 'skills', 'mermaid'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('uses the injected fs for everything', async () => {
    const { skillsRoot, taskCwd } = await makeEnv();
    await makeInstalledSkill(skillsRoot, MERMAID, { 'SKILL.md': 'hello\n' });
    const calls: string[] = [];
    const trackingFs: SkillDeliveryFs = {
      ...realFs(),
      lstat: async (path) => {
        calls.push(`lstat:${path}`);
        const stat = await fsp.lstat(path);
        return { isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
      },
      copyFile: async (source, destination) => {
        calls.push(`copyFile:${source}`);
        await fsp.copyFile(source, destination);
      },
    };
    const result = await copySkillsInto({
      cli: 'claude',
      taskCwd,
      skillsRoot,
      names: ['mermaid'],
      fs: trackingFs,
    });
    expect(result).toEqual({ copied: ['mermaid'], skipped: [] });
    expect(calls.some((call) => call.startsWith('lstat:'))).toBe(true);
    expect(calls.some((call) => call.startsWith('copyFile:'))).toBe(true);
  });
});
