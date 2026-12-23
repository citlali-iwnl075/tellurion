/**
 * S198 (#135): renderer access to the per-partner custom model id lists.
 *
 * - The main process owns the list (`main/customModelsStore.ts`); this module keeps a small
 *   snapshot synced through `window.tellurion.customModels` and notifies subscribers so the
 *   "默认模型" dropdown and the settings card re-render right after an add / remove.
 * - `resolvePartner()` merges the snapshot into the partner's `models`, so nothing outside the
 *   renderer (protocol / Rust) needs to know about custom ids.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { host } from '@/lib/host';
import {
  MAX_CUSTOM_MODELS_PER_PARTNER,
  emptyCustomModels,
  isCustomModelPartner,
  isValidCustomModelId,
  mergeCustomModels,
  type CustomModelPartner,
  type CustomModels,
  type CustomModelsResult,
} from '../../../shared/customModels/types';

export type { CustomModelPartner, CustomModels, CustomModelsResult };
export { MAX_CUSTOM_MODELS_PER_PARTNER, isValidCustomModelId };

/** Structural copy of the preload bridge (`tellurion.customModels`). */
export interface CustomModelsBridge {
  get(): Promise<CustomModelsResult<CustomModels>>;
  setPartner(partner: string, models: string[]): Promise<CustomModelsResult<CustomModels>>;
}

let override: CustomModelsBridge | null = null;
let snapshot: CustomModels = emptyCustomModels();
let loaded = false;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function emit(next: CustomModels = snapshot): void {
  snapshot = next;
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // a broken subscriber must not stop the others
    }
  }
}

/** Resolve the preload bridge: test/preview override first, then `window.tellurion.customModels`. */
export function customModelsBridge(): CustomModelsBridge | null {
  return override ?? (host() as { customModels?: CustomModelsBridge } | undefined)?.customModels ?? null;
}

/** Test / plain-browser hook: pass `null` to forget the override and reload on next use. */
export function setCustomModelsBridge(bridge: CustomModelsBridge | null): void {
  override = bridge;
  loaded = false;
  loading = null;
  emit(emptyCustomModels());
}

export function customModelsSnapshot(): CustomModels {
  return snapshot;
}

export function subscribeCustomModels(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/**
 * Load the lists from the main process once. Resolves when the first load settles; a missing
 * bridge (plain browser preview) is a no-op. Returns the in-flight promise for tests.
 */
export function ensureCustomModelsLoaded(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (loading) return loading;
  const bridge = customModelsBridge();
  if (!bridge) return Promise.resolve();
  loading = (async () => {
    try {
      const res = await bridge.get();
      if (res.ok) emit(res.data);
    } catch {
      // ignore: the card stays empty and a later set will surface the error
    } finally {
      loaded = true;
      loading = null;
    }
  })();
  return loading;
}

/** Snapshot + lazy first load; subscribes the component to later changes. */
export function useCustomModels(): CustomModels {
  const models = useSyncExternalStore(subscribeCustomModels, customModelsSnapshot);
  useEffect(() => {
    void ensureCustomModelsLoaded();
  }, []);
  return models;
}

/** Merge the snapshot's custom ids into a built-in partner (see `mergeCustomModels`). */
export function withCustomModels<T extends { id: string; models: string[] }>(partner: T): T {
  if (!isCustomModelPartner(partner.id)) return partner;
  return mergeCustomModels(partner, snapshot[partner.id]);
}

async function writeList(
  bridge: CustomModelsBridge,
  partner: CustomModelPartner,
  models: string[]
): Promise<CustomModelsResult<CustomModels>> {
  try {
    const res = await bridge.setPartner(partner, models);
    if (res.ok) emit(res.data);
    return res;
  } catch {
    return { ok: false, code: 'UNAVAILABLE' };
  }
}

/** Add one id to a partner's list. Duplicates are a no-op (`ok: true`, list unchanged). */
export async function addCustomModel(partner: CustomModelPartner, rawId: string): Promise<CustomModelsResult<CustomModels>> {
  const id = rawId.trim();
  if (!isValidCustomModelId(id)) return { ok: false, code: 'INVALID' };
  const bridge = customModelsBridge();
  if (!bridge) return { ok: false, code: 'UNAVAILABLE' };
  // Make sure the snapshot is the main process's list before diffing against it.
  await ensureCustomModelsLoaded();
  const current = snapshot[partner];
  if (current.includes(id)) return { ok: true, data: snapshot };
  if (current.length >= MAX_CUSTOM_MODELS_PER_PARTNER) return { ok: false, code: 'LIMIT' };
  return writeList(bridge, partner, [...current, id]);
}

/** Remove one id from a partner's list. Removing an absent id is a no-op. */
export async function removeCustomModel(partner: CustomModelPartner, id: string): Promise<CustomModelsResult<CustomModels>> {
  const bridge = customModelsBridge();
  if (!bridge) return { ok: false, code: 'UNAVAILABLE' };
  await ensureCustomModelsLoaded();
  const current = snapshot[partner];
  if (!current.includes(id)) return { ok: true, data: snapshot };
  return writeList(bridge, partner, current.filter((m) => m !== id));
}

/** Test helper: drop the snapshot/override so each test starts clean. */
export function resetCustomModelsForTest(): void {
  override = null;
  snapshot = emptyCustomModels();
  loaded = false;
  loading = null;
  listeners.clear();
}
