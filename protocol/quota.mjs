// Main process only. Read the configured CLI's account counters without starting
// a thread or turn. Never persist raw RPC messages, credits or account metadata.
import { sanitizeAccountEnv, spawnProvider } from './providers.mjs';
import { createInterface } from 'node:readline';
import { partnerPoll, readClaudeQuota, readGeminiQuota, readGeminiSnapshot } from './partnerQuota.mjs';

const bucketId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,96}$/.test(id);
export function windowsFrom(result, now = Date.now()) {
  if (!result || typeof result !== 'object') throw Error('INVALID_RESULT');
  const multi = result.rateLimitsByLimitId;
  const entries = multi && typeof multi === 'object' && !Array.isArray(multi) ? Object.entries(multi) : [];
  if (!entries.length) {
    const single = result.rateLimits;
    if (!single || typeof single !== 'object') throw Error('MISSING_LIMITS');
    entries.push([single.limitId ?? 'codex', single]);
  }
  const rows = new Map();
  for (const [limitId, bucket] of entries) {
    if (!bucketId(limitId) || !bucket || (bucket.limitId != null && bucket.limitId !== limitId)) continue;
    for (const w of [bucket.primary, bucket.secondary]) {
      if (!w) continue;
      const { windowDurationMins: windowMinutes, usedPercent } = w;
      if (!Number.isSafeInteger(windowMinutes) || windowMinutes <= 0 || windowMinutes > 0xffffffff ||
          !Number.isInteger(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
      const resetsAt = w.resetsAt == null ? null : w.resetsAt * 1000;
      if (resetsAt !== null && (!Number.isSafeInteger(w.resetsAt) || !Number.isSafeInteger(resetsAt) || resetsAt <= now)) continue;
      const key = limitId + '/' + windowMinutes;
      // Don't guess which counter is authoritative for an ambiguous window.
      rows.set(key, rows.has(key) ? null : { limitId, windowMinutes, usedPercent, resetsAt });
    }
  }
  return [...rows.values()].filter(Boolean).slice(0,64);
}

export function readCodexQuota(path, profile, signal, accountEnv) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawnProvider(path, ['app-server','--listen','stdio://'], profile, signal, 'codex', undefined, accountEnv);
    const lines = createInterface({ input: child.stdout });
    const send = data => child.stdin.write(JSON.stringify(data) + '\n');
    let ready = false, finished = false, size = 0;
    function finish(rows) {
      if (finished) return;
      finished = true;
      lines.close();
      child.stdin.end();
      if (rows) resolve(rows);
      else reject(Error('QUOTA_UNAVAILABLE'));
    }
    lines.on('error', () => finish());
    child.on('error', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('error', () => finish());
    child.stderr.on('error', () => finish());
    child.stderr.resume();
    child.stdout.on('data', data => {
      if ((size += data.length) > 1024 * 1024) { finish(); child.kill('SIGKILL'); }
    });
    child.once('close', () => finish());
    lines.on('line', line => {
      if (finished) return;
      try {
        const msg = JSON.parse(line);
        if (msg.method || msg.id !== (ready ? 2 : 1)) return;
        if (msg.error || !msg.result) return finish();
        if (ready) return finish(windowsFrom(msg.result));
        ready = true;
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
      } catch { finish(); }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tellurion', version: '0.1.0' } } });
  });
}

// Only one read at a time. Coalesce bursts of completions and discard replies
// from a provider path that was replaced while the request was pending.
export function watchQuota(request, profile, providers, read = readCodexQuota) {
  const controller = new AbortController();
  let path, busy = false, due = Infinity, last = 0;
  // S388: the counters belong to the account the next run will use, not to the CLI's default login.
  async function account(id) {
    try { return sanitizeAccountEnv(id, await providers.accountEnv?.(id)); }
    catch { return null; }
  }
  let codexAccount, claudeAccount;
  async function codexTick() {
    if (busy || controller.signal.aborted) return;
    busy = true;
    try {
      const env = await account('codex');
      const key = JSON.stringify(env);
      const changed = path !== providers.codex?.path || codexAccount !== key;
      if (!changed && Date.now() < due) return;
      if (changed) {
        if (path) await request('/v1/internal/quota','POST',[]);
        path = providers.codex?.path;
        codexAccount = key;
      }
      due = path ? Date.now() + 5 * 60_000 : Infinity;
      if (!path || controller.signal.aborted) return;
      last = Date.now();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
      const rows = await read(path, profile, signal, env);
      if (rows.length && !signal.aborted && providers.codex?.path === path
          && JSON.stringify(await account('codex')) === key) {
        await request('/v1/internal/quota','POST',rows);
      }
    } catch {
      // A transient RPC failure must not turn an old observation into a fresh 0%.
    } finally { busy = false; }
  }
  const claudeTick = partnerPoll('claude',request,profile,providers,controller.signal,async ()=>{
    // The configured snapshot is written by the default login; it says nothing about another account.
    if (await account('claude')) throw Error('OTHER_ACCOUNT');
    return readClaudeQuota(profile);
  });
  const geminiTick = partnerPoll('gemini',request,profile,providers,controller.signal,readGeminiQuota,readGeminiSnapshot);
  /** The account in use now. A switch counts only once the old numbers are gone; a failed clear is tried again. */
  async function claudeSwitched() {
    const key = JSON.stringify(await account('claude'));
    if (claudeAccount !== undefined && key !== claudeAccount) await claudeTick.reset();
    return claudeAccount = key;
  }
  async function claudeSource() {
    try { await claudeSwitched(); } catch { return; }
    return claudeTick();
  }
  const tick = () => Promise.all([codexTick(),claudeSource(),geminiTick()]);
  const timer = setInterval(tick, 2500);
  void tick();
  function cliItemValid(item) {
    return item && typeof item === 'object' && item.limitId === 'claude'
      && (item.windowMinutes === 300 || item.windowMinutes === 10080)
      && Number.isInteger(item.usedPercent) && item.usedPercent >= 0 && item.usedPercent <= 100
      && (item.resetsAt === null || (Number.isSafeInteger(item.resetsAt) && item.resetsAt > 0));
  }
  /** `accountEnv` is what the run was started with: a run that outlives a switch reports on the old account. */
  async function reportCliQuota(report, sourcePath, accountEnv = null) {
    if (!report || typeof report !== 'object' || report.partnerId !== 'claude') return false;
    if (!Number.isSafeInteger(report.observedAt) || report.observedAt <= 0) return false;
    const items = report.items;
    if (!Array.isArray(items) || !items.length || !items.every(cliItemValid)) return false;
    if (new Set(items.map(item => item.windowMinutes)).size !== items.length) return false;
    if (await claudeSwitched() !== JSON.stringify(accountEnv)) return false;
    return claudeTick.report({observedAt: report.observedAt, items}, sourcePath);
  }
  return {
    refresh() { if (path) due = Math.min(due, last + 60_000); },
    stop() { clearInterval(timer); controller.abort(); },
    reportCliQuota,
  };
}
