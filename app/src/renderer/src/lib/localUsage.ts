// S151 — minimal reader hook for the local CLI usage summary (IPC `usage:local`).
// Numbers only; the main process scans Claude Code / Codex logs and aggregates by day/partner/model.
// The Token page merge is a follow-up; this hook only exposes the reading state.

import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalUsageData, LocalUsageResult } from '../../../shared/usageLocal/types';

/** How often the hook re-reads while the main process is still scanning in the background. */
export const LOCAL_USAGE_POLL_MS = 800;

export interface LocalUsageBridge {
  usageLocal?: () => Promise<LocalUsageResult>;
}

let override: LocalUsageBridge | undefined;

/** Tests inject a fake bridge. */
export function setLocalUsageBridge(b: LocalUsageBridge | undefined): void {
  override = b;
}

export function localUsageBridge(): LocalUsageBridge | undefined {
  return override ?? (window as unknown as { tellurion?: LocalUsageBridge }).tellurion;
}

export interface LocalUsageState {
  /** false in the browser preview (no desktop bridge). */
  live: boolean;
  /** null until the first read comes back. */
  data: LocalUsageData | null;
  /** The last read failed; what is shown (if anything) may be old. */
  failed: boolean;
  /** Re-read now. */
  refresh: () => void;
}

export function useLocalUsage(pollMs: number = LOCAL_USAGE_POLL_MS): LocalUsageState {
  const read = localUsageBridge()?.usageLocal;
  const [data, setData] = useState<LocalUsageData | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  // Only the newest read may land: a slow older answer must not overwrite a newer one.
  const gen = useRef(0);

  useEffect(() => {
    if (!read) {
      setData(null);
      setFailed(false);
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      const mine = ++gen.current;
      void Promise.resolve()
        .then(() => read())
        .then(
          (r) => {
            if (!alive || gen.current !== mine) return;
            if (!r || r.ok !== true) {
              setFailed(true);
              return;
            }
            setFailed(false);
            setData(r.data);
            if (r.data.scanning) timer = setTimeout(load, pollMs);
          },
          () => {
            if (alive && gen.current === mine) setFailed(true);
          },
        );
    };
    load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [read, pollMs, tick]);

  const refresh = useCallback(() => setTick((n) => n + 1), []);
  return { live: !!read, data, failed, refresh };
}
