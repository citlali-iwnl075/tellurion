import { join } from 'node:path';
import { ELECTRON_RUN_AS_NODE_ENV } from '../knowledge/mcpLaunch';
import { localPath } from '../knowledge/paths';
import { TEAM_STATUS_USERDATA_ENV } from './mcpStdio';

/**
 * S187 (#29): launch description for the standalone team status MCP stdio
 * server. Same shape as knowledgeMcpLaunch, but the env only carries
 * TELLURION_USERDATA — no service token, no roots, no keys.
 */

/** MCP server name partners see: tools show up as mcp__tellurion_team_status__* (auto-allowed). */
export const TEAM_STATUS_MCP_SERVER_NAME = 'tellurion_team_status';

/** Bundled script location, relative to appPath in development. */
export const TEAM_STATUS_DEV_SCRIPT_PATH = join('out', 'main', 'teamStatusMcp.js');

/** Bundled script location, relative to resourcesPath when packaged (extraResources). */
export const TEAM_STATUS_PACKAGED_SCRIPT_PATH = join('mcp', 'teamStatusMcp.js');

export interface TeamStatusMcpLaunchOptions {
  userDataPath: string;
  isPackaged: boolean;
  /** Full path of Tellurion.exe (packaged) or electron.exe (development). */
  execPath: string;
  /** process.resourcesPath (packaged only). */
  resourcesPath: string;
  /** app.getAppPath() (development only). */
  appPath: string;
}

export interface TeamStatusMcpLaunchConfig {
  command: string;
  args: string[];
  /** Only these two variables; never the full process.env and no tokens. */
  env: {
    ELECTRON_RUN_AS_NODE: string;
    TELLURION_USERDATA: string;
  };
}

export function teamStatusMcpLaunch(options: TeamStatusMcpLaunchOptions): TeamStatusMcpLaunchConfig {
  if (typeof options !== 'object' || options === null) throw new TypeError('options must be an object');
  if (typeof options.userDataPath !== 'string' || options.userDataPath.trim().length === 0) {
    throw new TypeError('userDataPath must be a non-empty string');
  }
  if (!localPath(options.userDataPath)) {
    throw new TypeError('userDataPath must be an absolute local path');
  }
  if (typeof options.execPath !== 'string' || options.execPath.length === 0) {
    throw new TypeError('execPath must be a non-empty string');
  }
  if (options.isPackaged) {
    if (typeof options.resourcesPath !== 'string' || options.resourcesPath.length === 0) {
      throw new TypeError('resourcesPath must be a non-empty string when packaged');
    }
  } else if (typeof options.appPath !== 'string' || options.appPath.length === 0) {
    throw new TypeError('appPath must be a non-empty string in development');
  }

  const scriptPath = options.isPackaged
    ? join(options.resourcesPath, TEAM_STATUS_PACKAGED_SCRIPT_PATH)
    : join(options.appPath, TEAM_STATUS_DEV_SCRIPT_PATH);

  return {
    command: options.execPath,
    args: [scriptPath],
    env: {
      [ELECTRON_RUN_AS_NODE_ENV]: '1',
      [TEAM_STATUS_USERDATA_ENV]: options.userDataPath.trim(),
    },
  };
}
