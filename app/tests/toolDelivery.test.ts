// @vitest-environment node
import { brokerEnv } from '../src/main/brokerTokenFile';
import * as fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSkillEntry, SKILLS_DIR_NAME, skillEntryHash, type SkillCatalogEntry } from '../src/main/skills/catalog';
import { createSkillStore } from '../src/main/skills/skillStore';
import { createKnowledgeRoots } from '../src/main/knowledge/rootsStore';
import { knowledgeMcpLaunch } from '../src/main/knowledge/mcpLaunch';
import {
  CLAUDE_MCP_CONFIG_FILE,
  codexMcpArgs,
  codexMcpArgsFor,
  createToolDelivery,
  crossTeamRunContext,
  teamDispatchRunContext,
  KNOWLEDGE_MCP_SERVER_NAME,
  TOOL_DELIVERY_ENV,
  tomlString,
  type ToolDeliveryOptions,
} from '../src/main/toolDelivery';
import { CROSS_TEAM_MCP_SERVER_NAME } from '../src/shared/crossTeam/tool';
import type { CrossTeamLaunchContext } from '../src/main/crossTeam/mcpLaunch';
import { TEAM_DISPATCH_MCP_SERVER_NAME } from '../src/shared/teamDispatch/tool';
import type { TeamDispatchLaunchContext } from '../src/main/teamDispatch/mcpLaunch';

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
const DEFAULT_FILES: Record<string, string> = {
  'SKILL.md': 'hello skill\n',
  'scripts/run.sh': 'echo hi\n',
};

async function installSkill(skillsRoot: string, entry: SkillCatalogEntry): Promise<void> {
  const dir = join(skillsRoot, entry.name);
  await fsp.mkdir(dir, { recursive: true });
  for (const [relative, content] of Object.entries(DEFAULT_FILES)) {
    const dest = join(dir, ...relative.split('/'));
    await fsp.mkdir(dirname(dest), { recursive: true });
    await fsp.writeFile(dest, content, 'utf8');
  }
  await fsp.writeFile(
    join(dir, 'installed.json'),
    `${JSON.stringify({
      version: 1,
      id: entry.id,
      name: entry.name,
      commit: entry.commit,
      hash: skillEntryHash(entry),
      fileCount: Object.keys(DEFAULT_FILES).length,
      installedAt: '2026-12-16T00:00:00.000Z',
    }, null, 2)}\n`,
    'utf8'
  );
}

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

interface Fixture {
  userData: string;
  skillsRoot: string;
  rootsStore: ReturnType<typeof createKnowledgeRoots>;
  launch: { isPackaged: boolean; execPath: string; resourcesPath: string; appPath: string };
  baseOptions: Omit<ToolDeliveryOptions, 'env' | 'rootsStore' | 'skillStore'> & {
    rootsStore: ToolDeliveryOptions['rootsStore'];
    skillStore: ToolDeliveryOptions['skillStore'];
  };
  roots: Array<{ id: string; name: string; dir: string }>;
}

/** Temp userData with `mermaid` installed (and `anthropic-docx` present but not installed). */
async function makeFixture(options: { withRoot?: boolean; install?: boolean } = {}): Promise<Fixture> {
  const withRoot = options.withRoot ?? true;
  const install = options.install ?? true;
  const userData = await makeTemp('tellurion-tools-data-');
  const skillsRoot = join(userData, SKILLS_DIR_NAME);
  await fsp.mkdir(skillsRoot, { recursive: true });
  if (install) await installSkill(skillsRoot, MERMAID);
  // A stray folder without installed.json: the store must not count it as installed.
  await fsp.mkdir(join(skillsRoot, DOCX.name), { recursive: true });
  await fsp.writeFile(join(skillsRoot, DOCX.name, 'SKILL.md'), 'not installed\n', 'utf8');

  const rootsStore = createKnowledgeRoots({ userDataPath: userData });
  const roots: Array<{ id: string; name: string; dir: string }> = [];
  if (withRoot) {
    const knowledgeDir = await makeTemp('tellurion-tools-docs-');
    await fsp.writeFile(join(knowledgeDir, 'note.md'), '# notes\n', 'utf8');
    const added = await rootsStore.add(knowledgeDir);
    expect(added.ok).toBe(true);
    if (added.ok) roots.push({ id: added.data.id, name: added.data.name, dir: added.data.dir });
  }

  const skillStore = createSkillStore({ userDataPath: userData });
  const launch = {
    isPackaged: false,
    execPath: process.execPath,
    resourcesPath: '',
    appPath: 'C:\\apps\\tellurion',
  };
  return {
    userData,
    skillsRoot,
    rootsStore,
    launch,
    roots,
    baseOptions: {
      userDataPath: userData,
      skillStore,
      rootsStore,
      ...launch,
    },
  };
}

describe('createToolDelivery', () => {
  it('returns null and writes nothing when TELLURION_TOOL_DELIVERY is not 1', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const before = await listTree(fixture.userData);
    const tool = createToolDelivery({ ...fixture.baseOptions, env: {} });
    expect(await tool.prepareRun('claude', cwd)).toBeNull();
    expect(await tool.prepareRun('codex', cwd)).toBeNull();
    expect(await tool.prepareRun('claude', cwd, { workspaceDir: cwd })).toBeNull();
    expect(await listTree(cwd)).toEqual([]);
    expect(await listTree(fixture.userData)).toEqual(before);
    // Any other value than '1' is also off.
    const other = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: 'true' } });
    expect(await other.prepareRun('claude', cwd)).toBeNull();
    expect(await listTree(cwd)).toEqual([]);
  });

  it('keeps each workspace delivery private and removes it independently', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-project-');
    const sentinel = join(cwd, CLAUDE_MCP_CONFIG_FILE);
    await fsp.writeFile(sentinel, 'original');
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    const prepare = () => tool.prepareRun('claude', cwd, { workspaceDir: cwd });
    const [first, second] = await Promise.all([prepare(), prepare()]);
    expect(first!.args[1]).not.toBe(second!.args[1]);
    expect(first!.args[2]).toBe('--add-dir');
    expect(first!.allowedSkills).toContain(MERMAID.name);
    expect(first!.allowedTools).toEqual(['mcp__tellurion_knowledge__search_files','mcp__tellurion_knowledge__read_section']);
    expect(await fsp.readdir(cwd)).toEqual([CLAUDE_MCP_CONFIG_FILE]);
    expect(await fsp.readFile(sentinel, 'utf8')).toBe('original');
    expect(await fsp.readdir(first!.args[3])).toEqual(['.claude']);
    await first!.dispose!();
    await expect(fsp.access(first!.args[1])).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fsp.access(first!.args[3])).rejects.toMatchObject({ code: 'ENOENT' });
    await fsp.access(second!.args[1]);
    await second!.dispose!();
  });

  it('delivers Codex workspace skills privately and returns structured MCP settings for stdin only', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-project-');
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    const prepared = await tool.prepareRun('codex', cwd, { workspaceDir: cwd });
    expect(prepared!.args).toEqual([]);
    expect(prepared!.codexServers?.[KNOWLEDGE_MCP_SERVER_NAME]).toBeDefined();
    expect(await fsp.readdir(prepared!.skillRoot!)).toContain(MERMAID.name);
    expect(await fsp.readdir(cwd)).toEqual([]);
    await prepared!.dispose!();
    await expect(fsp.access(prepared!.skillRoot!)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a private directory inside the workspace and cleans up failed delivery', async () => {
    const f = await makeFixture();
    const cwd = await makeTemp('tellurion-project-');
    const tool = createToolDelivery({
      ...f.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      rootsStore: { ...f.rootsStore, async list() { throw Error('offline'); } },
    });
    await expect(tool.prepareRun('claude', f.userData, { workspaceDir: f.userData })).rejects.toThrow('UNSAFE_DELIVERY_DIR');
    await expect(tool.prepareRun('codex', cwd, { workspaceDir: cwd, workspaceExtraDirs: [f.userData] })).rejects.toThrow('UNSAFE_DELIVERY_DIR');
    await expect(tool.prepareRun('claude', cwd, { workspaceDir: cwd })).rejects.toThrow('offline');
    expect((await fsp.readdir(f.userData)).filter(p => p.startsWith('delivery-'))).toEqual([]);
  });

  it('claude: copies installed skills into .claude/skills and adds --mcp-config for the knowledge server', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    const prepared = await tool.prepareRun('claude', cwd);
    const configPath = join(cwd, CLAUDE_MCP_CONFIG_FILE);
    expect(prepared).toEqual({ args: ['--mcp-config', configPath] });

    // Only the installed skill is delivered, with its files but without installed.json.
    expect(await listTree(join(cwd, '.claude', 'skills'))).toEqual([
      `${MERMAID.name}/`,
      `${MERMAID.name}/SKILL.md`,
      `${MERMAID.name}/scripts/`,
      `${MERMAID.name}/scripts/run.sh`,
    ]);
    expect(await fsp.readFile(join(cwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'), 'utf8')).toBe(
      'hello skill\n'
    );
    expect(await fsp.readFile(join(cwd, '.claude', 'skills', MERMAID.name, 'scripts', 'run.sh'), 'utf8')).toBe(
      'echo hi\n'
    );
    expect(existsSync(join(cwd, '.agents'))).toBe(false);

    // MCP config lives inside cwd, matches knowledgeMcpLaunch, and carries no keys.
    const expectedLaunch = knowledgeMcpLaunch({
      roots: fixture.roots,
      userDataPath: fixture.userData,
      ...fixture.launch,
    });
    const raw = await fsp.readFile(configPath, 'utf8');
    const parsed = JSON.parse(raw) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
    expect(parsed.mcpServers[KNOWLEDGE_MCP_SERVER_NAME]).toEqual(expectedLaunch);
    expect(Object.keys(parsed.mcpServers[KNOWLEDGE_MCP_SERVER_NAME].env).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_KNOWLEDGE_ROOTS',
      'TELLURION_USERDATA',
    ]);
    expect(Object.keys(parsed.mcpServers[KNOWLEDGE_MCP_SERVER_NAME])).toEqual(['command', 'args', 'env']);
    expect(raw).not.toMatch(/api[_-]?key|token|secret|password/i);

    // Only expected files exist in cwd.
    expect(await listTree(cwd)).toEqual([
      '.claude/',
      '.claude/skills/',
      '.claude/skills/mermaid/',
      '.claude/skills/mermaid/SKILL.md',
      '.claude/skills/mermaid/scripts/',
      '.claude/skills/mermaid/scripts/run.sh',
      CLAUDE_MCP_CONFIG_FILE,
    ]);
  });

  it('codex: copies installed skills into .agents/skills and adds -c mcp_servers overrides', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    const prepared = await tool.prepareRun('codex', cwd);

    const expectedLaunch = knowledgeMcpLaunch({
      roots: fixture.roots,
      userDataPath: fixture.userData,
      ...fixture.launch,
    });
    expect(prepared).toEqual({ args: codexMcpArgs(expectedLaunch) });

    expect(await listTree(join(cwd, '.agents', 'skills'))).toEqual([
      `${MERMAID.name}/`,
      `${MERMAID.name}/SKILL.md`,
      `${MERMAID.name}/scripts/`,
      `${MERMAID.name}/scripts/run.sh`,
    ]);
    expect(await fsp.readFile(join(cwd, '.agents', 'skills', MERMAID.name, 'SKILL.md'), 'utf8')).toBe(
      'hello skill\n'
    );
    // Codex gets its MCP config purely through -c; nothing is written next to cwd.
    expect(existsSync(join(cwd, CLAUDE_MCP_CONFIG_FILE))).toBe(false);
    expect(existsSync(join(cwd, '.claude'))).toBe(false);
    expect(await listTree(cwd)).toEqual([
      '.agents/',
      '.agents/skills/',
      '.agents/skills/mermaid/',
      '.agents/skills/mermaid/SKILL.md',
      '.agents/skills/mermaid/scripts/',
      '.agents/skills/mermaid/scripts/run.sh',
    ]);

    // Exact argument shape (all values are TOML basic strings).
    const args = prepared!.args;
    const table = `mcp_servers.${KNOWLEDGE_MCP_SERVER_NAME}`;
    expect(args[0]).toBe('-c');
    expect(args[1]).toBe(`${table}.command=${tomlString(expectedLaunch.command)}`);
    expect(args[2]).toBe('-c');
    expect(args[3]).toBe(`${table}.args=[${tomlString(expectedLaunch.args[0])}]`);
    expect(args.length).toBe(10); // command + args + 3 env entries, each as (-c, value)
    expect(args.filter((a) => a === '-c').length).toBe(5);
    expect(args[4]).toBe('-c');
    expect(args[5]).toBe(`${table}.env.ELECTRON_RUN_AS_NODE="1"`);
    expect(args[6]).toBe('-c');
    expect(args[7]).toBe(`${table}.env.TELLURION_KNOWLEDGE_ROOTS=${tomlString(JSON.stringify(fixture.roots))}`);
    expect(args[8]).toBe('-c');
    expect(args[9]).toBe(`${table}.env.TELLURION_USERDATA=${tomlString(fixture.userData)}`);
  });

  it('does not add MCP config or args when there are no knowledge roots (skills still copied)', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });

    const claudeCwd = await makeTemp('tellurion-tools-cwd-');
    expect(await tool.prepareRun('claude', claudeCwd)).toEqual({ args: [] });
    expect(existsSync(join(claudeCwd, CLAUDE_MCP_CONFIG_FILE))).toBe(false);
    expect(await listTree(join(claudeCwd, '.claude', 'skills', MERMAID.name))).toContain('SKILL.md');

    const codexCwd = await makeTemp('tellurion-tools-cwd-');
    expect(await tool.prepareRun('codex', codexCwd)).toEqual({ args: [] });
    expect(await listTree(join(codexCwd, '.agents', 'skills', MERMAID.name))).toContain('SKILL.md');
  });

  it('delivers nothing when no skills are installed, but still adds MCP args for existing roots', async () => {
    const fixture = await makeFixture({ install: false });
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const prepared = await tool.prepareRun('claude', cwd);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(existsSync(join(cwd, '.claude'))).toBe(false);
    expect(existsSync(join(cwd, '.agents'))).toBe(false);
  });

  it('writes only inside cwd: userData and HOME stay untouched', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const home = await makeTemp('tellurion-tools-home-');
    const userDataBefore = await listTree(fixture.userData);
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1', HOME: home, USERPROFILE: home },
    });
    await tool.prepareRun('claude', cwd);
    await tool.prepareRun('codex', cwd);
    expect(await listTree(fixture.userData)).toEqual(userDataBefore);
    expect(await listTree(home)).toEqual([]);
    // Nothing was written outside cwd in the userData tree: still only the fixture's files.
    expect(userDataBefore).toContain('skills/mermaid/SKILL.md');
    expect(await listTree(cwd)).toContain(CLAUDE_MCP_CONFIG_FILE);
  });

  it('ignores gemini/other ids and non-absolute cwds', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({ ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' } });
    expect(await tool.prepareRun('gemini', cwd)).toBeNull();
    expect(await tool.prepareRun('deepseek', cwd)).toBeNull();
    expect(await tool.prepareRun('claude', 'relative/cwd')).toBeNull();
    expect(await tool.prepareRun('codex', '')).toBeNull();
    expect(await listTree(cwd)).toEqual([]);
  });

  it('propagates skill store / roots store failures instead of silently skipping delivery', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const brokenSkills = createToolDelivery({
      ...fixture.baseOptions,
      skillStore: { list: async () => ({ ok: false as const, code: 'STORAGE' as const }) },
      env: { [TOOL_DELIVERY_ENV]: '1' },
    });
    await expect(brokenSkills.prepareRun('claude', cwd)).rejects.toThrow('SKILL_STORE_FAILED:STORAGE');

    const brokenRoots = createToolDelivery({
      ...fixture.baseOptions,
      rootsStore: { list: async () => ({ ok: false as const, code: 'CORRUPT' as const }) },
      env: { [TOOL_DELIVERY_ENV]: '1' },
    });
    await expect(brokenRoots.prepareRun('codex', cwd)).rejects.toThrow('KNOWLEDGE_ROOTS_FAILED:CORRUPT');
  });
});

describe('cross-team messaging delivery (S206 #123)', () => {
  const RUN_ID = 'run-1';
  const CHANNEL_ID = 'channel-team-1';
  const TEAM_JOB = { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'claude', teamChannel: true };
  const FAKE_CONFIG = {
    command: 'C:\\apps\\tellurion\\Tellurion.exe',
    args: ['C:\\apps\\tellurion\\out\\main\\crossTeamMcp.js'],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      TELLURION_CROSS_TEAM_BROKER: 'http://127.0.0.1:12345',
      TELLURION_CROSS_TEAM_TOKEN: 'a'.repeat(64),
    },
  };

  function fakeCrossTeam(behavior: 'ok' | 'null' | 'throw' = 'ok') {
    const calls: { cwd: string; ctx: CrossTeamLaunchContext }[] = [];
    return {
      calls,
      crossTeam: {
        launch: async (cwd: string, ctx: CrossTeamLaunchContext) => {
          calls.push({ cwd, ctx });
          if (behavior === 'throw') throw new Error('broker failed');
          if (behavior === 'null') return null;
          return FAKE_CONFIG;
        },
      },
    };
  }

  function switches(crossTeam: boolean, teamDispatch = false) {
    return {
      skills: true,
      knowledge: true,
      teamStatus: true,
      imageGen: true,
      crossTeam,
      teamDispatch,
      appTools: false,
    };
  }

  it('crossTeamRunContext requires teamChannel, matching partnerId and complete ids', () => {
    expect(crossTeamRunContext('claude', TEAM_JOB)).toEqual({
      runId: RUN_ID,
      channelId: CHANNEL_ID,
      partnerId: 'claude',
    });
    expect(crossTeamRunContext('codex', TEAM_JOB)).toBeNull();
    expect(crossTeamRunContext('claude', undefined)).toBeNull();
    expect(crossTeamRunContext('claude', { ...TEAM_JOB, teamChannel: false })).toBeNull();
    expect(crossTeamRunContext('claude', { ...TEAM_JOB, teamChannel: 'true' })).toBeNull();
    expect(crossTeamRunContext('claude', { ...TEAM_JOB, runId: '' })).toBeNull();
    expect(crossTeamRunContext('claude', { ...TEAM_JOB, channelId: undefined })).toBeNull();
    expect(crossTeamRunContext('claude', { ...TEAM_JOB, runId: 'has space' })).toBeNull();
    expect(crossTeamRunContext('claude', { ...TEAM_JOB, runId: 'x'.repeat(129) })).toBeNull();
  });

  it('is off by default (missing switch value means off) and never launches', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeCrossTeam();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      crossTeam: fake.crossTeam,
    });
    // Real settings store, fresh userData: crossTeam defaults to off even with a full team job.
    expect(await tool.prepareRun('claude', cwd, TEAM_JOB)).toEqual({ args: [] });
    expect(fake.calls).toHaveLength(0);
    expect(existsSync(join(cwd, CLAUDE_MCP_CONFIG_FILE))).toBe(false);
  });

  it('switch off: output with a full team job is identical to before (no tellurion_cross_team)', async () => {
    const fixture = await makeFixture({ withRoot: true });
    const fake = fakeCrossTeam();
    const cwdWithJob = await makeTemp('tellurion-tools-cwd-');
    const cwdNoJob = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(false) },
      crossTeam: fake.crossTeam,
    });
    const withJob = await tool.prepareRun('claude', cwdWithJob, TEAM_JOB);
    const noJob = await tool.prepareRun('claude', cwdNoJob);
    expect(withJob).toEqual({ args: ['--mcp-config', join(cwdWithJob, CLAUDE_MCP_CONFIG_FILE)] });
    expect(noJob).toEqual({ args: ['--mcp-config', join(cwdNoJob, CLAUDE_MCP_CONFIG_FILE)] });
    const parsed = JSON.parse(await fsp.readFile(join(cwdWithJob, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
    expect(JSON.stringify(parsed)).not.toContain(CROSS_TEAM_MCP_SERVER_NAME);
    expect(existsSync(join(cwdWithJob, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
    const codexCwd = await makeTemp('tellurion-tools-cwd-');
    const codex = await tool.prepareRun('codex', codexCwd, { ...TEAM_JOB, partnerId: 'codex' });
    expect(codex!.args.some((a) => a.includes(CROSS_TEAM_MCP_SERVER_NAME))).toBe(false);
    expect(codex!.args.some((a) => a.startsWith(`mcp_servers.${KNOWLEDGE_MCP_SERVER_NAME}.`))).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it('does not launch when the switch is on but the job is not a complete team-channel job', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeCrossTeam();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
      crossTeam: fake.crossTeam,
    });
    const badJobs = [
      undefined,
      { partnerId: 'claude', teamChannel: true },
      { ...TEAM_JOB, teamChannel: false },
      { runId: RUN_ID, channelId: CHANNEL_ID, teamChannel: true },
      { ...TEAM_JOB, partnerId: 'codex' },
      { ...TEAM_JOB, runId: '' },
      { ...TEAM_JOB, channelId: '' },
    ];
    for (const job of badJobs) {
      expect(await tool.prepareRun('claude', cwd, job as never)).toEqual({ args: [] });
    }
    expect(fake.calls).toHaveLength(0);
    expect(await tool.prepareRun('claude', cwd, { ...TEAM_JOB, partnerId: 'codex' })).toEqual({ args: [] });
  });

  it('claude: adds tellurion_cross_team to --mcp-config with the run context when on', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeCrossTeam();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
      crossTeam: fake.crossTeam,
    });
    const prepared = await tool.prepareRun('claude', cwd, TEAM_JOB);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(fake.calls).toEqual([
      { cwd, ctx: { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'claude' } },
    ]);
    const parsed = JSON.parse(await fsp.readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual([CROSS_TEAM_MCP_SERVER_NAME]);
    expect(parsed.mcpServers[CROSS_TEAM_MCP_SERVER_NAME]).toEqual(FAKE_CONFIG);
    expect(Object.keys((parsed.mcpServers[CROSS_TEAM_MCP_SERVER_NAME] as { env: object }).env).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_CROSS_TEAM_BROKER',
      'TELLURION_CROSS_TEAM_TOKEN',
    ]);
  });

  it('codex: adds mcp_servers.tellurion_cross_team overrides alongside the switch gate', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeCrossTeam();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const codexJob = { ...TEAM_JOB, partnerId: 'codex' };
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
      crossTeam: fake.crossTeam,
    });
    const prepared = await tool.prepareRun('codex', cwd, codexJob);
    expect(fake.calls).toEqual([
      { cwd, ctx: { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'codex' } },
    ]);
    expect(prepared!.args).toContain(
      `mcp_servers.${CROSS_TEAM_MCP_SERVER_NAME}.command=${tomlString(FAKE_CONFIG.command)}`
    );
    expect(prepared!.args).toContain(
      `mcp_servers.${CROSS_TEAM_MCP_SERVER_NAME}.args=[${tomlString(FAKE_CONFIG.args[0])}]`
    );
    expect(prepared!.args).toContain(`mcp_servers.${CROSS_TEAM_MCP_SERVER_NAME}.env.ELECTRON_RUN_AS_NODE="1"`);
    expect(prepared!.args).toContain(
      `mcp_servers.${CROSS_TEAM_MCP_SERVER_NAME}.env.TELLURION_CROSS_TEAM_BROKER=${tomlString(
        FAKE_CONFIG.env.TELLURION_CROSS_TEAM_BROKER
      )}`
    );
    const ref = prepared!.args.find(a => a.includes('.env.TELLURION_CROSS_TEAM_TOKEN_FILE='))!;
    const name = JSON.parse(ref.slice(ref.indexOf('=') + 1));
    const fileEnv = { TELLURION_CROSS_TEAM_TOKEN_FILE: name };
    expect(prepared!.args.join(' ')).not.toContain(FAKE_CONFIG.env.TELLURION_CROSS_TEAM_TOKEN);
    const hydrated = await brokerEnv(fileEnv, 'TELLURION_CROSS_TEAM_TOKEN', cwd);
    expect(hydrated.TELLURION_CROSS_TEAM_TOKEN).toBe(FAKE_CONFIG.env.TELLURION_CROSS_TEAM_TOKEN);
    await prepared!.dispose!();
    await expect(brokerEnv(fileEnv, 'TELLURION_CROSS_TEAM_TOKEN', cwd)).rejects.toThrow('Invalid broker configuration');
  });

  it('settingsStore read failure falls back to defaults (crossTeam off)', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeCrossTeam();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: {
        partner: async () => {
          throw new Error('disk gone');
        },
      },
      crossTeam: fake.crossTeam,
    });
    expect(await tool.prepareRun('claude', cwd, TEAM_JOB)).toEqual({ args: [] });
    expect(fake.calls).toHaveLength(0);
  });

  it('launch failure or null answer does not break other deliveries', async () => {
    for (const behavior of ['throw', 'null'] as const) {
      const fixture = await makeFixture({ withRoot: true });
      const fake = fakeCrossTeam(behavior);
      const cwd = await makeTemp('tellurion-tools-cwd-');
      const tool = createToolDelivery({
        ...fixture.baseOptions,
        env: { [TOOL_DELIVERY_ENV]: '1' },
        settingsStore: { partner: async () => switches(true) },
        crossTeam: fake.crossTeam,
      });
      const prepared = await tool.prepareRun('claude', cwd, TEAM_JOB);
      // Skills still copied and the knowledge server is still configured.
      expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
      expect(existsSync(join(cwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
      const parsed = JSON.parse(await fsp.readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      expect(Object.keys(parsed.mcpServers)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
      expect(fake.calls).toHaveLength(1);
    }
  });

  it('when no crossTeam option is wired nothing is delivered even if the switch is on', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
    });
    expect(await tool.prepareRun('claude', cwd, TEAM_JOB)).toEqual({ args: [] });
  });
});

describe('TOML escaping', () => {
  it('escapes backslashes, quotes and control characters in basic strings', () => {
    expect(tomlString('plain')).toBe('"plain"');
    expect(tomlString('C:\\Users\\tester\\AppData')).toBe('"C:\\\\Users\\\\tester\\\\AppData"');
    expect(tomlString('a"b')).toBe('"a\\"b"');
    expect(tomlString('line1\nline2')).toBe('"line1\\nline2"');
    expect(tomlString('\t\r\b\f')).toBe('"\\t\\r\\b\\f"');
    expect(tomlString('\u0000\u0001\u001f\u007f')).toBe('"\\u0000\\u0001\\u001F\\u007F"');
    expect(tomlString('[{"id":"r1","dir":"C:\\\\資料"}]')).toBe('"[{\\"id\\":\\"r1\\",\\"dir\\":\\"C:\\\\\\\\資料\\"}]"');
    expect(tomlString('中文 path')).toBe('"中文 path"');
  });

  it('codexMcpArgs produces TOML-safe -c values for paths with quotes, spaces and backslashes', () => {
    const config = {
      command: 'C:\\Program Files\\Tell "urion"\\Tellurion.exe',
      args: ['C:\\Users\\tester\\out\\main\\knowledgeMcp.js'],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        TELLURION_KNOWLEDGE_ROOTS: JSON.stringify([{ id: 'r1', name: 'a"b', dir: 'C:\\資料\\my docs' }]),
        TELLURION_USERDATA: 'C:\\Users\\tester\\AppData\\Roaming\\Tellurion',
      },
    };
    expect(codexMcpArgs(config)).toEqual([
      '-c',
      'mcp_servers.tellurion_knowledge.command="C:\\\\Program Files\\\\Tell \\"urion\\"\\\\Tellurion.exe"',
      '-c',
      'mcp_servers.tellurion_knowledge.args=["C:\\\\Users\\\\tester\\\\out\\\\main\\\\knowledgeMcp.js"]',
      '-c',
      'mcp_servers.tellurion_knowledge.env.ELECTRON_RUN_AS_NODE="1"',
      '-c',
      'mcp_servers.tellurion_knowledge.env.TELLURION_KNOWLEDGE_ROOTS="[{\\"id\\":\\"r1\\",\\"name\\":\\"a\\\\\\"b\\",\\"dir\\":\\"C:\\\\\\\\資料\\\\\\\\my docs\\"}]"',
      '-c',
      'mcp_servers.tellurion_knowledge.env.TELLURION_USERDATA="C:\\\\Users\\\\tester\\\\AppData\\\\Roaming\\\\Tellurion"',
    ]);
  });
});

describe('peer-dispatch delivery (S224 #137)', () => {
  const RUN_ID = 'run-224';
  const CHANNEL_ID = 'channel-team-224';
  const TEAM_JOB = { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'claude', teamChannel: true };
  const FAKE_CONFIG = {
    command: 'C:\\apps\\tellurion\\Tellurion.exe',
    args: ['C:\\apps\\tellurion\\out\\main\\teamDispatchMcp.js'],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      TELLURION_TEAM_DISPATCH_BROKER: 'http://127.0.0.1:23456',
      TELLURION_TEAM_DISPATCH_TOKEN: 'b'.repeat(64),
    },
  };

  function fakeDispatch(behavior: 'ok' | 'null' | 'throw' = 'ok') {
    const calls: { cwd: string; ctx: TeamDispatchLaunchContext }[] = [];
    return {
      calls,
      teamDispatch: {
        launch: async (cwd: string, ctx: TeamDispatchLaunchContext) => {
          calls.push({ cwd, ctx });
          if (behavior === 'throw') throw new Error('broker failed');
          if (behavior === 'null') return null;
          return FAKE_CONFIG;
        },
      },
    };
  }

  function switches(teamDispatch: boolean, crossTeam = false) {
    return {
      skills: true,
      knowledge: true,
      teamStatus: true,
      imageGen: true,
      crossTeam,
      teamDispatch,
      appTools: false,
    };
  }

  it('teamDispatchRunContext requires teamChannel, matching partnerId and complete ids', () => {
    expect(teamDispatchRunContext('claude', TEAM_JOB)).toEqual({
      runId: RUN_ID,
      channelId: CHANNEL_ID,
      partnerId: 'claude',
    });
    expect(teamDispatchRunContext('codex', TEAM_JOB)).toBeNull();
    expect(teamDispatchRunContext('claude', undefined)).toBeNull();
    expect(teamDispatchRunContext('claude', { ...TEAM_JOB, teamChannel: false })).toBeNull();
    expect(teamDispatchRunContext('claude', { ...TEAM_JOB, teamChannel: 'true' })).toBeNull();
    expect(teamDispatchRunContext('claude', { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'claude' })).toBeNull();
    expect(teamDispatchRunContext('claude', { ...TEAM_JOB, runId: '' })).toBeNull();
    expect(teamDispatchRunContext('claude', { ...TEAM_JOB, channelId: undefined })).toBeNull();
    expect(teamDispatchRunContext('claude', { ...TEAM_JOB, runId: 'has space' })).toBeNull();
    expect(teamDispatchRunContext('claude', { ...TEAM_JOB, runId: 'x'.repeat(129) })).toBeNull();
  });

  it.each(['claude', 'codex'] as const)('S346: %s packaged workspace delivers peer tools without a launcher', async (partnerId) => {
    const fixture = await makeFixture({ withRoot: false, install: false });
    const cwd = await makeTemp('tellurion-project-');
    const fake = fakeDispatch();
    const job = { ...TEAM_JOB, partnerId, channelId: 'hm-' + 'a'.repeat(64), workspaceDir: cwd };
    const base = { ...fixture.baseOptions, isPackaged: true, env: {}, teamDispatch: fake.teamDispatch };
    const prepared = await createToolDelivery(base).prepareRun(partnerId, cwd, job);
    try {
      expect(prepared?.allowedTools).toContain('mcp__tellurion_team__send_message');
      expect(prepared?.allowedTools).not.toContain('mcp__tellurion_cross_team__list_teams');
      expect(fake.calls[0].ctx.channelId).toBe(job.channelId);
      expect(await fsp.readdir(cwd)).toEqual([]);
      if (partnerId === 'codex') expect(prepared?.codexServers).toHaveProperty('tellurion_team');
      else expect(prepared?.args[0]).toBe('--mcp-config');
    } finally { await prepared?.dispose?.(); }
    for (const options of [{ isPackaged: false }, { env: { [TOOL_DELIVERY_ENV]: '0' } }, { env: { [TOOL_DELIVERY_ENV]: 'invalid' } }]) {
      const disabled = createToolDelivery({ ...base, ...options });
      expect(await disabled.prepareRun(partnerId, cwd, job)).toBeNull();
    }
    const muted = createToolDelivery({ ...base, settingsStore: { partner: async () => switches(false) } });
    const disabled = await muted.prepareRun(partnerId, cwd, job);
    expect(disabled?.allowedTools).not.toContain('mcp__tellurion_team__send_message');
    await disabled?.dispose?.();
    expect(fake.calls).toHaveLength(1);
  });

  it('binds to the project but keeps the dispatch token private and does not grant failed launches', async () => {
    const fixture = await makeFixture({ withRoot: false, install: false });
    const cwd = await makeTemp('tellurion-project-');
    for (const status of ['ok', 'null'] as const) {
      const fake = fakeDispatch(status);
      const tool = createToolDelivery({
        ...fixture.baseOptions,
        env: { [TOOL_DELIVERY_ENV]: '1' },
        teamDispatch: fake.teamDispatch,
      });
      const prepared = await tool.prepareRun('claude', cwd, { ...TEAM_JOB, workspaceDir: cwd });
      expect(fake.calls[0].cwd).toBe(cwd);
      expect(await fsp.readdir(cwd)).toEqual([]);
      if (status === 'ok') {
        expect(await fsp.readFile(prepared!.args[1], 'utf8')).toContain(FAKE_CONFIG.env.TELLURION_TEAM_DISPATCH_TOKEN);
        expect(prepared!.allowedTools).toContain('mcp__tellurion_team__task_review');
        expect(prepared!.allowedTools).not.toContain('mcp__tellurion_cross_team__list_teams');
      } else {
        expect(prepared!.allowedTools).toEqual([]);
      }
      await prepared!.dispose!();
    }
  });

  it('is on by default: a fresh userData delivers tellurion_team for a team-channel run', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeDispatch();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      teamDispatch: fake.teamDispatch,
    });
    // Real settings store, fresh userData: teamDispatch defaults to true (unlike crossTeam).
    const prepared = await tool.prepareRun('claude', cwd, TEAM_JOB);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(fake.calls).toEqual([{ cwd, ctx: { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'claude' } }]);
    const parsed = JSON.parse(await fsp.readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual([TEAM_DISPATCH_MCP_SERVER_NAME]);
  });

  it('private chat (job without teamChannel=true) never receives the tool, even with the switch on', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeDispatch();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
      teamDispatch: fake.teamDispatch,
    });
    const privateJobs = [
      undefined,
      { partnerId: 'claude', teamChannel: true },
      { ...TEAM_JOB, teamChannel: false },
      { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'claude' },
      { ...TEAM_JOB, partnerId: 'codex' },
      { ...TEAM_JOB, runId: '' },
      { ...TEAM_JOB, channelId: '' },
    ];
    for (const job of privateJobs) {
      expect(await tool.prepareRun('claude', cwd, job as never)).toEqual({ args: [] });
    }
    expect(fake.calls).toHaveLength(0);
    expect(existsSync(join(cwd, CLAUDE_MCP_CONFIG_FILE))).toBe(false);
  });

  it('switch off: team-channel run gets no tellurion_team (output identical to before)', async () => {
    const fixture = await makeFixture({ withRoot: true });
    const fake = fakeDispatch();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(false) },
      teamDispatch: fake.teamDispatch,
    });
    const prepared = await tool.prepareRun('claude', cwd, TEAM_JOB);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(fake.calls).toHaveLength(0);
    const parsed = JSON.parse(await fsp.readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
    expect(JSON.stringify(parsed)).not.toContain(TEAM_DISPATCH_MCP_SERVER_NAME);
  });

  it('codex: adds mcp_servers.tellurion_team with only the three env keys', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeDispatch();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const codexJob = { ...TEAM_JOB, partnerId: 'codex' };
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
      teamDispatch: fake.teamDispatch,
    });
    const prepared = await tool.prepareRun('codex', cwd, codexJob);
    expect(fake.calls).toEqual([
      { cwd, ctx: { runId: RUN_ID, channelId: CHANNEL_ID, partnerId: 'codex' } },
    ]);
    expect(prepared!.args).toContain(
      `mcp_servers.${TEAM_DISPATCH_MCP_SERVER_NAME}.command=${tomlString(FAKE_CONFIG.command)}`
    );
    expect(prepared!.args).toContain(
      `mcp_servers.${TEAM_DISPATCH_MCP_SERVER_NAME}.args=[${tomlString(FAKE_CONFIG.args[0])}]`
    );
    expect(prepared!.args).toContain(`mcp_servers.${TEAM_DISPATCH_MCP_SERVER_NAME}.env.ELECTRON_RUN_AS_NODE="1"`);
    expect(prepared!.args).toContain(
      `mcp_servers.${TEAM_DISPATCH_MCP_SERVER_NAME}.env.TELLURION_TEAM_DISPATCH_BROKER=${tomlString(
        FAKE_CONFIG.env.TELLURION_TEAM_DISPATCH_BROKER
      )}`
    );
    const ref = prepared!.args.find(a => a.includes('.env.TELLURION_TEAM_DISPATCH_TOKEN_FILE='))!;
    const name = JSON.parse(ref.slice(ref.indexOf('=') + 1));
    const fileEnv = { TELLURION_TEAM_DISPATCH_TOKEN_FILE: name };
    expect(prepared!.args.join(' ')).not.toContain(FAKE_CONFIG.env.TELLURION_TEAM_DISPATCH_TOKEN);
    const hydrated = await brokerEnv(fileEnv, 'TELLURION_TEAM_DISPATCH_TOKEN', cwd);
    expect(hydrated.TELLURION_TEAM_DISPATCH_TOKEN).toBe(FAKE_CONFIG.env.TELLURION_TEAM_DISPATCH_TOKEN);
    await prepared!.dispose!();
    await expect(brokerEnv(fileEnv, 'TELLURION_TEAM_DISPATCH_TOKEN', cwd)).rejects.toThrow('Invalid broker configuration');
  });

  it('settingsStore read failure falls back to defaults (teamDispatch on) and still delivers', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const fake = fakeDispatch();
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: {
        partner: async () => {
          throw new Error('disk gone');
        },
      },
      teamDispatch: fake.teamDispatch,
    });
    const prepared = await tool.prepareRun('claude', cwd, TEAM_JOB);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(fake.calls).toHaveLength(1);
  });

  it('launch failure or null answer does not break other deliveries', async () => {
    for (const behavior of ['throw', 'null'] as const) {
      const fixture = await makeFixture({ withRoot: true });
      const fake = fakeDispatch(behavior);
      const cwd = await makeTemp('tellurion-tools-cwd-');
      const tool = createToolDelivery({
        ...fixture.baseOptions,
        env: { [TOOL_DELIVERY_ENV]: '1' },
        settingsStore: { partner: async () => switches(true) },
        teamDispatch: fake.teamDispatch,
      });
      const prepared = await tool.prepareRun('claude', cwd, TEAM_JOB);
      expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
      expect(existsSync(join(cwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
      const parsed = JSON.parse(await fsp.readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      expect(Object.keys(parsed.mcpServers)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
      expect(fake.calls).toHaveLength(1);
    }
  });

  it('when no teamDispatch option is wired nothing is delivered even if the switch is on', async () => {
    const fixture = await makeFixture({ withRoot: false });
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      env: { [TOOL_DELIVERY_ENV]: '1' },
      settingsStore: { partner: async () => switches(true) },
    });
    expect(await tool.prepareRun('claude', cwd, TEAM_JOB)).toEqual({ args: [] });
  });
});

it('refuses raw tokens in Codex overrides and rejects malformed or ambiguous file references', async () => {
  const key = 'TELLURION_TEAM_DISPATCH_TOKEN';
  const token = 'x'.repeat(64);
  expect(() => codexMcpArgsFor('test', { command: 'node', args: [], env: { [key]: token } })).toThrow('UNSAFE_MCP_ARGUMENT');
  const cwd = await makeTemp('tellurion-token-');
  const name = '.tellurion-00000000-0000-4000-8000-000000000000.json';
  const env = { [key + '_FILE']: name };
  await fsp.writeFile(join(cwd, name), JSON.stringify({ [key]: token }));
  await expect(brokerEnv({ ...env, [key]: token }, key, cwd)).rejects.toThrow('Invalid broker configuration');
  await expect(brokerEnv({ [key + '_FILE']: '../' + name }, key, cwd)).rejects.toThrow('Invalid broker configuration');
  await fsp.writeFile(join(cwd, name), 'malformed ' + token);
  await expect(brokerEnv(env, key, cwd)).rejects.toThrow(/^Invalid broker configuration$/);
});

it('video tools (S416) follow the image switch and only reach runs in a team folder', async () => {
  const fixture = await makeFixture({ withRoot: false });
  const launch = vi.fn(async () => ({ config: { command: 'C:\\t.exe', args: ['v.js'], env: {} }, dispose: () => undefined }));
  let imageGen = true;
  const base = { skills: false, knowledge: false, teamStatus: false, crossTeam: false, teamDispatch: false, appTools: false };
  const tool = createToolDelivery({
    ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' }, videoGen: { launch } as unknown as ToolDeliveryOptions['videoGen'],
    settingsStore: { partner: async () => ({ ...base, imageGen }) } as unknown as ToolDeliveryOptions['settingsStore'],
  });
  const job = { runId: 'run-1', channelId: 'ch-1', partnerId: 'claude', teamChannel: true, workspaceDir: 'C:\\team' };
  const servers = async (j: object) => {
    const cwd = await makeTemp('tellurion-tools-cwd-');
    const out = (await tool.prepareRun('claude', cwd, j as never)) as { args: string[]; dispose?: () => unknown };
    const file = out.args[out.args.indexOf('--mcp-config') + 1];
    const names = file ? Object.keys(JSON.parse(await fsp.readFile(file, 'utf8')).mcpServers) : [];
    await out.dispose?.();
    return names;
  };
  expect(await servers(job)).toEqual(['tellurion_video']);
  expect(await servers({ ...job, workspaceDir: undefined })).toEqual([]);
  expect(await servers({ ...job, partnerId: 'codex' })).toEqual([]);
  imageGen = false;
  expect(await servers(job)).toEqual([]);
  expect(launch).toHaveBeenCalledTimes(1);
});

it('mail tools (S424) reach the run they were made for and are revoked with it', async () => {
  const fixture = await makeFixture({ withRoot: false });
  const dispose = vi.fn();
  const launch = vi.fn(async () => ({ config: { command: 'C:\\t.exe', args: ['m.js'], env: {} }, dispose }) as never);
  const off = { skills: false, knowledge: false, teamStatus: false, imageGen: false, crossTeam: false, teamDispatch: false, appTools: false };
  const tool = createToolDelivery({
    ...fixture.baseOptions, env: { [TOOL_DELIVERY_ENV]: '1' }, mail: { launch },
    settingsStore: { partner: async () => off } as unknown as ToolDeliveryOptions['settingsStore'],
  });
  const cwd = await makeTemp('tellurion-tools-cwd-');
  const job = { runId: 'run-1', channelId: 'ch-1', partnerId: 'claude', teamChannel: true, workspaceDir: cwd };
  const out = (await tool.prepareRun('claude', cwd, job))!;
  expect(launch).toHaveBeenCalledWith({ cwd, runId: 'run-1', channelId: 'ch-1', partnerId: 'claude' });
  expect(out.allowedTools).toEqual(['mcp__tellurion_mail__list_mail', 'mcp__tellurion_mail__read_mail', 'mcp__tellurion_mail__list_events']);
  await out.dispose!();
  expect(dispose).toHaveBeenCalledTimes(1);
  launch.mockResolvedValue(null as never);
  expect((await tool.prepareRun('claude', cwd, job))!.args).toEqual([]);
  expect((await tool.prepareRun('claude', cwd, { ...job, partnerId: 'codex' }))!.args).toEqual([]);
  expect(launch).toHaveBeenCalledTimes(2);
});
