// S348: 「系统资源」panel data hook. Reads main's `systemResources:read` once on
// mount and then every 5 s, but only while the window is visible: hidden windows
// stop polling (and resume with an immediate read when they become visible again).
// No preload bridge (plain web view / phone / older preload) → available = false,
// and the panel is not rendered at all.
import { useEffect, useState } from 'react';
import { host } from '@/lib/host';
import type { SystemResourcesResult, SystemResourcesSnapshot } from '../../../shared/systemResources/types';

export const SYSTEM_RESOURCES_POLL_MS = 5000;
/** The closed pill only needs memory and disk, so it asks less often. */
export const SYSTEM_RESOURCES_IDLE_MS = 15000;

export function useSystemResources(pollMs = SYSTEM_RESOURCES_POLL_MS): { available: boolean; snapshot: SystemResourcesSnapshot | null } {
  const bridge = host()?.systemResources ?? null;
  const [snapshot, setSnapshot] = useState<SystemResourcesSnapshot | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const apply = (next: SystemResourcesSnapshot | null): void => {
      if (alive) setSnapshot(next);
    };

    const tick = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      let request: Promise<SystemResourcesResult>;
      try {
        request = bridge.read();
      } catch {
        apply(null);
        return;
      }
      void Promise.resolve(request)
        .then((result) => apply(result && result.ok ? result.data : null))
        .catch(() => apply(null));
    };
    const start = (): void => {
      if (timer !== null) return;
      tick();
      timer = setInterval(tick, pollMs);
    };
    const stop = (): void => {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
    };
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') start();
      else stop();
    };

    if (typeof document === 'undefined' || document.visibilityState === 'visible') start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [bridge, pollMs]);

  return { available: !!bridge, snapshot };
}
