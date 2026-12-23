// Partner connections (program paths, DeepSeek API key) live in the main process
// (main/providerStore.ts). The renderer sees only whether each one is ready.

import { useCallback, useEffect, useRef, useState } from 'react';
import { PARTNERS } from '@/mock/data';
import { usePartners } from '@/lib/partnerSettings';
import { currentBridge, refreshGemini, setBridge, setProviderViews } from '@/lib/providerReady';
import { host } from '@/lib/host';
import { setCodexCatalog } from '@/lib/codexCatalog';
import type { BalancePoint } from '@/lib/deepseekReconcile';

type Result<T> = { ok: true; data: T } | { ok: false; code: string };

export type ProviderId = 'claude' | 'codex' | 'gemini' | 'deepseek';
export interface ProviderView {
  id: ProviderId;
  kind: 'cli' | 'api';
  path: string | null;
  source: 'custom' | 'detected' | null;
  hasKey: boolean;
  billing: 'api' | 'subscription';
  /** Gemini only: the folder Antigravity CLI may ask the user to trust. */
  workDir?: string;
}

export interface DispatchState { active: boolean; next: boolean }

export interface ProviderBridge {
  codexFast?(model: string, teamId: string | null): Promise<Result<boolean>>;
  setCodexFast?(model: string, teamId: string | null, enabled: boolean): Promise<Result<boolean>>;
  geminiCatalog?(): Promise<Result<unknown>>;
  /** S378: Claude Code's display names for its models; null when it cannot be asked. */
  claudeCatalog?(): Promise<Result<unknown>>;
  dispatchState?(): Promise<Result<DispatchState | null>>;
  setDispatchNextStart?(enabled: boolean): Promise<Result<DispatchState>>;
  /** `codexCatalog` (S145) rides on the state result; absent/null means no usable cache. */
  state(): Promise<Result<ProviderView[]> & { codexCatalog?: unknown; geminiCatalog?: unknown }>;
  pickPath(id: ProviderId): Promise<Result<ProviderView[]>>;
  clearPath(id: ProviderId): Promise<Result<ProviderView[]>>;
  setKey(key: string | null): Promise<Result<ProviderView[]>>;
  setDefaults(map: Record<string, { model?: string | null; effort?: string | null }>): Promise<Result<boolean>>;
  /** Custom API partners (main/providers.ts): the key is bound to this partner and this exact address. */
  setPartnerKey?(partnerId: string, baseUrl: string, key: string | null): Promise<Result<unknown>>;
  /** Only on the user's click: GET /models, or one short chat when the protocol allows it. */
  testConnection?(req: ApiConnectionTest): Promise<Result<ApiConnectionResult>>;
  /** Only on the user's click: main decrypts the saved DeepSeek key and asks DeepSeek for the balance. */
  deepseekBalance?(): Promise<Result<DeepseekBalance>>;
  /** S401: DeepSeek balance snapshots (time, currency, total only) for reconciliation. */
  balanceHistory?(): Promise<Result<BalancePoint[]>>;
}

export interface DeepseekBalance {
  available: boolean;
  balances: Array<{ currency: string; total: string }>;
}

export interface ApiConnectionTest {
  partnerId?: string;
  baseUrl: string;
  model?: string;
  apiKey?: string;
}
export interface ApiConnectionResult {
  via: 'models' | 'chat';
  models: string[];
}

/** Tests inject a fake bridge. */
export function setProviderBridge(b: ProviderBridge | undefined) {
  setBridge(b);
}
export function providerBridge(): ProviderBridge | undefined {
  return currentBridge() as ProviderBridge | undefined;
}

export function useProviders() {
  const [views, setViews] = useState<ProviderView[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const b = providerBridge();
    if (!b) return;
    let alive = true;
    void b.state().then((r) => {
      if (!r.ok) return;
      setProviderViews(r.data);
      setCodexCatalog(r.codexCatalog);
      refreshGemini(b, r.geminiCatalog);
      if (alive) setViews(r.data);
    });
    return () => {
      alive = false;
    };
  }, []);
  /** Run a change; returns the error code, or null when it worked (or was canceled). */
  const run = useCallback(async (op: (b: ProviderBridge) => Promise<Result<ProviderView[]>>): Promise<string | null> => {
    const b = providerBridge();
    if (!b) return 'OFFLINE';
    setBusy(true);
    const r = await op(b);
    setBusy(false);
    if (r.ok) {
      setViews(r.data);
      setProviderViews(r.data);
      refreshGemini(b);
      return null;
    }
    return r.code === 'CANCELED' ? null : r.code;
  }, []);
  return { views, busy, run };
}

/** Keep the main process's default model/effort in step with the partner page. Mount once (App). */
export function useSyncProviderDefaults() {
  useEffect(() => host()?.programUpdates?.onCatalog(() => {
    const b = providerBridge();
    if (!b) return;
    void b.state().then(r => {
      if (r.ok && b === providerBridge()) {
        setCodexCatalog(r.codexCatalog);
        refreshGemini(b, r.geminiCatalog);
      }
    }).catch(() => {});
  }), []);
  const partners = usePartners(PARTNERS);
  const key = JSON.stringify(partners.map((p) => [p.id, p.model, p.effort]));
  const last = useRef<string | null>(null);
  useEffect(() => {
    const b = providerBridge();
    if (!b || last.current === key) return;
    last.current = key;
    const map: Record<string, { model: string; effort: string }> = {};
    for (const p of partners) if (['claude', 'codex', 'gemini', 'deepseek'].includes(p.id)) map[p.id] = { model: p.model, effort: p.effort };
    void b.setDefaults(map);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the serialized defaults
  }, [key]);
}
