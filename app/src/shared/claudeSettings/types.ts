/**
 * S221: "带上我自己的 Claude 设置" — main-process switch deciding whether the Claude CLI
 * partner reads the user's own Claude set-up (`~/.claude` settings, CLAUDE.md, skills,
 * plugins) instead of the isolated `--setting-sources project,local`.
 *
 * Stored in `<userData>/claude-user-settings.json`; default off. Shared as types between the
 * main process store/IPC and the preload → renderer bridge.
 */

export interface ClaudeUserSettingsState {
  /** `true` = Claude CLI drops `--setting-sources project,local` and reads the user's own set-up. */
  enabled: boolean;
}

/** `FORBIDDEN` = wrong sender, `INVALID` = bad arguments (non-boolean), `STORAGE` = write failed. */
export type ClaudeUserSettingsErrorCode = 'FORBIDDEN' | 'INVALID' | 'STORAGE';

export type ClaudeUserSettingsResult =
  | { ok: true; data: ClaudeUserSettingsState }
  | { ok: false; code: ClaudeUserSettingsErrorCode };

/** Preload bridge exposed as `window.tellurion.claudeUserSettings`. */
export interface ClaudeUserSettingsBridge {
  get(): Promise<ClaudeUserSettingsResult>;
  set(enabled: boolean): Promise<ClaudeUserSettingsResult>;
}
