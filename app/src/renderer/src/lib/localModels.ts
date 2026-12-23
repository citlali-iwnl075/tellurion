// S464: renderer side of the local assistant model (protocol/local-models.md). Main owns the files,
// the engine and the self-test; this only mirrors its state and forwards clicks.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { LocalModelsBridge, LocalResult, LocalState, ModelError, ModelId } from '../../../shared/localModels';
import { host } from '@/lib/host';

type Bridge = Omit<LocalModelsBridge, 'transcribe'>;
let override: Bridge | null = null;
/** The preview's demo and tests stand in here. */
export function setLocalModelsBridge(b: Bridge | null) { override = b; }
export function localModelsBridge(): Bridge | null {
  return override ?? (host() as { localModels?: LocalModelsBridge } | undefined)?.localModels ?? null;
}

export const isWorking = (s: LocalState) =>
  s.phase === 'downloading' || s.phase === 'verifying' || s.phase === 'starting' || s.phase === 'moving';

export function localPercent(s: LocalState): number {
  if (!(s.totalBytes > 0)) return 0;
  return Math.max(0, Math.min(100, Math.floor((s.downloadedBytes / s.totalBytes) * 100)));
}

/** Download sizes use decimal GB, the way download pages print them. */
export const gb = (bytes: number) => (bytes / 1e9).toFixed(1);
/** Memory is sold in binary GB; a "12 GB" card reports slightly less. */
export const memoryGb = (bytes: number) => Math.round(bytes / 2 ** 30);

export function useLocalModels(bridge: Bridge | null) {
  const [state, setState] = useState<LocalState | null>(null);
  const [problem, setProblem] = useState<ModelError | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  // An event that lands while a call is in flight is newer than that call's own answer.
  const seen = useRef(0);

  const call = useCallback(async (work: () => Promise<LocalResult>) => {
    const before = seen.current;
    const result = await work().catch((): LocalResult => ({ ok: false, code: 'ENGINE' }));
    if (!live.current) return;
    if (!result.ok) setProblem(result.code);
    else {
      setProblem(null);
      if (seen.current === before) setState(result.data);
    }
  }, []);

  useEffect(() => {
    if (!bridge) return;
    live.current = true;
    const off = bridge.onChange(next => { seen.current++; setState(next); });
    void call(() => bridge.status());
    return () => { live.current = false; off(); };
  }, [bridge, call]);

  const run = async (work: () => Promise<LocalResult>) => {
    if (busy) return;
    setBusy(true);
    await call(work);
    if (live.current) setBusy(false);
  };

  return {
    state,
    problem,
    busy,
    reload: () => run(() => bridge!.status()),
    download: (id: ModelId) => run(() => bridge!.download(id)),
    cancel: () => run(() => bridge!.cancel()),
    remove: (id: ModelId) => run(() => bridge!.remove(id)),
    move: () => run(() => bridge!.pickDirectory()),
  };
}
