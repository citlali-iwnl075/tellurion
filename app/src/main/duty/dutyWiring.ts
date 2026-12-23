/**
 * S239: main-process wiring helpers for the duty watcher (`dutyRunner.ts`).
 *
 * The watcher never talks to the service or the network by itself: `service.ts` passes
 * the hooks below to `createDutyWatcher`. Everything here is small and pure so it can be
 * unit-tested without Electron, a running service, or a paid API call.
 */
import type { DutyRequest } from './dutyRunner';

/** Internal service routes the duty watcher is allowed to POST to — nothing else. */
export const DUTY_ROUTE_PREFIX = '/v1/internal/duty/';

/** Minimal local-service call shape (`client.request(path, method, body)`). */
export type DutyServiceCall = (path: string, method: string, body?: unknown) => Promise<unknown>;

/**
 * True only for `/v1/internal/duty/<name>` (single segment, no traversal / query / whitespace).
 * The watcher may never reach any other service route.
 */
export function isDutyRoute(path: unknown): path is string {
  if (typeof path !== 'string' || !path.startsWith(DUTY_ROUTE_PREFIX)) return false;
  const rest = path.slice(DUTY_ROUTE_PREFIX.length);
  if (!rest || rest.length > 64) return false;
  if (rest.includes('/') || rest.includes('..') || /[\s?#\\]/.test(rest)) return false;
  return /^[a-z][a-z0-9-]*$/.test(rest);
}

/** `request` hook for the watcher: reject non-duty paths before touching the client, then POST. */
export function createDutyRequest(call: DutyServiceCall): DutyRequest {
  return async (path, body) => {
    if (!isDutyRoute(path)) throw new Error('DUTY_ROUTE_NOT_ALLOWED');
    return call(path, 'POST', body);
  };
}

/** Team ids from a `/v1/channels` page: channels of kind `team`, in page order, deduplicated. */
export function teamIdsFromChannelPage(page: unknown): string[] {
  const items =
    page && typeof page === 'object' && Array.isArray((page as { items?: unknown }).items)
      ? ((page as { items: unknown[] }).items)
      : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { kind?: unknown; teamId?: unknown };
    if (row.kind !== 'team' || typeof row.teamId !== 'string') continue;
    const id = row.teamId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** `listTeams` hook: re-reads `/v1/channels` on every call and returns every team id. */
export function createDutyListTeams(call: DutyServiceCall): () => Promise<readonly string[]> {
  return async () => {
    const page = await call('/v1/channels', 'GET');
    return teamIdsFromChannelPage(page);
  };
}

export interface DutyAskCandidateShape {
  provider: string;
}

/**
 * Keep only candidates backed by an API partner view (`kind === 'api'`), in the responder
 * plan's order. CLI partners never answer duty wakes (S239 scope + design §2b).
 */
export function apiOnlyCandidates<T extends DutyAskCandidateShape>(
  views: readonly { id: string; kind?: string }[],
  candidates: readonly T[]
): T[] {
  const apiIds = new Set(views.filter((view) => view.kind === 'api').map((view) => view.id));
  return candidates.filter((candidate) => apiIds.has(candidate.provider));
}

/**
 * Try the API candidates in order: the first non-blank answer wins, a thrown/empty candidate
 * falls through to the next one, and an aborted signal stops the chain with `null`.
 */
export async function runDutyAsk<T extends DutyAskCandidateShape>(
  candidates: readonly T[],
  call: (candidate: T, signal: AbortSignal) => Promise<string | null | undefined>,
  signal: AbortSignal
): Promise<string | null> {
  if (signal.aborted) return null;
  for (const candidate of candidates) {
    if (signal.aborted) return null;
    try {
      const text = await call(candidate, signal);
      if (typeof text === 'string' && text.trim() !== '') return text;
    } catch {
      // Candidate unavailable: try the next one.
    }
  }
  return null;
}
