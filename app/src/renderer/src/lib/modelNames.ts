// S378: names shown for models ("Opus 5.6" instead of "opus"). Stored values stay the CLI's
// aliases, so a partner keeps moving to the newest model; only the label comes from the CLI.

import { useSyncExternalStore } from 'react';

let labels: Readonly<Record<string, string>> = {};
const listeners = new Set<() => void>();

function publish(next: Record<string, string>) {
  if (JSON.stringify(next) === JSON.stringify(labels)) return;
  labels = next;
  for (const fn of [...listeners]) fn();
}

/** `providers:claudeCatalog` payload. Null or malformed keeps the names already known. */
export function setClaudeCatalog(raw: unknown): void {
  const source = raw && typeof raw === 'object' ? (raw as { labels?: unknown }).labels : null;
  if (!source || typeof source !== 'object') return;
  const next: Record<string, string> = {};
  for (const [id, name] of Object.entries(source)) if (typeof name === 'string' && name) next[id] = name;
  if (Object.keys(next).length > 0) publish(next);
}

export function resetModelNames(): void {
  publish({});
}

/** Full Claude ids are readable without the CLI: claude-opus-5-6 -> Opus 5.6. */
function fromClaudeId(model: string): string | null {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  return m ? `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : null;
}

export function modelName(model: string): string {
  return (Object.hasOwn(labels, model) ? labels[model] : undefined) ?? fromClaudeId(model) ?? model;
}

/** Same as modelName, and re-renders when the CLI's names arrive or change. */
export function useModelName(): (model: string) => string {
  useSyncExternalStore((fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; }, () => labels, () => labels);
  return modelName;
}
