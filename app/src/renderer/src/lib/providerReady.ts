// Which partners can actually be reached: a CLI with a program found, DeepSeek with a key.
// One shared copy for every screen (status dots, "n online"); lib/providers updates it after a change.

import { useEffect, useSyncExternalStore } from 'react';
import { setCodexCatalog } from '@/lib/codexCatalog';
import { setGeminiCatalog } from '@/lib/geminiCatalog';
import { setClaudeCatalog } from '@/lib/modelNames';

interface ReadyView {
  id: string;
  kind: 'cli' | 'api';
  path: string | null;
  hasKey: boolean;
}

type StateBridge = {
  geminiCatalog?(): Promise<{ ok: true; data: unknown } | { ok: false; code: string }>;
  claudeCatalog?(): Promise<{ ok: true; data: unknown } | { ok: false; code: string }>;
  state(): Promise<{ ok: true; data: ReadyView[]; codexCatalog?: unknown; geminiCatalog?: unknown } | { ok: false; code: string }>;
};

/** S378: ask again whenever a model menu opens; main reuses its answer for five minutes. */
export function refreshModelNames(bridge = currentBridge()) {
  if (!bridge?.claudeCatalog) return;
  void bridge.claudeCatalog().then((result) => {
    if (currentBridge() === bridge && result.ok) setClaudeCatalog(result.data);
  }).catch(() => { /* keep the plain names */ });
}

let catalogRequest = 0;
export function refreshGemini(bridge: StateBridge, cached?: unknown) {
  refreshModelNames(bridge);
  const ticket = ++catalogRequest;
  if (cached !== undefined || !bridge.geminiCatalog) setGeminiCatalog(cached);
  if (!bridge.geminiCatalog) return;
  void bridge.geminiCatalog().then((result) => {
    if (ticket === catalogRequest && currentBridge() === bridge && result.ok) setGeminiCatalog(result.data);
  }).catch(() => { /* keep the immediately available table */ });
}

let override: unknown;
/** Tests inject a fake bridge (through lib/providers' setProviderBridge). */
export function setBridge(b: unknown) {
  override = b;
  resetProviderReady();
}
export function currentBridge(): StateBridge | undefined {
  return (override ?? (window as unknown as { tellurion?: { providers?: unknown } }).tellurion?.providers) as StateBridge | undefined;
}

let ready: ReadonlySet<string> | null = null;
let requested = false;
const listeners = new Set<() => void>();

export function setProviderViews(views: ReadyView[]) {
  ready = new Set(views.filter((v) => (v.kind === 'api' ? v.hasKey : v.path !== null)).map((v) => v.id));
  listeners.forEach((fn) => fn());
}

/** Tests start from scratch. */
export function resetProviderReady() {
  catalogRequest++;
  ready = null;
  requested = false;
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** Partner IDs that are connected; null until known (or without the desktop app). */
export function useReadyPartners(): ReadonlySet<string> | null {
  const value = useSyncExternalStore(subscribe, () => ready);
  const bridge = currentBridge();
  useEffect(() => {
    if (!bridge || requested) return;
    requested = true;
    void bridge.state().then((r) => {
      if (r.ok) {
        setProviderViews(r.data);
        setCodexCatalog(r.codexCatalog);
        refreshGemini(bridge, r.geminiCatalog);
      } else requested = false;
    });
  }, [bridge]);
  return value;
}
