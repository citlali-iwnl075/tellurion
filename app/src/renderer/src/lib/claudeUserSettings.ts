/**
 * S221: renderer access to the "带上我自己的 Claude 设置" switch (main-process store).
 *
 * The bridge comes from `window.tellurion.claudeUserSettings` (preload); tests can inject one
 * with `setClaudeUserSettingsBridge`. When no bridge exists (plain browser / phone shell) the
 * switch is simply not offered.
 */
import { useEffect, useState } from 'react';
import { host } from '@/lib/host';
import type { ClaudeUserSettingsBridge } from '../../../shared/claudeSettings/types';

export type { ClaudeUserSettingsBridge } from '../../../shared/claudeSettings/types';

let override: ClaudeUserSettingsBridge | null = null;

/** Test / story hook: inject a bridge instead of relying on `window.tellurion`. */
export function setClaudeUserSettingsBridge(bridge: ClaudeUserSettingsBridge | null): void {
  override = bridge;
}

export function claudeUserSettingsBridge(): ClaudeUserSettingsBridge | null {
  return override ?? host()?.claudeUserSettings ?? null;
}

export interface ClaudeUserSettingsControl {
  /** Last known value; starts `false` (the store's default) until the bridge answers. */
  enabled: boolean;
  /** True only when a bridge exists; the settings row is hidden otherwise. */
  available: boolean;
  setEnabled(next: boolean): void;
}

/** Reads the switch once on mount; `setEnabled` writes through the bridge and reverts on failure. */
export function useClaudeUserSettings(): ClaudeUserSettingsControl {
  const bridge = claudeUserSettingsBridge();
  const [enabled, setState] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .get()
      .then((result) => {
        if (!alive) return;
        if (result?.ok === true) setState(result.data.enabled === true);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  const setEnabled = (next: boolean): void => {
    if (!bridge) return;
    const want = next === true;
    setState(want);
    void bridge
      .set(want)
      .then((result) => {
        if (result?.ok === true) setState(result.data.enabled === true);
        else setState(!want);
      })
      .catch(() => setState(!want));
  };

  return { enabled, available: bridge !== null, setEnabled };
}
