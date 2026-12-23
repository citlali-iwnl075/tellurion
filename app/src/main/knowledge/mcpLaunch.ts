import { join } from 'node:path';
import { validateMcpRoots, type McpRoot } from './mcpServer';
import { ROOTS_ENV, USERDATA_ENV } from './mcpStdio';
import { localPath } from './paths';

/**
 * Launch description for the standalone knowledge MCP stdio server (S41).
 *
 * Partner CLIs should spawn `command` with `args` and `env`. The child runs as
 * plain Node.js: Tellurion.exe / electron.exe in ELECTRON_RUN_AS_NODE=1 mode,
 * so no Electron window or main-process code starts, and stdout carries only
 * newline-delimited JSON-RPC.
 */

/** Extra env var that makes the Electron binary act as Node.js. */
export const ELECTRON_RUN_AS_NODE_ENV = 'ELECTRON_RUN_AS_NODE';

/** Bundled script location, relative to appPath in development. */
export const DEV_MCP_SCRIPT_PATH = join('out', 'main', 'knowledgeMcp.js');

/** Bundled script location, relative to resourcesPath when packaged (extraResources). */
export const PACKAGED_MCP_SCRIPT_PATH = join('mcp', 'knowledgeMcp.js');

export interface KnowledgeMcpLaunchOptions {
  roots: readonly McpRoot[];
  userDataPath: string;
  isPackaged: boolean;
  /** Full path of Tellurion.exe (packaged) or electron.exe (development). */
  execPath: string;
  /** process.resourcesPath (packaged only). */
  resourcesPath: string;
  /** app.getAppPath() (development only). */
  appPath: string;
}

export interface KnowledgeMcpLaunchConfig {
  command: string;
  args: string[];
  /** Only the three MCP variables; never the full process.env and no tokens. */
  env: {
    ELECTRON_RUN_AS_NODE: string;
    TELLURION_KNOWLEDGE_ROOTS: string;
    TELLURION_USERDATA: string;
  };
}

/**
 * Build the command/args/env for launching the knowledge MCP stdio server.
 * Validates `roots` and `userDataPath` the same way mcpStdio's env parser does
 * so a bad launch is caught here instead of as a silent child exit.
 */
export function knowledgeMcpLaunch(options: KnowledgeMcpLaunchOptions): KnowledgeMcpLaunchConfig {
  if (typeof options !== 'object' || options === null) throw new TypeError('options must be an object');
  const roots = validateMcpRoots(options.roots);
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
    ? join(options.resourcesPath, PACKAGED_MCP_SCRIPT_PATH)
    : join(options.appPath, DEV_MCP_SCRIPT_PATH);

  return {
    command: options.execPath,
    args: [scriptPath],
    env: {
      [ELECTRON_RUN_AS_NODE_ENV]: '1',
      [ROOTS_ENV]: JSON.stringify(roots),
      [USERDATA_ENV]: options.userDataPath,
    },
  };
}
