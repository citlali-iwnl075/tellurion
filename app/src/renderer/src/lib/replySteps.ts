// S88: what a finished partner run did (RunSteps) for the team chat room's reply steps.
// Replies are looked up in batches when they enter the view (deduped, at most 100 ids per call)
// and cached by replyId. A bridge without `runSteps` or an old service (404) hides every button.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RunSteps, RunStepsPage } from '../../../../../protocol/index';
import { serviceBridge } from '@/lib/service';

/** The service refuses more than 100 reply ids in one call (and any duplicate). */
export const RUN_STEPS_BATCH_MAX = 100;
/** Replies arriving in one burst (a batch of partner answers) share one query. */
export const RUN_STEPS_DEBOUNCE_MS = 60;

/** Trim, drop blanks, dedupe (first kept) and cut into batches the service accepts (1..100 ids). */
export function batchReplyIds(ids: readonly (string | null | undefined)[], max = RUN_STEPS_BATCH_MAX): string[][] {
  const size = Math.max(1, Math.floor(max));
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += size) batches.push(unique.slice(i, i + size));
  return batches;
}

/** replyId → RunSteps; null means "nothing to show" (not a partner reply, query failed, or old service). */
export type ReplyStepsMap = Record<string, RunSteps | null>;

/**
 * Cached, batched lookup of finished run steps for the partner replies currently in view.
 * Replies never asked about are missing from the map (hidden); replies that came back empty or
 * failed map to null (hidden too). A 404/405 (old service) stops all further queries silently.
 */
export function useReplySteps(channelId: string | null, replyIds: readonly string[], delayMs = RUN_STEPS_DEBOUNCE_MS): ReplyStepsMap {
  const bridge = serviceBridge();
  const [state, setState] = useState<{ channel: string | null; runs: ReplyStepsMap }>({ channel: null, runs: {} });
  const asked = useRef<Set<string>>(new Set());
  const dead = useRef(false);
  const channelRef = useRef<string | null>(channelId);
  // One stable string key for "which replies are in view" so a fresh array identity never re-arms the debounce.
  const key = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of replyIds) {
      const id = typeof raw === 'string' ? raw.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out.join('\u0000');
  }, [replyIds]);

  // Another channel starts with an empty cache; leaving it drops any answer still in flight.
  useEffect(() => {
    channelRef.current = channelId;
    asked.current = new Set();
    dead.current = false;
    setState({ channel: channelId, runs: {} });
    return () => {
      if (channelRef.current === channelId) channelRef.current = null;
    };
  }, [channelId]);

  useEffect(() => {
    const b = bridge;
    if (!channelId || !b?.runSteps || !key || dead.current) return;
    const all = key.split('\u0000');
    const hide = (batch: string[]) =>
      setState((cur) => {
        if (cur.channel !== channelId) return cur;
        const runs = { ...cur.runs };
        for (const id of batch) if (!(id in runs)) runs[id] = null;
        return { channel: cur.channel, runs };
      });
    const timer = setTimeout(() => {
      if (dead.current || channelRef.current !== channelId) return;
      const pending = all.filter((id) => !asked.current.has(id));
      if (pending.length === 0) return;
      for (const id of pending) asked.current.add(id);
      // Answers are kept even if more replies show up meanwhile — the cache is keyed by replyId.
      void (async () => {
        for (const batch of batchReplyIds(pending)) {
          if (dead.current || channelRef.current !== channelId) return;
          let res: { ok: true; data: RunStepsPage } | { ok: false; code: string; status?: number } | null = null;
          try {
            // Called on the bridge itself: the demo service's methods read `this`.
            res = await b.runSteps!(channelId, batch);
          } catch {
            res = null;
          }
          if (channelRef.current !== channelId) return;
          if (!res || !res.ok) {
            // Old service (404/405) or any refusal: hide these replies and never ask again.
            if (!res || res.status === 404 || res.status === 405) dead.current = true;
            hide(batch);
            if (dead.current) return;
            continue;
          }
          const items = res.data?.items ?? [];
          setState((cur) => {
            if (cur.channel !== channelId) return cur;
            const runs = { ...cur.runs };
            const got = new Set<string>();
            for (const item of items) {
              if (!batch.includes(item.replyId)) continue;
              runs[item.replyId] = item;
              got.add(item.replyId);
            }
            // Unknown ids or replies without a finished run are omitted by the service: hide them.
            for (const id of batch) if (!got.has(id)) runs[id] = null;
            return { channel: cur.channel, runs };
          });
        }
      })();
    }, delayMs);
    return () => clearTimeout(timer);
  }, [bridge, channelId, key, delayMs]);

  return state.channel === channelId ? state.runs : {};
}
