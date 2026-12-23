// Codex CLI model catalog in the renderer (S145). Main reads ~/.codex/models_cache*.json and
// rides the winning file's models on providers:state as `codexCatalog`; this tiny store keeps
// that value and shapes the hardcoded Codex partner (models + per-model efforts). No catalog,
// malformed payload, or a model missing from it -> the hardcoded tables in lib/effortLevels
// stay in charge.

import { useSyncExternalStore } from 'react';
import type { Partner } from '@/mock/data';

export interface CodexCatalogModel {
  id: string;
  /** Thinking levels the cache lists; entries the UI does not know are dropped when used. */
  efforts: string[];
  fast?: true;
}

export interface CodexCatalog {
  /** visibility=list models, already sorted by priority by the main process. */
  models: CodexCatalogModel[];
}

let catalog: CodexCatalog | null = null;
const listeners = new Set<() => void>();

/** Validate the untrusted providers:state payload; anything malformed becomes null. */
export function parseCodexCatalog(raw: unknown): CodexCatalog | null {
  if (!raw || typeof raw !== 'object') return null;
  const models = (raw as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;
  const clean: CodexCatalogModel[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, efforts, fast } = entry as { id?: unknown; efforts?: unknown; fast?: unknown };
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    if (!Array.isArray(efforts)) continue;
    seen.add(id);
    clean.push({ id, efforts: efforts.filter((e): e is string => typeof e === 'string'), ...(fast === true ? { fast: true } : {}) });
  }
  return clean.length > 0 ? { models: clean } : null;
}

function sameCatalog(a: CodexCatalog | null, b: CodexCatalog | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Called with the `codexCatalog` field of providers:state (undefined when absent). */
export function setCodexCatalog(raw: unknown): void {
  const next = parseCodexCatalog(raw);
  if (sameCatalog(next, catalog)) return;
  catalog = next;
  for (const listener of [...listeners]) listener();
}

export function getCodexCatalog(): CodexCatalog | null {
  return catalog;
}

/** Test helper: forget the catalog and notify subscribers. */
export function resetCodexCatalog(): void {
  catalog = null;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Subscribe a component to catalog changes. */
export function useCodexCatalog(): CodexCatalog | null {
  return useSyncExternalStore(subscribe, getCodexCatalog, getCodexCatalog);
}

/**
 * The Codex partner with the catalog's models (priority order). Without a catalog the base
 * partner is returned untouched (hardcoded models). The default model stays when the catalog
 * still offers it, otherwise the catalog's first (highest-priority) model wins.
 */
export function withCodexCatalog(base: Partner, c: CodexCatalog | null = catalog): Partner {
  if (base.id !== 'codex' || !c || c.models.length === 0) return base;
  const models = c.models.map((m) => m.id);
  const model = models.includes(base.model) ? base.model : models[0]!;
  return { ...base, model, models };
}
