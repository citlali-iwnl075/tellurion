// Main process only. Keep the CLI response and the local snapshot out of the wire format.
import { basename, isAbsolute, join } from 'node:path';
import { lstat, open } from 'node:fs/promises';
import { spawnProvider } from './providers.mjs';

function counter(limitId, windowMinutes, percent, reset, now) {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const resetsAt = reset == null ? null : Date.parse(reset);
  if (reset != null && (typeof reset !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(reset)
      || !Number.isFinite(resetsAt) || resetsAt <= now)) return null;
  return { limitId, windowMinutes, usedPercent: Math.round(percent), resetsAt };
}

export function claudeWindows(raw, now = Date.now()) {
  return [['five_hour',300],['seven_day',10080]].map(([name, minutes]) => {
    const w = raw?.[name];
    return counter('claude', minutes, w?.utilization, w?.resets_at, now);
  }).filter(Boolean);
}

// S226: Claude CLI stream-json "rate_limit_event" carries the same two windows as the
// pet snapshot, but under unifiedWindows with camelCase fields, utilization 0..1 and
// resetsAt in Unix seconds (confirmed against a real CLI log).
export function claudeCliWindows(info, now = Date.now()) {
  const raw = info && typeof info === 'object' && info.unifiedWindows && typeof info.unifiedWindows === 'object'
    && !Array.isArray(info.unifiedWindows) ? info.unifiedWindows : null;
  if (!raw) return [];
  return [['five_hour', 300], ['seven_day', 10080]].map(([name, minutes]) => {
    const w = raw[name];
    if (!w || typeof w !== 'object') return null;
    const utilization = w.utilization;
    if (!Number.isFinite(utilization) || utilization < 0 || utilization > 1) return null;
    const resetsAt = w.resetsAt;
    // Seconds, not milliseconds: a millisecond value is far beyond year 2100 and is rejected.
    if (!Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > 4102444800) return null;
    const resetsAtMs = resetsAt * 1000;
    if (!Number.isSafeInteger(resetsAtMs) || resetsAtMs <= now) return null;
    return { limitId: 'claude', windowMinutes: minutes, usedPercent: Math.round(utilization * 100), resetsAt: resetsAtMs };
  }).filter(Boolean);
}

export function claudeCliReport(info, now = Date.now()) {
  const items = claudeCliWindows(info, now);
  return items.length ? { partnerId: 'claude', observedAt: now, items } : null;
}

function claudeResetMs(seconds) {
  if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 4102444800) return null;
  const ms = seconds * 1000;
  return Number.isSafeInteger(ms) ? ms : null;
}

// S226b: a blocked rate_limit_event -> {resetsAt: ms|null}; null when the event is not blocked.
// A per-window `status` other than "allowed" (or a top-level status / rejected:true) means blocked.
// `overageStatus` is deliberately ignored: real logs show overageStatus:"rejected" while all windows
// are still "allowed".
export function claudeBlockedLimit(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
  const windows = info.unifiedWindows && typeof info.unifiedWindows === 'object' && !Array.isArray(info.unifiedWindows)
    ? info.unifiedWindows : {};
  const blocked = ['five_hour', 'seven_day'].filter(name => {
    const w = windows[name];
    return w && typeof w === 'object' && typeof w.status === 'string' && w.status && w.status.toLowerCase() !== 'allowed';
  });
  const status = typeof info.status === 'string' && info.status ? info.status.toLowerCase() : '';
  const topBlocked = (status && status !== 'allowed') || info.rejected === true;
  if (!blocked.length && !topBlocked) return null;
  const candidates = [];
  for (const name of blocked) candidates.push(windows[name].resetsAt);
  if (topBlocked) candidates.push(info.resetsAt, windows.five_hour?.resetsAt, windows.seven_day?.resetsAt);
  for (const c of candidates) {
    const ms = claudeResetMs(c);
    if (ms !== null) return { resetsAt: ms };
  }
  return { resetsAt: null };
}

function zoneParts(tz, ms) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const out = {};
  for (const part of fmt.formatToParts(new Date(ms))) out[part.type] = part.value;
  return { y: +out.year, mo: +out.month, d: +out.day, h: +out.hour % 24, mi: +out.minute, s: +out.second };
}

function zonedWallToMs(tz, y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = (ms) => {
    const p = zoneParts(tz, ms);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
  };
  let ms = guess - off(guess);
  const again = guess - off(ms);
  if (again !== ms) ms = again;
  return ms;
}

function parseResetAt(text, now) {
  // 1) ISO-ish date time: "resets at 2026-12-19T14:30:00Z" / "resets at 2026-12-19 14:30"
  const iso = /resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?/i.exec(text);
  if (iso) {
    const zone = iso[5] ? iso[5].toUpperCase() : '';
    const ms = Date.parse(`${iso[1]}T${iso[2]}:${iso[3]}:${iso[4] ?? '00'}${zone}`);
    if (Number.isFinite(ms)) return ms;
  }
  // 2) time of day: "resets 12:50pm (Asia/Taipei)" / "resets at 5pm" / "resets at 12:50 (Asia/Taipei)"
  const clock = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i.exec(text);
  if (!clock) return null;
  const rawHour = +clock[1];
  const minute = clock[2] === undefined ? 0 : +clock[2];
  const meridiem = clock[3] ? clock[3].toLowerCase() : '';
  if (!meridiem && clock[2] === undefined) return null; // a bare number is not a clock time
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  let hour;
  if (meridiem) {
    if (rawHour < 1 || rawHour > 12) return null;
    hour = rawHour % 12 + (meridiem === 'pm' ? 12 : 0);
  } else {
    if (rawHour > 23) return null;
    hour = rawHour;
  }
  const tz = clock[4] ? clock[4].trim() : '';
  try {
    if (tz) {
      const today = zoneParts(tz, now);
      let ms = zonedWallToMs(tz, today.y, today.mo, today.d, hour, minute);
      if (ms <= now) {
        const tomorrow = zoneParts(tz, now + 86400_000);
        ms = zonedWallToMs(tz, tomorrow.y, tomorrow.mo, tomorrow.d, hour, minute);
      }
      return ms;
    }
    const base = new Date(now);
    let ms = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute).getTime();
    if (ms <= now) ms = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, hour, minute).getTime();
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null; // unknown time zone
  }
}

// S226b: error-text fallback when no blocked rate_limit_event was seen.
// Returns null when the text is not a quota error, otherwise {resetsAt: ms|null}.
export function quotaLimitFromText(text, now = Date.now()) {
  if (typeof text !== 'string' || !text) return null;
  const quota = /usage[\s_-]*limit|rate[\s_-]*limit|limit\s+(?:reached|exceeded)|out\s+of\s+extra\s+usage|resets?\s+at\b|resets?\s+\d/i;
  if (!quota.test(text)) return null;
  const direct = parseResetAt(text, now);
  if (direct !== null) return { resetsAt: direct };
  const epoch = /\|(\d{10,13})\b/.exec(text);
  if (epoch) {
    const n = +epoch[1];
    const ms = epoch[1].length === 10 ? n * 1000 : n;
    if (Number.isSafeInteger(ms) && ms > 0) return { resetsAt: ms };
  }
  return { resetsAt: null };
}

export function geminiWindows(raw, now = Date.now()) {
  const groups = raw?.command?.data?.groups;
  if (raw?.status !== 'SUCCESS' || raw.command?.name !== 'usage' || !Array.isArray(groups)) return [];
  const buckets = groups.flatMap(group => Array.isArray(group?.buckets) ? group.buckets : []);
  return [['5h',300],['weekly',10080]].map(([window, minutes]) => {
    // The same account may also have Claude/GPT limits. Do not combine groups.
    const matches = buckets.filter(b => b?.id === 'gemini-' + window && b.window === window);
    if (matches.length !== 1 || !Number.isFinite(matches[0].remaining_fraction)) return null;
    const b = matches[0];
    return counter('gemini', minutes, 100 - b.remaining_fraction * 100, b.reset_time, now);
  }).filter(Boolean);
}

async function localJson(path, max) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[\\/]{2}/.test(path)
      || !path.endsWith('.json') || !(await lstat(path)).isFile()) throw Error('INVALID_SNAPSHOT');
  const file = await open(path,'r');
  try {
    const before = await file.stat();
    if (!before.isFile() || !before.size || before.size > max) throw Error('INVALID_SNAPSHOT');
    const buffer = Buffer.alloc(before.size);
    const {bytesRead} = await file.read(buffer,0,buffer.length,0);
    const after = await file.stat();
    if (bytesRead !== before.size || after.size !== before.size || before.mtimeMs !== after.mtimeMs)
      throw Error('SNAPSHOT_CHANGED');
    return { data: JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/,'')), time: Math.floor(after.mtimeMs) };
  } catch {
    throw Error('INVALID_SNAPSHOT');
  } finally { await file.close(); }
}

export async function readClaudeQuota(profile) {
  const settings = await localJson(join(profile,'quota-sources.json'), 16 * 1024);
  const {data, time} = await localJson(settings.data?.claude, 256 * 1024);
  const now = Date.now();
  if (!Number.isSafeInteger(time) || time <= 0 || time > now + 60_000) throw Error('INVALID_TIME');
  return {partnerId:'claude', observedAt:time, items:claudeWindows(data, now)};
}

export function readGeminiQuota(path, profile, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (!/^agy(?:\.exe)?$/i.test(basename(path))) return reject(Error('NOT_CONFIGURED'));
    const child = spawnProvider(path, ['usage','--json'], profile, signal, 'gemini');
    const chunks = [];
    let size = 0;
    const fail = () => reject(Error('QUOTA_UNAVAILABLE'));
    child.once('error',fail);
    child.stdin.on('error',()=>{});
    child.stdin.end();
    child.stderr.on('error',fail);
    child.stderr.resume();
    child.stdout.on('error',fail);
    child.stdout.on('data',chunk=>{
      if ((size+=chunk.length)>1024*1024) { child.kill('SIGKILL'); fail(); }
      else chunks.push(chunk);
    });
    child.once('close',code=>{
      if (code !== 0 || signal.aborted) return fail();
      try {
        const items=geminiWindows(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        if (!items.length) return fail();
        resolve({partnerId:'gemini',observedAt:Date.now(),items});
      } catch { fail(); }
    });
  });
}

// Accept local wall time from usage_state as well as ISO timestamps with a zone.
function snapshotTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(value)) return NaN;
  const day = value.slice(0, 10);
  const date = Date.parse(day);
  return Number.isFinite(date) && new Date(date).toISOString().startsWith(day) ? Date.parse(value) : NaN;
}

export async function readGeminiSnapshot(profile, now = Date.now()) {
  const settings = await localJson(join(profile,'quota-sources.json'), 16 * 1024);
  const {data, time} = await localJson(settings.data?.gemini, 256 * 1024);
  const observedAt = data?.last_synced_iso === undefined ? time : snapshotTime(data.last_synced_iso);
  if (!validTime(observedAt, now)) throw Error('INVALID_TIME');
  const items = [['five_hour',300],['weekly',10080]].map(([name, minutes]) => {
    const reset = data?.[name + '_reset_iso'];
    const ms = reset == null ? null : snapshotTime(reset);
    if (ms !== null && !Number.isFinite(ms)) return null;
    return counter('gemini', minutes, data?.[name + '_pct'], ms === null ? null : new Date(ms).toISOString(), now);
  }).filter(Boolean);
  return {partnerId:'gemini', observedAt, items};
}

function validTime(time, now) {
  return Number.isSafeInteger(time) && time > 0 && time <= now + 60_000 && now - time < 3600_000;
}

// One serialized writer per partner, including events received during a snapshot read.
// Reset and publication must be ordered even when a provider is replaced mid-request.
export function partnerPoll(partnerId, request, profile, providers, stop, read, fallback) {
  const current = () => providers[partnerId]?.path;
  let busy = false, due = 0, path = current(), changedAt = 0, newest = 0, posted = 0, fingerprint;
  let tail = Promise.resolve();
  function serialize(fn) {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  }
  const post = (observedAt, items) => request('/v1/internal/quota','POST',{partnerId,observedAt,items});
  async function switchSource(next) {
    if (path === next || stop.aborted || next !== current()) return;
    if (path) {
      const at = Date.now();
      await post(at, []);
      // A file left by the old provider must not immediately repopulate the new one.
      changedAt = at;
    }
    path = next;
    newest = posted = due = 0;
    fingerprint = undefined;
  }
  function publish(report, source = current()) {
    return serialize(async () => {
      // A chat may complete before the next poll notices the provider change.
      if (source && source !== path) await switchSource(source);
      const {observedAt, items} = report;
      const now = Date.now();
      if (!source || stop.aborted || source !== current() || source !== path
          || !validTime(observedAt, now) || observedAt < newest || !items.length
          || items.some(w => w.resetsAt !== null && w.resetsAt <= now)) return false;
      const key = JSON.stringify(items);
      // An unchanged file cannot keep a reading alive. Repeated real observations can.
      if (observedAt === newest || (key === fingerprint && observedAt - posted < 60_000)) {
        newest = observedAt;
        return false;
      }
      await post(observedAt, items);
      newest = posted = observedAt;
      fingerprint = key;
      return true;
    });
  }
  async function tick() {
    if (busy || stop.aborted) return;
    const next = current();
    if (next === path && (!path || Date.now() < due)) return;
    busy = true;
    try {
      if (path !== next) await serialize(() => switchSource(next));
      if (!path || path !== next || path !== current() || stop.aborted) return;
      due = Date.now() + 60_000;
      const signal = AbortSignal.any([stop,AbortSignal.timeout(15_000)]);
      let report;
      try { report = await read(path,profile,signal); }
      catch { /* try an explicitly configured local snapshot below */ }
      if (stop.aborted || current() !== next || next !== path) return;
      if (signal.aborted || !report?.items?.length) {
        if (!fallback) return;
        report = await fallback(profile);
      }
      if (report.observedAt >= changedAt) await publish(report, next);
    } catch {
      // Never refresh observedAt after a transient failure.
    } finally { busy = false; }
  }
  tick.report = publish;
  // Same program, another account: drop the old numbers and read again on the next tick.
  tick.reset = () => serialize(async () => {
    if (!path || stop.aborted) return;
    changedAt = Date.now();
    newest = posted = due = 0;
    fingerprint = undefined;
    await post(changedAt, []);
  });
  return tick;
}
