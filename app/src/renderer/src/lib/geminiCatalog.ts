// Antigravity / Gemini CLI model catalog in the renderer (S308). Main runs the CLI's read-only
// `agy models` listing and rides the grouped families on providers:state as `geminiCatalog`;
// this tiny store keeps that value and shapes the hardcoded Gemini partner (models + per-model
// efforts). No catalog, malformed payload, or a model missing from it -> the hardcoded tables in
// lib/effortLevels stay in charge.

import { useSyncExternalStore } from 'react';
import type { Partner } from '@/mock/data';

export interface GeminiCatalogModel {
  id: string;
  /** Thinking levels the CLI lists for this family; entries the UI does not know are dropped. */
  efforts: string[];
}

export interface GeminiCatalog {
  models: GeminiCatalogModel[];
}

let catalog: GeminiCatalog | null = null;
const listeners = new Set<() => void>();

/** Validate the untrusted providers:state payload; anything malformed becomes null. */
export function parseGeminiCatalog(raw: unknown): GeminiCatalog | null {
  if (!raw || typeof raw !== 'object') return null;
  const models = (raw as { models?: unknown }).models;
  if (!Array.isArray(models)) return null;
  const clean: GeminiCatalogModel[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, efforts } = entry as { id?: unknown; efforts?: unknown };
    if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,153}$/.test(id) || seen.has(id)) continue;
    if (!Array.isArray(efforts)) continue;
    const valid = ['low', 'medium', 'high', 'xhigh'].filter((level) => efforts.includes(level));
    if (!valid.length) continue;
    seen.add(id);
    clean.push({ id, efforts: valid });
  }
  return clean.length > 0 ? { models: clean } : null;
}

function sameCatalog(a: GeminiCatalog | null, b: GeminiCatalog | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Called with the `geminiCatalog` field of providers:state (undefined when absent). */
export function setGeminiCatalog(raw: unknown): void {
  const next = parseGeminiCatalog(raw);
  if (sameCatalog(next, catalog)) return;
  catalog = next;
  for (const listener of [...listeners]) listener();
}

export function getGeminiCatalog(): GeminiCatalog | null {
  return catalog;
}

/** Test helper: forget the catalog and notify subscribers. */
export function resetGeminiCatalog(): void {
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
export function useGeminiCatalog(): GeminiCatalog | null {
  return useSyncExternalStore(subscribe, getGeminiCatalog, getGeminiCatalog);
}

/**
 * The Gemini partner with the catalog's model families (CLI order). Without a catalog the base
 * partner is returned untouched (hardcoded models). The chosen model stays when the CLI still
 * offers it, otherwise the first listed family wins.
 */
export function withGeminiCatalog(base: Partner, c: GeminiCatalog | null = catalog): Partner {
  if (base.id !== 'gemini' || !c || c.models.length === 0) return base;
  const models = c.models.map((m) => m.id);
  const model = models.includes(base.model) ? base.model : models[0]!;
  return { ...base, model, models };
}
