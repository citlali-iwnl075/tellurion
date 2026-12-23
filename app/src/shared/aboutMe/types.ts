/**
 * S323「关于我」: the user's self-introduction, shown to every partner on every run.
 *
 * Stored in `<userData>/about-me.json` (this computer only); never written into CLAUDE.md /
 * AGENTS.md or `~/.claude` / `~/.codex`. Shared by the main-process store/IPC, the preload bridge
 * (`window.tellurion.aboutMe`) and the renderer settings card.
 */

/** Maximum length accepted by the store, IPC and the textarea, counted in `.length` (UTF-16 units). */
export const ABOUT_ME_MAX_LENGTH = 1500;

export interface AboutMeState {
  /** User-written text; '' when nothing was saved. */
  text: string;
}

/**
 * `FORBIDDEN` = wrong sender, `INVALID` = bad arguments (not a string), `TOO_LONG` = over
 * {@link ABOUT_ME_MAX_LENGTH}, `STORAGE` = the write failed.
 */
export type AboutMeErrorCode = 'FORBIDDEN' | 'INVALID' | 'TOO_LONG' | 'STORAGE';

export type AboutMeResult = { ok: true; data: AboutMeState } | { ok: false; code: AboutMeErrorCode };

/** Preload bridge exposed as `window.tellurion.aboutMe`. */
export interface AboutMeBridge {
  get(): Promise<AboutMeResult>;
  set(text: string): Promise<AboutMeResult>;
}
