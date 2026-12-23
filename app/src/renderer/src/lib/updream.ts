// S184 (#58) · Updream 积分 bridge. Wraps the five main-process channels from S183
// (app/src/main/updream/updreamIpc.ts, exposed as window.tellurion.updream). The key only goes in:
// the page sees hasKey and a masked hint (sk-te…cdef) and never the plaintext.

import { host } from '@/lib/host';
import type { Result } from '@/lib/service';
import {
  UPDREAM_KEYS_URL,
  UPDREAM_TUTORIAL_URL,
  normalizeUpdreamKey,
  updreamKeyHint,
  type UpdreamCheck,
  type UpdreamState,
} from '../../../shared/batch8/updream';

export { UPDREAM_KEYS_URL, UPDREAM_TUTORIAL_URL };
export type { UpdreamCheck, UpdreamState };

/** The non-secret half of the settings; the key has its own call (`setKey`). */
export interface UpdreamPatch {
  enabled?: boolean;
  cliPath?: string;
}

/** Main returns the counters or `null` when Updream is off or has no key. */
export type UpdreamCredits = { available?: number; frozen?: number } | null;

/** Same shape as `window.tellurion.updream` (preload `exactly` wrappers around ipcRenderer.invoke). */
export interface UpdreamBridge {
  state(): Promise<Result<UpdreamState>>;
  set(patch: UpdreamPatch): Promise<Result<UpdreamState>>;
  /** Stores a new key, or removes it with an empty string (removing also turns Updream off). */
  setKey(key: string): Promise<Result<UpdreamState>>;
  /** Runs `updream auth status` in the main process with the stored key. */
  check(): Promise<Result<UpdreamCheck>>;
  credits(): Promise<Result<UpdreamCredits>>;
}

let override: UpdreamBridge | null = null;

/** Tests and the browser preview inject a bridge here; `null` clears it. */
export function setUpdreamBridge(bridge: UpdreamBridge | null): void {
  override = bridge;
}

export function updreamBridge(): UpdreamBridge | null {
  return override ?? ((host() as { updream?: UpdreamBridge } | undefined)?.updream ?? null);
}

/** Browser preview only (`main.tsx`): shows the merged section filled in for screenshots. */
export function createDemoUpdream(): UpdreamBridge {
  let state: UpdreamState = {
    enabled: true,
    hasKey: true,
    keyHint: 'sk-te…cdef',
    // S256: preview-only placeholder, relative and without a drive letter so the packaging privacy
    // scan never trips on a Windows user path. The real path comes from the main process.
    cliFound: '我的文件/updream/updream.exe',
  };
  const credits: UpdreamCredits = { available: 1280, frozen: 0 };
  const snapshot = (): Result<UpdreamState> => ({ ok: true, data: { ...state } });

  return {
    async state() {
      return snapshot();
    },
    async set(patch) {
      if (patch.enabled !== undefined) {
        if (patch.enabled && !state.hasKey) return { ok: false, code: 'NO_KEY' };
        if (patch.enabled && !state.cliFound) return { ok: false, code: 'NO_CLI' };
        state = { ...state, enabled: patch.enabled };
      }
      if (patch.cliPath !== undefined) {
        const clean = patch.cliPath.trim();
        state = { ...state, cliPath: clean || undefined, cliFound: clean || undefined };
      }
      return snapshot();
    },
    async setKey(key) {
      const clean = key.trim();
      if (!clean) {
        state = { ...state, enabled: false, hasKey: false, keyHint: undefined };
        return snapshot();
      }
      const normalized = normalizeUpdreamKey(clean);
      if (!normalized) return { ok: false, code: 'BAD_KEY' };
      state = { ...state, hasKey: true, keyHint: updreamKeyHint(normalized) };
      return snapshot();
    },
    async check() {
      if (!state.hasKey) return { ok: true, data: { ok: false, code: 'NO_KEY', message: 'No API key saved.' } };
      return { ok: true, data: { ok: true, account: 'demo@updream.cn', credits: '1280', version: '1.2.0' } };
    },
    async credits() {
      return { ok: true, data: state.enabled && state.hasKey ? credits : null };
    },
  };
}
