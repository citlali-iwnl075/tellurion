import type { Partner, QuotaRow } from '../../../../protocol/index';
import type { PartnerHealthEvent as Evidence } from '../../../../protocol/local.mjs';
import type { PartnerHealthRow as Row, PartnerHealthState as State, PartnerReportItem as Item } from '../../shared/notify/partnerHealth';
import { QUOTA_STALE_AFTER_MS } from '../../shared/quotaAge';
import { MIN_NOTIFY_RUN_MS } from './runNotifier';

type Fact = Pick<Row, 'state' | 'evidence'>;
export interface Checkpoint {
  seq: number;
  states: [string, State][];
  latest: Evidence[];
  waiting: Evidence[];
  seen: string[];
  /** First sight of each unfinished run, so a quick reply can finish without a report. */
  started?: [string, number][];
}
export interface Sample {
  partners: Partner[];
  missing: Set<string>;
  running: Set<string>;
  quota: QuotaRow[];
  holds: { partnerId: string; until: number }[];
  events: Evidence[];
  now: number;
}
const bad = (s: State) => s !== 'unknown' && s !== 'ok';
const fresh = (at: number, now: number) => at > 0 && at <= now && now - at < QUOTA_STALE_AFTER_MS;

function diagnose(p: string, event: Evidence | undefined, sample: Sample): Fact {
  const { missing, quota, holds, now } = sample;
  if (missing.has(p)) return { state: 'missing', evidence: 'program' };
  if (holds.some(h => h.partnerId === p && h.until > now) ||
    quota.some(q => q.partnerId === p && q.limitId === p && q.usedPercent === 100 && fresh(q.observedAt, now)
      && (q.resetsAt === null || q.resetsAt > now) && (!event || event.at <= q.observedAt)))
    return { state: 'exhausted', evidence: 'quota' };
  if (event && event.at > 0 && event.at <= now) {
    if (event.phase === 'completed' && event.evidence === 'reply' && now - event.at < 86_400_000) return { state: 'ok', evidence: 'reply' };
    if (event.phase === 'failed' && event.evidence === 'login') return { state: 'signedOut', evidence: 'login' };
    if (event.phase === 'failed') return { state: 'failed', evidence: 'run' };
  }
  return { state: 'unknown', evidence: 'none' };
}

// Persist only the service's bounded, redacted projection. Never persist names,
// assistant wording, diagnostics, user messages or any account material.
export function evaluate(prev: Checkpoint | null, sample: Sample) {
  const { partners, events, now } = sample;
  const ids = new Set(partners.map(p => p.id));
  const states = new Map(prev?.states);
  const latest = new Map(prev?.latest.filter(e => ids.has(e.partnerId)).map(e => [e.partnerId, e]));
  const lane = (e: Evidence) => e.channelId + '\0' + e.partnerId;
  const waiting = new Map(prev?.waiting.filter(e => ids.has(e.partnerId)).map(e => [lane(e), e]));
  const seen = new Set(prev?.seen);
  const started = new Map(Array.isArray(prev?.started) ? prev.started : []);
  let seq = prev?.seq ?? 0;
  const updates = new Map<string, { event: Evidence; kind: Item['kind'] }>();
  function note(e: Evidence, kind: Item['kind']) {
    const key = e.runId + ':' + e.phase;
    if (seen.has(key)) return;
    seen.add(key);
    if (prev && e.at <= now && (now - e.at < 60000 || e.phase === 'queued')) updates.set(key, { event: e, kind });
  }
  for (const e of events) {
    if (e.seq <= seq) continue;
    seq = e.seq;
    if (!ids.has(e.partnerId)) continue;
    const key = lane(e);
    if (e.phase === 'queued') {
      if (waiting.get(key)?.runId !== e.runId) waiting.set(key, e);
      continue;
    }
    waiting.delete(key);
    if (e.phase === 'running') {
      if (!started.has(e.runId)) started.set(e.runId, e.at);
      continue;
    }
    const began = started.get(e.runId);
    started.delete(e.runId);
    if (e.phase === 'interrupted') {
      if (e.evidence === 'disconnected' && !seen.has(e.runId + ':' + e.phase)) {
        if (latest.get(e.partnerId)?.phase !== 'failed') latest.set(e.partnerId, e);
        note(e, 'stuck');
      }
      continue;
    }
    if (e.phase !== 'completed' && e.phase !== 'failed') continue;
    const kind = e.phase === 'completed' ? 'finished' : 'stuck';
    if (seen.has(e.runId + ':' + e.phase)) continue;
    latest.set(e.partnerId, e);
    // A quick reply is ordinary conversation. It still counts as evidence and can report a recovery.
    if (kind === 'finished' && (began === undefined || e.at - began < MIN_NOTIFY_RUN_MS)) {
      seen.add(e.runId + ':' + e.phase);
      continue;
    }
    note(e, kind);
  }
  for (const e of waiting.values()) if (events.length < 256 && !sample.running.has(e.partnerId) && now - e.at >= 300000) note(e, 'stuck');
  const items: Item[] = [];
  const next: Checkpoint = { seq, states: [], latest: [], waiting: [...waiting.values()], seen: [...seen].slice(-1024),
    started: [...started].slice(-256) };
  const rows = partners.map(p => {
    const last = latest.get(p.id);
    const fact = diagnose(p.id, last, sample);
    const row: Row = { partnerId: p.id, name: p.name, ...fact };
    const prior = states.get(p.id);
    const base = { partnerId: p.id, name: p.name, state: row.state };
    // Loss of evidence is not recovery. Never resurrect a previous success
    // after a missing binary or quota hold disappears.
    if (prior && bad(prior) && row.state === 'ok' && (last?.seq ?? 0) <= (prev?.seq ?? 0)) {
      row.state = base.state = 'unknown';
      row.evidence = 'none';
    }
    if (last && !(bad(row.state) && last.phase === 'completed')) next.latest.push(last);
    next.states.push([p.id, row.state === 'unknown' && prior && bad(prior) ? prior : row.state]);
    let change: Item['kind'] | undefined;
    if (prior && prior !== row.state && bad(row.state)) change = 'worse';
    if (prior && bad(prior) && row.state === 'ok') change = 'recovered';
    for (const { event, kind } of updates.values()) {
      if (event.partnerId !== p.id) continue;
      const state = event.phase === 'failed' ? (event.evidence === 'login' ? 'signedOut' : 'failed') :
        kind === 'stuck' ? 'unknown' : row.state;
      items.push({ ...base, state, channelId: event.channelId, kind: change === 'worse' && kind === 'stuck' && state === row.state ? 'worse' :
        change === 'recovered' && kind === 'finished' ? 'recovered' : kind });
      if ((change === 'worse' && kind === 'stuck' && state === row.state) || (change === 'recovered' && kind === 'finished')) change = undefined;
    }
    if (change) items.push({ ...base, kind: change });
    return row;
  });
  return { next, rows, items };
}
