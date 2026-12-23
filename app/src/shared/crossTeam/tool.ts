// S206 (#123): shared constants for the cross-team messaging tool
// (`tellurion_cross_team`). Imported by the main-process broker, the loopback MCP child
// and `toolDelivery`. Must never import Electron: `toolDelivery` is loaded by plain Node
// (protocol/providers.mjs) in tests and in the CLI prepareRun path.

export const CROSS_TEAM_MCP_SERVER_NAME = 'tellurion_cross_team';
export const CROSS_TEAM_TOOL_LIST_TEAMS = 'list_teams';
export const CROSS_TEAM_TOOL_SEND_MESSAGE = 'send_team_message';

export const CROSS_TEAM_TEAM_ID_MAX = 64;
/** Team ids are UUIDs; anything else (arrays, `*`, comma lists, arbitrary strings) is INVALID_ARGS. */
export const CROSS_TEAM_TEAM_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CROSS_TEAM_MESSAGE_MAX = 2000;
export const CROSS_TEAM_PARTNER_NAME_MAX = 64;

/** Environment variables given to the stdio MCP child (never anything else). */
export const CROSS_TEAM_BROKER_ENV = 'TELLURION_CROSS_TEAM_BROKER';
export const CROSS_TEAM_TOKEN_ENV = 'TELLURION_CROSS_TEAM_TOKEN';
export const CROSS_TEAM_CHILD_ENV_KEYS = ['ELECTRON_RUN_AS_NODE', CROSS_TEAM_BROKER_ENV, CROSS_TEAM_TOKEN_ENV] as const;

/** Fixed tool-facing error codes (design §1.3 + NOT_IMPLEMENTED until B2 lands). */
export const CROSS_TEAM_ERROR_CODES = [
  'INVALID_ARGS',
  'UNKNOWN_TEAM',
  'SAME_TEAM',
  'UNKNOWN_PARTNER',
  'SAME_PARTNER',
  'RATE_LIMITED',
  'LOOP_LIMIT',
  'UNAVAILABLE',
  'NOT_IMPLEMENTED',
] as const;

export type CrossTeamErrorCode = (typeof CROSS_TEAM_ERROR_CODES)[number];

export function isCrossTeamErrorCode(value: unknown): value is CrossTeamErrorCode {
  return typeof value === 'string' && (CROSS_TEAM_ERROR_CODES as readonly string[]).includes(value);
}

/** Plain-language, fixed one-line text per code. Never contains paths, URLs or stacks. */
export const CROSS_TEAM_ERROR_TEXTS: Readonly<Record<CrossTeamErrorCode, string>> = {
  INVALID_ARGS:
    `Invalid arguments: team_id must be 1-${CROSS_TEAM_TEAM_ID_MAX} characters, message 1-${CROSS_TEAM_MESSAGE_MAX} ` +
    `characters and to_partner (optional) 1-${CROSS_TEAM_PARTNER_NAME_MAX} characters.`,
  UNKNOWN_TEAM: 'No team with that team_id is available.',
  SAME_TEAM: 'You cannot send a cross-team message to your own team.',
  UNKNOWN_PARTNER: 'No partner with that display name exists in the target team.',
  SAME_PARTNER: 'You cannot wake the same partner that sent the message.',
  RATE_LIMITED: 'Cross-team messaging is rate limited right now. Try again later.',
  LOOP_LIMIT: 'Cross-team reply chain is too long. The message was not sent.',
  UNAVAILABLE: 'Cross-team messaging is not available right now.',
  NOT_IMPLEMENTED: 'Cross-team messaging is not available on this service yet.',
};

export const CROSS_TEAM_DEFAULT_ERROR_TEXT = 'Cross-team messaging failed. Please try again later.';
