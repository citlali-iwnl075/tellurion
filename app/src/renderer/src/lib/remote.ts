// 第 6 批 · 远程画面 (protocol/remote-session.md), computer side. Seeing the screen and controlling
// it are asked for separately, each time a device connects: nothing carries over to a reconnect.
//
// In the app the service owns the state (GET /v1/remote, read every 1.5 s while the strip is mounted
// and right after each change; a failed change only re-reads). In the browser preview and in tests
// there is no service bridge, so the same store runs a local simulation (?remoteDemo=1 drives it).

import { useEffect, useSyncExternalStore } from 'react';
import { serviceBridge, type Result } from '@/lib/service';
import { host, windowKind } from '@/lib/host';
import type { RemoteAsk, RemoteRequest, RemoteState } from '../../../../../protocol/index';

export type { RemoteAsk, RemoteRequest, RemoteSession, RemoteState } from '../../../../../protocol/index';

/** What the service bridge adds for the strip (main process only). */
export interface RemoteBridge {
  remote(): Promise<Result<RemoteState>>;
  decideRemote(requestId: string, allow: boolean): Promise<Result<RemoteState>>;
  takeBackRemote(sessionId: string): Promise<Result<RemoteState>>;
  stopRemote(sessionId: string): Promise<Result<RemoteState>>;
}

export function remoteBridge(): RemoteBridge | null {
  const b = serviceBridge() as Partial<RemoteBridge> | undefined;
  return b && typeof b.remote === 'function' && typeof b.decideRemote === 'function' && typeof b.takeBackRemote === 'function' && typeof b.stopRemote === 'function'
    ? (b as RemoteBridge)
    : null;
}

export const REMOTE_POLL_MS = 1500;

/**
 * The always-on-top strip window (S21). It cannot reach the service itself: the main process reads
 * the state, pushes every new snapshot, and carries out the owner's answers, then re-reads.
 */
export interface RemoteStripBridge {
  state(): Promise<Result<RemoteState>>;
  decide(requestId: string, allow: boolean): Promise<unknown>;
  takeBack(sessionId: string): Promise<unknown>;
  stop(sessionId: string): Promise<unknown>;
  setHeight(px: number): Promise<unknown>;
  onChanged(listener: (next: RemoteState) => void): () => void;
}

let stripOverride: RemoteStripBridge | null = null;
/** Tests stand in for the strip window's bridge. */
export function setRemoteStripBridge(b: RemoteStripBridge | null) {
  stripOverride = b;
}
export function remoteStripBridge(): RemoteStripBridge | null {
  if (stripOverride) return stripOverride;
  return windowKind() === 'remote-strip' ? (host()?.remoteStrip ?? null) : null;
}

const REQUEST_MS = 30_000;
let state: RemoteState = { requests: [], session: null };
const listeners = new Set<() => void>();
const set = (next: RemoteState) => {
  state = next;
  listeners.forEach((fn) => fn());
};
const live = (r: RemoteRequest) => r.expiresAt > Date.now();

// ── Service-backed mode ────────────────────────────────────────────────────────────────────────
// Replies can come back in any order, so every request is numbered and a reply only lands when
// nothing newer has been shown and it cannot predate an answer:
//  - polling pauses while answers are on the way, and the last one to finish re-reads at once;
//  - a read sent before an answer finished is dropped (it may show the state before the answer);
//  - an answer's reply lands only if no newer answer was sent after it;
//  - replies from before the strip was last unmounted (or reset) are dropped.
// Answers are sent at once, never queued behind a slow one, and a rejected IPC counts as failed.
let epoch = 0;
let issued = 0;
let shown = 0;
let lastAnswer = 0;
let readBarrier = 0;
let answering = 0;
const fromService = (next: RemoteState) => set({ requests: next.requests, session: next.session });
const settle = <T,>(call: () => Promise<Result<T>>): Promise<Result<T> | null> => {
  try {
    return call().catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
};

async function reread(bridge: RemoteBridge) {
  if (answering > 0) return;
  const mine = ++issued;
  const at = epoch;
  const r = await settle(() => bridge.remote());
  if (!r?.ok || at !== epoch || answering > 0 || mine <= readBarrier || mine <= shown) return;
  shown = mine;
  fromService(r.data);
}

function change(bridge: RemoteBridge, run: (b: RemoteBridge) => Promise<Result<RemoteState>>) {
  const mine = ++issued;
  const at = epoch;
  lastAnswer = mine;
  answering++;
  void settle(() => run(bridge)).then((r) => {
    if (at !== epoch) return;
    answering--;
    readBarrier = issued;
    if (r?.ok && mine === lastAnswer && mine > shown) {
      shown = mine;
      fromService(r.data);
    }
    if (answering === 0) void reread(bridge);
  });
}

/** Forget every reply still on the way (nobody is watching, or a test starts over). */
function newEpoch() {
  epoch++;
  answering = 0;
}

// The strip window only listens: a pushed snapshot always wins over the first read.
function listen(strip: RemoteStripBridge) {
  const at = epoch;
  let pushed = false;
  const off = strip.onChanged((next) => {
    if (at !== epoch) return;
    pushed = true;
    fromService(next);
  });
  void strip
    .state()
    .then((r) => r.ok && !pushed && at === epoch && fromService(r.data))
    .catch(() => undefined);
  return () => {
    off();
    newEpoch();
  };
}
const quietly = (call: () => Promise<unknown>) => {
  void call().catch(() => undefined);
};

let watchers = 0;
let timer: ReturnType<typeof setInterval> | null = null;
function watch(bridge: RemoteBridge) {
  if (watchers++ === 0) {
    void reread(bridge);
    timer = setInterval(() => void reread(bridge), REMOTE_POLL_MS);
  }
  return () => {
    if (--watchers === 0) {
      if (timer) clearInterval(timer);
      timer = null;
      newEpoch();
    }
  };
}

/** A device asks (the transport will call this; tests and the preview pretend). */
export function remoteAsked(deviceId: string, deviceName: string, kind: RemoteAsk): RemoteRequest | null {
  // Control only inside a session that already sees the screen; one request of a kind at a time.
  if (kind === 'control' && (state.session?.deviceId !== deviceId || state.session.control)) return null;
  if (kind === 'view' && state.session) return null;
  // A repeat while one is pending keeps the same card and countdown (protocol/remote-session.md).
  const pending = state.requests.find((r) => live(r) && r.kind === kind && r.deviceId === deviceId);
  if (pending) return pending;
  const req = { id: crypto.randomUUID(), deviceId, deviceName, kind, expiresAt: Date.now() + REQUEST_MS };
  set({ ...state, requests: [...state.requests.filter((r) => live(r) && r.kind !== kind), req] });
  return req;
}

export function allowRemote(id: string): boolean {
  const strip = remoteStripBridge();
  if (strip) {
    quietly(() => strip.decide(id, true));
    return true;
  }
  const bridge = remoteBridge();
  if (bridge) {
    change(bridge, (b) => b.decideRemote(id, true));
    return true;
  }
  const req = state.requests.find((r) => r.id === id);
  const requests = state.requests.filter((r) => r.id !== id && live(r));
  if (!req || !live(req)) {
    set({ ...state, requests });
    return false;
  }
  if (req.kind === 'view') {
    set({ requests, session: { id: crypto.randomUUID(), deviceId: req.deviceId, deviceName: req.deviceName, startedAt: Date.now(), control: false } });
    return true;
  }
  if (state.session?.deviceId !== req.deviceId) {
    set({ ...state, requests });
    return false;
  }
  set({ requests, session: { ...state.session, control: true } });
  return true;
}

export function denyRemote(id: string) {
  const strip = remoteStripBridge();
  if (strip) return quietly(() => strip.decide(id, false));
  const bridge = remoteBridge();
  if (bridge) return change(bridge, (b) => b.decideRemote(id, false));
  set({ ...state, requests: state.requests.filter((r) => r.id !== id && live(r)) });
}

/** A control request from the device that is watching is waiting for the owner. */
export const controlAsked = (s: RemoteState = state) =>
  s.session !== null && s.requests.some((r) => r.kind === 'control' && r.deviceId === s.session?.deviceId && live(r));

/** Take mouse and keyboard back, or cancel a control request still waiting; the device keeps the picture. */
export function takeBackControl() {
  const session = state.session;
  if (!session || (!session.control && !controlAsked())) return;
  const strip = remoteStripBridge();
  if (strip) return quietly(() => strip.takeBack(session.id));
  const bridge = remoteBridge();
  if (bridge) return change(bridge, (b) => b.takeBackRemote(session.id));
  set({ requests: state.requests.filter((r) => r.kind !== 'control'), session: { ...session, control: false } });
}

/** End the session: stop the stream and drop anything still asking. */
export function stopRemote() {
  const strip = remoteStripBridge();
  const bridge = remoteBridge();
  const session = state.session;
  if (strip) {
    if (!session) return;
    set({ requests: [], session: null });
    return quietly(() => strip.stop(session.id));
  }
  if (bridge) {
    if (!session) return;
    // Gone from the screen at once; the service's reply (or the re-read after a failure) confirms it.
    set({ requests: [], session: null });
    return change(bridge, (b) => b.stopRemote(session.id));
  }
  set({ requests: [], session: null });
}

export const remoteState = (): RemoteState => state;

export function resetRemote() {
  newEpoch();
  issued = shown = lastAnswer = readBarrier = 0;
  set({ requests: [], session: null });
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export function useRemote(): RemoteState {
  useEffect(() => {
    const strip = remoteStripBridge();
    if (strip) return listen(strip);
    const bridge = remoteBridge();
    return bridge ? watch(bridge) : undefined;
  }, []);
  return useSyncExternalStore(subscribe, () => state);
}
