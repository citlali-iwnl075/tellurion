// Electron MAIN / Node only. Never expose this object to the renderer.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { startDispatch } from './dispatch.mjs';
import { watchQuota } from './quota.mjs';

const cleanupActions = ['cancelPendingRequest', 'clearInputQueue', 'releasePointer', 'stopView'];
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
// Raw attachment blob uploads: fixed timeout and fixed failure codes (never transport details).
const UPLOAD_TIMEOUT_MS = 60000;
const BLOB_PATH = /^\/v1\/attachments\/[A-Za-z0-9_-]{1,128}\/blob$/;
const UPLOAD_FAILED = 'UPLOAD_FAILED';
const UPLOAD_CODES = ['INVALID', 'NOT_FOUND', 'TOO_LARGE', 'STORAGE'];
// Raw attachment content reads (GET .../content): capped at the 20 MiB attachment limit with
// fixed codes NOT_FOUND / TOO_LARGE / UNAVAILABLE. Signatures are checked by the caller.
const CONTENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CONTENT_TIMEOUT_MS = 30000;
const CONTENT_MAX_BYTES = 20 * 1024 * 1024;
const CONTENT_UNAVAILABLE = 'UNAVAILABLE';

// Host actions must be idempotent and scoped to the supplied session. Each
// operation starts even if an earlier operation throws or has yet to settle.
export async function finishRemoteCleanup(request, host) {
  const path = '/v1/internal/remote/cleanup';
  const order = await request(path);
  if (order === null) return true;
  const { cleanupId, sessionId, actions } = order;
  if (!host || typeof cleanupId !== 'string' || !uuid.test(cleanupId) ||
      (sessionId !== null && (typeof sessionId !== 'string' || !uuid.test(sessionId))) ||
      !actions || Object.keys(actions).length !== cleanupActions.length ||
      !cleanupActions.every(k => typeof actions[k] === 'boolean')) return false;
  const required = cleanupActions.filter(k => actions[k]);
  if (!required.length || (sessionId === null && required.some(k => k !== 'cancelPendingRequest'))) return false;
  const results = await Promise.allSettled(required.map(async k => host[k](sessionId)));
  if (!results.every(r => r.status === 'fulfilled' && r.value === true)) return false;
  await request(`${path}/${cleanupId}/finish`, 'POST', {});
  return true;
}

export async function startLocal(executable, profile, { demo = false, providers, quotaOnly, control, remoteCleanup } = {}) {
  if (!isAbsolute(executable) || !isAbsolute(profile)) throw Error('Expected absolute paths');
  if (quotaOnly && (providers || demo || control)) throw Error('Incompatible quota-only options');
  let endDispatch;
  const child = spawn(executable, [profile, ...(demo ? ['--demo'] : []), ...(providers ? ['--dispatch'] : quotaOnly ? ['--catalog'] : [])], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  child.stdin.on('error', () => {}); // Child can reject the profile before launch.
  const exited = once(child, 'close').catch(() => []);
  async function stop() {
    endDispatch?.();
    endDispatch=undefined;
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    try { await exited; } finally { clearTimeout(timer); }
  }
  const lines = createInterface({ input: child.stdout });
  try {
    const secret = randomBytes(32).toString('hex');
    const signal = AbortSignal.timeout(15000);
    const ready = once(lines, 'line', { signal });
    child.stdin.write(secret + '\n');
    const first = await Promise.race([ready, exited.then(() => null)]);
    if (!first) throw Error((await exited)[0] === 78 ? 'Profile unavailable' : 'Service did not start');
    const { port, protocol } = JSON.parse(first[0]);
    if (protocol !== 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Incompatible service');
    const host = '127.0.0.1:' + port;
    const session = await fetch('http://' + host + '/v1/session', {
      method: 'POST', headers: { Authorization: 'Bearer ' + secret }, redirect: 'error', signal,
    });
    if (!session.ok) throw Error('Session refused');
    const { token } = await session.json();
    async function send(path, method = 'GET', body) {
      if (!path.startsWith('/v1/')) throw Error('Invalid local path');
      const res = await fetch('http://' + host + path, {
        method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        const error = await res.json().catch(() => ({}));
        throw Object.assign(Error(error.code || 'HTTP ' + res.status), { status: res.status });
      }
      return res.json();
    }
    async function request(path, method = 'GET', body) {
      try {
        return await send(path, method, body);
      } finally {
        // Also inspect the order on ambiguous writes. Superseding orders must
        // not wait for a slow earlier cleanup. Never fabricate an acknowledgement.
        if (remoteCleanup && method === 'POST' &&
            /^\/v1\/(remote\/|devices\/|pairings\/|internal\/remote\/(ai|connections)\/)/.test(path)) {
          void finishRemoteCleanup(send, remoteCleanup).catch(() => {});
        }
      }
    }
    // PUT /v1/attachments/{id}/blob: the body is the raw bytes as given (never JSON.stringify'd)
    // with Content-Type application/octet-stream. Timeout and error codes are fixed.
    async function uploadBlob(path, bytes) {
      if (typeof path !== 'string' || !BLOB_PATH.test(path)) throw Error('Invalid local path');
      if (!(bytes instanceof Uint8Array)) throw Error('INVALID');
      let res;
      try {
        res = await fetch('http://' + host + path, {
          method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' },
          body: bytes, redirect: 'error', signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
      } catch {
        throw Object.assign(Error(UPLOAD_FAILED), { status: 0 });
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const code = data && typeof data.code === 'string' && UPLOAD_CODES.includes(data.code) ? data.code : UPLOAD_FAILED;
        throw Object.assign(Error(code), { status: res.status });
      }
      if (!data || typeof data.id !== 'string' || data.id.length === 0) throw Object.assign(Error(UPLOAD_FAILED), { status: res.status });
      return data;
    }
    // GET /v1/attachments/{id}/content: the attachment's raw bytes (never JSON), capped at 20 MiB.
    // The caller checks the file signature; this layer only reports fixed codes: NOT_FOUND (404),
    // TOO_LARGE (over the cap, Content-Length or streamed) or UNAVAILABLE (anything else).
    async function attachmentContent(id, partOffset) {
      if (partOffset !== undefined && (!Number.isSafeInteger(partOffset) || partOffset < 0 ||
          partOffset >= 200 * 1024 * 1024 || partOffset % (1024 * 1024))) throw Error('Invalid offset');
      const suffix = partOffset === undefined ? '' : '?offset=' + partOffset;
      const cap = partOffset === undefined ? CONTENT_MAX_BYTES : 1024 * 1024;
      if (typeof id !== 'string' || !CONTENT_ID.test(id)) throw Error('Invalid local path');
      let res;
      try {
        res = await fetch('http://' + host + '/v1/attachments/' + id + '/content' + suffix, {
          method: 'GET', headers: { Authorization: 'Bearer ' + token },
          redirect: 'error', signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
        });
      } catch {
        throw Object.assign(Error(CONTENT_UNAVAILABLE), { status: 0 });
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const code = res.status === 404 || (data && data.code === 'NOT_FOUND') ? 'NOT_FOUND' : CONTENT_UNAVAILABLE;
        throw Object.assign(Error(code), { status: res.status });
      }
      const tooLarge = () => Object.assign(Error('TOO_LARGE'), { status: res.status });
      const declared = res.headers.get('content-length');
      if (declared !== null && Number(declared) > cap) {
        try { await res.body?.cancel?.(); } catch { /* ignore */ }
        throw tooLarge();
      }
      try {
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks = [];
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > cap) {
              try { await reader.cancel(); } catch { /* ignore */ }
              throw tooLarge();
            }
            chunks.push(value);
          }
          const bytes = new Uint8Array(total);
          let offset = 0;
          for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return bytes;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > cap) throw tooLarge();
        return bytes;
      } catch (error) {
        if (error && error.message === 'TOO_LARGE') throw error;
        throw Object.assign(Error(CONTENT_UNAVAILABLE), { status: res.status });
      }
    }
    // GET /v1/attachments/{id}: metadata only (id, name, mime, bytes), never the storage
    // path. Fixed codes: NOT_FOUND (404) or UNAVAILABLE (anything else or a bad shape).
    async function attachmentMeta(id) {
      if (typeof id !== 'string' || !CONTENT_ID.test(id)) throw Error('Invalid local path');
      let res;
      try {
        res = await fetch('http://' + host + '/v1/attachments/' + id, {
          method: 'GET', headers: { Authorization: 'Bearer ' + token },
          redirect: 'error', signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
        });
      } catch {
        throw Object.assign(Error(CONTENT_UNAVAILABLE), { status: 0 });
      }
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        const code = res.status === 404 || (data && data.code === 'NOT_FOUND') ? 'NOT_FOUND' : CONTENT_UNAVAILABLE;
        throw Object.assign(Error(code), { status: res.status });
      }
      const data = await res.json().catch(() => null);
      if (!data || typeof data.id !== 'string' || typeof data.name !== 'string' ||
          typeof data.mime !== 'string' || !Number.isFinite(data.bytes)) {
        throw Object.assign(Error(CONTENT_UNAVAILABLE), { status: res.status });
      }
      return { id: data.id, name: data.name, mime: data.mime, bytes: data.bytes };
    }
    function subscribe(after, onEvent) {
      const ws = new WebSocket('ws://' + host + '/v1/stream');
      ws.addEventListener('open', () => ws.send(JSON.stringify({ token, after })));
      ws.addEventListener('message', e => onEvent(JSON.parse(e.data)));
      return ws;
    }
    // 1b (4.2): dispatch fills hooks.sendToRun so the main process can inject mid-turn user lines
    // into a running Claude workspace run; before dispatch starts (or after stop) it stays false.
    const hooks = { sendToRun: () => ({ injected: false }), activePartners: () => [] };
    if (providers) {
      const {seq}=await request('/v1/health');
      endDispatch=startDispatch(request,subscribe,profile,providers,seq,control,executable,hooks);
    } else if (quotaOnly) {
      // No subscriptions to jobs, claims, responder turns, or cron. Counters remain read-only.
      const watcher = watchQuota(request, profile, quotaOnly);
      endDispatch = () => watcher.stop();
    }
    if (endDispatch) void exited.then(()=>{endDispatch?.();endDispatch=undefined;});
    return { closed: exited.then(() => undefined), request, uploadBlob, attachmentContent, attachmentMeta, subscribe, stop,
      sendToRun: (channelId, partnerId, text) => {
        try { return hooks.sendToRun(channelId, partnerId, text); } catch { return { injected: false }; }
      },
      activePartners: (channelId) => {
        try {
          const list = hooks.activePartners(channelId);
          return Array.isArray(list) ? list.filter((id) => typeof id === 'string') : [];
        } catch { return []; }
      } };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    lines.close();
  }
}
