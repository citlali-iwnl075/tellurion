/**
 * S147: main-process waiting table for generic CLI approval cards.
 *
 * A workspace CLI run (batch b) asks the user through `ask()`: this creates a
 * generic approval card in the service (POST /v1/internal/approvals/propose),
 * then waits until one of these happens:
 *  - the renderer allows / denies the card -> svc:decide succeeds -> service.ts
 *    calls `decided(approvalId, allowed)` for a desktop decision;
 *  - a signed phone decision commits for this exact pending request;
 *  - the card's 10-minute deadline passes -> 'timeout' (the service card is
 *    cancelled best-effort);
 *  - the run is cancelled / aborted -> 'cancelled' (card cancelled best-effort);
 *  - `dispose()` (service restart / app quit) -> 'cancelled'.
 *
 * The service validates every field again (UUIDs, 64-hex resourceVersion,
 * 4 KiB summary, expiresAt <= now + 10 min, run running).
 */
import { createHash, randomUUID } from 'node:crypto';
import { commandRisk } from './commandRisk';
import { grantableGit } from './teamTools/apiCommandPolicy';
import { isApiToolPartner } from '../shared/toolDelivery/types';
import { PROJECT_COMMAND } from '../shared/memberPermission';
import type { CommandState, CommandScope } from '../shared/commandAccess';
import type { RecordCommand } from '../../../protocol/index';
import type { PhoneApproval } from '../../../protocol/index';

export type ApprovalOutcome = 'allowed' | 'denied' | 'timeout' | 'cancelled';
// Windows SQLite's clock can trail Date.now() by a few milliseconds.
// Keep both the proposal and its timer just inside the service's hard cap.
export const APPROVAL_TTL_MS = 10 * 60 * 1000 - 100;
export const MAX_APPROVAL_SUMMARY_BYTES = 4096;
const APPROVAL_KINDS = new Set(['file_edit', 'command', 'other']);

export interface CliApprovalQuestion {
  runId: string;
  operation: string;
  desktopOnly?: boolean;
  command?: string;
  cwd?: string;
  scope?: Omit<CommandScope, 'runId'> & { root: string };
  summary: string;
  /** Optional deterministic callId (UUID); defaults to a random UUID. */
  callId?: string;
  /** Requested lifetime; clamped to [1000, 10 minutes]. */
  ttlMs?: number;
  signal?: AbortSignal;
}

/** POSTs a JSON body to the local service (wired to ServiceClient.request). */
export type CliApprovalSender = (path: string, method: 'POST', body: unknown) => Promise<unknown>;

export interface CliApprovalsOptions {
  send: CliApprovalSender;
  record?: (record: RecordCommand) => Promise<boolean>;
  pinned?: (root: string, path?: string) => boolean;
  changed?: () => void;
  now?: () => number;
  randomId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface CliApprovals {
  ask(question: CliApprovalQuestion, fullAutoUntil?: number): Promise<ApprovalOutcome>;
  permissionChanged(partnerId: string, channels: string[]): void;
  /** Call after svc:decide succeeded; returns true when the id belongs to this table. */
  decided(approvalId: string, allowed: boolean): boolean;
  /** Capture the live card before the desktop decision commits. */
  grantAfterDecision(id: string, version: string): (() => boolean) | undefined;
  commandState(): CommandState;
  revoke(runId?: string): void;
  /** Capture this exact waiter. A late receipt cannot resolve a replacement. */
  forPhone(runId: string, card: PhoneApproval): ((allowed: boolean | null) => boolean) | undefined;
  /** Stop waiting for a run (all pending cards, or one callId) and cancel them. */
  cancelRun(runId: string, callId?: string): void;
  /** Cancel everything (service stopping / app quitting). */
  dispose(): void;
  /** Number of pending questions (diagnostics / tests). */
  size(): number;
}

/** resourceVersion = sha256(`${runId}:${callId}`) as 64 lowercase hex chars. */
export function approvalResourceVersion(runId: string, callId: string): string {
  return createHash('sha256').update(`${runId}:${callId}`).digest('hex');
}

interface Entry {
  runId: string;
  callId: string;
  resourceVersion: string;
  operation: string;
  summaryHash: string;
  desktopOnly?: boolean;
  scope?: CommandScope;
  expiresAt: number;
  done: boolean;
  timer: unknown;
  signal?: AbortSignal;
  onAbort?: () => void;
  settle: (outcome: ApprovalOutcome) => void;
}

export function createCliApprovals(opts: CliApprovalsOptions): CliApprovals {
  const now = opts.now ?? (() => Date.now());
  const randomId = opts.randomId ?? (() => randomUUID());
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const pending = new Map<string, Entry>();
  const grants = new Map<string, CommandScope>();
  let generation = 0;
  function changed() {
    try { opts.changed?.(); } catch { /* a closing renderer cannot affect a decision */ }
  }
  function revoke(runId?: string) {
    if (runId === undefined) { generation++; grants.clear(); }
    else grants.delete(runId);
    changed();
  }
  function eligible(q: CliApprovalQuestion): CommandScope | undefined {
    const { scope, runId } = q;
    if (!scope || !scope.channelId || q.operation !== 'command' || !opts.record || !opts.pinned) return;
    if (isApiToolPartner(scope.partnerId)) {
      // API tests never inherit CLI's more permissive command grammar.
      if (!q.desktopOnly || !q.summary.startsWith(PROJECT_COMMAND) || q.cwd !== scope.root ||
          !grantableGit(q.command) || !opts.pinned(scope.root)) return;
    } else {
      if (!['claude','codex'].includes(scope.partnerId)) return;
      const risk = commandRisk(q.command, q.cwd, scope.root);
      if (risk.ask || !opts.pinned(scope.root, risk.path)) return;
    }
    return { runId, partnerId: scope.partnerId, channelId: scope.channelId };
  }
  function active(scope: CommandScope) {
    const grant = grants.get(scope.runId);
    return grant?.partnerId === scope.partnerId && grant.channelId === scope.channelId ? grant : undefined;
  }

  function sendCancel(entry: Entry): void {
    // Best effort: the card may already be expired or the service may be gone.
    Promise.resolve()
      .then(() =>
        opts.send(`/v1/internal/approvals/${entry.callId}/cancel`, 'POST', {
          runId: entry.runId,
          resourceVersion: entry.resourceVersion,
        })
      )
      .catch(() => {});
  }

  function cleanup(entry: Entry): boolean {
    if (entry.done) return false;
    entry.done = true;
    clearTimer(entry.timer);
    if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort);
    if (pending.get(entry.callId) === entry) pending.delete(entry.callId);
    if (entry.scope) changed();
    return true;
  }

  function settle(entry: Entry, outcome: ApprovalOutcome, notifyService: boolean): void {
    if (!cleanup(entry)) return;
    if (notifyService) sendCancel(entry);
    entry.settle(outcome);
  }

  function ask(question: CliApprovalQuestion, fullAutoUntil = 0): Promise<ApprovalOutcome> {
    const runId = question?.runId;
    const callId = question?.callId ?? randomId();
    const operation = question?.operation;
    const summary = question?.summary;
    if (
      typeof runId !== 'string' ||
      !runId ||
      typeof callId !== 'string' ||
      !callId ||
      typeof operation !== 'string' ||
      !APPROVAL_KINDS.has(operation) ||
      typeof summary !== 'string' ||
      !summary.trim() ||
      Buffer.byteLength(summary, 'utf8') > MAX_APPROVAL_SUMMARY_BYTES ||
      /[\u0000-\u0008\u000b-\u001f\u007f]/.test(summary)
    ) {
      return Promise.reject(new Error('INVALID_APPROVAL'));
    }
    if (pending.has(callId)) return Promise.reject(new Error('DUPLICATE_APPROVAL'));
    if (question.signal?.aborted) return Promise.resolve('cancelled');

    const scope = eligible(question);
    const grant = scope && active(scope);
    const epoch = generation;
    const automatic = () => Number.isSafeInteger(fullAutoUntil) && fullAutoUntil > now() && generation === epoch;
    if (scope && (grant || automatic())) {
      // Always record before releasing the wait. Recheck the lease after async I/O.
      // This returns exactly the same one-shot result as clicking; normal checkpoint,
      // binding, network and directory checks in the provider must still succeed.
      return opts.record!({ ...scope, command: question.command! }).then((saved) => {
        if (!saved || question.signal?.aborted || !eligible(question)) return 'denied';
        if (grant ? active(scope) !== grant : !automatic()) return 'denied';
        changed();
        return 'allowed';
      }, () => 'denied');
    }
    const ttl = Math.min(Math.max(1000, Math.floor(question.ttlMs ?? APPROVAL_TTL_MS)), APPROVAL_TTL_MS);
    const expiresAt = now() + ttl;
    const resourceVersion = approvalResourceVersion(runId, callId);
    let resolvePromise!: (outcome: ApprovalOutcome) => void;
    let rejectPromise!: (err: unknown) => void;
    const promise = new Promise<ApprovalOutcome>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const entry: Entry = {
      runId,
      callId,
      resourceVersion,
      operation,
      scope,
      desktopOnly: question.desktopOnly,
      summaryHash: createHash('sha256').update(JSON.stringify([operation, summary])).digest('hex'),
      expiresAt,
      done: false,
      timer: null,
      signal: question.signal,
      settle: resolvePromise,
    };
    entry.timer = setTimer(() => settle(entry, 'timeout', true), ttl);
    if (question.signal) {
      entry.onAbort = () => settle(entry, 'cancelled', true);
      question.signal.addEventListener('abort', entry.onAbort, { once: true });
    }
    pending.set(callId, entry);
    if (scope) changed();

    // Register the card in the service. A failure rejects ask() unless the entry was
    // already settled meanwhile (decision/timeout/abort wins over a late error).
    opts
      .send('/v1/internal/approvals/propose', 'POST', {
        runId,
        callId,
        operation,
        summary,
        resourceVersion,
        expiresAt,
      })
      .catch((err: unknown) => {
        if (cleanup(entry)) rejectPromise(err);
      });

    return promise;
  }

  return {
    ask,
    revoke,
    permissionChanged(partnerId, channels) {
      generation++;
      for (const g of grants.values()) {
        if (g.partnerId === partnerId && channels.includes(g.channelId)) grants.delete(g.runId);
      }
      changed();
    },
    commandState() {
      return { active: [...grants.values()], eligible: [...pending.values()]
        .filter(e => e.scope && !e.done && !e.signal?.aborted && now() < e.expiresAt)
        .map(e => ({ id: e.callId, resourceVersion: e.resourceVersion })) };
    },
    grantAfterDecision(id, version) {
      const e = pending.get(id);
      const epoch = generation;
      if (!e?.scope || e.resourceVersion !== version || e.signal?.aborted || e.expiresAt <= now()) return;
      return () => {
        if (e.done || pending.get(id) !== e || !e.scope || e.signal?.aborted || e.expiresAt <= now()) return false;
        if (epoch === generation) grants.set(e.runId, e.scope);
        settle(e, 'allowed', false);
        return true;
      };
    },
    forPhone(runId, card) {
      const entry = pending.get(card.id);
      if (!entry || entry.desktopOnly || entry.done || entry.runId !== runId || entry.operation !== card.operation ||
          entry.resourceVersion !== card.resourceVersion || entry.summaryHash !== card.summaryHash ||
          entry.expiresAt !== card.expiresAt || entry.expiresAt <= now() || entry.signal?.aborted) return;
      return (allowed) => {
        if (pending.get(entry.callId) !== entry || entry.done) return false;
        if (allowed === null || entry.signal?.aborted || now() >= entry.expiresAt) {
          settle(entry, 'cancelled', true);
          return false;
        }
        settle(entry, allowed ? 'allowed' : 'denied', false);
        return true;
      };
    },
    decided(approvalId: string, allowed: boolean): boolean {
      const entry = pending.get(approvalId);
      if (!entry) return false;
      settle(entry, allowed ? 'allowed' : 'denied', false);
      return true;
    },
    cancelRun(runId: string, callId?: string): void {
      if (!callId && grants.has(runId)) revoke(runId);
      for (const entry of [...pending.values()]) {
        if (entry.runId === runId && (callId === undefined || entry.callId === callId)) {
          settle(entry, 'cancelled', true);
        }
      }
    },
    dispose(): void {
      revoke();
      for (const entry of [...pending.values()]) settle(entry, 'cancelled', true);
    },
    size(): number {
      return pending.size;
    },
  };
}
