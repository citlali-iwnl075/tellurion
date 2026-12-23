import { useEffect, useRef, useState } from 'react';
import { useCodexCatalog } from './codexCatalog';
import { currentBridge } from './providerReady';
import type { ProviderBridge } from './providers';

// Settings, the lobby and team cards can coexist. Never turn on from localStorage, wizard
// presets, effort changes or an optimistic render. A failed write keeps the last confirmed value.
const listeners = new Set<() => void>();

export function useCodexFast(scope: string | null | undefined, model: string) {
  const catalog = useCodexCatalog();
  const supported = scope !== undefined && catalog?.models.find((m) => m.id === model)?.fast === true;
  const bridge = supported && typeof window !== 'undefined' ? currentBridge() as ProviderBridge | undefined : undefined;
  const key = JSON.stringify([scope, model]);
  const [saved, setSaved] = useState<{ key: string; enabled: boolean }>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const writing = useRef<symbol | undefined>(undefined);
  const generation = useRef(0);

  useEffect(() => {
    setFailed(false);
    setSaved(undefined);
    setPending(false);
    writing.current = undefined;
    if (!bridge?.codexFast || !bridge.setCodexFast || scope === undefined) return;
    const get = bridge.codexFast;
    const reload = async () => {
      const ticket = ++generation.current;
      try {
        const r = await get(model, scope);
        if (generation.current !== ticket) return;
        if (r.ok && typeof r.data === 'boolean') {
          setSaved({ key, enabled: r.data });
          setFailed(false);
          return;
        }
      } catch { /* IPC disconnected */ }
      if (generation.current === ticket) {
        setSaved(undefined);
        setFailed(true);
      }
    };
    listeners.add(reload);
    void reload();
    return () => {
      generation.current++;
      listeners.delete(reload);
    };
  }, [bridge, key, model, scope]);

  const change = async (next: boolean) => {
    if (writing.current || !bridge?.setCodexFast || scope === undefined || saved?.key !== key) return;
    const action = Symbol();
    writing.current = action;
    setPending(true);
    const ticket = ++generation.current;
    try {
      const r = await bridge.setCodexFast(model, scope, next);
      if (r.ok && r.data === next) {
        // Re-read inherited defaults even if the user closed the card during the write.
        if (generation.current === ticket) setSaved({ key, enabled: next });
        for (const reload of listeners) reload();
        return;
      }
    } catch { /* keep confirmed value */ }
    finally {
      if (writing.current === action) {
        writing.current = undefined;
        setPending(false);
      }
    }
    if (generation.current === ticket) setFailed(true);
  };

  return {
    enabled: supported && saved?.key === key && saved.enabled,
    change: supported && saved?.key === key ? change : undefined,
    pending,
    failed,
  };
}
