// S14 device pairing, public-key challenge and per-device revocation (offline loopback tests).
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { serviceExe } from './support/exe.mjs';

const target = fileURLToPath(new URL('../target/', import.meta.url));
const bin = serviceExe();

function sha256hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function newPhoneKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const raw = Buffer.from(spki.subarray(spki.length - 65));
  assert.equal(raw.length, 65);
  assert.equal(raw[0], 0x04);
  return { privateKey, publicKey: raw, publicKeyHex: raw.toString('hex'), fingerprint: sha256hex(raw) };
}

function pairMessage({ inviteId, publicKey, platform, name }) {
  return `Tellurion/pair/v1\n${inviteId}\n${publicKey}\n${platform}\n${name}`;
}

function proveMessage({ deviceId, generation, nonce }) {
  return `Tellurion/prove/v1\n${deviceId}\n${generation}\n${nonce}`;
}

function signHex(privateKey, message) {
  return sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('hex');
}

function pairBody(invite, code, key, { name = '小鲸鱼手机', platform = 'android' } = {}) {
  return {
    inviteId: invite.inviteId,
    code,
    name,
    platform,
    publicKey: key.publicKeyHex,
    signature: signHex(key.privateKey, pairMessage({ inviteId: invite.inviteId, publicKey: key.publicKeyHex, platform, name })),
  };
}

function proveBodyFor(challenge, key, generation = challenge.generation) {
  return {
    deviceId: challenge.deviceId,
    generation,
    nonce: challenge.nonce,
    signature: signHex(key.privateKey, proveMessage({ deviceId: challenge.deviceId, generation, nonce: challenge.nonce })),
  };
}

function expectError(res, status, code) {
  assert.equal(res.status, status, `expected ${status} ${code}, got ${res.status}`);
  assert.equal(res.body?.code, code, `expected ${code}`);
}

async function launch(dir, dispatch = false) {
  const child = spawn(bin, dispatch ? [dir,'--demo','--dispatch'] : [dir], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  child.stdin.on('error', () => {});
  const exited = once(child, 'close').catch(() => []);
  const lines = createInterface({ input: child.stdout });
  let result;
  try {
    const secret = randomBytes(32).toString('hex');
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(15000) });
    child.stdin.write(secret + '\n');
    const first = await Promise.race([ready, exited.then(() => null)]);
    if (!first) throw Error('Service did not start: ' + stderr.slice(0, 300));
    const { port, protocol } = JSON.parse(first[0]);
    assert.equal(protocol, 1);
    const host = '127.0.0.1:' + port;
    const base = 'http://' + host;
    const session = await fetch(base + '/v1/session', {
      method: 'POST', headers: { Authorization: 'Bearer ' + secret }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    assert.ok(session.ok);
    const { token } = await session.json();

    async function raw(path, { method = 'GET', body, token: useToken, headers = {}, origin } = {}) {
      const h = { ...headers };
      if (useToken !== null) h.Authorization = 'Bearer ' + (useToken || token);
      if (body !== undefined) h['Content-Type'] = 'application/json';
      if (origin) h.Origin = origin;
      const res = await fetch(base + path, {
        method,
        headers: h,
        body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      return { status: res.status, body: parsed, text, cacheControl: res.headers.get('cache-control') };
    }

    async function request(path, method = 'GET', body) {
      const res = await raw(path, { method, body });
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(Error(res.body?.code || ('HTTP ' + res.status)), { status: res.status, code: res.body?.code });
      }
      return res.body;
    }

    async function stop() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 3000);
      try { await exited; } finally { clearTimeout(timer); }
    }

    result = { raw, request, token, host, port, base, stop };
  } catch (error) {
    child.stdin.end();
    child.kill();
    await exited;
    throw error;
  } finally {
    lines.close();
  }
  return result;
}

async function sandbox() {
  const dir = await mkdtemp(join(target, 'pairing-'));
  return { dir, cleanup: async () => { await rm(dir, { recursive: true, maxRetries: 5, retryDelay: 50 }); } };
}

async function readProfileBytes(dir) {
  const chunks = [];
  async function walk(d) {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) await walk(path);
      else chunks.push(await readFile(path));
    }
  }
  await walk(dir);
  return Buffer.concat(chunks);
}

async function withService(t, fn) {
  const { dir, cleanup } = await sandbox();
  const services = [];
  t.after(async () => {
    for (const svc of services) await svc.stop().catch(() => {});
    await cleanup();
  });
  const start = async () => {
    const svc = await launch(dir);
    services.push(svc);
    return svc;
  };
  const first = await start();
  await fn({ dir, start, api: first });
}

async function pairDevice(api, key, { name = '小鲸鱼手机', platform = 'android' } = {}) {
  const invite = await api.request('/v1/pairings', 'POST', {});
  const accepted = await api.request('/v1/device/pair', 'POST', pairBody(invite, invite.code, key, { name, platform }));
  const decided = await api.request(`/v1/pairings/${invite.inviteId}/decision`, 'POST', { allow: true, fingerprint: accepted.fingerprint });
  return { invite, accepted, device: decided.device };
}

async function proveDevice(api, key, fingerprint) {
  const challenge = await api.request('/v1/device/challenge', 'POST', { fingerprint });
  const proved = await api.request('/v1/device/prove', 'POST', proveBodyFor(challenge, key));
  return { challenge, proved };
}

test('S14 pairing happy path: invitation, pair, confirm, device list, challenge and prove', { timeout: 60000 }, async t => {
  await withService(t, async ({ dir, api }) => {
    // No invitation yet
    expectError(await api.raw('/v1/device/invitation'), 404, 'NOT_FOUND');
    const empty = await api.request('/v1/devices');
    assert.equal(empty.items.length, 0);
    assert.equal(empty.pending, null);
    assert.equal(empty.invitation, null);
    assert.equal(typeof empty.now, 'number');
    assert.ok(Math.abs(empty.now - Date.now()) < 5000);

    const invitation = await api.request('/v1/pairings', 'POST', {});
    assert.match(invitation.inviteId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.ok(/^[0-9]{8}$/.test(invitation.code));
    assert.ok(invitation.expiresAt > Date.now() && invitation.expiresAt <= Date.now() + 120000 + 2000);

    // Public invitation query never returns the code
    const publicInvite = await api.request('/v1/device/invitation');
    assert.deepEqual(publicInvite, { inviteId: invitation.inviteId, expiresAt: invitation.expiresAt });
    assert.equal(JSON.stringify(publicInvite).includes(invitation.code), false);

    const page0 = await api.request('/v1/devices');
    assert.deepEqual(page0.invitation, { inviteId: invitation.inviteId, expiresAt: invitation.expiresAt });
    assert.equal(page0.pending, null);

    const key = newPhoneKey();
    const body = pairBody(invitation, invitation.code, key, { name: '手机 A', platform: 'android' });
    const accepted = await api.request('/v1/device/pair', 'POST', body);
    assert.equal(accepted.status, 'pending');
    assert.equal(accepted.fingerprint, key.fingerprint);
    assert.equal(accepted.expiresAt, invitation.expiresAt);
    assert.equal(JSON.stringify(accepted).includes(invitation.code), false);

    // invitation is consumed; pending candidate is visible on the desktop page
    expectError(await api.raw('/v1/device/invitation'), 404, 'NOT_FOUND');
    const page1 = await api.request('/v1/devices');
    assert.equal(page1.invitation, null);
    assert.deepEqual(page1.pending, {
      name: body.name, platform: 'android', fingerprint: key.fingerprint,
      inviteId: invitation.inviteId, expiresAt: invitation.expiresAt,
    });

    // wrong fingerprint on confirm is a conflict and does not consume the candidate
    expectError(
      await api.raw(`/v1/pairings/${invitation.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: '0'.repeat(64) } }),
      409, 'REVISION_CONFLICT',
    );
    const pageStill = await api.request('/v1/devices');
    assert.equal(pageStill.pending.fingerprint, key.fingerprint);

    const device = await api.request(`/v1/pairings/${invitation.inviteId}/decision`, 'POST', { allow: true, fingerprint: key.fingerprint });
    assert.ok(device.device.id.startsWith('device-'));
    assert.equal(device.device.name, body.name);
    assert.equal(device.device.platform, 'android');
    assert.equal(device.device.fingerprint, key.fingerprint);
    assert.equal(device.device.generation, 1);
    assert.equal(typeof device.device.pairedAt, 'number');

    const page2 = await api.request('/v1/devices');
    assert.equal(page2.pending, null);
    assert.equal(page2.invitation, null);
    assert.deepEqual(page2.items, [device.device]);

    // repeat confirm is stale
    expectError(
      await api.raw(`/v1/pairings/${invitation.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: key.fingerprint } }),
      409, 'REVISION_CONFLICT',
    );

    // challenge + prove
    const challenge = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    assert.equal(challenge.deviceId, device.device.id);
    assert.equal(challenge.generation, 1);
    assert.ok(/^[0-9a-f]{64}$/.test(challenge.nonce));
    assert.ok(challenge.expiresAt > Date.now() && challenge.expiresAt <= Date.now() + 30000 + 2000);
    const proved = await api.request('/v1/device/prove', 'POST', proveBodyFor(challenge, key));
    assert.deepEqual(proved, { deviceId: device.device.id, generation: 1 });

    // challenge for unknown/unconfirmed fingerprint is 401
    const stranger = newPhoneKey();
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: { fingerprint: stranger.fingerprint } }), 401, 'UNAUTHORIZED');

    // plaintext code, raw signature and private material never reach disk
    await api.stop();
    const bytes = await readProfileBytes(dir);
    assert.equal(bytes.includes(Buffer.from(invitation.code)), false, 'plaintext code must not be persisted');
    assert.equal(bytes.includes(Buffer.from(body.signature)), false, 'raw signature must not be persisted');
    assert.equal(bytes.includes(Buffer.from(key.publicKeyHex)), false, 'no raw key material expected beyond blobs');
  });
});

test('S14 rejects tampered signatures, fields and keys without consuming the invitation', { timeout: 60000 }, async t => {
  await withService(t, async ({ api }) => {
    const key = newPhoneKey();
    const other = newPhoneKey();

    // tampered signature
    let invite = await api.request('/v1/pairings', 'POST', {});
    let body = pairBody(invite, invite.code, key);
    const badSig = { ...body, signature: (body.signature[0] === '0' ? '1' : '0') + body.signature.slice(1) };
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: badSig }), 401, 'UNAUTHORIZED');

    // tampered name (signature was for another name)
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...body, name: '别的名字' } }), 401, 'UNAUTHORIZED');

    // tampered platform
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...body, platform: 'ios' } }), 401, 'UNAUTHORIZED');

    // tampered public key (signature was for another key)
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...body, publicKey: other.publicKeyHex } }), 401, 'UNAUTHORIZED');

    // wrong invite id
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...body, inviteId: '00000000-0000-4000-8000-000000000000' } }), 401, 'UNAUTHORIZED');

    // wrong code
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...body, code: invite.code === '00000000' ? '00000001' : '00000000' } }), 401, 'UNAUTHORIZED');

    // five failures lock the invitation; the correct code no longer works afterwards
    invite = await api.request('/v1/pairings', 'POST', {});
    body = pairBody(invite, invite.code, key);
    for (let i = 0; i < 5; i += 1) {
      const wrong = { ...body, code: String((Number(invite.code) + 1) % 100000000).padStart(8, '0') };
      expectError(await api.raw('/v1/device/pair', { method: 'POST', body: wrong }), 401, 'UNAUTHORIZED');
    }
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/device/invitation'), 404, 'NOT_FOUND');

    // a fresh invitation replaces everything and works
    const fresh = await api.request('/v1/pairings', 'POST', {});
    const accepted = await api.request('/v1/device/pair', 'POST', pairBody(fresh, fresh.code, key));
    assert.equal(accepted.status, 'pending');

    // challenge signature by another key fails and consumes the nonce; correct signature cannot replay
    const device = (await api.request(`/v1/pairings/${fresh.inviteId}/decision`, 'POST', { allow: true, fingerprint: key.fingerprint })).device;
    const challenge = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    const forged = proveBodyFor(challenge, other);
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: forged }), 401, 'UNAUTHORIZED');
    // even the legitimate signature for the same nonce is rejected afterwards (nonce consumed before verify)
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: proveBodyFor(challenge, key) }), 401, 'UNAUTHORIZED');

    // tampered prove fields
    const challenge2 = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    const good = proveBodyFor(challenge2, key);
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...good, generation: 2, signature: signHex(key.privateKey, proveMessage({ deviceId: device.id, generation: 2, nonce: challenge2.nonce })) } }), 401, 'UNAUTHORIZED');
    // replay of the used challenge
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: good }), 401, 'UNAUTHORIZED');
    // new challenge replaces the previous one
    const challenge3 = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    const challenge4 = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    assert.ok(challenge3.nonce !== challenge4.nonce);
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: proveBodyFor(challenge3, key) }), 401, 'UNAUTHORIZED');
    // A delayed proof for an older nonce cannot consume the newest challenge.
    assert.deepEqual(await api.request('/v1/device/prove', 'POST', proveBodyFor(challenge4, key)), {deviceId:device.id, generation:1});
    const challenge5 = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    assert.deepEqual(await api.request('/v1/device/prove', 'POST', proveBodyFor(challenge5, key)), { deviceId: device.id, generation: 1 });
  });
});

test('S14 concurrent same-code pairing and concurrent same-nonce prove accept only one request', { timeout: 60000 }, async t => {
  await withService(t, async ({ api }) => {
    const invite = await api.request('/v1/pairings', 'POST', {});
    const keyA = newPhoneKey();
    const keyB = newPhoneKey();
    const [a, b] = await Promise.all([
      api.raw('/v1/device/pair', { method: 'POST', body: pairBody(invite, invite.code, keyA) }),
      api.raw('/v1/device/pair', { method: 'POST', body: pairBody(invite, invite.code, keyB) }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 401]);
    const winner = a.status === 200 ? a : b;
    assert.equal(winner.body.fingerprint === keyA.fingerprint || winner.body.fingerprint === keyB.fingerprint, true);
    const winnerKey = winner.body.fingerprint === keyA.fingerprint ? keyA : keyB;
    const decided = await api.request(`/v1/pairings/${invite.inviteId}/decision`, 'POST', { allow: true, fingerprint: winner.body.fingerprint });
    const device = decided.device;

    const challenge = await api.request('/v1/device/challenge', 'POST', { fingerprint: winnerKey.fingerprint });
    const body = proveBodyFor(challenge, winnerKey);
    const [p1, p2] = await Promise.all([
      api.raw('/v1/device/prove', { method: 'POST', body }),
      api.raw('/v1/device/prove', { method: 'POST', body }),
    ]);
    assert.deepEqual([p1.status, p2.status].sort(), [200, 401]);
    const ok = p1.status === 200 ? p1 : p2;
    assert.deepEqual(ok.body, { deviceId: device.id, generation: 1 });
  });
});

test('S14 cancel via allow=false clears invitation and pending candidate', { timeout: 60000 }, async t => {
  await withService(t, async ({ api }) => {
    // cancel while invitation is waiting
    const invite = await api.request('/v1/pairings', 'POST', {});
    const cancelled = await api.request(`/v1/pairings/${invite.inviteId}/decision`, 'POST', { allow: false, fingerprint: null });
    assert.deepEqual(cancelled, { device: null });
    const page = await api.request('/v1/devices');
    assert.equal(page.invitation, null);
    assert.equal(page.pending, null);
    expectError(await api.raw('/v1/device/invitation'), 404, 'NOT_FOUND');
    const key = newPhoneKey();
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: pairBody(invite, invite.code, key) }), 401, 'UNAUTHORIZED');

    // cancel after a candidate is pending
    const invite2 = await api.request('/v1/pairings', 'POST', {});
    const body = pairBody(invite2, invite2.code, key);
    await api.request('/v1/device/pair', 'POST', body);
    const cancelled2 = await api.request(`/v1/pairings/${invite2.inviteId}/decision`, 'POST', { allow: false });
    assert.deepEqual(cancelled2, { device: null });
    const page2 = await api.request('/v1/devices');
    assert.equal(page2.pending, null);
    expectError(await api.raw(`/v1/pairings/${invite2.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: key.fingerprint } }), 409, 'REVISION_CONFLICT');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body }), 401, 'UNAUTHORIZED');

    // stale cancel id is a revision conflict; non-null fingerprint with allow=false is invalid
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: false, fingerprint: null } }), 409, 'REVISION_CONFLICT');
    const invite3 = await api.request('/v1/pairings', 'POST', {});
    expectError(await api.raw(`/v1/pairings/${invite3.inviteId}/decision`, { method: 'POST', body: { allow: false, fingerprint: key.fingerprint } }), 400, 'INVALID');
  });
});

test('S14 revoke per device: old proof and old generation fail, other device stays valid', { timeout: 60000 }, async t => {
  await withService(t, async ({ api }) => {
    const keyA = newPhoneKey();
    const keyB = newPhoneKey();
    const a = (await pairDevice(api, keyA, { name: '手机 A', platform: 'android' })).device;
    const b = (await pairDevice(api, keyB, { name: '平板 B', platform: 'ipados' })).device;
    assert.notEqual(a.id, b.id);
    const listed = await api.request('/v1/devices');
    const expected = [a,b].sort((x,y) => y.pairedAt - x.pairedAt || x.id.localeCompare(y.id));
    assert.deepEqual(listed.items, expected);

    // issue a challenge for A before revoking
    const staleChallenge = await api.request('/v1/device/challenge', 'POST', { fingerprint: keyA.fingerprint });
    const staleProof = proveBodyFor(staleChallenge, keyA);

    // wrong generation never changes anything
    expectError(await api.raw(`/v1/devices/${a.id}/revoke`, { method: 'POST', body: { expectedGeneration: 2 } }), 409, 'REVISION_CONFLICT');
    expectError(await api.raw(`/v1/devices/${a.id}/revoke`, { method: 'POST', body: { expectedGeneration: 0 } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/devices/device-00000000-0000-4000-8000-000000000000/revoke`, { method: 'POST', body: { expectedGeneration: 1 } }), 404, 'NOT_FOUND');
    expectError(await api.raw('/v1/devices/desktop/revoke', { method: 'POST', body: { expectedGeneration: 1 } }), 404, 'NOT_FOUND');

    const revoked = await api.request(`/v1/devices/${a.id}/revoke`, 'POST', { expectedGeneration: 1 });
    assert.equal(revoked.id, a.id);
    assert.equal(revoked.generation, 2);
    assert.equal(typeof revoked.revokedAt, 'number');

    // old proof / old challenge / old generation all fail
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: staleProof }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: { fingerprint: keyA.fingerprint } }), 401, 'UNAUTHORIZED');
    expectError(await api.raw(`/v1/devices/${a.id}/revoke`, { method: 'POST', body: { expectedGeneration: 1 } }), 409, 'REVISION_CONFLICT');
    expectError(await api.raw(`/v1/devices/${a.id}/revoke`, { method: 'POST', body: { expectedGeneration: 2 } }), 409, 'REVISION_CONFLICT');

    // B remains listed, can still challenge and prove
    const after = await api.request('/v1/devices');
    assert.deepEqual(after.items.map(item => item.id), [b.id]);
    const { proved } = await proveDevice(api, keyB, keyB.fingerprint);
    assert.deepEqual(proved, { deviceId: b.id, generation: 1 });

    // revoking B ends only B; A stays revoked
    const revokedB = await api.request(`/v1/devices/${b.id}/revoke`, 'POST', { expectedGeneration: 1 });
    assert.equal(revokedB.generation, 2);
    assert.equal((await api.request('/v1/devices')).items.length, 0);
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: { fingerprint: keyB.fingerprint } }), 401, 'UNAUTHORIZED');
  });
});

test('S14 rebinding same key after revoke reuses the device id and bumps generation', { timeout: 60000 }, async t => {
  await withService(t, async ({ api }) => {
    const key = newPhoneKey();
    const first = (await pairDevice(api, key, { name: '旧手机', platform: 'android' })).device;
    assert.equal(first.generation, 1);

    // an active key cannot be registered twice
    const inviteDup = await api.request('/v1/pairings', 'POST', {});
    const dupBody = pairBody(inviteDup, inviteDup.code, key, { name: '重复', platform: 'ios' });
    const dupAccepted = await api.request('/v1/device/pair', 'POST', dupBody);
    expectError(
      await api.raw(`/v1/pairings/${inviteDup.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: dupAccepted.fingerprint } }),
      409, 'REVISION_CONFLICT',
    );
    assert.equal((await api.request('/v1/devices')).items.length, 1);

    // revoke then rebind with the same key
    await api.request(`/v1/devices/${first.id}/revoke`, 'POST', { expectedGeneration: 1 });
    const invite = await api.request('/v1/pairings', 'POST', {});
    const body = pairBody(invite, invite.code, key, { name: '新手机', platform: 'ios' });
    const accepted = await api.request('/v1/device/pair', 'POST', body);
    assert.equal(accepted.fingerprint, key.fingerprint);
    const rebound = (await api.request(`/v1/pairings/${invite.inviteId}/decision`, 'POST', { allow: true, fingerprint: accepted.fingerprint })).device;
    assert.equal(rebound.id, first.id);
    assert.equal(rebound.generation, 3);
    assert.equal(rebound.name, '新手机');
    assert.equal(rebound.platform, 'ios');
    assert.equal(rebound.fingerprint, key.fingerprint);
    const listed = await api.request('/v1/devices');
    assert.equal(listed.items.length, 1);
    assert.deepEqual(listed.items[0], rebound);
    const { proved } = await proveDevice(api, key, key.fingerprint);
    assert.deepEqual(proved, { deviceId: first.id, generation: 3 });
  });
});

test('S14 restart keeps bindings but clears invitations, candidates and challenges', { timeout: 60000 }, async t => {
  await withService(t, async ({ dir, start, api }) => {
    const key = newPhoneKey();
    const { device } = await pairDevice(api, key);
    const oldChallenge = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    const oldProof = proveBodyFor(oldChallenge, key);
    // leave an active invitation pending across the restart
    const pendingInvite = await api.request('/v1/pairings', 'POST', {});

    await api.stop();
    const api2 = await start();

    // binding survives
    const listed = await api2.request('/v1/devices');
    assert.deepEqual(listed.items, [device]);
    assert.equal(listed.invitation, null);
    assert.equal(listed.pending, null);
    expectError(await api2.raw('/v1/device/invitation'), 404, 'NOT_FOUND');
    const other = newPhoneKey();
    expectError(await api2.raw('/v1/device/pair', { method: 'POST', body: pairBody(pendingInvite, pendingInvite.code, other) }), 401, 'UNAUTHORIZED');

    // old challenge is gone after restart
    expectError(await api2.raw('/v1/device/prove', { method: 'POST', body: oldProof }), 401, 'UNAUTHORIZED');

    // a fresh challenge works against the persisted binding
    const fresh = await proveDevice(api2, key, key.fingerprint);
    assert.equal(fresh.challenge.generation, 1);
    assert.deepEqual(fresh.proved, { deviceId: device.id, generation: 1 });
  });
});

test('S14 rejects missing/forged transport auth, malformed requests and invalid fields', { timeout: 60000 }, async t => {
  await withService(t, async ({ dir, api }) => {
    // unauthorised / cross-origin / wrong Host / wrong token
    expectError(await api.raw('/v1/devices', { token: null }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/devices', { token: 'not-the-token' }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/devices', { origin: 'http://evil.example' }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/pairings', { method: 'POST', body: {}, origin: 'http://evil.example' }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/device/invitation', { origin: 'http://evil.example' }), 401, 'UNAUTHORIZED');
    const forgedHostStatus = await new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: api.port, path: '/v1/devices', method: 'GET', headers: { Host: 'evil.example', Authorization: 'Bearer ' + api.token } }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(forgedHostStatus, 401);

    // strict bodies: extra fields and wrong shapes are rejected before any state changes
    expectError(await api.raw('/v1/pairings', { method: 'POST', body: { extra: true } }), 400, 'INVALID');
    expectError(await api.raw('/v1/pairings', { method: 'POST', body: [] }), 400, 'INVALID');
  });
});

test('S14 strict input validation across endpoints', { timeout: 60000 }, async t => {
  await withService(t, async ({ dir, api }) => {
    expectError(await api.raw('/v1/pairings', { method: 'POST', body: { extra: true } }), 400, 'INVALID');
    expectError(await api.raw('/v1/pairings', { method: 'POST', body: [] }), 400, 'INVALID');
    expectError(await api.raw('/v1/pairings', { method: 'POST', body: 'null' }), 400, 'INVALID');

    const key = newPhoneKey();
    const invite = await api.request('/v1/pairings', 'POST', {});
    const base = pairBody(invite, invite.code, key);

    // extra field / wrong platform / bad key length / bad hex case / bad signature length / bad name
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, extra: 1 } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, platform: 'desktop' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, publicKey: base.publicKey.slice(0, 128) } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, publicKey: '05' + base.publicKey.slice(2) } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, publicKey: base.publicKey.toUpperCase() } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, signature: base.signature.slice(0, 126) } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, signature: base.signature.toUpperCase() } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, code: '1234567' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, code: 'abcdefgh' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, name: ' 前导空格' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, name: '尾随空格 ' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, name: '换\n行' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, name: '双向\u202e覆盖' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, name: 'a'.repeat(97) } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, name: '' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, inviteId: 42 } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: { ...base, platform: 'android\n' } }), 400, 'INVALID');

    // 96-byte name is accepted
    const maxName = '名'.repeat(32); // 96 UTF-8 bytes
    assert.equal(Buffer.byteLength(maxName, 'utf8'), 96);
    const okBody = pairBody(invite, invite.code, key, { name: maxName });
    const accepted = await api.request('/v1/device/pair', 'POST', okBody);
    assert.equal(accepted.status, 'pending');

    // decision body validation
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: true } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: 'abc' } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: key.fingerprint.toUpperCase() } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: false, fingerprint: key.fingerprint } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: key.fingerprint, extra: 1 } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/pairings/${invite.inviteId}/decision`, { method: 'POST', body: { allow: 'yes', fingerprint: key.fingerprint } }), 400, 'INVALID');
    const device = (await api.request(`/v1/pairings/${invite.inviteId}/decision`, 'POST', { allow: true, fingerprint: key.fingerprint })).device;

    // challenge validation
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: { fingerprint: 'abc' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: { fingerprint: key.fingerprint.toUpperCase() } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: { fingerprint: key.fingerprint, extra: 1 } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/challenge', { method: 'POST', body: {} }), 400, 'INVALID');

    // prove validation
    const ch = await api.request('/v1/device/challenge', 'POST', { fingerprint: key.fingerprint });
    const proof = proveBodyFor(ch, key);
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, generation: 0 } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, generation: '1' } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, nonce: ch.nonce.slice(0, 62) } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, nonce: ch.nonce.toUpperCase() } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, signature: proof.signature.slice(0, 126) } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, deviceId: 'desktop' } }), 401, 'UNAUTHORIZED');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, extra: 1 } }), 400, 'INVALID');
    expectError(await api.raw('/v1/device/prove', { method: 'POST', body: { ...proof, deviceId: '' } }), 400, 'INVALID');
    // the malformed attempts above consumed nothing; the original challenge still works
    assert.deepEqual(await api.request('/v1/device/prove', 'POST', proof), { deviceId: device.id, generation: 1 });

    // revoke validation
    expectError(await api.raw(`/v1/devices/${device.id}/revoke`, { method: 'POST', body: { expectedGeneration: 0 } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/devices/${device.id}/revoke`, { method: 'POST', body: { expectedGeneration: -1 } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/devices/${device.id}/revoke`, { method: 'POST', body: { expectedGeneration: '1' } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/devices/${device.id}/revoke`, { method: 'POST', body: { expectedGeneration: 1, extra: 1 } }), 400, 'INVALID');
    expectError(await api.raw(`/v1/devices/${device.id}/revoke`, { method: 'POST', body: {} }), 400, 'INVALID');

    // list endpoints reject wrong methods
    const wrongMethod = await api.raw('/v1/devices', { method: 'POST', body: {} });
    assert.ok(wrongMethod.status === 405 || wrongMethod.status === 404, `unexpected status ${wrongMethod.status}`);

    // responses keep the local middleware's no-store header
    const page = await api.raw('/v1/devices');
    assert.equal(page.status, 200);
    assert.equal(page.cacheControl, 'no-store');
    assert.equal(page.text.includes(key.fingerprint), true, 'fingerprint is part of the device view');
    assert.equal(page.text.includes(key.publicKeyHex), false, 'raw public key is never returned');
    assert.equal(page.text.includes('"code"'), false);
    // DB does not contain the plaintext code after confirmation
    await api.stop();
    const bytes = await readProfileBytes(dir);
    assert.equal(bytes.includes(Buffer.from(invite.code)), false);
  });
});

test('S14 invitation rotation replaces the old code and pending candidate', { timeout: 60000 }, async t => {
  await withService(t, async ({ api }) => {
    const key = newPhoneKey();
    const first = await api.request('/v1/pairings', 'POST', {});
    const firstBody = pairBody(first, first.code, key);
    await api.request('/v1/device/pair', 'POST', firstBody);
    // new code while a candidate is pending replaces both
    const second = await api.request('/v1/pairings', 'POST', {});
    assert.notEqual(second.inviteId, first.inviteId);
    const page = await api.request('/v1/devices');
    assert.equal(page.pending, null);
    assert.deepEqual(page.invitation, { inviteId: second.inviteId, expiresAt: second.expiresAt });
    expectError(await api.raw('/v1/device/pair', { method: 'POST', body: firstBody }), 401, 'UNAUTHORIZED');
    expectError(await api.raw(`/v1/pairings/${first.inviteId}/decision`, { method: 'POST', body: { allow: true, fingerprint: key.fingerprint } }), 409, 'REVISION_CONFLICT');
    // the new invitation can still be paired with the same key
    const secondBody = pairBody(second, second.code, key);
    const accepted = await api.request('/v1/device/pair', 'POST', secondBody);
    assert.equal(accepted.fingerprint, key.fingerprint);
    const device = (await api.request(`/v1/pairings/${second.inviteId}/decision`, 'POST', { allow: true, fingerprint: key.fingerprint })).device;
    assert.equal(device.generation, 1);
  });
});

// No providers: the test itself claims the job, no model can be launched.
test('phone commands bind intent, consume proof once and durably deduplicate send / stop', async () => {
  const box = await sandbox();
  let api = await launch(box.dir, true);
  try {
    const key = newPhoneKey();
    const { device } = await pairDevice(api,key);
    const lanes = () => api.request('/v1/device/lanes');
    const lane = async () => (await lanes()).find(l=>l.channelId==='general' && l.partnerId==='codex');
    async function signed(intent, expired=false) {
      const ch = await api.request('/v1/device/challenge','POST',{fingerprint:key.fingerprint});
      if (expired) ch.expiresAt = Date.now()-5;
      const { requestId,channelId,partnerId,version,action,runId,text }=intent;
      const digest = sha256hex(JSON.stringify([ch.deviceId,ch.generation,requestId,channelId,partnerId,version,action,runId,text]));
      const signature = signHex(key.privateKey,['Tellurion/phone-write/v1',ch.nonce,ch.expiresAt,digest].join('\n'));
      return {...ch, requestId,channelId,partnerId,version,action,runId,text,signature};
    }
    const write = body => api.raw('/v1/device/write',{method:'POST',body});
    // S325a: a phone holding a stale lane cannot restart work, even after restoration.
    const lab = async () => (await lanes()).find(l=>l.channelId==='lab' && l.partnerId==='codex');
    const stale = {...await lab(),requestId:randomUUID(),action:'send',text:'archived'};
    assert.ok(stale.version);
    await api.request('/v1/teams/lab','PATCH',{requestId:randomUUID(),archived:true});
    assert.equal(await lab(),undefined);
    assert.equal((await write(await signed(stale))).status,409);
    await api.request('/v1/teams/lab','PATCH',{requestId:randomUUID(),archived:false});
    assert.notEqual((await lab()).version,stale.version);
    assert.equal((await write(await signed(stale))).status,409);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    const first = {...await lane(),requestId:randomUUID(),action:'send',text:'离线测试 💡\n"one"'};
    assert.ok(first.version);
    assert.equal((await api.raw('/v1/device/lanes',{token:null})).status,401);
    for (const change of [{text:'different'},{action:'stop',text:'',runId:'x'},{channelId:'other'},
      {partnerId:'claude'},{version:'0'.repeat(64)},{requestId:randomUUID()},{generation:9},{expiresAt:Date.now()+10000}]) {
      const rejected=await write({...await signed(first),...change});
      assert.equal(rejected.status,401);
    }
    assert.equal((await write(await signed(first,true))).status,401);
    assert.equal((await write(await signed({...first,channelId:'not-a-team'}))).status,409);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    const older=await signed(first), fresh=await signed(first);
    assert.equal((await write(older)).status,401);
    const two=await Promise.all([write(fresh),write(fresh)]);
    assert.deepEqual(two.map(r=>r.status).sort(),[200,401]);
    assert.equal(two.find(r=>r.status===200).body.duplicate,false);
    // Lost ACK, fresh proof. Reuse of an id with a changed payload is not a retry.
    assert.equal((await write(await signed(first))).body.duplicate,true);
    assert.equal((await write(await signed({...first,text:'changed'}))).status,409);
    assert.equal((await write(await signed({...first,requestId:randomUUID()}))).status,409);
    const run = await api.request('/v1/internal/claim','POST',{});
    const stop = {...await lane(),requestId:randomUUID(),action:'stop',text:''};
    assert.ok(stop.runId && stop.runId===run.runId);
    assert.equal((await write(await signed({...stop,runId:randomUUID()}))).status,409);
    const queue = {...first,...await lane(),requestId:randomUUID(),text:'next'};
    assert.equal((await write(await signed(queue))).status,200);
    assert.equal((await write(await signed(stop))).status,409);
    const updated = {...stop,...await lane(),requestId:randomUUID()};
    const stopped = await write(await signed(updated));
    assert.deepEqual(stopped.body,{requestId:updated.requestId,duplicate:false});
    // A signed phone stop targets only the selected run. The next item must
    // survive and replaying the stop must not cancel the newly claimed run.
    const afterStop=(await api.request('/v1/channels/general/activities')).find(a=>a.partnerId==='codex');
    assert.equal(afterStop.runId,run.runId);
    assert.equal(afterStop.steps.at(-1),'interrupted.user');
    assert.equal(afterStop.queued,1);
    const following=await api.request('/v1/internal/claim','POST',{});
    assert.equal(following.runId,afterStop.queue[0].runId);
    assert.equal(following.requestId,'phone-'+queue.requestId);
    assert.equal(following.text,queue.text);
    assert.equal((await write(await signed(updated))).body.duplicate,true);
    assert.equal((await lane()).runId,following.runId);
    await api.request('/v1/internal/runs/'+following.runId,'POST',{phase:'completed',steps:[],text:'done'});
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    const next = {...first,...await lane(),requestId:randomUUID(),text:'new turn'};
    assert.equal((await write(await signed(next))).status,200);
    const newRun = await api.request('/v1/internal/claim','POST',{});
    assert.equal((await write(await signed(updated))).body.duplicate,true);
    assert.equal((await write(await signed({...updated,requestId:randomUUID()}))).status,409);
    assert.equal((await lane()).runId,newRun.runId);
    const pending=await signed({...first,...await lane(),requestId:randomUUID()});
    await api.stop();
    api=await launch(box.dir,true);
    assert.equal((await write(pending)).status,401);
    for (const old of [first,queue,updated,next]) assert.equal((await write(await signed(old))).body.duplicate,true);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    const beforeRevoke=await signed({...first,...await lane(),requestId:randomUUID()});
    await api.request('/v1/devices/'+device.id+'/revoke','POST',{expectedGeneration:device.generation});
    assert.equal((await write(beforeRevoke)).status,401);
    await pairDevice(api,key);
    assert.equal((await write(beforeRevoke)).status,401);
    assert.equal((await write(await signed(first))).status,409);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
  } finally {
    await api.stop();
    await box.cleanup();
  }
});

test('phone decisions commit once with the complete approval identity. No paths, commands, diff or control cards leave the service', async () => {
  const box=await sandbox();
  let api=await launch(box.dir,true);
  try {
    const key=newPhoneKey();
    const {device}=await pairDevice(api,key);
    const channelId='general', partnerId='codex';
    await api.request('/v1/channels/general/messages','POST',{requestId:randomUUID(),recipientIds:[partnerId],text:'local'});
    const {runId}=await api.request('/v1/internal/claim','POST',{});
    const lane=async()=> (await api.request('/v1/device/lanes')).find(l=>l.runId===runId);
    const panel=async()=> (await api.request('/v1/channels/general/collaboration')).approvals;
    const create=async(operation='command',ttl=60000)=>{
      const callId=randomUUID();
      const summary=operation==='command'?'执行命令\ngit status\n\n工作目录：PRIVATE_TOKEN\n\n工作目录：D:/user/PRIVATE_PATH':'**新增/覆写文件** PRIVATE_FILENAME\n\nPRIVATE_DIFF';
      const proposal={runId,callId,operation,summary,resourceVersion:sha256hex(runId+':'+callId),expiresAt:Date.now()+ttl};
      await api.request('/v1/internal/approvals/propose','POST',proposal);
      const {approvals,version}=await lane();
      const approval=approvals.find(a=>a.id===callId);
      assert.ok(approval);
      assert.equal(approval.summaryHash,sha256hex(JSON.stringify([operation,summary])));
      assert.equal(approval.hint,operation==='command'?'command':'write');
      assert.doesNotMatch(JSON.stringify(approvals),/PRIVATE|git status|工作目录|D:\//);
      return {approval,version,runId,channelId,partnerId,action:'allow',text:'',requestId:randomUUID()};
    };
    const signed=async q=>{
      const ch=await api.request('/v1/device/challenge','POST',{fingerprint:key.fingerprint});
      const a=q.approval;
      const base=[ch.deviceId,ch.generation,q.requestId,q.channelId,q.partnerId,q.version,q.action,q.runId,q.text];
      const hash=sha256hex(JSON.stringify([base,a.id,a.operation,a.resourceVersion,a.summaryHash,a.expiresAt,a.hint]));
      const signature=signHex(key.privateKey,['Tellurion/phone-write/v1',ch.nonce,ch.expiresAt,hash].join('\n'));
      return {...ch,...q,signature};
    };
    const write=body=>api.raw('/v1/device/write',{method:'POST',body});
    const desktop=q=>api.raw('/v1/approvals/'+q.approval.id+'/decision',{method:'POST',body:{
      requestId:randomUUID(),allowed:false,resourceVersion:q.approval.resourceVersion}});
    const controlId=randomUUID();
    await api.request('/v1/internal/control/propose','POST',{runId,callId:controlId,operation:'desktop_keys',summary:'private keys',
      resourceVersion:sha256hex(controlId),expiresAt:Date.now()+30000});
    assert.equal((await lane()).approvals,undefined);
    const first=await create(), second=await create('file_edit');
    assert.equal((await lane()).approvals.length,2);
    for(const patch of [{id:controlId},{operation:'desktop_keys'},{hint:'test'},{summaryHash:'0'.repeat(64)},
      {expiresAt:first.approval.expiresAt+1},{resourceVersion:'1'.repeat(64)}]){
      const changed={...first.approval,...patch};
      assert.equal((await write({...await signed(first),approval:changed})).status,401);
      assert.equal((await write(await signed({...first,approval:changed}))).status,409);
    }
    assert.equal((await write({...await signed(first),action:'deny'})).status,401);
    assert.equal((await write(await signed({...first,runId:randomUUID()}))).status,409);
    assert.equal((await write(await signed({...first,version:'f'.repeat(64)}))).status,409);
    const stale=await signed(first),fresh=await signed(first);
    assert.equal((await write(stale)).status,401);
    const duplicates=await Promise.all([write(fresh),write(fresh)]);
    assert.deepEqual(duplicates.map(x=>x.status).sort(),[200,401]);
    assert.equal((await write(await signed(first))).body.duplicate,true);
    assert.equal((await write(await signed({...first,action:'deny'}))).status,409);
    assert.equal((await desktop(first)).status,409);
    assert.deepEqual((await lane()).approvals.map(a=>a.id),[second.approval.id]);
    const rejected={...second,action:'deny'};
    assert.equal((await write(await signed(rejected))).status,200);
    assert.equal((await lane()).approvals,undefined);
    assert.deepEqual((await panel()).map(a=>a.id),[controlId]);
    const old=await create();
    const late=await signed(old);
    assert.equal((await desktop(old)).status,200);
    assert.equal((await write(late)).status,409);
    assert.equal((await lane()).approvals,undefined);
    const race=await create();
    const proof=await signed(race);
    assert.deepEqual((await Promise.all([desktop(race),write(proof)])).map(r=>r.status).sort(),[200,409]);
    const dead=await create('file_edit',900);
    const expired=await signed(dead);
    await new Promise(resolve=>setTimeout(resolve,950));
    assert.equal((await write(expired)).status,409);
    assert.equal((await lane()).approvals,undefined);
    const unpaired=await create();
    const oldProof=await signed(unpaired);
    await api.request('/v1/devices/'+device.id+'/revoke','POST',{expectedGeneration:device.generation});
    assert.equal((await write(oldProof)).status,401);
    assert.equal((await desktop(unpaired)).status,200);
  } finally {
    await api.stop();
    await box.cleanup();
  }
});

test('S340 binds an inbox decision to its team, version, action and actual device across races and restart',async()=>{
  const box=await sandbox();
  let api=await launch(box.dir,true);
  const {DatabaseSync}=await import('node:sqlite');
  const sql=fn=>{
    const db=new DatabaseSync(join(box.dir,'tellurion.sqlite'));
    try {db.exec('PRAGMA busy_timeout=3000');return fn(db);} finally {db.close();}
  };
  try {
    const key=newPhoneKey(), second=newPhoneKey();
    const {device}=await pairDevice(api,key);
    await pairDevice(api,second);
    sql(db=>db.exec(`
      INSERT INTO question(id,channel_id,partner_id,body,state,kind) VALUES
        ('a','general','codex','choose','open','question'),
        ('b','general','codex','dismiss me','open','question'),
        ('c','general','codex','notice','open','duty_note'),
        ('d','general','codex','proposal','open','task_change'),
        ('e','lab','codex','archive','open','question'),
        ('f','general','codex','two devices','open','question'),
        ('g','general','codex','race','open','question'),
        ('h','general','codex','revoke','open','question');
      INSERT INTO round_summary(channel_id,round_id,version,body,created_at,message_id,range_start_seq,range_end_seq)
        VALUES('general','first',1,'earlier',1,'m1',1,1),('general','next',1,'next summary',2,'m2',1,1);
    `));
    const inbox=async(channel='general')=>(await api.request('/v1/device/inbox/'+channel)).items;
    const intent=async(body,action,channelId='general')=>{
      const {version,id}=(await inbox(channelId)).find(c=>c.body===body);
      return {action,channelId,version,card:{room:sha256hex('tellurion-room\0'+channelId).slice(0,24),id},
        requestId:randomUUID(),partnerId:'',runId:'',text:action==='answer'?'直接回复 🐋':''};
    };
    const signed=async(q,k=key,expired=false)=>{
      const ch=await api.request('/v1/device/challenge','POST',{fingerprint:k.fingerprint});
      if(expired) ch.expiresAt=Date.now()-1;
      const base=[ch.deviceId,ch.generation,q.requestId,q.channelId,q.partnerId,q.version,q.action,q.runId,q.text];
      const digest=sha256hex(JSON.stringify([base,q.card.room,q.card.id]));
      const signature=signHex(k.privateKey,['Tellurion/phone-write/v1',ch.nonce,ch.expiresAt,digest].join('\n'));
      return {...ch,...q,signature};
    };
    const write=body=>api.raw('/v1/device/write',{method:'POST',body});
    const count=()=>sql(db=>db.prepare("SELECT COUNT(*) n FROM message WHERE text='直接回复 🐋'").get().n);
    const next=await intent('next summary','readSummary');
    const note=await intent('notice','ackNote');
    const no=await intent('dismiss me','dismiss');
    const yes=await intent('choose','answer');
    assert.equal((await api.raw('/v1/device/inbox/general',{token:null})).status,401);
    assert.equal((await write(await signed(yes,key,true))).status,401);
    for (const edit of [{text:'new'},{channelId:'lab'},{version:'f'.repeat(64)},
        {card:{...yes.card,id:'f'.repeat(64)}},{card:{...yes.card,room:'e'.repeat(24)}}]) {
      assert.equal((await write({...await signed(yes),...edit})).status,401);
    }
    for (const wrong of [{...yes,channelId:'lab'},{...yes,version:'0'.repeat(64)},
      {...yes,card:no.card},{...yes,card:{...yes.card,room:'e'.repeat(24)}},
      {...note,action:'dismiss'},{...next,action:'ackNote'},await intent('proposal','answer')]) {
      assert.equal((await write(await signed(wrong))).status,409);
    }
    assert.equal(count(),0);
    const old=await intent('archive','answer','lab');
    await api.request('/v1/teams/lab','PATCH',{requestId:randomUUID(),archived:true});
    assert.equal((await write(await signed(old))).status,409);
    await api.request('/v1/teams/lab','PATCH',{requestId:randomUUID(),archived:false});
    assert.equal((await write(await signed(old))).status,409);
    for (const q of [next,note,no]) {
      assert.equal((await write(await signed(q))).body.duplicate,false);
      assert.equal((await write(await signed(q))).body.duplicate,true);
      assert.equal((await write(await signed({...q,requestId:randomUUID()}))).status,409);
    }
    assert.deepEqual((await inbox()).filter(i=>i.kind==='summary').map(i=>i.body),['earlier']);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    const once=await intent('two devices','dismiss');
    const race=await Promise.all([signed(once),signed({...once,requestId:randomUUID()},second)]);
    assert.deepEqual((await Promise.all(race.map(write))).map(v=>v.status).sort(),[200,409]);
    const phone=await signed(await intent('race','dismiss'));
    const desktop=()=>api.raw('/v1/questions/g/answer',{method:'POST',body:{requestId:randomUUID(),reply:null}});
    assert.deepEqual((await Promise.all([desktop(),write(phone)])).map(r=>r.status).sort(),[200,409]);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    assert.equal((await write(await signed(yes))).body.duplicate,false);
    assert.equal((await write(await signed(yes))).body.duplicate,true);
    assert.equal((await write(await signed({...yes,text:'different'}))).status,409);
    assert.equal(count(),1);
    sql(db=>{
      const q=db.prepare("SELECT m.device_id,r.partner_id FROM message m JOIN recipient r ON r.message_id=m.id WHERE text=?").all(yes.text);
      assert.equal(q.length,1);
      assert.equal(q[0].device_id,device.id);
      assert.equal(q[0].partner_id,'codex');
      for(const cmd of [next,note,no,yes]) assert.equal(db.prepare('SELECT device_id FROM event WHERE request_id=?').get('phone-'+cmd.requestId).device_id,device.id);
    });
    const claim=await api.request('/v1/internal/claim','POST',{});
    assert.ok(claim?.runId);
    assert.equal(await api.request('/v1/internal/claim','POST',{}),null);
    await api.stop();
    api=await launch(box.dir,true);
    for (const q of [next,note,no,yes]) assert.equal((await write(await signed(q))).body.duplicate,true);
    assert.equal(count(),1);
    const revoked=await signed(await intent('revoke','answer'));
    await api.request('/v1/devices/'+device.id+'/revoke','POST',{expectedGeneration:device.generation});
    assert.equal((await write(revoked)).status,401);
    assert.equal(count(),1);
  } finally {await api.stop(); await box.cleanup();}
});
