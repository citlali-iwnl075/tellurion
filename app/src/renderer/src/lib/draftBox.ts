// S482 (#15): the draft box. Messages written while a partner is busy wait here and go out as one
// message once everyone they are for is idle. Any of them can be edited, reordered, deleted or
// sent right away. Kept per channel in localStorage, so a restart does not lose them.
//
// Sending is idempotent: the composed message is stored with its request id before the first try,
// and an unclear answer is looked up by that id before anything is sent again. A message that did
// not arrive keeps its id and waits for idle recipients like any other draft.

import { useSyncExternalStore } from 'react';
import type { DirectActivity, MessageQuote } from '../../../../../protocol/index';
import { attachmentBridge, MAX_DRAFT_ATTACHMENTS, type AttachmentRef } from '@/lib/attachments';
import type { ServiceBridge } from '@/lib/service';

const PREFIX = 'tellurion.box.';
/** The service and main both refuse a longer text (service.ts MAX_TEXT_BYTES); the rest follow in the next message. */
const MAX_BYTES = 64 * 1024;

export type HeldProblem = 'failed' | 'changed' | 'files' | 'storage';
export interface Held {
  id: string;
  text: string;
  /** Partner ids, listed one by one even for "everyone". */
  to: string[];
  /** "@name" of picked partners; empty when it is for everyone. */
  names: string[];
  quote: Pick<MessageQuote, 'id' | 'authorName' | 'text' | 'excerpt'> | null;
  files: AttachmentRef[];
  /** Set after a refused send: waits for the user instead of trying again by itself. */
  problem?: HeldProblem;
}
interface Outgoing {
  requestId: string;
  ids: string[];
  text: string;
  to: string[];
  replyTo: string | null;
  excerpt: string | null;
  tokens: string[];
}
interface Box {
  items: Held[];
  /** On its way, or its answer is still unclear. */
  out?: Outgoing;
  /** Looked up and known not to have arrived: goes out with the same request id once the recipients are idle. */
  parked?: Outgoing[];
  /** S487: requests from the phone already taken in, newest last; kept after the draft is sent or deleted. */
  taken?: { id: string; sum: string }[];
}

/** Wording of a merged message, in the user's language. */
export interface MergeWords { intro: (n: number) => string; quote: (author: string, text: string) => string }

const EMPTY: Box = { items: [] };
const boxes = new Map<string, Box>();
const editing = new Set<string>();
const sending = new Set<string>();
const listeners = new Set<() => void>();
let channels: string[] | null = null;

function read(channelId: string): Box {
  const known = boxes.get(channelId);
  if (known) return known;
  let box = EMPTY;
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(PREFIX + channelId) ?? 'null') as Box | null;
    if (raw && Array.isArray(raw.items)) {
      const seen = new Set<string>();
      const items = raw.items.filter((i) => typeof i?.id === 'string' && typeof i.text === 'string' && Array.isArray(i.to) && !seen.has(i.id) && !!seen.add(i.id));
      box = { items, out: raw.out, parked: Array.isArray(raw.parked) ? raw.parked : undefined, taken: Array.isArray(raw.taken) ? raw.taken : undefined };
    }
  } catch {
    // unreadable: start empty
  }
  boxes.set(channelId, box);
  return box;
}

/** False when it could not be stored: it is then only in memory. */
function write(channelId: string, box: Box): boolean {
  boxes.set(channelId, box);
  let kept = false;
  try {
    const store = globalThis.localStorage;
    if (box.items.length || box.taken?.length) store?.setItem(PREFIX + channelId, JSON.stringify(box));
    else store?.removeItem(PREFIX + channelId);
    kept = !!store;
  } catch {
    // storage full
  }
  channels = null;
  for (const l of listeners) l();
  return kept;
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};

function storedChannels(): string[] {
  const ids = new Set(boxes.keys());
  for (let i = 0; i < (globalThis.localStorage?.length ?? 0); i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(PREFIX)) ids.add(key.slice(PREFIX.length));
  }
  return [...ids].sort();
}

export function heldChannels(): string[] {
  return (channels ??= storedChannels().filter((id) => read(id).items.length > 0));
}

export const useHeldChannels = () => useSyncExternalStore(subscribe, heldChannels);
/** S485: the phone link reads and follows the box outside React. */
export const boxState = read;
export const onDraftBox = subscribe;
export const isEditing = (id: string) => editing.has(id);
export const useDraftBox = (channelId: string): Box => useSyncExternalStore(subscribe, () => read(channelId));

export const isActive = (a: Pick<DirectActivity, 'phase' | 'queued'> | undefined) =>
  !!a && (a.phase === 'running' || a.phase === 'queued' || a.queued > 0);

// ── editing the box ──

const isParked = (box: Box, id: string) => !!box.parked?.some((o) => o.ids.includes(id));
const locked = (box: Box, id: string) => !!box.out?.ids.includes(id) || isParked(box, id);

export function holdDraft(channelId: string, item: Omit<Held, 'id'>) {
  const box = read(channelId);
  const held: Held = { ...item, id: crypto.randomUUID() };
  // Not stored: say so on the draft, since a restart would lose it.
  if (!write(channelId, { ...box, items: [...box.items, held] })) write(channelId, { ...box, items: [...box.items, { ...held, problem: 'storage' }] });
}

const TAKEN = 50;
/** Enough to tell a repeated request from a different one under the same id, without keeping its text. */
function sumOf(text: string, to: string[]): string {
  const all = JSON.stringify([text, [...to].sort()]);
  let a = 0x811c9dc5;
  let b = 5381;
  for (let i = 0; i < all.length; i++) {
    a = Math.imul(a ^ all.charCodeAt(i), 0x01000193);
    b = (Math.imul(b, 33) + all.charCodeAt(i)) | 0;
  }
  return `${all.length}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

/**
 * S487: take in a draft from the phone. The draft and its receipt are stored in one write, and only then
 * is it confirmed, so a repeated request never adds or sends it twice, even after a restart.
 */
export function takeDraft(channelId: string, item: { id: string; text: string; to: string[]; names: string[] }, max: number): boolean {
  const sum = sumOf(item.text, item.to);
  for (const other of storedChannels()) {
    const receipt = read(other).taken?.find((r) => r.id === item.id);
    if (receipt) return other === channelId && receipt.sum === sum;
    const held = read(other).items.find((i) => i.id === item.id);
    if (held) return other === channelId && sumOf(held.text, held.to) === sum;
  }
  const box = read(channelId);
  if (box.items.length >= max) return false;
  const taken = [...(box.taken ?? []), { id: item.id, sum }].slice(-TAKEN);
  if (write(channelId, { ...box, items: [...box.items, { ...item, quote: null, files: [] }], taken })) return true;
  write(channelId, box);
  return false;
}

export function removeHeld(channelId: string, id: string) {
  const box = read(channelId);
  if (locked(box, id)) return;
  const gone = box.items.find((i) => i.id === id);
  editing.delete(id);
  for (const f of gone?.files ?? []) void attachmentBridge()?.discard(f.token)?.catch(() => undefined);
  write(channelId, { ...box, items: box.items.filter((i) => i.id !== id) });
}

/** While a draft is open for editing it is never sent. */
export function editHeld(channelId: string, id: string, on: boolean) {
  if (on) editing.add(id);
  else editing.delete(id);
  write(channelId, { ...read(channelId) });
}

/** `strict`: when it cannot be stored, keep the old text and say so. */
export function changeHeld(channelId: string, id: string, text: string, strict = false): boolean {
  const box = read(channelId);
  editing.delete(id);
  if (locked(box, id)) return false;
  const kept = write(channelId, { ...box, items: box.items.map((i) => (i.id === id ? { ...i, text, problem: i.problem === 'failed' || i.problem === 'storage' ? undefined : i.problem } : i)) });
  if (!kept && strict) write(channelId, box);
  return kept;
}

export function moveHeld(channelId: string, id: string, to: number) {
  const box = read(channelId);
  const from = box.items.findIndex((i) => i.id === id);
  if (from < 0 || box.out || to < 0 || to >= box.items.length || to === from) return;
  const items = [...box.items];
  items.splice(to, 0, ...items.splice(from, 1));
  write(channelId, { ...box, items });
}

// ── sending ──

const groupKey = (i: Held) => [...i.to].sort().join('\n');

const bytes = (text: string) => new TextEncoder().encode(text).length;

/** The leading drafts of one group that fit in one message, counted as it will be sent. */
function batch(items: Held[], words: MergeWords): Held[] {
  const out: Held[] = [];
  let files = 0;
  for (const i of items) {
    files += i.problem === 'files' ? 0 : i.files.length;
    if (out.length && (files > MAX_DRAFT_ATTACHMENTS || bytes(mergedText([...out, i], words)) > MAX_BYTES)) break;
    out.push(i);
  }
  return out;
}

function mergedText(items: Held[], words: MergeWords): string {
  const one = items.length === 1 ? items[0]! : null;
  const names = items[0]!.names.length ? `${items[0]!.names.join(' ')} ` : '';
  const quoted = (i: Held) => (i.quote ? `${words.quote(i.quote.authorName, (i.quote.excerpt ?? i.quote.text).replace(/\s+/g, ' ').trim().slice(0, 200))}\n` : '');
  const body = one ? one.text : [words.intro(items.length), ...items.map((i, n) => `[${n + 1}/${items.length}]\n${quoted(i)}${i.text}`)].join('\n\n');
  return (names + body).trimEnd();
}

export function compose(items: Held[], words: MergeWords): Outgoing {
  const one = items.length === 1 ? items[0]! : null;
  return {
    requestId: crypto.randomUUID(),
    ids: items.map((i) => i.id),
    text: mergedText(items, words),
    to: items[0]!.to,
    replyTo: one?.quote?.id ?? null,
    excerpt: one?.quote?.excerpt ?? null,
    tokens: items.flatMap((i) => (i.problem === 'files' ? [] : i.files.map((f) => f.token))),
  };
}

const unclear = (r: { code: string; status?: number }) =>
  ['SEND_UNKNOWN', 'NETWORK', 'TIMEOUT', 'ERROR', 'TimeoutError', 'fetch failed'].includes(r.code) || (r.status ?? 0) >= 500 || /^HTTP_5/.test(r.code);

function done(channelId: string, out: Outgoing) {
  const box = read(channelId);
  write(channelId, { ...box, out: undefined, items: box.items.filter((i) => !out.ids.includes(i.id)) });
}
function refused(channelId: string, out: Outgoing, problem?: HeldProblem) {
  const box = read(channelId);
  write(channelId, { ...box, out: undefined, items: box.items.map((i) => (problem && out.ids.includes(i.id) && (problem !== 'files' || i.files.length) ? { ...i, problem } : i)) });
}

/** Main drops picked files after 30 minutes; ask it to keep the ones that wait here. */
export async function keepFiles(tokens: string[]): Promise<boolean> {
  const keep = attachmentBridge()?.keep;
  if (!tokens.length || !keep) return true;
  const r = await keep(tokens).catch(() => null);
  return !r?.ok || r.data.kept;
}

/** Look up a message whose answer was unclear. False while it still is; otherwise nothing is on its way any more. */
async function settle(bridge: ServiceBridge, channelId: string): Promise<boolean> {
  const { out } = read(channelId);
  if (!out) return true;
  const found = await bridge.sentMessage?.(channelId, out.requestId).catch(() => null);
  if (!found?.ok) return false;
  if (found.data) done(channelId, out);
  else {
    const box = read(channelId);
    write(channelId, { ...box, out: undefined, parked: [...(box.parked ?? []), out] });
  }
  return true;
}

/** Send one message, new or parked. Its request id is stored first, or it is not sent at all. */
async function transmit(bridge: ServiceBridge, channelId: string, o: Outgoing): Promise<boolean> {
  const box = read(channelId);
  const parked = box.parked?.filter((p) => p.requestId !== o.requestId);
  if (!write(channelId, { ...box, out: o, parked: parked?.length ? parked : undefined })) {
    if (box.parked?.includes(o)) write(channelId, box); // its id is stored already
    else refused(channelId, o, 'storage');
    return false;
  }
  if (!(await keepFiles(o.tokens))) {
    refused(channelId, o, 'files');
    return false;
  }
  const res = await bridge.send(channelId, o.requestId, o.text, null, o.to, o.replyTo, o.tokens.length ? o.tokens : null, ...(o.excerpt ? [o.excerpt] : []))
    .catch(() => ({ ok: false as const, code: 'NETWORK' }));
  if (res.ok) {
    done(channelId, o);
    return true;
  }
  if (unclear(res)) return false; // `out` stays: the next try looks it up first
  if (res.code === 'OFFLINE') refused(channelId, o);
  else if (['UPLOAD_FAILED', 'EXPIRED', 'UNKNOWN_TOKEN'].includes(res.code)) refused(channelId, o, 'files');
  else refused(channelId, o, ['NOT_FOUND', 'TARGET_PARTNER_NOT_FOUND', 'TEAM_DELETED'].includes(res.code) ? 'changed' : 'failed');
  return false;
}

/** Send these drafts now, one message per group of recipients. */
export async function sendHeldNow(bridge: ServiceBridge, channelId: string, ids: string[], words: MergeWords): Promise<void> {
  if (sending.has(channelId)) return;
  sending.add(channelId);
  try {
    if (!(await settle(bridge, channelId))) return;
    for (;;) {
      const box = read(channelId);
      const left = box.items.filter((i) => ids.includes(i.id) && !editing.has(i.id));
      if (!left.length) return;
      const first = left[0]!;
      const next = box.parked?.find((o) => o.ids.includes(first.id))
        ?? compose(batch(left.filter((i) => groupKey(i) === groupKey(first) && !isParked(box, i.id)), words), words);
      if (!(await transmit(bridge, channelId, next))) return;
    }
  } finally {
    sending.delete(channelId);
  }
}

/**
 * Send the first group whose recipients are all idle, by a fresh read from the service.
 * True when the outcome is open and nothing else will say so: try again in a while.
 */
export async function sendWhenIdle(bridge: ServiceBridge, channelId: string, words: MergeWords): Promise<boolean> {
  if (!bridge.activities) return false;
  if (sending.has(channelId)) return true;
  sending.add(channelId);
  try {
    if (!(await settle(bridge, channelId))) return true;
    const held = read(channelId);
    if (!held.parked?.length && !held.items.some((i) => !i.problem && !editing.has(i.id))) return false;
    const now = await bridge.activities(channelId).catch(() => null);
    if (!now?.ok) return true;
    const busy = new Set(now.data.filter(isActive).map((a) => a.partnerId));
    const free = (to: string[]) => !to.some((id) => busy.has(id));
    const box = read(channelId);
    let next = box.parked?.find((o) => free(o.to));
    if (!next) {
      // An open or refused draft holds back only itself.
      const ready = box.items.filter((i) => !i.problem && !editing.has(i.id) && !isParked(box, i.id) && free(i.to));
      if (!ready.length) return false;
      next = compose(batch(ready.filter((i) => groupKey(i) === groupKey(ready[0]!)), words), words);
    }
    await transmit(bridge, channelId, next);
    return !!read(channelId).out;
  } finally {
    sending.delete(channelId);
  }
}

/** Tests: forget what is in memory, as after a restart. */
export function resetDraftBox() {
  boxes.clear();
  editing.clear();
  sending.clear();
  channels = null;
}
