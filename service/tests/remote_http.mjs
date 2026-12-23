// S19 local desktop remote-session endpoints: auth, strict input, status codes and the
// empty production state (offline loopback tests).
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { finishRemoteCleanup } from '../../protocol/local.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { serviceExe } from './support/exe.mjs';

const target = fileURLToPath(new URL('../target/', import.meta.url));
const bin = serviceExe();

function expectError(res, status, code) {
  assert.equal(res.status, status, `expected ${status} ${code}, got ${res.status}`);
  assert.equal(res.body?.code, code, `expected ${code}`);
}

async function launch(dir, dispatch = false) {
  const child = spawn(bin, [dir, ...(dispatch ? ['--dispatch'] : [])], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stderr.resume();
  child.stdin.on('error', () => {});
  const exited = once(child, 'close').catch(() => []);
  const lines = createInterface({ input: child.stdout });
  try {
    const secret = randomBytes(32).toString('hex');
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(15000) });
    child.stdin.write(secret + '\n');
    const first = await Promise.race([ready, exited.then(() => null)]);
    if (!first) throw Error('Service did not start');
    const { port, protocol } = JSON.parse(first[0]);
    assert.equal(protocol, 1);
    const base = 'http://127.0.0.1:' + port;
    const session = await fetch(base + '/v1/session', {
      method: 'POST', headers: { Authorization: 'Bearer ' + secret }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert.ok(session.ok);
    const { token } = await session.json();

    async function raw(path, { method = 'GET', body, rawBody, token: useToken, headers = {}, origin } = {}) {
      const h = { ...headers };
      if (useToken !== null) h.Authorization = 'Bearer ' + (useToken || token);
      if (body !== undefined || rawBody !== undefined) h['Content-Type'] = 'application/json';
      if (origin) h.Origin = origin;
      const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
      const res = await fetch(base + path, {
        method,
        headers: h,
        body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: res.status, body: parsed, text, cacheControl: res.headers.get('cache-control') };
    }

    async function stop() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      try { await exited; } finally { clearTimeout(timer); }
    }

    return { raw, token, base, port, stop };
  } catch (error) {
    child.stdin.end();
    child.kill();
    await exited;
    throw error;
  } finally {
    lines.close();
  }
}

test('AI lease is local, exclusive and bound to task and instance', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-remote-ai-'));
  let api;
  t.after(async () => {
    await api?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  api = await launch(dir, true);
  const route = '/v1/internal/remote/ai/' + randomUUID();
  const acquire = route + '/acquire', release = route + '/release';
  const cleanup = '/v1/internal/remote/cleanup';
  const finish = cleanup + '/' + randomUUID() + '/finish';
  const post = (path,body = {}) => api.raw(path,{method:'POST',body});
  for (const path of [acquire,release,finish]) {
    expectError(await api.raw(path,{method:'POST',body:{},token:null}),401,'UNAUTHORIZED');
    expectError(await post(path,{extra:true}),400,'INVALID');
  }
  expectError(await api.raw(cleanup,{token:null}),401,'UNAUTHORIZED');
  const empty = await api.raw(cleanup);
  assert.equal(empty.status,200);
  assert.equal(empty.body,null);
  expectError(await post(finish),409,'REVISION_CONFLICT');
  const {body:instance,status} = await post(acquire);
  assert.equal(status,200);
  assert.match(instance,/^[a-f0-9-]{36}$/);
  expectError(await post(acquire),503,'BUSY');
  expectError(await post(release,{instance:randomUUID()}),409,'REVISION_CONFLICT');
  assert.equal((await post(release,{instance})).status,200);
  const newer = await post(acquire);
  assert.notEqual(newer.body,instance);
  expectError(await post(release,{instance}),409,'REVISION_CONFLICT');
  assert.equal((await post(release,{instance:newer.body})).status,200);
});

test('cleanup requires explicit success of every action and never echoes a failed action',async()=>{
  const cleanupId=randomUUID(), sessionId=randomUUID();
  const actions={cancelPendingRequest:true,clearInputQueue:true,releasePointer:true,stopView:true};
  const writes=[], seen=[];
  const request=async(path,method,body)=>{
    if (!method) return {cleanupId,sessionId,actions};
    writes.push([path,method,body]);
  };
  const host=Object.fromEntries(Object.keys(actions).map(k=>[k,id=>{
    assert.equal(id,sessionId);
    seen.push(k);
    if(k==='clearInputQueue') throw Error('test');
    return true;
  }]));
  assert.equal(await finishRemoteCleanup(request,host),false);
  assert.deepEqual(seen,Object.keys(actions));
  host.clearInputQueue=async()=>false;
  assert.equal(await finishRemoteCleanup(request,host),false);
  assert.deepEqual(writes,[]);
  host.clearInputQueue=async()=>true;
  assert.equal(await finishRemoteCleanup(request,host),true);
  assert.deepEqual(writes,[[`/v1/internal/remote/cleanup/${cleanupId}/finish`,'POST',{}]]);
});

test('remote endpoints', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-remote-http-'));
  let api;
  t.after(async () => {
    await api?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  api = await launch(dir);
  assert.equal((await api.raw('/v1/internal/remote/ai/'+randomUUID()+'/acquire',{method:'POST',body:{}})).status,404);

  await t.test('empty state has only requests and session, with no-store', async () => {
    const res = await api.raw('/v1/remote');
    assert.equal(res.status, 200);
    assert.equal(res.cacheControl, 'no-store');
    assert.deepEqual(res.body, { requests: [], session: null });
    assert.deepEqual(Object.keys(res.body), ['requests', 'session']);
    // Repeated reads keep the production state empty.
    assert.deepEqual((await api.raw('/v1/remote')).body, { requests: [], session: null });
  });

  await t.test('all four endpoints require the local session token', async () => {
    const id = randomUUID();
    expectError(await api.raw('/v1/remote', { token: null }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/remote', { token: 'wrong' }), 401, 'UNAUTHORIZED');
    expectError(
      await api.raw(`/v1/remote/requests/${id}/decision`, { method: 'POST', body: { allow: true }, token: null }),
      401,
      'UNAUTHORIZED'
    );
    expectError(
      await api.raw(`/v1/remote/sessions/${id}/take-back`, { method: 'POST', body: {}, token: null }),
      401,
      'UNAUTHORIZED'
    );
    expectError(
      await api.raw(`/v1/remote/sessions/${id}/stop`, { method: 'POST', body: {}, token: null }),
      401,
      'UNAUTHORIZED'
    );
  });

  await t.test('cross-origin and forged Host are rejected with 401', async () => {
    const id = randomUUID();
    expectError(await api.raw('/v1/remote', { origin: 'http://evil.example' }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/remote', { origin: api.base }), 401, 'UNAUTHORIZED');
    expectError(
      await api.raw(`/v1/remote/requests/${id}/decision`, {
        method: 'POST', body: { allow: true }, origin: 'http://evil.example',
      }),
      401,
      'UNAUTHORIZED'
    );
    expectError(
      await api.raw(`/v1/remote/sessions/${id}/take-back`, {
        method: 'POST', body: {}, origin: 'http://evil.example',
      }),
      401,
      'UNAUTHORIZED'
    );
    expectError(
      await api.raw(`/v1/remote/sessions/${id}/stop`, {
        method: 'POST', body: {}, origin: 'http://evil.example',
      }),
      401,
      'UNAUTHORIZED'
    );
    const forgedHostStatus = await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: api.port,
          path: '/v1/remote',
          method: 'GET',
          headers: { Host: 'evil.example', Authorization: 'Bearer ' + api.token },
        },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        }
      );
      req.on('error', reject);
      req.setTimeout(10000, () => req.destroy(new Error('Host check timed out')));
      req.end();
    });
    assert.equal(forgedHostStatus, 401);
    assert.deepEqual((await api.raw('/v1/remote')).body, { requests: [], session: null });
  });

  await t.test('non canonical UUIDs are rejected with 400 INVALID', async () => {
    const valid = '550e8400-e29b-41d4-a716-446655440000';
    for (const bad of [valid.toUpperCase(), valid.replaceAll('-', ''), `{${valid}}`, 'not-a-uuid', '']) {
      const path = encodeURIComponent(bad);
      expectError(
        await api.raw(`/v1/remote/requests/${path}/decision`, { method: 'POST', body: { allow: true } }),
        400,
        'INVALID'
      );
      expectError(await api.raw(`/v1/remote/sessions/${path}/take-back`, { method: 'POST', body: {} }), 400, 'INVALID');
      expectError(await api.raw(`/v1/remote/sessions/${path}/stop`, { method: 'POST', body: {} }), 400, 'INVALID');
    }
  });

  await t.test('decision requires a strict JSON object with only a boolean allow', async () => {
    const id = randomUUID();
    const path = `/v1/remote/requests/${id}/decision`;
    for (const body of [
      {},
      { allow: 'true' },
      { allow: 1 },
      { allow: null },
      { allow: true, extra: 1 },
      { allow: false, requestId: id },
      [],
      [true],
      [false],
      null,
      'true',
      '{}',
    ]) {
      expectError(await api.raw(path, { method: 'POST', body }), 400, 'INVALID');
    }
    expectError(await api.raw(path, { method: 'POST', rawBody: '{bad json' }), 400, 'INVALID');
    expectError(await api.raw(path, { method: 'POST' }), 400, 'INVALID');
    expectError(await api.raw(path, { method: 'GET' }), 405, undefined);
  });

  await t.test('a decision must carry exactly one allow field in the original JSON', async () => {
    const path = `/v1/remote/requests/${randomUUID()}/decision`;
    for (const rawBody of ['{"allow":false,"allow":true}', '{"allow":true,"allow":false}', '{"allow":false,"\\u0061llow":true}']) {
      expectError(await api.raw(path, { method: 'POST', rawBody }), 400, 'INVALID');
    }
  });

  await t.test('encoded aliases of a canonical UUID are not accepted', async () => {
    const id = randomUUID().replace('-', '%2D');
    for (const [path, body] of [
      [`requests/${id}/decision`, { allow: true }],
      [`sessions/${id}/take-back`, {}],
      [`sessions/${id}/stop`, {}],
    ]) {
      expectError(await api.raw('/v1/remote/' + path, { method: 'POST', body }), 400, 'INVALID');
    }
  });

  await t.test('take-back and stop require an empty JSON object', async () => {
    const id = randomUUID();
    for (const suffix of ['take-back', 'stop']) {
      const path = `/v1/remote/sessions/${id}/${suffix}`;
      for (const body of [{ extra: 1 }, { sessionId: id }, [], null, '{}', 'true', true, 1]) {
        expectError(await api.raw(path, { method: 'POST', body }), 400, 'INVALID');
      }
      expectError(await api.raw(path, { method: 'POST', rawBody: '{}' }), 404, 'NOT_FOUND');
      expectError(await api.raw(path, { method: 'POST', rawBody: '{bad json' }), 400, 'INVALID');
      expectError(await api.raw(path, { method: 'POST' }), 400, 'INVALID');
      expectError(await api.raw(path, { method: 'GET' }), 405, undefined);
    }
  });

  await t.test('canonical but unknown targets are 404 NOT_FOUND', async () => {
    const requestId = randomUUID();
    const sessionId = randomUUID();
    expectError(
      await api.raw(`/v1/remote/requests/${requestId}/decision`, { method: 'POST', body: { allow: true } }),
      404,
      'NOT_FOUND'
    );
    expectError(
      await api.raw(`/v1/remote/requests/${requestId}/decision`, { method: 'POST', body: { allow: false } }),
      404,
      'NOT_FOUND'
    );
    expectError(
      await api.raw(`/v1/remote/sessions/${sessionId}/take-back`, { method: 'POST', body: {} }),
      404,
      'NOT_FOUND'
    );
    expectError(
      await api.raw(`/v1/remote/sessions/${sessionId}/stop`, { method: 'POST', body: {} }),
      404,
      'NOT_FOUND'
    );
    // Nothing was created by the rejected calls.
    assert.deepEqual((await api.raw('/v1/remote')).body, { requests: [], session: null });
  });

  await t.test('oversized bodies are 413 TOO_LARGE', async () => {
    const id = randomUUID();
    const big = JSON.stringify({ allow: true, pad: 'x'.repeat(500 * 1024) });
    expectError(
      await api.raw(`/v1/remote/requests/${id}/decision`, { method: 'POST', body: big }),
      413,
      'TOO_LARGE'
    );
    expectError(await api.raw(`/v1/remote/sessions/${id}/stop`, { method: 'POST', body: big }), 413, 'TOO_LARGE');
  });
});

test('restart keeps the production remote state empty', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-remote-http-restart-'));
  const running = new Set();
  t.after(async () => {
    for (const api of [...running]) await api.stop().catch(() => {});
    running.clear();
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  let first = await launch(dir);
  running.add(first);
  assert.deepEqual((await first.raw('/v1/remote')).body, { requests: [], session: null });
  const old = randomUUID();
  expectError(
    await first.raw(`/v1/remote/requests/${old}/decision`, { method: 'POST', body: { allow: true } }),
    404,
    'NOT_FOUND'
  );
  await first.stop();
  running.delete(first);
  first = null;

  const second = await launch(dir);
  running.add(second);
  assert.deepEqual((await second.raw('/v1/remote')).body, { requests: [], session: null });
  expectError(
    await second.raw(`/v1/remote/requests/${old}/decision`, { method: 'POST', body: { allow: true } }),
    404,
    'NOT_FOUND'
  );
  expectError(
    await second.raw(`/v1/remote/sessions/${old}/stop`, { method: 'POST', body: {} }),
    404,
    'NOT_FOUND'
  );
});
