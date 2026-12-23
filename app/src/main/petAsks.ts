// The app's "pulse" for the desktop pet and the top bar: how many things wait on the user
// (approvals + questions in all team channels) and which partners are working right now.
// The pet gets only display metadata and opaque references, never chat or tool text.

import type { ChannelList, Collaboration, DirectActivity, Event, PartnerList, QuotaPage, QuotaRow } from '../../../protocol/index';
import type { PetAsk, PetWork, Pulse } from '../shared/pet';
export type { Pulse } from '../shared/pet';

interface Digest {
  waiting: PetAsk[];
  tasks: Map<string, string | undefined>;
  teams: Set<string>;
}

export interface AskCount {
  total: number;
  /** Earliest approval expiry (ms), to count again when it lapses; null when none. */
  nextExpiry: number | null;
}

type Request = (path: string) => Promise<unknown>;

const enc = encodeURIComponent;

/** Reads every team channel's collaboration. Questions come at most 100 per channel. */
export async function countAsks(request: Request, channels?: ChannelList, digest?: Digest): Promise<AskCount> {
  const list = channels ?? ((await request('/v1/channels')) as ChannelList);
  const teams = list.items.filter((c) => c.kind === 'team');
  const reads = await Promise.all(teams.map((c) => request(`/v1/channels/${enc(c.id)}/collaboration`) as Promise<Collaboration>));
  let total = 0;
  let nextExpiry: number | null = null;
  for (const [index, c] of reads.entries()) {
    if (digest) {
      const channelId = teams[index]!.id;
      digest.teams.add(channelId);
      for (const { id, partnerId } of c.approvals) digest.waiting.push({ channelId, id, partnerId, kind: 'approval' });
      for (const { id, partnerId, kind } of c.questions) digest.waiting.push({
        channelId, id, partnerId, kind: 'question',
        ...(kind === 'task_change' || kind === 'duty_note' ? { category: kind } : {}),
      });
      for (const b of c.board ?? []) {
        const owner = b.ownerId === undefined ? b.partnerId : b.ownerId;
        if (!owner || !['in_progress', 'doing', 'running', 'claimed', 'active'].includes(b.status)) continue;
        const key = runKey({ channelId, partnerId: owner });
        // A board can contain multiple tasks for one partner. Do not guess which one or share the title.
        const number = b.title.match(/^\s*((?:S|#)\d{1,7}[a-z]?)(?=\s|$|[:：])/i)?.[1];
        digest.tasks.set(key, digest.tasks.has(key) ? undefined : number);
      }
    }
    total += c.approvals.length + c.questions.length;
    for (const a of c.approvals) if (nextExpiry === null || a.expiresAt < nextExpiry) nextExpiry = a.expiresAt;
  }
  return { total, nextExpiry };
}

const runKey = (a: Pick<DirectActivity, 'channelId' | 'partnerId'>) => `${a.channelId}|${a.partnerId}`;

/** What we know of one partner in one channel, and how new that knowledge is. */
interface RunState {
  seq: number;
  partnerId: string;
  running: boolean;
  channelId: string;
  stage: PetWork['stage'];
  queued: number;
}

const stateOf = (a: DirectActivity): RunState => {
  const step = a.steps?.at(-1);
  return {
    seq: a.seq, partnerId: a.partnerId, channelId: a.channelId, running: a.phase === 'running',
    stage: step?.startsWith('revision.') ? 'revision' : step === 'provider.reply' ? 'reply' : 'message',
    queued: a.queued ?? 0,
  };
};

/** Every activity in every channel (team and direct), keyed by channel + partner. */
async function readActivities(request: Request, channels?: ChannelList): Promise<Map<string, RunState>> {
  const list = channels ?? ((await request('/v1/channels')) as ChannelList);
  const reads = await Promise.all(list.items.map((c) => request(`/v1/channels/${enc(c.id)}/activities`) as Promise<DirectActivity[]>));
  const all = new Map<string, RunState>();
  for (const a of reads.flat()) all.set(runKey(a), stateOf(a));
  return all;
}

/** Runs in progress in every channel (team and direct), keyed by channel + partner. */
export async function readRunning(request: Request, channels?: ChannelList): Promise<Map<string, string>> {
  const running = new Map<string, string>();
  for (const [k, v] of await readActivities(request, channels)) if (v.running) running.set(k, v.partnerId);
  return running;
}

/** Keep whichever is newer per channel + partner: a full read can be overtaken by events. */
function newer(cur: RunState | undefined, next: RunState): boolean {
  return !cur || next.seq >= cur.seq;
}

/** Event kinds after which the waiting-on-you count may have changed. */
export const RECOUNT_ON = new Set(['collaborationChanged', 'historyImported', 'channelsChanged', 'quotaChanged', 'partnersChanged']);

const RETRY_FIRST = 5_000;
const RETRY_MAX = 300_000;

/**
 * Keeps the pulse current: debounced full reads (startup, reconnect, collaboration / channel
 * changes, the next approval expiry), and cheap updates from each activity event. `send`
 * delivers the pulse whenever it changes; `current` serves a window that just (re)loaded.
 */
export function createPulse(opts: {
  request: () => Request | null;
  send: (pulse: Pulse) => void;
  debounceMs?: number;
  now?: () => number;
}) {
  const debounce = opts.debounceMs ?? 300;
  const now = opts.now ?? Date.now;
  let asks: number | null = null;
  let runs = new Map<string, RunState>();
  let quota: QuotaRow[] = [];
  let inactive: string[] = [];
  let digest: Digest = { waiting: [], tasks: new Map(), teams: new Set() };
  let custom: Pulse['custom'] = [];
  let lastSent = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let expiry: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let backoff = RETRY_FIRST;
  let gen = 0;

  const working = () => [...new Set([...runs.values()].filter((r) => r.running).map((r) => r.partnerId))].sort();
  const pulse = (): Pulse | null => {
    if (asks === null) return null;
    const work: PetWork[] = [];
    for (const [key, run] of runs) {
      if (!run.running) continue;
      const team = digest.teams.has(run.channelId);
      const stage = !team ? 'private' : run.stage === 'message' && digest.tasks.has(key) ? 'task' : run.stage;
      work.push({ partnerId: run.partnerId, stage, number: digest.tasks.get(key), queued: team ? run.queued : 0 });
    }
    return { asks, working: working(), quota, waiting: digest.waiting, work, custom, ...(inactive.length ? { inactive } : {}) };
  };
  const publish = () => {
    const p = pulse();
    if (!p) return;
    const key = JSON.stringify(p);
    if (key === lastSent) return;
    lastSent = key;
    opts.send(p);
  };

  const run = async () => {
    const request = opts.request();
    if (!request) return;
    const mine = ++gen;
    try {
      const channels = (await request('/v1/channels')) as ChannelList;
      const next: Digest = { waiting: [], tasks: new Map(), teams: new Set() };
      const [count, live, q, catalog] = await Promise.all([
        countAsks(request, channels, next),
        readActivities(request, channels),
        // An older service has no quota endpoint: keep what we had rather than fail the pulse.
        (request('/v1/quota') as Promise<QuotaPage>).then((p) => p.items).catch(() => null),
        (request('/v1/partners') as Promise<PartnerList>).catch(() => null),
      ]);
      if (mine !== gen) return;
      if (expiry) clearTimeout(expiry);
      expiry =
        count.nextExpiry === null ? null : setTimeout(() => schedule(0), Math.min(Math.max(0, count.nextExpiry - now()) + 500, 3_600_000));
      asks = count.total;
      if (q) quota = q;
      digest = next;
      if (catalog?.items) {
        inactive = (catalog.inactive ?? []).map(entry => entry.partner.id);
        custom = catalog.items.filter(p => p.id.startsWith('custom-') && p.kind === 'api')
          .map(({ id, name, brand }) => ({ id, name, brand }));
      }
      // An event that arrived while we were reading (or a run we know from events and the read
      // did not list) is kept when its seq is newer than what the read saw.
      const visible = new Set(channels.items.map(c => c.id));
      for (const [k, v] of runs) if (visible.has(v.channelId) && v.seq > (live.get(k)?.seq ?? -1)) live.set(k, v);
      runs = live;
      backoff = RETRY_FIRST;
      if (retry) clearTimeout(retry);
      retry = null;
      publish();
    } catch {
      // Service busy or restarting: keep the last pulse and read again after a growing pause
      // (an expired approval sends no event, so nothing else would bring the count down).
      if (mine !== gen) return;
      if (retry) clearTimeout(retry);
      retry = setTimeout(() => {
        retry = null;
        schedule(0);
      }, backoff);
      backoff = Math.min(backoff * 2, RETRY_MAX);
    }
  };

  function schedule(delay = debounce) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void run();
    }, delay);
  }

  return {
    schedule,
    /** Feed every service event here. */
    onEvent(ev: Event) {
      if (RECOUNT_ON.has(ev.kind as string)) schedule();
      const a = ev.activity;
      if (ev.kind === 'activityChanged' && a) {
        // An old event replayed after a reconnect must not undo a newer state.
        if (!newer(runs.get(runKey(a)), stateOf(a))) return;
        runs.set(runKey(a), stateOf(a));
        publish();
      }
    },
    current: pulse,
    stop() {
      gen++;
      if (timer) clearTimeout(timer);
      if (expiry) clearTimeout(expiry);
      if (retry) clearTimeout(retry);
      timer = expiry = retry = null;
    },
  };
}
