// S224 (#137): main-process side of the `tellurion_team` MCP server (peer dispatch, D2).
//
// Keeps one loopback broker alive for the app lifetime, mints a per-run token for every
// launch and returns the MCP server entry that `toolDelivery.prepareRun` hands to the
// partner CLI as part of its MCP configuration. No Electron imports here: `toolDelivery`
// is loaded by plain Node in `protocol/providers.mjs` tests and the CLI prepareRun path.
import { join } from 'node:path';
import {
  createTeamDispatchBroker,
  type TeamDispatchBroker,
  type TeamDispatchGoal,
  type TeamDispatchProposal,
  type TeamDispatchReview,
  type TeamDispatchSend,
  type TeamDispatchTasks,
} from './broker';
import {
  TEAM_DISPATCH_BROKER_ENV,
  TEAM_DISPATCH_MCP_SERVER_NAME,
  TEAM_DISPATCH_TOKEN_ENV,
} from '../../shared/teamDispatch/tool';
import { createToolDeliverySettingsStore, type ToolDeliverySettingsStore } from '../toolDeliverySettings';

/** Which run is asking: taken from the provider job (`runId`, `channelId`, `partnerId`). */
export interface TeamDispatchLaunchContext {
  runId: string;
  channelId: string;
  partnerId: string;
}

export interface TeamDispatchMcpServerConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface TeamDispatchMcpDeliveryOptions {
  userDataPath: string;
  isPackaged: boolean;
  appPath: string;
  resourcesPath: string;
  execPath: string;
  /** Lazy service call to `POST /v1/internal/team/send`; required. */
  send: TeamDispatchSend;
  /** S225: lazy service call to `POST /v1/internal/team/tasks`; omitted → tools answer UNAVAILABLE. */
  tasks?: TeamDispatchTasks;
  /** S234: lazy service call to `POST /v1/internal/team/goal`; omitted → `goal_view` answers UNAVAILABLE. */
  goal?: TeamDispatchGoal;
  /** S234b: lazy service call to `POST /v1/internal/team/review`; omitted → `task_review` answers UNAVAILABLE. */
  review?: TeamDispatchReview;
  /** S234b: lazy service call to `POST /v1/internal/team/proposal`; omitted → `task_propose_change` answers UNAVAILABLE. */
  proposal?: TeamDispatchProposal;
  /** Injected settings reader (defaults to the real toolDeliverySettings store). */
  settings?: Pick<ToolDeliverySettingsStore, 'partner'>;
  now?: () => number;
  randomToken?: () => string;
  tokenTtlMs?: number;
  maxTokens?: number;
  /** Override the built script path (tests only). */
  entryPath?: string;
  /** Override the child command (tests only). */
  command?: string;
}

export interface TeamDispatchMcpDelivery {
  /** `null` when peer dispatch is off for that partner or the run context is incomplete. */
  launch(cwd: string, ctx: TeamDispatchLaunchContext): Promise<TeamDispatchMcpServerConfig | null>;
  dispose(): Promise<void>;
}

/** Dev: `out/main/teamDispatchMcp.js`; packaged: `resources/mcp/teamDispatchMcp.js`. */
export function teamDispatchMcpEntryPath(options: { isPackaged: boolean; appPath: string; resourcesPath: string }): string {
  return options.isPackaged
    ? join(options.resourcesPath, 'mcp', 'teamDispatchMcp.js')
    : join(options.appPath, 'out', 'main', 'teamDispatchMcp.js');
}

function validContext(ctx: unknown): ctx is TeamDispatchLaunchContext {
  if (typeof ctx !== 'object' || ctx === null) return false;
  const c = ctx as Partial<TeamDispatchLaunchContext>;
  const ok = (v: unknown) => typeof v === 'string' && /\S/.test(v) && v.length <= 128;
  return ok(c.runId) && ok(c.channelId) && ok(c.partnerId);
}

export function createTeamDispatchMcpDelivery(options: TeamDispatchMcpDeliveryOptions): TeamDispatchMcpDelivery {
  if (typeof options !== 'object' || options === null) throw new TypeError('options are required');
  if (typeof options.send !== 'function') throw new TypeError('send is required');
  const entryPath =
    options.entryPath ??
    teamDispatchMcpEntryPath({
      isPackaged: options.isPackaged === true,
      appPath: options.appPath,
      resourcesPath: options.resourcesPath,
    });
  const command = options.command ?? options.execPath;

  const settingsReader: Pick<ToolDeliverySettingsStore, 'partner'> =
    options.settings ?? createToolDeliverySettingsStore({ userDataPath: options.userDataPath });

  const broker: TeamDispatchBroker = createTeamDispatchBroker({
    send: options.send,
    tasks: options.tasks,
    goal: options.goal,
    review: options.review,
    proposal: options.proposal,
    settings: settingsReader,
    now: options.now,
    randomToken: options.randomToken,
    tokenTtlMs: options.tokenTtlMs,
    maxTokens: options.maxTokens,
  });

  const launch = async (cwd: string, ctx: TeamDispatchLaunchContext): Promise<TeamDispatchMcpServerConfig | null> => {
    if (typeof cwd !== 'string' || cwd.trim().length === 0) return null;
    if (!validContext(ctx)) return null;
    let switches;
    try {
      switches = await settingsReader.partner(ctx.partnerId);
    } catch {
      return null;
    }
    if (switches?.teamDispatch !== true) return null;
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
        [TEAM_DISPATCH_BROKER_ENV]: url,
        [TEAM_DISPATCH_TOKEN_ENV]: token,
      },
    };
  };

  return {
    launch,
    dispose: () => broker.dispose(),
  };
}

export { TEAM_DISPATCH_MCP_SERVER_NAME };
