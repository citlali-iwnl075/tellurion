/**
 * S242: renderer access to the 「值班」 switch (main-process `dutyEnabled` setting, default on).
 *
 * The bridge comes from `window.tellurion.dutyEnabled` (preload); tests can inject one with
 * `setDutyEnabledBridge`. When no bridge exists (plain browser / phone shell / older preload)
 * the settings card is simply not shown.
 */
import { useEffect, useState } from 'react';
import { host } from '@/lib/host';
import type { DutyEnabledBridge } from '../../../shared/duty/types';

export type { DutyEnabledBridge } from '../../../shared/duty/types';

let override: DutyEnabledBridge | null = null;

/** Test / story hook: inject a bridge instead of relying on `window.tellurion`. */
export function setDutyEnabledBridge(bridge: DutyEnabledBridge | null): void {
  override = bridge;
}

export function dutyEnabledBridge(): DutyEnabledBridge | null {
  return override ?? host()?.dutyEnabled ?? null;
}

export interface DutyEnabledControl {
  /** Last known value; starts `true` (the store's default) until the bridge answers. */
  enabled: boolean;
  /** True only when a bridge exists; the settings card is hidden otherwise. */
  available: boolean;
  setEnabled(next: boolean): void;
}

/** Reads the switch once on mount; `setEnabled` writes through the bridge and reverts on failure. */
export function useDutyEnabled(): DutyEnabledControl {
  const bridge = dutyEnabledBridge();
  const [enabled, setState] = useState(true);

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
