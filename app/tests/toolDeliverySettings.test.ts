// @vitest-environment node
// S192 (#124): per-partner tool delivery switches — shared helpers, main-process store, IPC and
// the gating inside createToolDelivery.prepareRun (skills / knowledge MCP / team status MCP).
import * as fsp from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => {
      fake.handlers.set(channel, handler);
    },
    removeHandler: (channel: string): void => {
      fake.handlers.delete(channel);
    },
  },
  app: { getPath: () => 'C:\\unused-user-data' },
}));

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown): boolean => win !== null && win !== undefined && event === win,
}));

import { getSkillEntry, SKILLS_DIR_NAME, skillEntryHash, type SkillCatalogEntry } from '../src/main/skills/catalog';
import { createSkillStore } from '../src/main/skills/skillStore';
import { createKnowledgeRoots } from '../src/main/knowledge/rootsStore';
import { TEAM_STATUS_MCP_SERVER_NAME } from '../src/main/teamStatus/mcpLaunch';
import { createTeamStatusStore } from '../src/main/teamStatus/snapshot';
import {
  CLAUDE_MCP_CONFIG_FILE,
  createToolDelivery,
  KNOWLEDGE_MCP_SERVER_NAME,
  TOOL_DELIVERY_ENV,
  type ToolDeliveryOptions,
} from '../src/main/toolDelivery';
import {
  createToolDeliverySettingsStore,
  TOOL_DELIVERY_SETTINGS_DIR,
  TOOL_DELIVERY_SETTINGS_FILE,
  type ToolDeliveryFs,
} from '../src/main/toolDeliverySettings';
import { registerToolDeliveryIpc, TOOL_DELIVERY_CHANNELS } from '../src/main/toolDeliveryIpc';
import {
  DEFAULT_PARTNER_TOOL_SWITCHES,
  isToolDeliveryPartner,
  normalizePartnerToolSwitches,
  normalizeToolDeliverySettings,
  partnerToolSwitches,
  TOOL_DELIVERY_KINDS,
  toolDeliveryStateFrom,
} from '../src/shared/toolDelivery/types';

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  fake.handlers.clear();
  for (const dir of tempDirs.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

const MERMAID = getSkillEntry('mermaid')!;

/** Env map for the open gate (`TELLURION_TOOL_DELIVERY=1`); an empty map means the gate is closed. */
const ENV_OPEN: Readonly<Record<string, string | undefined>> = { [TOOL_DELIVERY_ENV]: '1' };

async function installSkill(skillsRoot: string, entry: SkillCatalogEntry): Promise<void> {
  const dir = join(skillsRoot, entry.name);
  await fsp.mkdir(join(dir, 'scripts'), { recursive: true });
  await fsp.writeFile(join(dir, 'SKILL.md'), 'hello skill\n', 'utf8');
  await fsp.writeFile(join(dir, 'scripts', 'run.sh'), 'echo hi\n', 'utf8');
  await fsp.writeFile(
    join(dir, 'installed.json'),
    `${JSON.stringify({
      version: 1,
      id: entry.id,
      name: entry.name,
      commit: entry.commit,
      hash: skillEntryHash(entry),
      fileCount: 2,
      installedAt: '2026-12-16T00:00:00.000Z',
    }, null, 2)}\n`,
    'utf8'
  );
}

async function readMcpServerNames(cwd: string): Promise<string[]> {
  const raw = await fsp.readFile(join(cwd, CLAUDE_MCP_CONFIG_FILE), 'utf8');
  const parsed = JSON.parse(raw) as { mcpServers: Record<string, unknown> };
  return Object.keys(parsed.mcpServers).sort();
}

interface Fixture {
  userData: string;
  roots: Array<{ id: string; name: string; dir: string }>;
  baseOptions: ToolDeliveryOptions;
}

/** Temp userData with `mermaid` installed, one knowledge root and a team status snapshot. */
async function makeFixture(): Promise<Fixture> {
  const userData = await makeTemp('tellurion-ts-data-');
  const skillsRoot = join(userData, SKILLS_DIR_NAME);
  await fsp.mkdir(skillsRoot, { recursive: true });
  await installSkill(skillsRoot, MERMAID);

  const rootsStore = createKnowledgeRoots({ userDataPath: userData });
  const docsDir = await makeTemp('tellurion-ts-docs-');
  await fsp.writeFile(join(docsDir, 'note.md'), '# notes\n', 'utf8');
  const added = await rootsStore.add(docsDir);
  expect(added.ok).toBe(true);
  const roots = added.ok ? [{ id: added.data.id, name: added.data.name, dir: added.data.dir }] : [];

  const teamStatus = createTeamStatusStore({ userDataPath: userData });
  await teamStatus.write({ version: 1, generatedAt: Date.now(), teams: [], quota: [] });
  expect(await teamStatus.has()).toBe(true);

  return {
    userData,
    roots,
    baseOptions: {
      userDataPath: userData,
      skillStore: createSkillStore({ userDataPath: userData }),
      rootsStore,
      isPackaged: false,
      execPath: process.execPath,
      resourcesPath: '',
      appPath: 'C:\\apps\\tellurion',
      env: { [TOOL_DELIVERY_ENV]: '1' },
    },
  };
}

describe('tool delivery switch helpers (S192)', () => {
  it('defaults to all on for missing / partial / bad input', () => {
    const allOn = { skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false };
    expect(DEFAULT_PARTNER_TOOL_SWITCHES).toEqual(allOn);
    expect(normalizePartnerToolSwitches(undefined)).toEqual(allOn);
    expect(normalizePartnerToolSwitches({ skills: false })).toEqual({ ...allOn, skills: false });
    expect(normalizePartnerToolSwitches({ skills: 'no', knowledge: false, teamStatus: 0 })).toEqual({
      skills: true,
      knowledge: false,
      teamStatus: true,
      imageGen: true,
      crossTeam: false,
      teamDispatch: true,
      appTools: false,
    });
    expect(normalizePartnerToolSwitches({ imageGen: false })).toEqual({ ...allOn, imageGen: false });
    expect(normalizePartnerToolSwitches({ crossTeam: true })).toEqual({ ...allOn, crossTeam: true });
    expect(normalizePartnerToolSwitches({ crossTeam: 'yes' })).toEqual(allOn);
    expect(normalizePartnerToolSwitches({ crossTeam: 1 })).toEqual(allOn);
    expect(normalizePartnerToolSwitches({ appTools: 'true' })).toEqual(allOn);
    expect(normalizePartnerToolSwitches({ appTools: true })).toEqual({ ...allOn, appTools: true });
    expect(normalizePartnerToolSwitches({ imageGen: 'no' })).toEqual(allOn);
    expect(normalizePartnerToolSwitches(null)).toEqual(allOn);
    expect(normalizePartnerToolSwitches(['x'])).toEqual(allOn);
  });

  it('parses the stored file tolerantly and only keeps claude / codex', () => {
    expect(normalizeToolDeliverySettings(null)).toEqual({ version: 1, partners: {} });
    expect(normalizeToolDeliverySettings('junk')).toEqual({ version: 1, partners: {} });
    expect(normalizeToolDeliverySettings({ partners: 'x' })).toEqual({ version: 1, partners: {} });
    const parsed = normalizeToolDeliverySettings({
      version: 99,
      partners: {
        claude: { skills: false },
        codex: { knowledge: false, teamStatus: false },
        unknown: { skills: false },
        'bad id': { skills: false },
      },
    });
    expect(parsed).toEqual({
      version: 1,
      partners: {
        claude: { skills: false, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false },
        codex: { skills: true, knowledge: false, teamStatus: false, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false },
      },
    });
    expect(Object.keys(parsed.partners).sort()).toEqual(['claude', 'codex']);
  });

  it('resolves one partner and fills the full state for claude / codex', () => {
    const parsed = normalizeToolDeliverySettings({ partners: { claude: { teamStatus: false } } });
    expect(partnerToolSwitches(parsed, 'claude')).toEqual({
      skills: true,
      knowledge: true,
      teamStatus: false,
      imageGen: true,
      crossTeam: false,
      teamDispatch: true,
      appTools: false,
    });
    expect(partnerToolSwitches(parsed, 'codex')).toEqual({
      skills: true,
      knowledge: true,
      teamStatus: true,
      imageGen: true,
      crossTeam: false,
      teamDispatch: true,
      appTools: false,
    });
    const state = toolDeliveryStateFrom(parsed, true);
    expect(state.active).toBe(true);
    expect(Object.keys(state.partners).sort()).toEqual(['claude', 'codex']);
    expect(state.partners.claude.teamStatus).toBe(false);
    expect(state.partners.codex).toEqual({ skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false });
    const closed = toolDeliveryStateFrom(null, false);
    expect(closed.active).toBe(false);
    expect(closed.partners.claude).toEqual({ skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false });
  });

  it('knows exactly the deliverable partners and kinds', () => {
    expect(isToolDeliveryPartner('claude')).toBe(true);
    expect(isToolDeliveryPartner('codex')).toBe(true);
    expect(isToolDeliveryPartner('gemini')).toBe(false);
    expect(isToolDeliveryPartner('deepseek')).toBe(false);
    expect(isToolDeliveryPartner('')).toBe(false);
    expect(isToolDeliveryPartner(null)).toBe(false);
    expect(TOOL_DELIVERY_KINDS).toEqual(['skills', 'knowledge', 'teamStatus', 'imageGen', 'crossTeam', 'teamDispatch', 'appTools']);
  });
});

function fakeFs(overrides: Partial<ToolDeliveryFs> = {}): ToolDeliveryFs {
  return {
    readFile: async () => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    },
    writeFile: async () => undefined,
    mkdir: async () => undefined,
    rm: async () => undefined,
    rename: async () => undefined,
    ...overrides,
  };
}

describe('createToolDeliverySettingsStore (S192)', () => {
  const allOn = { skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false };

  it('defaults to all on without creating the settings file', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    expect(store.file).toBe(join(userData, TOOL_DELIVERY_SETTINGS_DIR, TOOL_DELIVERY_SETTINGS_FILE));
    expect(await store.state()).toEqual({ active: true, partners: { claude: allOn, codex: allOn } });
    expect(await store.partner('claude')).toEqual(allOn);
    expect(await store.partner('gemini')).toEqual(allOn);
    expect(existsSync(join(userData, TOOL_DELIVERY_SETTINGS_DIR))).toBe(false);
  });

  it('persists a patch atomically, merges keys, keeps the other partner untouched', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    const first = await store.patch('claude', { knowledge: false });
    expect(first).toEqual({
      ok: true,
      data: {
        active: true,
        partners: {
          claude: { skills: true, knowledge: false, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false },
          codex: allOn,
        },
      },
    });
    const second = await store.patch('claude', { teamStatus: false });
    expect(second.ok && second.data.partners.claude).toEqual({
      skills: true,
      knowledge: false,
      teamStatus: false,
      imageGen: true,
      crossTeam: false,
      teamDispatch: true,
      appTools: false,
    });

    const raw = JSON.parse(await fsp.readFile(store.file, 'utf8')) as unknown;
    expect(raw).toEqual({
      version: 1,
      partners: { claude: { skills: true, knowledge: false, teamStatus: false, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false } },
    });
    // No temp files left behind; a fresh store sees the same values.
    expect(await fsp.readdir(join(userData, TOOL_DELIVERY_SETTINGS_DIR))).toEqual([TOOL_DELIVERY_SETTINGS_FILE]);
    const reopened = createToolDeliverySettingsStore({ userDataPath: userData });
    expect(await reopened.partner('claude')).toEqual({
      skills: true,
      knowledge: false,
      teamStatus: false,
      imageGen: true,
      crossTeam: false,
      teamDispatch: true,
      appTools: false,
    });
    expect(await reopened.partner('codex')).toEqual(allOn);
  });

  it('serializes concurrent patches so neither update is lost', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    const [a, b] = await Promise.all([
      store.patch('claude', { skills: false }),
      store.patch('claude', { teamStatus: false }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    expect(await store.partner('claude')).toEqual({ skills: false, knowledge: true, teamStatus: false, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false });
  });

  it('rejects unknown partners and malformed patches without touching the file', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    for (const badPartner of ['gemini', 'deepseek', 'custom-1', '', 'claude ', null, 42, ['claude']]) {
      expect(await store.patch(badPartner, { skills: false })).toEqual({ ok: false, code: 'INVALID' });
    }
    for (const badPatch of [
      undefined,
      null,
      {},
      { skills: 'no' },
      { skills: 1 },
      { unknown: true },
      { skills: true, unknown: true },
      ['skills'],
      'skills',
    ]) {
      expect(await store.patch('claude', badPatch)).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(existsSync(join(userData, TOOL_DELIVERY_SETTINGS_DIR))).toBe(false);
  });

  it('tolerates a corrupt file (all on) and overwrites it cleanly on the next patch', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    await fsp.mkdir(join(userData, TOOL_DELIVERY_SETTINGS_DIR), { recursive: true });
    await fsp.writeFile(store.file, '{not json', 'utf8');
    expect(await store.partner('claude')).toEqual(allOn);
    expect(await store.state()).toEqual({ active: true, partners: { claude: allOn, codex: allOn } });
    const patched = await store.patch('codex', { skills: false });
    expect(patched.ok && patched.data.partners.codex).toEqual({
      skills: false,
      knowledge: true,
      teamStatus: true,
      imageGen: true,
      crossTeam: false,
      teamDispatch: true,
      appTools: false,
    });
    expect(JSON.parse(await fsp.readFile(store.file, 'utf8'))).toEqual({
      version: 1,
      partners: { codex: { skills: false, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false } },
    });
  });

  it('returns STORAGE and cleans the temp file when the rename fails', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const removed: string[] = [];
    const store = createToolDeliverySettingsStore({
      userDataPath: userData,
      fs: fakeFs({
        rename: async () => {
          const error = new Error('EIO') as NodeJS.ErrnoException;
          error.code = 'EIO';
          throw error;
        },
        rm: async (p) => {
          removed.push(p);
        },
      }),
    });
    expect(await store.patch('claude', { skills: false })).toEqual({ ok: false, code: 'STORAGE' });
    expect(removed.length).toBe(1);
    expect(removed[0]).toContain('.tmp');
  });

  it('reset puts everything back to all on', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    await store.patch('claude', { skills: false, knowledge: false });
    const done = await store.reset();
    expect(done).toEqual({ ok: true, data: { active: true, partners: { claude: allOn, codex: allOn } } });
    expect(await store.partner('claude')).toEqual(allOn);
  });

  it('S346: packaged preferences expose delivery, including only the dispatch toggle for Gemini', async () => {
    const userDataPath = await makeTemp('tellurion-ts-store-');
    const store = createToolDeliverySettingsStore({ userDataPath, isPackaged: true, env: {} });
    expect((await store.state()).active).toBe(true);
    expect((await store.patch('gemini', { teamDispatch: false })).ok).toBe(true);
    expect(await store.patch('gemini', { knowledge: true })).toEqual({ ok: false, code: 'INVALID' });
    const disabled = createToolDeliverySettingsStore({ userDataPath, isPackaged: true, env: { [TOOL_DELIVERY_ENV]: '0' } });
    expect((await disabled.state()).active).toBe(false);
    expect((await disabled.partner('gemini')).teamDispatch).toBe(false);
  });

  it('reports active: false when TELLURION_TOOL_DELIVERY is not 1, while still storing switches', async () => {
    const userData = await makeTemp('tellurion-ts-store-');
    const closed = createToolDeliverySettingsStore({ userDataPath: userData, env: {} });
    expect(await closed.state()).toEqual({ active: false, partners: { claude: allOn, codex: allOn } });
    const zero = createToolDeliverySettingsStore({ userDataPath: userData, env: { [TOOL_DELIVERY_ENV]: '0' } });
    expect((await zero.state()).active).toBe(false);
    expect(await closed.patch('claude', { skills: false })).toEqual({
      ok: true,
      data: {
        active: false,
        partners: { claude: { skills: false, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false }, codex: allOn },
      },
    });
    // Same stored file, gate now open → active flips to true with the persisted values.
    const open = createToolDeliverySettingsStore({ userDataPath: userData, env: ENV_OPEN });
    expect(await open.state()).toEqual({
      active: true,
      partners: { claude: { skills: false, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false }, codex: allOn },
    });
  });

  it('requires a userDataPath', () => {
    expect(() => createToolDeliverySettingsStore({ userDataPath: '' })).toThrow(TypeError);
  });
});

describe('registerToolDeliveryIpc (S192)', () => {
  const win = { id: 1 } as unknown as BrowserWindow;

  function setup(): (channel: string) => (event: unknown, ...args: unknown[]) => unknown {
    return (channel) => {
      const h = fake.handlers.get(channel);
      if (!h) throw new Error(`no handler for ${channel}`);
      return h;
    };
  }

  it('serves state and setPartner for the main window only', async () => {
    const userData = await makeTemp('tellurion-ts-ipc-');
    const sentinel = { ok: true } as unknown as BrowserWindow;
    const controller = registerToolDeliveryIpc(() => win, { userDataPath: userData, env: ENV_OPEN });
    const handler = setup();
    expect(fake.handlers.size).toBe(2);

    const allOn = { skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false };
    expect(await handler(TOOL_DELIVERY_CHANNELS.state)(win)).toEqual({
      ok: true,
      data: { active: true, partners: { claude: allOn, codex: allOn } },
    });
    expect(await handler(TOOL_DELIVERY_CHANNELS.setPartner)(win, 'claude', { skills: false })).toEqual({
      ok: true,
      data: {
        active: true,
        partners: {
          claude: { skills: false, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false },
          codex: allOn,
        },
      },
    });
    expect(await handler(TOOL_DELIVERY_CHANNELS.state)(win)).toEqual({
      ok: true,
      data: {
        active: true,
        partners: {
          claude: { skills: false, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false },
          codex: allOn,
        },
      },
    });

    // Wrong sender / no window → FORBIDDEN.
    expect(await handler(TOOL_DELIVERY_CHANNELS.state)(sentinel)).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(await handler(TOOL_DELIVERY_CHANNELS.setPartner)(sentinel, 'claude', { skills: true })).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    const noWindow = registerToolDeliveryIpc(() => null, { userDataPath: userData, env: ENV_OPEN });
    expect(await fake.handlers.get(TOOL_DELIVERY_CHANNELS.state)!(win)).toEqual({ ok: false, code: 'FORBIDDEN' });
    noWindow.dispose();
    // Re-register for the remaining assertions below (dispose removed the handlers).
    const again = registerToolDeliveryIpc(() => win, { userDataPath: userData, env: ENV_OPEN });
    // Wrong argument counts / shapes → INVALID.
    expect(await fake.handlers.get(TOOL_DELIVERY_CHANNELS.state)!(win, 'extra')).toEqual({ ok: false, code: 'INVALID' });
    expect(await fake.handlers.get(TOOL_DELIVERY_CHANNELS.setPartner)!(win, 'claude')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await fake.handlers.get(TOOL_DELIVERY_CHANNELS.setPartner)!(win, 'claude', { skills: true }, 'extra')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await fake.handlers.get(TOOL_DELIVERY_CHANNELS.setPartner)!(win, 'gemini', { skills: false })).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await fake.handlers.get(TOOL_DELIVERY_CHANNELS.setPartner)!(win, 'claude', { skills: 'no' })).toEqual({
      ok: false,
      code: 'INVALID',
    });

    // dispose removes both handlers and is idempotent.
    again.dispose();
    again.dispose();
    controller.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('state().active is false when TELLURION_TOOL_DELIVERY is not 1', async () => {
    const userData = await makeTemp('tellurion-ts-ipc-');
    const controller = registerToolDeliveryIpc(() => win, { userDataPath: userData, env: {} });
    const handler = setup();
    const allOn = { skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false };
    expect(await handler(TOOL_DELIVERY_CHANNELS.state)(win)).toEqual({
      ok: true,
      data: { active: false, partners: { claude: allOn, codex: allOn } },
    });
    // Saving still works while the gate is off; the answer just keeps saying active: false.
    expect(await handler(TOOL_DELIVERY_CHANNELS.setPartner)(win, 'codex', { teamStatus: false })).toEqual({
      ok: true,
      data: {
        active: false,
        partners: { claude: allOn, codex: { skills: true, knowledge: true, teamStatus: false, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false } },
      },
    });
    controller.dispose();
    expect(fake.handlers.size).toBe(0);
  });
});

describe('createToolDelivery honours per-partner switches (S192)', () => {
  const allOn = { skills: true, knowledge: true, teamStatus: true, imageGen: true, crossTeam: false, teamDispatch: true, appTools: false };

  it('delivers all three by default (no settings file) — same as before', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-ts-cwd-');
    const tool = createToolDelivery(fixture.baseOptions);
    const prepared = await tool.prepareRun('claude', cwd);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(existsSync(join(cwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
    expect(await readMcpServerNames(cwd)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME].sort());
    // Reading the switches must not create the settings file in userData.
    expect(existsSync(join(fixture.userData, TOOL_DELIVERY_SETTINGS_DIR))).toBe(false);
  });

  it('claude: skills off skips the skill copy but keeps both MCP servers; codex still gets skills', async () => {
    const fixture = await makeFixture();
    const store = createToolDeliverySettingsStore({ userDataPath: fixture.userData });
    expect(await store.patch('claude', { skills: false })).toMatchObject({ ok: true });
    const tool = createToolDelivery(fixture.baseOptions);

    const claudeCwd = await makeTemp('tellurion-ts-cwd-');
    const claudePrepared = await tool.prepareRun('claude', claudeCwd);
    expect(claudePrepared).toEqual({ args: ['--mcp-config', join(claudeCwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(existsSync(join(claudeCwd, '.claude'))).toBe(false);
    expect(await readMcpServerNames(claudeCwd)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME].sort());

    const codexCwd = await makeTemp('tellurion-ts-cwd-');
    const codexPrepared = await tool.prepareRun('codex', codexCwd);
    expect(codexPrepared).not.toBeNull();
    expect(existsSync(join(codexCwd, '.agents', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
    const joined = (codexPrepared?.args ?? []).join(' ');
    expect(joined).toContain(`mcp_servers.${KNOWLEDGE_MCP_SERVER_NAME}`);
    expect(joined).toContain(`mcp_servers.${TEAM_STATUS_MCP_SERVER_NAME}`);
  });

  it('claude: knowledge off leaves only the team status MCP server', async () => {
    const fixture = await makeFixture();
    const store = createToolDeliverySettingsStore({ userDataPath: fixture.userData });
    expect(await store.patch('claude', { knowledge: false })).toMatchObject({ ok: true });
    const cwd = await makeTemp('tellurion-ts-cwd-');
    const tool = createToolDelivery(fixture.baseOptions);
    const prepared = await tool.prepareRun('claude', cwd);
    expect(prepared).toEqual({ args: ['--mcp-config', join(cwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(await readMcpServerNames(cwd)).toEqual([TEAM_STATUS_MCP_SERVER_NAME]);
    expect(existsSync(join(cwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
  });

  it('claude: teamStatus off leaves only the knowledge MCP server', async () => {
    const fixture = await makeFixture();
    const store = createToolDeliverySettingsStore({ userDataPath: fixture.userData });
    expect(await store.patch('claude', { teamStatus: false })).toMatchObject({ ok: true });
    const cwd = await makeTemp('tellurion-ts-cwd-');
    const tool = createToolDelivery(fixture.baseOptions);
    await tool.prepareRun('claude', cwd);
    expect(await readMcpServerNames(cwd)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
  });

  it('claude: everything off writes nothing into cwd and returns no args', async () => {
    const fixture = await makeFixture();
    const store = createToolDeliverySettingsStore({ userDataPath: fixture.userData });
    expect(await store.patch('claude', { skills: false, knowledge: false, teamStatus: false })).toMatchObject({ ok: true });
    const cwd = await makeTemp('tellurion-ts-cwd-');
    const tool = createToolDelivery(fixture.baseOptions);
    expect(await tool.prepareRun('claude', cwd)).toEqual({ args: [] });
    expect(await fsp.readdir(cwd)).toEqual([]);
  });

  it('codex: everything off returns no args, writes nothing, and leaves claude untouched', async () => {
    const fixture = await makeFixture();
    const store = createToolDeliverySettingsStore({ userDataPath: fixture.userData });
    expect(await store.patch('codex', { skills: false, knowledge: false, teamStatus: false })).toMatchObject({ ok: true });
    const tool = createToolDelivery(fixture.baseOptions);

    const codexCwd = await makeTemp('tellurion-ts-cwd-');
    expect(await tool.prepareRun('codex', codexCwd)).toEqual({ args: [] });
    expect(await fsp.readdir(codexCwd)).toEqual([]);

    const claudeCwd = await makeTemp('tellurion-ts-cwd-');
    expect(await tool.prepareRun('claude', claudeCwd)).toEqual({ args: ['--mcp-config', join(claudeCwd, CLAUDE_MCP_CONFIG_FILE)] });
    expect(await readMcpServerNames(claudeCwd)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME].sort());
    expect(existsSync(join(claudeCwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
  });

  it('a toggle saved while the app runs takes effect on the next run', async () => {
    const fixture = await makeFixture();
    const store = createToolDeliverySettingsStore({ userDataPath: fixture.userData });
    const tool = createToolDelivery(fixture.baseOptions);

    const first = await makeTemp('tellurion-ts-cwd-');
    await tool.prepareRun('claude', first);
    expect(await readMcpServerNames(first)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME].sort());

    await store.patch('claude', { teamStatus: false });
    const second = await makeTemp('tellurion-ts-cwd-');
    await tool.prepareRun('claude', second);
    expect(await readMcpServerNames(second)).toEqual([KNOWLEDGE_MCP_SERVER_NAME]);
  });

  it('a corrupt settings file behaves like all on', async () => {
    const fixture = await makeFixture();
    await fsp.mkdir(join(fixture.userData, TOOL_DELIVERY_SETTINGS_DIR), { recursive: true });
    await fsp.writeFile(join(fixture.userData, TOOL_DELIVERY_SETTINGS_DIR, TOOL_DELIVERY_SETTINGS_FILE), '{broken', 'utf8');
    const cwd = await makeTemp('tellurion-ts-cwd-');
    const tool = createToolDelivery(fixture.baseOptions);
    await tool.prepareRun('claude', cwd);
    expect(await readMcpServerNames(cwd)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME].sort());
    expect(existsSync(join(cwd, '.claude', 'skills', MERMAID.name, 'SKILL.md'))).toBe(true);
  });

  it('an injected settingsStore overrides the file (and a throw falls back to all on)', async () => {
    const fixture = await makeFixture();
    const tool = createToolDelivery({
      ...fixture.baseOptions,
      settingsStore: {
        partner: async () => ({ ...allOn, skills: false, knowledge: false, teamStatus: false, imageGen: false, crossTeam: false, teamDispatch: false }),
      },
    });
    const cwd = await makeTemp('tellurion-ts-cwd-');
    expect(await tool.prepareRun('claude', cwd)).toEqual({ args: [] });

    const broken = createToolDelivery({
      ...fixture.baseOptions,
      settingsStore: {
        partner: async () => {
          throw new Error('boom');
        },
      },
    });
    const cwd2 = await makeTemp('tellurion-ts-cwd-');
    await broken.prepareRun('claude', cwd2);
    expect(await readMcpServerNames(cwd2)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME].sort());
  });

  it('gemini / other ids still get nothing from prepareRun', async () => {
    const fixture = await makeFixture();
    const cwd = await makeTemp('tellurion-ts-cwd-');
    const tool = createToolDelivery(fixture.baseOptions);
    expect(await tool.prepareRun('gemini' as unknown as 'claude', cwd)).toBeNull();
  });
});
