/**
 * Partner tool delivery (main process only).
 *
 * Workspace runs keep the real project cwd for broker binding, but all generated
 * files go to a separate, disposable directory. Other runs already have a private cwd.
 * In the delivery directory:
 * - installed skills are copied with `skillDelivery` into `<skill root>/.claude/skills`
 *   (claude) or `<skill root>/.agents/skills` (codex);
 * - when the knowledge library has roots, the `tellurion_knowledge` MCP server
 *   launch config (from `knowledgeMcpLaunch`) is handed to the CLI: a JSON file
 *   plus `--mcp-config <file>` for claude, `-c mcp_servers.*` TOML
 *   overrides for codex;
 * - when the main process has written its sanitized team status snapshot
 *   (`<userData>/team-status/status.json`, S187), the read-only
 *   `tellurion_team_status` MCP server (`team_system_status`) is handed over the
 *   same way. Before that snapshot exists nothing extra is delivered, so the
 *   CLI args stay exactly as before.
 * - when image generation is on with complete settings and a stored key (S195,
 *   #56), the `tellurion_image_gen` MCP server (`generate_image`) is handed over
 *   the same way. Its env only carries the main-process loopback broker URL and a
 *   random per-run token bound to the task cwd — never the API key.
 * - when the partner's opt-in `crossTeam` switch is on (S206, #123), the run is a
 *   team-channel run (`job.teamChannel === true`) and the provider job carries the
 *   complete `runId` / `channelId` / `partnerId` context, the
 *   `tellurion_cross_team` MCP server (`list_teams`, `send_team_message`) is handed
 *   over the same way. Its env only carries the loopback broker URL and a random
 *   per-run token bound to that context.
 * - when the `teamDispatch` switch is on (S224, #137; default on) and the run is a
 *   team-channel run with the complete context, the `tellurion_team` MCP server
 *   (`send_message`) is handed over the same way. Private-chat runs never get it.
 *
 * Enabled in packaged builds unless explicitly disabled. Per-partner switches still apply.
 */
import { codexFileEnv } from './brokerTokenFile';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { SKILLS_DIR_NAME, type SkillCatalogEntry } from './skills/catalog';
import { copySkillsInto } from './skills/skillDelivery';
import type { SkillStore } from './skills/skillStore';
import { knowledgeMcpLaunch, type KnowledgeMcpLaunchConfig } from './knowledge/mcpLaunch';
import type { KnowledgeRootsStore } from './knowledge/rootsStore';
import {
  TEAM_STATUS_MCP_SERVER_NAME,
  teamStatusMcpLaunch,
  type TeamStatusMcpLaunchConfig,
} from './teamStatus/mcpLaunch';
import type { ImageGenMcpDelivery } from './imageGen/mcpLaunch';
import { IMAGE_GEN_MCP_SERVER_NAME, IMAGE_GEN_TOOL_NAME } from '../shared/imageGen/tool';
import type { CrossTeamLaunchContext, CrossTeamMcpDelivery } from './crossTeam/mcpLaunch';
import { CROSS_TEAM_MCP_SERVER_NAME, CROSS_TEAM_TOOL_LIST_TEAMS, CROSS_TEAM_TOOL_SEND_MESSAGE } from '../shared/crossTeam/tool';
import { APP_SERVER, APP_TOOLS, validId } from '../shared/appTools/tool';
import type { AppToolsDelivery } from './appTools/mcpLaunch';
import { VIDEO_SERVER, VIDEO_TOOLS } from '../shared/videoGen/tool';
import type { VideoToolsDelivery } from './videoGen/mcpLaunch';
import { MAIL_SERVER, MAIL_TOOLS } from '../shared/mailCalendar/tool';
import type { MailToolsDelivery } from './mailCalendar/mcpLaunch';
import type { TeamDispatchLaunchContext, TeamDispatchMcpDelivery } from './teamDispatch/mcpLaunch';
import { TEAM_DISPATCH_MCP_SERVER_NAME, TEAM_DISPATCH_TOOL_NAMES } from '../shared/teamDispatch/tool';
import { createTeamStatusStore } from './teamStatus/snapshot';
import { createToolDeliverySettingsStore, type ToolDeliverySettingsStore } from './toolDeliverySettings';
import {
  DEFAULT_PARTNER_TOOL_SWITCHES,
  TOOL_DELIVERY_ENV,
  toolDeliveryEnabled,
  type PartnerToolSwitches,
} from '../shared/toolDelivery/types';

export { TOOL_DELIVERY_ENV };
export const KNOWLEDGE_MCP_SERVER_NAME = 'tellurion_knowledge';
/** Name of the claude MCP config written inside the private delivery directory. */
export const CLAUDE_MCP_CONFIG_FILE = 'tellurion-mcp.json';

const serverTools: Record<string, readonly string[]> = {
  [KNOWLEDGE_MCP_SERVER_NAME]: ['search_files', 'read_section'],
  [TEAM_STATUS_MCP_SERVER_NAME]: ['team_system_status'],
  [IMAGE_GEN_MCP_SERVER_NAME]: [IMAGE_GEN_TOOL_NAME],
  [CROSS_TEAM_MCP_SERVER_NAME]: [CROSS_TEAM_TOOL_LIST_TEAMS, CROSS_TEAM_TOOL_SEND_MESSAGE],
  [APP_SERVER]: APP_TOOLS.map(tool => tool.name),
  [VIDEO_SERVER]: VIDEO_TOOLS.map(tool => tool.name),
  [MAIL_SERVER]: MAIL_TOOLS.map(tool => tool.name),
  [TEAM_DISPATCH_MCP_SERVER_NAME]: TEAM_DISPATCH_TOOL_NAMES,
};

export interface PreparedRun {
  args: string[];
  allowedTools?: string[];
  allowedSkills?: string[];
  skillRoot?: string;
  codexServers?: Record<string, McpLaunchLike>;
  dispose?(): Promise<void>;
}

export interface ToolDeliveryOptions {
  /** Usually `app.getPath('userData')`: `<userData>/skills` and `<userData>/knowledge`. */
  userDataPath: string;
  skillStore: Pick<SkillStore, 'list'>;
  rootsStore: Pick<KnowledgeRootsStore, 'list'>;
  isPackaged: boolean;
  execPath: string;
  resourcesPath: string;
  appPath: string;
  /** Defaults to `process.env`; tests may inject a map. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to the pinned catalogue (forwarded to skillDelivery); tests may inject a tiny one. */
  catalog?: readonly SkillCatalogEntry[];
  /**
   * Per-partner switches (S192, #124): defaults to `<userData>/tool-delivery/settings.json`.
   * Missing file / missing partner / bad value means the original four deliveries are on;
   * `crossTeam` (S206, #123) is opt-in and defaults to off.
   */
  settingsStore?: Pick<ToolDeliverySettingsStore, 'partner'>;
  /**
   * Image generation tool (S195, #56): when present and `switches.imageGen` is on, `launch(cwd)`
   * is asked for the `tellurion_image_gen` MCP config (null while image generation is off or
   * settings/key are incomplete). Absent = the server is never delivered.
   */
  imageGen?: Pick<ImageGenMcpDelivery, 'launch'>;
  /**
   * Cross-team messaging tool (S206, #123): when present, `switches.crossTeam` is on (default
   * off), the run is a team-channel run and the provider job carries `runId` / `channelId` /
   * `partnerId`, `launch(cwd, ctx)` is asked for the `tellurion_cross_team` MCP config.
   * Absent = the server is never delivered.
   */
  crossTeam?: Pick<CrossTeamMcpDelivery, 'launch'>;
  /**
   * Peer-dispatch tool (S224, #137): when present, `switches.teamDispatch` is on (default
   * on), the run is a team-channel run (`job.teamChannel === true`) and the provider job
   * carries `runId` / `channelId` / `partnerId`, `launch(cwd, ctx)` is asked for the
   * `tellurion_team` MCP config (`send_message`). Private-chat runs never receive it.
   * Absent = the server is never delivered.
   */
  teamDispatch?: Pick<TeamDispatchMcpDelivery, 'launch'>;
  appTools?: Pick<AppToolsDelivery, 'launch'>;
  /** S416 (#57): shares the image switch; only for runs in a team folder. */
  videoGen?: Pick<VideoToolsDelivery, 'launch'>;
  /** S424 (#115): has its own switch in settings, off by default; `launch` returns null while it is off. */
  mail?: Pick<MailToolsDelivery, 'launch'>;
}

/**
 * The parts of the provider run job (`protocol/web` wire `Job`) that tool delivery reads.
 * `protocol/providers.mjs` passes the whole job as the third `prepareRun` argument; fields are
 * `unknown` here because the wire object is not validated before reaching this module.
 */
export interface PrepareRunJob {
  kind?: unknown;
  crossTeam?: unknown;
  messages?: unknown;
  workspaceDir?: unknown;
  workspaceExtraDirs?: unknown;
  runId?: unknown;
  channelId?: unknown;
  partnerId?: unknown;
  teamChannel?: unknown;
}

export interface ToolDelivery {
  /** Hook for `protocol/providers.mjs`; only claude and codex are handled. */
  prepareRun(id: string, cwd: string, job?: PrepareRunJob): Promise<PreparedRun | null>;
}

/** Non-empty, whitespace-free id up to 128 characters (run / channel / partner ids). */
function runIdText(value: unknown): string | null {
  return typeof value === 'string' && /^\S{1,128}$/.test(value) ? value : null;
}

/**
 * S206 (#123): the broker token binds { cwd, runId, channelId, partnerId }; only deliver the
 * cross-team tool when the job is a team-channel run for this exact partner and carries the
 * complete context. Anything missing means "not delivered" (never a half-bound token).
 */
export function crossTeamRunContext(
  id: 'claude' | 'codex',
  job: PrepareRunJob | undefined
): CrossTeamLaunchContext | null {
  if (!job || job.teamChannel !== true || job.partnerId !== id) return null;
  const runId = runIdText(job.runId);
  const channelId = runIdText(job.channelId);
  const partnerId = runIdText(job.partnerId);
  if (!runId || !channelId || !partnerId) return null;
  return { runId, channelId, partnerId };
}

/**
 * S224 (#137): same delivery rule as crossTeamRunContext for the peer-dispatch tool:
 * team-channel runs only (`job.teamChannel === true`), never private chats, and only with
 * the complete run context the broker token binds to for this exact partner.
 */
export function teamDispatchRunContext(
  id: 'claude' | 'codex',
  job: PrepareRunJob | undefined
): TeamDispatchLaunchContext | null {
  if (!job || job.teamChannel !== true || job.partnerId !== id) return null;
  const runId = runIdText(job.runId);
  const channelId = runIdText(job.channelId);
  const partnerId = runIdText(job.partnerId);
  if (!runId || !channelId || !partnerId) return null;
  return { runId, channelId, partnerId };
}

/** TOML basic string (`"..."`): escapes backslash, quote and control characters. */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0').toUpperCase()}`;
    else out += ch;
  }
  return `${out}"`;
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

/** Codex `-c mcp_servers.<name>.*` arguments for the knowledge MCP launch config. */
export function codexMcpArgs(config: KnowledgeMcpLaunchConfig): string[] {
  const table = `mcp_servers.${KNOWLEDGE_MCP_SERVER_NAME}`;
  const args: string[] = [
    '-c',
    `${table}.command=${tomlString(config.command)}`,
    '-c',
    `${table}.args=[${config.args.map(tomlString).join(', ')}]`,
  ];
  for (const key of ['ELECTRON_RUN_AS_NODE', 'TELLURION_KNOWLEDGE_ROOTS', 'TELLURION_USERDATA'] as const) {
    args.push('-c', `${table}.env.${tomlKey(key)}=${tomlString(config.env[key])}`);
  }
  return args;
}

/** Claude MCP config file body (`--mcp-config <file>` with `--strict-mcp-config`). */
export function claudeMcpConfig(config: KnowledgeMcpLaunchConfig): string {
  const payload = {
    mcpServers: {
      [KNOWLEDGE_MCP_SERVER_NAME]: {
        command: config.command,
        args: [...config.args],
        env: { ...config.env },
      },
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/** Minimal launch shape shared by every MCP server we hand to a CLI. */
export interface McpLaunchLike {
  command: string;
  args: string[];
  env: Readonly<Record<string, string>>;
}

/** Codex `-c mcp_servers.<name>.*` arguments for any MCP launch config (env keys in insertion order). */
export function codexMcpArgsFor(serverName: string, config: McpLaunchLike): string[] {
  const table = `mcp_servers.${serverName}`;
  const args: string[] = [
    '-c',
    `${table}.command=${tomlString(config.command)}`,
    '-c',
    `${table}.args=[${config.args.map(tomlString).join(', ')}]`,
  ];
  for (const [key, value] of Object.entries(config.env)) {
    if (key.endsWith('_TOKEN')) throw Error('UNSAFE_MCP_ARGUMENT');
    args.push('-c', `${table}.env.${tomlKey(key)}=${tomlString(String(value))}`);
  }
  return args;
}

/** Codex arguments for the read-only team status MCP server (S187). */
export function codexTeamStatusMcpArgs(config: TeamStatusMcpLaunchConfig): string[] {
  return codexMcpArgsFor(TEAM_STATUS_MCP_SERVER_NAME, config);
}

/** Claude MCP config body for one or more servers (same shape as claudeMcpConfig). */
export function claudeMcpServersConfig(servers: ReadonlyArray<{ name: string; config: McpLaunchLike }>): string {
  const mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> = {};
  for (const { name, config } of servers) {
    mcpServers[name] = { command: config.command, args: [...config.args], env: { ...config.env } };
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

export function createToolDelivery(options: ToolDeliveryOptions): ToolDelivery {
  const env = options.env ?? process.env;
  const skillsRoot = join(options.userDataPath, SKILLS_DIR_NAME);
  const settingsStore = options.settingsStore ?? createToolDeliverySettingsStore({ userDataPath: options.userDataPath });

  async function deliverSkills(id: 'claude' | 'codex', cwd: string): Promise<string[]> {
    const listed = await options.skillStore.list();
    if (!listed.ok) throw new Error(`SKILL_STORE_FAILED:${listed.code}`);
    const installed = listed.data.filter((entry) => entry.installed);
    // S194 (#122): local custom skills (`source: 'local'`) go through the same delivery but
    // without a catalogue pin / sha256 check (only their single SKILL.md is copied).
    const names = installed.filter((entry) => entry.source !== 'local').map((entry) => entry.name);
    const localNames = installed.filter((entry) => entry.source === 'local').map((entry) => entry.name);
    if (names.length === 0 && localNames.length === 0) return [];
    const result = await copySkillsInto({
      cli: id,
      taskCwd: cwd,
      skillsRoot,
      names,
      localNames,
      ...(options.catalog ? { catalog: options.catalog } : {}),
    });
    if (result.skipped.length > 0) {
      const detail = result.skipped.map((item) => `${item.name}:${item.reason}`).join(', ');
      console.warn(`[toolDelivery] skills not delivered (${id}): ${detail}`);
    }
    return result.copied;
  }

  async function deliverMcpServers(
    id: 'claude' | 'codex',
    cwd: string,
    switches: PartnerToolSwitches,
    onDispose: (() => void)[],
    job?: PrepareRunJob,
    output = cwd,
    allowedTools: string[] = [],
    codexServers?: Record<string, McpLaunchLike>,
    tokenFiles?: string[]
  ): Promise<string[]> {
    const servers: { name: string; config: McpLaunchLike }[] = [];
    if (switches.knowledge) {
      const listed = await options.rootsStore.list();
      if (!listed.ok) throw new Error(`KNOWLEDGE_ROOTS_FAILED:${listed.code}`);
      if (listed.data.length > 0) {
        servers.push({
          name: KNOWLEDGE_MCP_SERVER_NAME,
          config: knowledgeMcpLaunch({
            roots: listed.data.map(({ id: rootId, name, dir }) => ({ id: rootId, name, dir })),
            userDataPath: options.userDataPath,
            isPackaged: options.isPackaged,
            execPath: options.execPath,
            resourcesPath: options.resourcesPath,
            appPath: options.appPath,
          }),
        });
      }
    }
    // Read-only team status tool (S187): only once the main process wrote its sanitized snapshot.
    if (switches.teamStatus) {
      const teamStatusStore = createTeamStatusStore({ userDataPath: options.userDataPath });
      if (await teamStatusStore.has()) {
        servers.push({
          name: TEAM_STATUS_MCP_SERVER_NAME,
          config: teamStatusMcpLaunch({
            userDataPath: options.userDataPath,
            isPackaged: options.isPackaged,
            execPath: options.execPath,
            resourcesPath: options.resourcesPath,
            appPath: options.appPath,
          }),
        });
      }
    }
    // Image generation tool (S195, #56): only while image generation is on with complete settings.
    if (switches.imageGen && options.imageGen) {
      try {
        const config = await options.imageGen.launch(cwd);
        if (config) servers.push({ name: IMAGE_GEN_MCP_SERVER_NAME, config });
      } catch {
        console.warn(`[toolDelivery] image generation tool not delivered (${id})`);
      }
    }
    if (switches.imageGen && options.videoGen && job?.partnerId === id && job.workspaceDir
      && validId(job.runId) && validId(job.channelId)) {
      try {
        const video = await options.videoGen.launch({ cwd, runId: job.runId, channelId: job.channelId, partnerId: id },
          async () => toolDeliveryEnabled(env, options.isPackaged) && (await settingsStore.partner(id)).imageGen);
        if (video) {
          onDispose.push(video.dispose);
          servers.push({ name: VIDEO_SERVER, config: video.config });
        }
      } catch {
        console.warn('[toolDelivery] video tools not delivered');
      }
    }
    if (options.mail && job?.partnerId === id && validId(job.runId) && validId(job.channelId)) {
      try {
        const mail = await options.mail.launch({ cwd, runId: job.runId, channelId: job.channelId, partnerId: id });
        if (mail) {
          onDispose.push(mail.dispose);
          servers.push({ name: MAIL_SERVER, config: mail.config });
        }
      } catch {
        console.warn('[toolDelivery] mail tools not delivered');
      }
    }
    // Cross-team messaging tool (S206, #123): opt-in switch, team-channel runs only, and only
    // with the full run context the broker token binds to.
    if (switches.crossTeam && options.crossTeam) {
      const ctx = crossTeamRunContext(id, job);
      if (ctx) {
        try {
          const config = await options.crossTeam.launch(cwd, ctx);
          if (config) servers.push({ name: CROSS_TEAM_MCP_SERVER_NAME, config });
        } catch {
          console.warn(`[toolDelivery] cross-team messaging tool not delivered (${id})`);
        }
      }
    }
    // Peer-dispatch tool (S224, #137): default-on switch, team-channel runs only, and only
    // with the full run context the broker token binds to. Private chats get nothing.
    if (switches.teamDispatch && options.teamDispatch) {
      const ctx = teamDispatchRunContext(id, job);
      if (ctx) {
        try {
          const config = await options.teamDispatch.launch(cwd, ctx);
          if (config) servers.push({ name: TEAM_DISPATCH_MCP_SERVER_NAME, config });
        } catch {
          console.warn(`[toolDelivery] peer-dispatch tool not delivered (${id})`);
        }
      }
    }
    if (switches.appTools === true && options.appTools && job?.partnerId === id
      && validId(job.runId) && validId(job.channelId) && typeof job.teamChannel === 'boolean') {
      try {
        const app = await options.appTools.launch(cwd, {
          runId: job.runId, channelId: job.channelId, partnerId: id, teamChannel: job.teamChannel,
          officeRoot: job.kind !== 'reply' || job.crossTeam || job.messages ? null : job.workspaceDir === cwd ? cwd : undefined,
        }, async () => toolDeliveryEnabled(env, options.isPackaged) && (await settingsStore.partner(id)).appTools === true);
        if (app) {
          onDispose.push(app.dispose);
          servers.push({ name: APP_SERVER, config: app.config });
        }
      } catch {
        console.warn('[toolDelivery] app tools not delivered');
      }
    }
    if (servers.length === 0) return [];
    for (const { name } of servers) {
      for (const tool of serverTools[name] ?? []) allowedTools.push('mcp__' + name + '__' + tool);
    }
    if (id === 'codex') {
      if (codexServers) {
        for (const { name, config: { command, args, env } } of servers) codexServers[name] = { command, args, env };
        return [];
      }
      const args: string[] = [];
      for (const server of servers) {
        if (server.name === KNOWLEDGE_MCP_SERVER_NAME) {
          args.push(...codexMcpArgs(server.config as KnowledgeMcpLaunchConfig));
        } else {
          if (!tokenFiles) throw Error('MISSING_DELIVERY_DIR');
          const env = await codexFileEnv(server.config.env, cwd, tokenFiles);
          args.push(...codexMcpArgsFor(server.name, { ...server.config, env }));
        }
      }
      return args;
    }
    const configPath = join(output, CLAUDE_MCP_CONFIG_FILE);
    await writeFile(configPath, claudeMcpServersConfig(servers), { flag: 'wx', mode: 0o600 });
    return ['--mcp-config', configPath];
  }

  return {
    async prepareRun(id, cwd, job) {
      if (!toolDeliveryEnabled(env, options.isPackaged)) return null;
      if (id !== 'claude' && id !== 'codex') return null;
      if (typeof cwd !== 'string' || cwd.length === 0 || !isAbsolute(cwd)) return null;
      // S192 (#124): per-partner switches; an unreadable settings file falls back to the
      // defaults (skills/knowledge/teamStatus/imageGen/teamDispatch on, crossTeam/appTools off).
      let switches: PartnerToolSwitches;
      try {
        switches = await settingsStore.partner(id);
      } catch {
        switches = { ...DEFAULT_PARTNER_TOOL_SWITCHES };
      }
      const onDispose: (() => void)[] = [];
      const revoke = () => { for (const close of onDispose.splice(0)) close(); };
      if (job?.workspaceDir) {
        const parent = await realpath(options.userDataPath);
        const extras = job.workspaceExtraDirs ?? [];
        if (!Array.isArray(extras) || extras.length > 8) throw new Error('UNSAFE_DELIVERY_DIR');
        for (const dir of [cwd, ...extras]) {
          if (typeof dir !== 'string' || !isAbsolute(dir)) throw new Error('UNSAFE_DELIVERY_DIR');
          const rel = relative(await realpath(dir), parent);
          if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('UNSAFE_DELIVERY_DIR');
        }
        const output = await mkdtemp(join(parent, 'delivery-'));
        const dispose = () => {
          revoke();
          return rm(output, { recursive: true, force: true, maxRetries: 3 });
        };
        try {
          // Only expose the skills subtree via --add-dir. The broker config is its sibling.
          const skills = join(output, 'skills');
          if (switches.skills) await mkdir(skills, { mode: 0o700 });
          const allowedSkills = switches.skills ? await deliverSkills(id, skills) : [];
          const allowedTools: string[] = [];
          const codexServers = id === 'codex' ? {} : undefined;
          const args = await deliverMcpServers(id, cwd, switches, onDispose, job, output, allowedTools, codexServers);
          if (codexServers) {
            const skillRoot = allowedSkills.length ? join(skills, '.agents', 'skills') : undefined;
            return { args, allowedTools, allowedSkills, skillRoot, codexServers, dispose };
          }
          if (allowedSkills.length) args.push('--add-dir', skills);
          return { args, allowedTools, allowedSkills, dispose };
        } catch (error) {
          await dispose();
          throw error;
        }
      }
      if (switches.skills) await deliverSkills(id, cwd);
      const files: string[] = [];
      const dispose = async () => {
        revoke();
        await Promise.all(files.map(file => rm(file, { force: true, maxRetries: 3 })));
      };
      try {
        const args = await deliverMcpServers(id, cwd, switches, onDispose, job, cwd, [], undefined, files);
        return files.length || onDispose.length ? { args, dispose } : { args };
      } catch (error) {
        await dispose();
        throw error;
      }
    },
  };
}
