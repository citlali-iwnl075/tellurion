// Ctrl+K · search every channel's messages through the local service (S52, GET /v1/search).

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Channel, SearchHit } from '../../../../../protocol/index';
import { serviceBridge } from '@/lib/service';
import { openTeam } from '@/lib/teams';

export type { SearchHit };

export type SearchState =
  | { kind: 'idle' }
  | { kind: 'offline' }
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'done'; items: SearchHit[]; nextBefore: string | null; loadingMore: boolean; moreFailed: boolean };

/** Wait this long after the last keystroke before asking the service. */
export const SEARCH_DEBOUNCE_MS = 200;
export const MAX_QUERY = 100;

/** Search as the user types: debounced, newest answer only, with paging. */
export function useMessageSearch(query: string) {
  const q = query.trim();
  const [state, setState] = useState<SearchState>({ kind: 'idle' });
  const run = useRef(0);

  const first = useCallback(async (text: string, mine: number) => {
    const bridge = serviceBridge();
    if (!bridge?.search) return setState({ kind: 'offline' });
    setState({ kind: 'loading' });
    let r;
    try {
      r = await bridge.search(text, null);
    } catch {
      r = { ok: false as const, code: 'ERROR' };
    }
    if (mine !== run.current) return;
    if (!r.ok) return setState(r.code === 'OFFLINE' ? { kind: 'offline' } : { kind: 'error' });
    setState({ kind: 'done', items: r.data.items, nextBefore: r.data.nextBefore, loadingMore: false, moreFailed: false });
  }, []);

  useEffect(() => {
    const mine = ++run.current;
    if (!q) {
      setState({ kind: 'idle' });
      return;
    }
    const timer = setTimeout(() => void first(q.slice(0, MAX_QUERY), mine), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [q, first]);

  const retry = useCallback(() => {
    if (q) void first(q.slice(0, MAX_QUERY), ++run.current);
  }, [q, first]);

  const more = useCallback(async () => {
    if (state.kind !== 'done' || !state.nextBefore || state.loadingMore) return;
    const bridge = serviceBridge();
    if (!bridge?.search) return;
    const mine = run.current;
    const cursor = state.nextBefore;
    setState({ ...state, loadingMore: true, moreFailed: false });
    let r;
    try {
      r = await bridge.search(q.slice(0, MAX_QUERY), cursor);
    } catch {
      r = { ok: false as const, code: 'ERROR' };
    }
    if (mine !== run.current) return;
    setState((s) => {
      if (s.kind !== 'done') return s;
      if (!r.ok) return { ...s, loadingMore: false, moreFailed: true };
      return { kind: 'done', items: [...s.items, ...r.data.items], nextBefore: r.data.nextBefore, loadingMore: false, moreFailed: false };
    });
  }, [q, state]);

  return { state, retry, more };
}

/**
 * Open the place a hit came from: a team channel opens that team's chat; a partner's own thread
 * opens its team in the side-by-side view, where each partner has a column. The hit's message
 * is scrolled to (and briefly highlighted) once its page is showing.
 */
export function openHit(hit: Pick<SearchHit, 'channelId'> & { channelSeq?: number }, channels: Channel[]): boolean {
  const ch = channels.find((c) => c.id === hit.channelId);
  if (!ch) return false;
  const focus = typeof hit.channelSeq === 'number' ? { channelId: hit.channelId, channelSeq: hit.channelSeq } : null;
  if (ch.kind === 'team') {
    openTeam(ch.id, focus ? { focus } : {});
    return true;
  }
  const team = channels.find((c) => c.kind === 'team' && c.teamId === ch.teamId);
  if (!team) return false;
  openTeam(team.id, { view: 'parallel', teamId: team.teamId, ...(focus ? { focus } : {}) });
  return true;
}

/** Split a snippet into before / match / after using the service's UTF-16 offsets. */
export function splitSnippet(s: SearchHit['snippet']): [string, string, string] {
  const start = Math.max(0, Math.min(s.start, s.text.length));
  const end = Math.max(start, Math.min(s.start + s.len, s.text.length));
  return [s.text.slice(0, start), s.text.slice(start, end), s.text.slice(end)];
}

/** The service keeps 40 characters of context on each side of the match (service/src/search.rs CONTEXT_CHARS). */
export const SNIPPET_CONTEXT_CHARS = 40;

/**
 * S86: the service's snippet starts or ends in the middle of the message when it could fill the
 * whole 40-character context on that side (e.g. "cale 局域网直连" cut inside a word). Counted in
 * characters like the service does, so an emoji counts once.
 */
export function snippetCut(s: SearchHit['snippet']): { lead: boolean; tail: boolean } {
  const [before, , after] = splitSnippet(s);
  return {
    lead: [...before].length >= SNIPPET_CONTEXT_CHARS,
    tail: [...after].length >= SNIPPET_CONTEXT_CHARS,
  };
}

/** The snippet as it is shown: "…" in front when cut mid-sentence at the start (and at the end). */
export function snippetText(s: SearchHit['snippet']): { before: string; match: string; after: string } {
  const [before, match, after] = splitSnippet(s);
  const cut = snippetCut(s);
  return { before: (cut.lead ? '…' : '') + before, match, after: after + (cut.tail ? '…' : '') };
}
