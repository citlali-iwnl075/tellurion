import { useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '../../../../../protocol/index';
import { onServiceEvent, PAGE_SIZE, serviceBridge, type ChannelHistory } from './service';

export function addressedTo(m: Message, id: string) {
  return m.authorId === id || m.recipientIds?.includes(id) || m.peer?.all ||
    m.peer?.to.includes(id) || m.peer?.reportTo.includes(id) || m.crossTeam?.targetPartnerId === id;
}

export function timeline(...pages: Message[][]) {
  const unique = new Map<string, Message>();
  for (const page of pages) for (const m of page) unique.set(m.id, m);
  return [...unique.values()].sort((a, b) => a.createdAt - b.createdAt ||
    a.channelId.localeCompare(b.channelId) || a.channelSeq - b.channelSeq || a.id.localeCompare(b.id));
}

export function useColumnHistory(room: ChannelHistory | undefined, direct: ChannelHistory, partner: string) {
  const messages = useMemo(() => room
    ? timeline(room.messages.filter(m => addressedTo(m, partner)), direct.messages)
    : direct.messages, [room?.messages, direct.messages, partner]);
  return {
    ...direct, messages,
    loading: direct.loading || !!room?.loading,
    hasOlder: direct.hasOlder || !!room?.hasOlder,
    loadOlder: async () => { await Promise.all([direct.loadOlder(), room?.loadOlder()]); },
  };
}

type Page = { items: Message[]; before: number | null; failed: boolean };
type Pages = { key: string; pages: Map<string, Page>; loading: boolean };

// Only the local feed gets this projection. Summaries, models, notifications and
// mobile sync must never receive the union of everyone's private messages.
export function useRoomTimeline(room: ChannelHistory, ids: string[]) {
  const key = JSON.stringify([...new Set(ids)].sort());
  const bridge = serviceBridge();
  const [state, set] = useState<Pages>();
  const more = useRef(async () => {});
  useEffect(() => {
    const sources: string[] = JSON.parse(key);
    const pages = new Map<string, Page>();
    const fresh = () => ({ items: [] as Message[], before: null, failed: false });
    for (const id of sources) pages.set(id, fresh());
    let alive = true;
    let loading = false;
    let epoch = 0;
    function publish() {
      if (alive) set({ key, pages: new Map(pages), loading });
    }
    async function load(reset = false) {
      if (!alive || (loading && !reset)) return;
      const generation = ++epoch;
      loading = true;
      if (reset) for (const id of sources) pages.set(id, fresh());
      publish();
      const queue = sources.filter(id => reset || pages.get(id)!.before !== null || pages.get(id)!.failed);
      async function worker() {
        while (alive && generation === epoch && queue.length) {
          const id = queue.shift()!;
          const page = pages.get(id)!;
          const result = await bridge?.messages(id, page.before, PAGE_SIZE).catch(() => null);
          if (!alive || generation !== epoch) return;
          if (result?.ok) {
            page.items = timeline(page.items, result.data.items);
            page.before = result.data.nextBefore;
            page.failed = false;
          } else page.failed = true;
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
      if (generation === epoch) { loading = false; publish(); }
    }
    more.current = () => load();
    const refresh = () => void load(true);
    if (!bridge || !sources.length) refresh();
    const off = bridge && sources.length ? onServiceEvent(event => {
      if (event === 'reset' || event.kind === 'historyImported') return refresh();
      if (event.kind !== 'messageCreated' || !event.message) return;
      const page = pages.get(event.message.channelId);
      if (page) { page.items = timeline(page.items, [event.message]); publish(); }
    }, refresh) : undefined;
    return () => { alive = false; off?.(); };
  }, [bridge, key]);

  const pages = state?.key === key ? state.pages : null;
  const messages = useMemo(() => {
    if (!pages?.size) return room.messages;
    // Do not put much older direct rows above an unfinished room page: doing so
    // would put the next page in the middle and break the reader's scroll anchor.
    const floor = room.hasOlder ? room.messages[0]?.createdAt : undefined;
    return timeline(room.messages, ...Array.from(pages.values(), page =>
      floor == null ? page.items : page.items.filter(m => m.createdAt >= floor)));
  }, [pages, room.messages, room.hasOlder]);
  const failed = Array.from(pages ?? []).filter(([, page]) => page.failed).map(([id]) => id);
  return {
    ...room, messages, failed, retry: () => more.current(),
    loading: room.loading || (state?.key === key ? state.loading : ids.length > 0),
    hasOlder: room.hasOlder || Array.from(pages?.values() ?? []).some(page => !page.failed && page.before !== null),
    loadOlder: async () => { await Promise.all([room.loadOlder(), more.current()]); },
  };
}
