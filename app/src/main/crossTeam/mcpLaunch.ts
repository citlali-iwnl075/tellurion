// S206 (#123): main-process side of the `tellurion_cross_team` MCP server.
//
// Keeps one loopback broker alive for the app lifetime, mints a per-run token for every
// launch and returns the MCP server entry that `toolDelivery.prepareRun` hands to the
// partner CLI as part of its MCP configuration. No Electron imports here: `toolDelivery`
// is loaded by plain Node in `protocol/providers.mjs` tests and the CLI prepareRun path.
import { join } from 'node:path';
import { createCrossTeamBroker, type CrossTeamBroker, type CrossTeamRequest, type CrossTeamSend, type CrossTeamTeamCandidate } from './broker';
import {
  CROSS_TEAM_BROKER_ENV,
  CROSS_TEAM_MCP_SERVER_NAME,
  CROSS_TEAM_TOKEN_ENV,
} from '../../shared/crossTeam/tool';
import { createToolDeliverySettingsStore, type ToolDeliverySettingsStore } from '../toolDeliverySettings';

/** Which run is asking: taken from the provider job (`runId`, `channelId`, `partnerId`). */
export interface CrossTeamLaunchContext {
  runId: string;
  channelId: string;
  partnerId: string;
}

export interface CrossTeamMcpServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface CrossTeamMcpDeliveryOptions {
  userDataPath: string;
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
  execPath: string;
  /** Lazy service read of the user's team channels; required. */
  listTeams: () => Promise<CrossTeamTeamCandidate[]>;
  /** Injectable for tests; defaults to the B3 explicit NOT_IMPLEMENTED answer. */
  send?: CrossTeamSend;
  /** Injected settings reader (defaults to the real toolDeliverySettings store). */
  settings?: Pick<ToolDeliverySettingsStore, 'partner'>;
  /** Injectable for tests; kept for B2 wiring. */
  request?: CrossTeamRequest;
  now?: () => number;
  randomToken?: () => string;
  tokenTtlMs?: number;
  maxTokens?: number;
  /** Override the built script path (tests only). */
  entryPath?: string;
  /** Override the child command (tests only). */
  command?: string;
}

export interface CrossTeamMcpDelivery {
  /** `null` when cross-team messaging is off for that partner or the run context is incomplete. */
  launch(cwd: string, ctx: CrossTeamLaunchContext): Promise<CrossTeamMcpServerConfig | null>;
  dispose(): Promise<void>;
}

/** Dev: `out/main/crossTeamMcp.js`; packaged: `resources/mcp/crossTeamMcp.js`. */
export function crossTeamMcpEntryPath(options: { isPackaged: boolean; appPath: string; resourcesPath: string }): string {
  return options.isPackaged
    ? join(options.resourcesPath, 'mcp', 'crossTeamMcp.js')
    : join(options.appPath, 'out', 'main', 'crossTeamMcp.js');
}

function validContext(ctx: unknown): ctx is CrossTeamLaunchContext {
  if (typeof ctx !== 'object' || ctx === null) return false;
  const c = ctx as Partial<CrossTeamLaunchContext>;
  const ok = (v: unknown) => typeof v === 'string' && /\S/.test(v) && v.length <= 128;
  return ok(c.runId) && ok(c.channelId) && ok(c.partnerId);
}

export function createCrossTeamMcpDelivery(options: CrossTeamMcpDeliveryOptions): CrossTeamMcpDelivery {
  if (typeof options !== 'object' || options === null) throw new TypeError('options are required');
  if (typeof options.listTeams !== 'function') throw new TypeError('listTeams is required');
  const entryPath =
    options.entryPath ??
    crossTeamMcpEntryPath({
      isPackaged: options.isPackaged === true,
      appPath: options.appPath,
      resourcesPath: options.resourcesPath,
    });
  const command = options.command ?? options.execPath;

  const settingsReader: Pick<ToolDeliverySettingsStore, 'partner'> =
    options.settings ?? createToolDeliverySettingsStore({ userDataPath: options.userDataPath });

  const broker: CrossTeamBroker = createCrossTeamBroker({
    listTeams: options.listTeams,
    send: options.send,
    settings: settingsReader,
    now: options.now,
    randomToken: options.randomToken,
    tokenTtlMs: options.tokenTtlMs,
    maxTokens: options.maxTokens,
  });

  const launch = async (cwd: string, ctx: CrossTeamLaunchContext): Promise<CrossTeamMcpServerConfig | null> => {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) return null;
    if (!validContext(ctx)) return null;
    let switches;
    try {
      switches = await settingsReader.partner(ctx.partnerId);
    } catch {
      return null;
    }
    if (switches?.crossTeam !== true) return null;
    let url: string;
    try {
      url = await broker.start();
    } catch {
      return null;
    }
    let token: string;
    try {
      token = broker.issue({ cwd, runId: ctx.runId, channelId: ctx.channelId, partnerId: ctx.partnerId });
    } catch {
      return null;
    }
    return {
      command,
      args: [entryPath],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        [CROSS_TEAM_BROKER_ENV]: url,
        [CROSS_TEAM_TOKEN_ENV]: token,
      },
    };
  };

  return {
    launch,
    dispose: () => broker.dispose(),
  };
}

export { CROSS_TEAM_MCP_SERVER_NAME };
