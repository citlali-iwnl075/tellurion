/**
 * S239: "值班" (on-duty) master switch — the main-process setting that decides whether the
 * duty watcher may poll the local service's internal duty routes and wake the responder model.
 *
 * Stored in `<userData>/duty-settings.json`; the default is on. Shared as types between the
 * main process store / IPC and the preload → renderer bridge.
 */

export interface DutyEnabledState {
  /** `true` = the main-process duty watcher polls the service and wakes the API responder model. */
  enabled: boolean;
}

/** `FORBIDDEN` = wrong sender, `INVALID` = bad arguments (non-boolean), `STORAGE` = write failed. */
export type DutyEnabledErrorCode = 'FORBIDDEN' | 'INVALID' | 'STORAGE';

export type DutyEnabledResult =
  | { ok: true; data: DutyEnabledState }
  | { ok: false; code: DutyEnabledErrorCode };

/** Preload bridge exposed as `window.tellurion.dutyEnabled`. */
export interface DutyEnabledBridge {
  get(): Promise<DutyEnabledResult>;
  set(enabled: boolean): Promise<DutyEnabledResult>;
}
