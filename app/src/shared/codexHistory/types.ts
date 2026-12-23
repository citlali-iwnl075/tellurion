/**
 * S424: where Codex conversations are kept. Shared by the main-process IPC, the preload bridge
 * and the settings row.
 *   off  = only in Tellurion (default)
 *   team = also listed in Codex, titled with the team name
 *   task = also listed in Codex, titled with the team and task names
 */
export type CodexHistoryMode = 'off' | 'team' | 'task';

/** `FORBIDDEN` = wrong sender, `INVALID` = bad arguments, `STORAGE` = write failed. */
export type CodexHistoryErrorCode = 'FORBIDDEN' | 'INVALID' | 'STORAGE';

export type CodexHistoryResult = { ok: true; mode: CodexHistoryMode } | { ok: false; code: CodexHistoryErrorCode };

/** Preload bridge exposed as `window.tellurion.codexHistory`. */
export interface CodexHistoryBridge {
  get(): Promise<CodexHistoryResult>;
  set(mode: CodexHistoryMode): Promise<CodexHistoryResult>;
}
