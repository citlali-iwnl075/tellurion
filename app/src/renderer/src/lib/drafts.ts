// Drafts: one per channel, saved in the local service, mirrored in localStorage for offline.
//
// One controller per channel is shared by every component showing that channel, so an old
// composer (switched away) and a new one never race each other. All service writes for a channel
// run one after another in a queue: a save, a send and a refresh can't overtake each other.
// Rules from protocol/README.md: saves carry the last revision we read; a send clears the draft
// in the same write only when revision and text both match; draftChanged only carries a version.
// When another device changed the draft while we had unsaved edits, both texts are kept and the
// user chooses (no silent overwrite either way).

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { Event } from '../../../../../protocol/index';
import { onServiceEvent, serviceBridge, withRetry, type Result, type ServiceBridge } from '@/lib/service';

const SAVE_DELAY = 600;
const MIRROR_PREFIX = 'tellurion.draft.ch-';

/** A receipt lookup is always tied to the original destination, even in a parallel column. */
interface PendingReceipt { id: string; channelId: string; revision: number | null }
type SendIssue = 'team.sendOffline' | 'team.sendUnknown' | 'team.notSent' | 'partnerAccess.changed' | 'team.sendFailed';
interface SendTarget {
  channelId: string;
  recipients?: string[];
  tokens: string[];
  quote?: { id: string; excerpt?: string } | null;
}

interface Mirror {
  pending?: PendingReceipt;
  text: string;
  base: number;
  dirty: boolean;
}

function readMirror(channelId: string): Mirror {
  const raw = globalThis.localStorage?.getItem(MIRROR_PREFIX + channelId);
  if (!raw) return { text: '', base: -1, dirty: false };
  try {
    const m = JSON.parse(raw) as Partial<Mirror>;
    if (typeof m.text === 'string' && typeof m.base === 'number' && typeof m.dirty === 'boolean') return m as Mirror;
  } catch {
    // older plain-text copy
  }
  return { text: raw, base: -1, dirty: raw !== '' };
}

function writeMirror(channelId: string, m: Mirror) {
  if (!globalThis.localStorage) return;
  if (m.text === '' && !m.dirty && !m.pending) globalThis.localStorage.removeItem(MIRROR_PREFIX + channelId);
  else globalThis.localStorage.setItem(MIRROR_PREFIX + channelId, JSON.stringify(m));
}

export interface DraftView {
  text: string;
  /** Revision the service has for exactly this text, or null while edits are unsaved. */
  savedRevision: number | null;
  /** Another device's text when it changed the draft under our unsaved edits. */
  conflict: string | null;
  sending: boolean;
  sendFailed: boolean;
  sendIssue: SendIssue | null;
}

type Deliver = (requestId: string, text: string, draftRevision: number | null) => Promise<Result<Event>>;

class ChannelDraft {
  private text: string;
  /** Last state we know the service has. revision -1 = not read yet. */
  private base: { revision: number; text: string };
  private dirty: boolean;
  /** Bumped on every local edit, so late answers know whether the box changed meanwhile. */
  private gen = 0;
  private conflict: { text: string; revision: number } | null = null;
  private sending = false;
  private sendIssue: SendIssue | null = null;
  private pending?: PendingReceipt;
  private queue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Same request id when the same logical write is retried (no duplicate writes). */
  private saveReq: { id: string; body: string; expected: number } | null = null;
  private sendReq: { id: string; signature: string } | null = null;
  /** S160a (#16): text carried by messages sent from this box, by message id (recent ones only). */
  private sent = new Map<string, string>();
  private listeners = new Set<() => void>();
  private view: DraftView;
  private loaded = false;
  readonly recovered = new Set<() => void>();
  private offEvents: () => void = () => {};

  constructor(
    readonly bridge: ServiceBridge | undefined,
    readonly channelId: string,
  ) {
    const m = readMirror(channelId);
    if (typeof m.pending?.id === 'string' && typeof m.pending.channelId === 'string') {
      this.pending = m.pending;
      this.sendIssue = 'team.sendUnknown';
    }
    this.text = m.text;
    this.dirty = m.dirty;
    this.base = { revision: m.base, text: m.dirty ? '' : m.text };
    this.view = this.makeView();
  }

  // ── observation ──

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(l);
    };
  };
  getView = () => this.view;

  private makeView(): DraftView {
    return {
      text: this.text,
      savedRevision: !this.dirty && !this.conflict && this.base.revision >= 0 && this.base.text === this.text ? this.base.revision : null,
      conflict: this.conflict?.text ?? null,
      sending: this.sending,
      sendFailed: this.sendIssue !== null,
      sendIssue: this.sendIssue,
    };
  }
  private changed() {
    writeMirror(this.channelId, { text: this.text, base: this.base.revision, dirty: this.dirty, pending: this.pending });
    this.view = this.makeView();
    this.listeners.forEach((l) => l());
  }

  private run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }

  // ── service state ──

  private start() {
    if (!this.bridge || this.loaded) return;
    this.loaded = true;
    this.offEvents = onServiceEvent((e) => {
      if (e === 'reset' || (e.kind === 'draftChanged' && (e.entityId === this.channelId || e.channelId === this.channelId))) {
        const pending = e === 'reset' ? this.pending : undefined;
        void this.run(async () => {
          // A reconnect can finish while the initial lookup is still in flight.
          if (pending && pending === this.pending && !this.sending) {
            this.sending = true;
            this.changed();
            if ((await this.lookup()).ok) this.recovered.forEach(fn => fn());
          } else await this.refresh();
        });
      }
    });
    void this.run(() => this.refresh());
  }

  dispose() {
    this.offEvents();
    if (this.timer) clearTimeout(this.timer);
  }

  /** Read the service draft and reconcile it with what is in the box. */
  private async refresh() {
    // A draftChanged event can arrive before the lost send response is reconciled.
    if (!this.bridge || this.pending) return;
    const r = await this.bridge.draft(this.channelId);
    if (!r.ok) return;
    const server = { revision: r.data.revision, text: r.data.text };
    if (server.revision === this.base.revision && !this.conflict) {
      if (this.dirty && !this.timer) this.scheduleSave(0); // e.g. unsaved text from before a reload
      return;
    }
    if (!this.dirty) {
      this.text = server.text;
      this.base = server;
      this.conflict = null;
    } else if (server.text === this.text) {
      this.base = server;
      this.dirty = false;
      this.conflict = null;
    } else if (!this.conflict && (this.base.revision === server.revision || (this.base.revision === -1 && server.text === ''))) {
      // Our edits sit on top of what the service has: just save them.
      this.base = server;
      this.scheduleSave(0);
    } else {
      this.conflict = server;
    }
    this.changed();
  }

  private async saveNow() {
    if (!this.bridge || !this.dirty || this.conflict || this.pending) return;
    if (this.base.revision < 0) {
      await this.refresh();
      if (!this.dirty || this.conflict || this.base.revision < 0) return;
    }
    const body = this.text;
    const gen = this.gen;
    const expected = this.base.revision;
    const req = this.saveReq && this.saveReq.body === body && this.saveReq.expected === expected ? this.saveReq : { id: crypto.randomUUID(), body, expected };
    this.saveReq = req;
    const res = await withRetry(() => this.bridge!.saveDraft(this.channelId, req.id, body, expected));
    if (res.ok) {
      this.saveReq = null;
      this.base = { revision: res.data.version, text: body };
      if (this.gen === gen) this.dirty = false;
      this.changed();
    } else if (res.code === 'REVISION_CONFLICT') {
      this.saveReq = null;
      await this.refresh();
    }
    // Offline: stay dirty; the next edit, flush or reconnect tries again with the same request id.
  }

  private scheduleSave(delay = SAVE_DELAY) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run(() => this.saveNow());
    }, delay);
  }

  // ── actions ──

  edit(text: string) {
    if (this.sending || this.pending) return; // the box is read-only while a send is on its way
    this.text = text;
    this.dirty = true;
    this.gen++;
    this.sendIssue = null;
    this.changed();
    this.scheduleSave();
  }

  /**
   * S160a (#16): the run started by `messageId` was interrupted. If that message was sent out
   * of this box, hand its text back so the user can edit it and send again — only while the
   * box is still empty, so anything typed since is never overwritten.
   */
  restoreSent(messageId: string): boolean {
    const sent = this.sent.get(messageId);
    if (sent === undefined) return false;
    this.sent.delete(messageId);
    if (this.sending || this.conflict || this.text.trim() !== '') return false;
    this.edit(sent);
    return true;
  }

  /**
   * S182 (#27): after the app is reopened the box no longer remembers what it sent. Put the
   * text of an interrupted send back — only while the box is still empty, never auto-sends.
   */
  restoreInterrupted(text: string): boolean {
    if (text.trim() === '') return false;
    if (this.sending || this.conflict || this.text.trim() !== '') return false;
    this.edit(text);
    return true;
  }

  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return this.run(() => this.saveNow());
  }

  /** Keep my text (save it over theirs) or take the other device's text. */
  resolve(choice: 'mine' | 'theirs'): Promise<void> {
    return this.run(async () => {
      const c = this.conflict;
      if (!c) return;
      this.conflict = null;
      if (choice === 'theirs') {
        this.text = c.text;
        this.base = c;
        this.dirty = false;
        this.gen++;
        this.changed();
      } else {
        this.base = c;
        this.changed();
        await this.saveNow();
      }
    });
  }

  /**
   * Send `composed` (the box text, maybe with @names in front). Saves pending edits first so the
   * service can clear the draft in the same write; empties the box only if nothing was typed meanwhile.
   */
  send(composed: string, deliver: Deliver, target?: SendTarget): Promise<Result<Event>> {
    if (this.sending) return Promise.resolve({ ok: false, code: 'BUSY' });
    if (this.pending) return this.checkSend();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.sending = true;
    this.sendIssue = null;
    this.changed();
    return this.run(async () => {
      try {
        await this.saveNow();
      } catch {
        // The IPC call failed before a message could be submitted.
        return this.finish({ ok: false, code: 'OFFLINE' }, composed, null);
      }
      const revision = !this.dirty && !this.conflict && this.base.revision >= 0 && composed === this.base.text ? this.base.revision : null;
      const signature = JSON.stringify([composed, revision, target?.channelId, target?.recipients, target?.tokens, target?.quote?.id, target?.quote?.excerpt]);
      const req = this.sendReq?.signature === signature ? this.sendReq : { id: crypto.randomUUID(), signature };
      this.sendReq = req;
      if (target) {
        // Remember only the routing needed to check, never attachment tokens or a second draft.
        this.pending = { id: req.id, channelId: target.channelId, revision };
        this.changed();
      }
      const res = await deliver(req.id, composed, revision).catch(() => ({ ok: false as const, code: 'NETWORK' }));
      if (!res.ok && this.pending && uncertain(res)) return this.lookup();
      this.pending = undefined;
      return this.finish(res, composed, revision);
    });
  }

  /** A click while a receipt is outstanding can only read, never repeat a send. */
  checkSend(): Promise<Result<Event>> {
    if (!this.pending || this.sending) return Promise.resolve({ ok: false, code: 'BUSY' });
    this.sending = true;
    this.changed();
    return this.run(() => this.lookup());
  }

  private async lookup(): Promise<Result<Event>> {
    const { id, channelId, revision } = this.pending!;
    const result = await this.bridge?.sentMessage?.(channelId, id).catch(() => null);
    // The original channel is gone: no later check can answer, so unlock the box instead of asking forever.
    if (result && !result.ok && result.code === 'NOT_FOUND') {
      this.pending = undefined;
      return this.finish(result, this.text, revision);
    }
    if (!result?.ok || (result.data !== null &&
        (result.data?.requestId !== id || result.data.message?.requestId !== id || result.data.message.channelId !== channelId))) {
      return this.finish({ ok: false, code: 'SEND_UNKNOWN' }, this.text, revision);
    }
    this.pending = undefined;
    return result.data
      ? this.finish({ ok: true, data: result.data }, result.data.message!.text, revision)
      : this.finish({ ok: false, code: 'NOT_SENT' }, this.text, revision);
  }

  private async finish(res: Result<Event>, composed: string, draftRevision: number | null): Promise<Result<Event>> {
    this.sendIssue = null;
    if (!res.ok) {
      this.sending = false;
      this.sendIssue = sendFailure(res.code);
      this.changed();
      return res;
    }
    this.sendReq = null;
    // S160a (#16): remember what this message carried, so an interrupted run can hand the text
    // back to the box (restoreSent) when the box is still empty.
    const sentId = res.data.message?.id;
    if (sentId && composed.trim() !== '') {
      this.sent.set(sentId, composed);
      if (this.sent.size > 20) this.sent.delete(this.sent.keys().next().value as string);
    }
    this.gen++;
    // A parallel column owns a direct draft but posts ordinary replies in the room.
    // Clear that draft using its own revision, never the room composer's revision.
    if (draftRevision !== null && this.bridge && (!res.data.message || res.data.message.channelId === this.channelId)) {
      // The service cleared it in the same write (unless another device changed it first).
      const d = await this.bridge.draft(this.channelId).catch(() => null);
      if (d?.ok) {
        this.base = { revision: d.data.revision, text: d.data.text };
        this.text = d.data.text;
        this.dirty = false;
      } else {
        this.text = '';
        this.dirty = true;
      }
    } else {
      this.text = '';
      this.dirty = this.base.text !== '';
    }
    this.sending = false;
    this.changed();
    if (this.dirty) await this.saveNow();
    return res;
  }
}

function uncertain(error: { code: string; status?: number }) {
  return ['SEND_UNKNOWN', 'NETWORK', 'TIMEOUT', 'ERROR', 'TimeoutError', 'fetch failed'].includes(error.code)
    || (error.status ?? 0) >= 500 || /^HTTP_5/.test(error.code);
}

function sendFailure(code: string): SendIssue {
  switch (code) {
    case 'OFFLINE': return 'team.sendOffline';
    case 'SEND_UNKNOWN': return 'team.sendUnknown';
    case 'NOT_SENT': return 'team.notSent';
    case 'NOT_FOUND':
    case 'TARGET_PARTNER_NOT_FOUND':
    case 'TEAM_DELETED': return 'partnerAccess.changed';
    default: return 'team.sendFailed';
  }
}

const controllers = new Map<string, ChannelDraft>();

function controllerFor(channelId: string): ChannelDraft {
  const bridge = serviceBridge();
  let c = controllers.get(channelId);
  if (!c || c.bridge !== bridge) {
    c?.dispose();
    c = new ChannelDraft(bridge, channelId);
    controllers.set(channelId, c);
  }
  return c;
}

/** Tests: forget every controller (a new fake service starts clean). */
export function resetDrafts() {
  controllers.forEach((c) => c.dispose());
  controllers.clear();
}

export interface ServerDraft extends DraftView {
  setText(text: string): void;
  /** Save now (switching channel does this automatically). */
  flush(): Promise<void>;
  resolveConflict(choice: 'mine' | 'theirs'): Promise<void>;
  send(composed: string, deliver: Deliver, target?: SendTarget): Promise<Result<Event>>;
  checkSend(): Promise<Result<Event>>;
  /** S160a (#16): put back what a now-interrupted message carried, only if the box is empty. */
  restoreSent(messageId: string): boolean;
  /** S182 (#27): put back the text of an interrupted send after a reopen, only if the box is empty. */
  restoreInterrupted(text: string): boolean;
}

export function useServerDraft(channelId: string, onRecovered?: () => void): ServerDraft {
  const c = controllerFor(channelId);
  const view = useSyncExternalStore(c.subscribe, c.getView);
  useEffect(() => {
    if (!onRecovered) return;
    c.recovered.add(onRecovered);
    return () => { c.recovered.delete(onRecovered); };
  }, [c, onRecovered]);
  // Leaving the channel (or unmounting) saves what is pending; the controller outlives us.
  useEffect(() => () => void c.flush(), [c]);
  const setText = useCallback((t: string) => c.edit(t), [c]);
  const flush = useCallback(() => c.flush(), [c]);
  const resolveConflict = useCallback((choice: 'mine' | 'theirs') => c.resolve(choice), [c]);
  const send = useCallback((composed: string, deliver: Deliver, target?: SendTarget) => c.send(composed, deliver, target), [c]);
  const checkSend = useCallback(() => c.checkSend(), [c]);
  const restoreSent = useCallback((messageId: string) => c.restoreSent(messageId), [c]);
  const restoreInterrupted = useCallback((text: string) => c.restoreInterrupted(text), [c]);
  return { ...view, setText, flush, resolveConflict, send, checkSend, restoreSent, restoreInterrupted };
}
