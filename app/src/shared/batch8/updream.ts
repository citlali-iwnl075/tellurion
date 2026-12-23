// Shared by the renderer settings card, the startup MCP registration and the
// standalone stdio MCP server. Keep it free of runtime imports so the MCP
// bundle stays small and side-effect free.
//
// Updream (updream.cn) is Bilibili's AI video creation platform. It has no
// public HTTP API documentation; the supported way in is its official CLI
// (`updream`, https://www.bilibili.com/aka/cli/), which authenticates with an
// `sk-` key and bills Updream credits. The built-in MCP server wraps that CLI.

/**
 * Port of the old `src/common/config/updream.ts`. The old file took `IMcpServer`
 * from `./storage` (Electron main process storage); this pure copy describes
 * only the fields it reads so it imports nothing.
 */
export type McpServerRow = {
  builtin?: boolean;
  id?: string;
  name?: string;
};

export const BUILTIN_UPDREAM_ID = 'builtin-updream';
export const BUILTIN_UPDREAM_NAME = 'aionui-updream';
export const BUILTIN_UPDREAM_SCRIPT = 'builtin-mcp-updream';

/** The only env var of the MCP server: where the local config file is. Never a secret. */
export const UPDREAM_CONFIG_ENV = 'AIONUI_UPDREAM_CONFIG';
export const UPDREAM_CONFIG_FILE = 'updream.json';
/**
 * Private home folder for the CLI, next to the settings file. The CLI keeps its current project in
 * `<home>/.updream/cli.json`; the key is never written there because it is passed in the environment.
 */
export const UPDREAM_HOME_DIR = 'updream-home';

export const UPDREAM_TUTORIAL_URL = 'https://www.bilibili.com/aka/cli/';
export const UPDREAM_KEYS_URL = 'https://www.updream.cn/settings?tab=apikeys';

/** Kept in `<userData>/updream.json`, written only by the desktop main process. */
export type UpdreamStoredConfig = {
  enabled: boolean;
  apiKey?: string;
  /** Absolute path of updream(.exe); empty means "look it up". */
  cliPath?: string;
};

/** What the renderer may see: never the key itself. */
export type UpdreamState = {
  enabled: boolean;
  hasKey: boolean;
  /** For example `sk-ab…wxyz`. */
  keyHint?: string;
  /** The path the user typed, if any. */
  cliPath?: string;
  /** The CLI that will actually run, if one was found. */
  cliFound?: string;
};

export type UpdreamCheck =
  { ok: true; account?: string; credits?: string; version?: string } | { ok: false; code: string; message: string };

export type UpdreamAPI = {
  state: () => Promise<UpdreamState>;
  set: (patch: { enabled?: boolean; cliPath?: string }) => Promise<UpdreamState>;
  /** Store a new key (`sk-…`), or remove it with an empty string. Removing it also turns the tool off. */
  setKey: (key: string) => Promise<UpdreamState>;
  /** Run `updream auth status` with the stored key. */
  check: () => Promise<UpdreamCheck>;
};

const KEY_PATTERN = /^sk-[A-Za-z0-9._-]{8,200}$/;

export function normalizeUpdreamKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return KEY_PATTERN.test(key) ? key : null;
}

export function updreamKeyHint(key?: string): string | undefined {
  if (!key) return undefined;
  return key.length > 12 ? `${key.slice(0, 5)}…${key.slice(-4)}` : 'sk-…';
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** Parse the config file; anything malformed counts as "off, no key". */
export function parseUpdreamConfig(text: string | undefined): UpdreamStoredConfig {
  try {
    const value = JSON.parse(text || '') as Record<string, unknown>;
    const apiKey = normalizeUpdreamKey(value.apiKey) ?? undefined;
    return { enabled: value.enabled === true && !!apiKey, apiKey, cliPath: str(value.cliPath) };
  } catch {
    return { enabled: false };
  }
}

export function isBuiltinUpdreamServer(server: McpServerRow): boolean {
  return server.builtin === true && (server.id === BUILTIN_UPDREAM_ID || server.name === BUILTIN_UPDREAM_NAME);
}

export function updreamServerOriginalJson(transport: {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}) {
  return JSON.stringify(
    {
      mcpServers: {
        [BUILTIN_UPDREAM_NAME]: { command: transport.command, args: transport.args || [], env: transport.env || {} },
      },
    },
    null,
    2
  );
}
