// S63: attachment routes end to end against the built service (synthetic data only).
// Covers POST /v1/attachments, PUT /v1/attachments/{id}/blob, GET /v1/attachments/{id}/content,
// SendMessage.attachments rules and attachments in messages / events reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';
import { serviceExe } from './support/exe.mjs';

const target = fileURLToPath(new URL('../target/', import.meta.url));
const executable = serviceExe();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

async function boot() {
  const dir = await mkdtemp(join(target, 'attachments-test-'));
  const child = spawn(executable, [dir, '--demo'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  child.stdin.on('error', () => {});
  const exited = once(child, 'close').catch(() => []);
  const lines = createInterface({ input: child.stdout });
  let host;
  let token;
  try {
    const secret = randomBytes(32).toString('hex');
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(15000) });
    child.stdin.write(secret + '\n');
    const first = await ready;
    const { port, protocol } = JSON.parse(first[0]);
    assert.equal(protocol, 1);
    host = '127.0.0.1:' + port;
    const session = await fetch(`http://${host}/v1/session`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + secret },
    });
    assert.equal(session.status, 200);
    token = (await session.json()).token;
  } catch (error) {
    lines.close();
    child.kill();
    throw error;
  }
  async function stop() {
    lines.close();
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 3000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  async function raw(path, { method = 'GET', body, headers = {} } = {}) {
    return fetch(`http://${host}${path}`, {
      method,
      body,
      headers: { Authorization: 'Bearer ' + token, ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    });
  }
  async function api(path, method = 'GET', body) {
    const res = await raw(path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  }
  const uploadMeta = (meta) => api('/v1/attachments', 'POST', meta);
  const putBlob = (id, bytes, contentType = 'application/octet-stream') =>
    raw(`/v1/attachments/${id}/blob`, { method: 'PUT', body: bytes, headers: { 'Content-Type': contentType } });
  const send = (body) => api('/v1/channels/general/messages', 'POST', body);
  const storedBlob = (sha) => join(dir, 'attachments', sha.slice(0, 2), sha);
  const strayFiles = async () =>
    (await walk(join(dir, 'attachments'))).filter((p) => !/^[0-9a-f]{64}$/.test(basename(p)));
  async function addAttachment(name, bytes, extra = {}) {
    const meta = await uploadMeta({ name, mime: 'text/plain', bytes: bytes.length, sha256: sha256(bytes), ...extra });
    assert.equal(meta.status, 200, JSON.stringify(meta.data));
    const put = await putBlob(meta.data.id, bytes);
    assert.equal(put.status, 200, JSON.stringify(await put.clone().json().catch(() => null)));
    return meta.data.id;
  }
  return { dir, api, raw, uploadMeta, putBlob, send, storedBlob, strayFiles, addAttachment, stop };
}

test('attachment upload, content headers, empty-text send and readback', async () => {
  const svc = await boot();
  try {
    const content = Buffer.from('第一季营收报告\n营业收入 1,234 万元\n', 'utf8');
    const excerpt = '第一季营收报告 营业收入 1,234 万元';
    const excerptChars = [...excerpt].length;
    const txtSha = sha256(content);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const pngSha = sha256(png);

    const meta = await svc.uploadMeta({
      name: '季度 报告.txt',
      mime: 'text/plain',
      bytes: content.length,
      sha256: txtSha,
      textExcerpt: excerpt,
      excerptChars,
    });
    assert.equal(meta.status, 200, JSON.stringify(meta.data));
    const txtId = meta.data.id;
    assert.match(txtId, /^att-[0-9a-f-]{36}$/);

    // Nothing is served before the blob arrives.
    assert.equal((await svc.raw(`/v1/attachments/${txtId}/content`)).status, 404);

    // Wrong content type on the blob route is refused.
    const wrongType = await svc.putBlob(txtId, content, 'text/plain');
    assert.equal(wrongType.status, 400);
    assert.equal((await wrongType.json()).code, 'INVALID');

    // Bytes that do not match the declared sha256 are refused and leave no temp files.
    const wrongSha = await svc.putBlob(txtId, Buffer.alloc(content.length, 0x41));
    assert.equal(wrongSha.status, 400);
    assert.equal((await wrongSha.json()).code, 'INVALID');
    await assert.rejects(readFile(svc.storedBlob(txtSha)));
    assert.deepEqual(await svc.strayFiles(), []);

    // A body shorter than the declared size is refused too.
    const short = await svc.putBlob(txtId, content.subarray(1));
    assert.equal(short.status, 400);
    assert.equal((await short.json()).code, 'INVALID');

    // Correct bytes land at attachments/<sha[..2]>/<sha>.
    const uploaded = await svc.putBlob(txtId, content);
    assert.equal(uploaded.status, 200);
    assert.deepEqual(await uploaded.json(), { id: txtId });
    assert.deepEqual(await readFile(svc.storedBlob(txtSha)), content);
    assert.deepEqual(await svc.strayFiles(), []);

    // Content route: raw bytes plus hardening headers.
    const contentRes = await svc.raw(`/v1/attachments/${txtId}/content`);
    assert.equal(contentRes.status, 200);
    assert.equal(contentRes.headers.get('content-type'), 'application/octet-stream');
    assert.equal(contentRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      contentRes.headers.get('content-disposition'),
      "attachment; filename*=UTF-8''%E5%AD%A3%E5%BA%A6%20%E6%8A%A5%E5%91%8A.txt",
    );
    assert.deepEqual(Buffer.from(await contentRes.arrayBuffer()), content);

    const absent = await svc.raw('/v1/attachments/att-nope/content');
    assert.equal(absent.status, 404);
    assert.equal((await absent.json()).code, 'NOT_FOUND');

    // Metadata route (S144b): exactly id, name, mime and bytes; never the storage path or sha256.
    const metaRes = await svc.api(`/v1/attachments/${txtId}`);
    assert.equal(metaRes.status, 200, JSON.stringify(metaRes.data));
    assert.deepEqual(metaRes.data, {
      id: txtId,
      name: '季度 报告.txt',
      mime: 'text/plain',
      bytes: content.length,
    });
    assert.deepEqual(Object.keys(metaRes.data).sort(), ['bytes', 'id', 'mime', 'name']);
    assert.equal(JSON.stringify(metaRes.data).includes(txtSha), false);
    assert.equal(JSON.stringify(metaRes.data).includes('attachments/'), false);
    const absentMeta = await svc.api('/v1/attachments/att-nope');
    assert.equal(absentMeta.status, 404);
    assert.equal(absentMeta.data.code, 'NOT_FOUND');
    // The metadata row exists before the blob arrives and is served the same way.
    const pendingBytes = Buffer.from('pending meta');
    const pending = await svc.uploadMeta({
      name: '待上传.txt',
      mime: 'text/plain',
      bytes: pendingBytes.length,
      sha256: sha256(pendingBytes),
    });
    assert.equal(pending.status, 200, JSON.stringify(pending.data));
    const pendingMeta = await svc.api(`/v1/attachments/${pending.data.id}`);
    assert.equal(pendingMeta.status, 200, JSON.stringify(pendingMeta.data));
    assert.deepEqual(pendingMeta.data, {
      id: pending.data.id,
      name: '待上传.txt',
      mime: 'text/plain',
      bytes: pendingBytes.length,
    });

    // Uppercase mime from the caller is accepted and stored in the canonical lowercase form.
    const pngMeta = await svc.uploadMeta({
      name: '图片 1.png',
      mime: 'IMAGE/PNG',
      bytes: png.length,
      sha256: pngSha,
    });
    assert.equal(pngMeta.status, 200, JSON.stringify(pngMeta.data));
    const pngId = pngMeta.data.id;
    assert.equal((await svc.putBlob(pngId, png)).status, 200);

    // Empty text with attachments is allowed.
    const sent = await svc.send({ requestId: 'att-send-1', text: '', attachments: [txtId, pngId] });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    const message = sent.data.message;
    assert.equal(message.text, '');
    assert.deepEqual(message.attachments, [
      {
        id: txtId,
        name: '季度 报告.txt',
        mime: 'text/plain',
        bytes: content.length,
        kind: 'file',
        textChars: excerptChars,
      },
      { id: pngId, name: '图片 1.png', mime: 'image/png', bytes: png.length, kind: 'image' },
    ]);
    assert.equal('textChars' in message.attachments[1], false);
    assert.equal('textExcerpt' in message.attachments[0], false);

    // Messages readback carries the same metadata, never the excerpt text or blob bytes.
    const page = await svc.api('/v1/channels/general/messages?limit=20');
    assert.equal(page.status, 200, JSON.stringify(page.data));
    const listed = page.data.items.find((m) => m.id === message.id);
    assert.deepEqual(listed.attachments, message.attachments);
    assert.equal(JSON.stringify(page.data).includes('textExcerpt'), false);
    assert.equal(JSON.stringify(page.data).includes('第一季营收报告'), false);

    // Events readback carries the same metadata too.
    const events = await svc.api('/v1/events?after=0');
    assert.equal(events.status, 200, JSON.stringify(events.data));
    const event = events.data.items.find((e) => e.message && e.message.id === message.id);
    assert.ok(event, 'messageCreated event is present');
    assert.deepEqual(event.message.attachments, message.attachments);
    assert.equal(JSON.stringify(events.data).includes('textExcerpt'), false);
    assert.equal(JSON.stringify(events.data).includes('第一季营收报告'), false);

    // Replaying the same request id returns the same message and does not bind twice.
    const replay = await svc.send({ requestId: 'att-send-1', text: '', attachments: [txtId, pngId] });
    assert.equal(replay.status, 200, JSON.stringify(replay.data));
    assert.equal(replay.data.message.id, message.id);
    assert.deepEqual(replay.data.message.attachments, message.attachments);
  } finally {
    await svc.stop();
  }
});

test('attachment metadata guards, sanitized names and blob body limit', async () => {
  const svc = await boot();
  try {
    const small = Buffer.from('hello attachment');
    const smallSha = sha256(small);
    const base = { name: 'note.txt', mime: 'text/plain', bytes: small.length, sha256: smallSha };
    const reject = async (patch, label) => {
      const res = await svc.uploadMeta({ ...base, ...patch });
      assert.equal(res.status, 400, `${label}: ${JSON.stringify(res.data)}`);
      assert.equal(res.data.code, 'INVALID', label);
    };

    await reject({ mime: 'text/html' }, 'mime does not match the extension');
    await reject({ name: 'report.pdf', mime: 'text/plain' }, 'PDF extension with wrong MIME');
    await reject({ name: 'setup.exe', mime: 'application/octet-stream' }, 'unknown extension');
    await reject({ name: 'noext', mime: 'text/plain' }, 'missing extension');
    await reject({ name: '   ' }, 'blank name');
    await reject({ name: '..' }, 'dot-dot name');
    await reject({ name: 'a'.repeat(197) + '.txt' }, '201-character name');
    await reject({ sha256: 'abc' }, 'short sha');
    await reject({ sha256: smallSha.toUpperCase() }, 'uppercase sha');
    await reject({ bytes: -1 }, 'negative bytes');
    await reject({ bytes: 20 * 1024 * 1024 + 1 }, 'over 20 MiB');
    await reject({ name: 'pic.png', mime: 'image/png', textExcerpt: 'not allowed' }, 'image with an excerpt');
    await reject({ textExcerpt: 'x'.repeat(64 * 1024 + 1) }, 'excerpt over 64 KiB');

    // Boundaries that must pass: 20 MiB declared, 200-character name, 64 KiB excerpt.
    const edge = await svc.uploadMeta({
      ...base,
      bytes: 20 * 1024 * 1024,
      name: 'b'.repeat(196) + '.txt',
      textExcerpt: 'y'.repeat(64 * 1024),
      excerptChars: 64 * 1024,
    });
    assert.equal(edge.status, 200, JSON.stringify(edge.data));

    // Separators and control characters are stripped from the display name; the blob path
    // stays keyed by sha256 inside the attachments directory.
    const dirty = await svc.uploadMeta({ ...base, name: ' ../dir\\report\u0007 final.txt ' });
    assert.equal(dirty.status, 200, JSON.stringify(dirty.data));
    const dirtyId = dirty.data.id;
    assert.equal((await svc.putBlob(dirtyId, small)).status, 200);
    const dirtyRes = await svc.raw(`/v1/attachments/${dirtyId}/content`);
    assert.equal(dirtyRes.status, 200);
    assert.equal(
      dirtyRes.headers.get('content-disposition'),
      "attachment; filename*=UTF-8''..dirreport%20final.txt",
    );
    assert.deepEqual(await readFile(join(svc.dir, 'attachments', smallSha.slice(0, 2), smallSha)), small);
    assert.deepEqual(await svc.strayFiles(), []);

    // PUT to an unknown attachment id is NOT_FOUND.
    const unknown = await svc.putBlob('att-missing', small);
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).code, 'NOT_FOUND');
    const noContent = await svc.raw('/v1/attachments/att-missing/content');
    assert.equal(noContent.status, 404);

    // Binding an attachment makes both the binding and its blob immutable.
    const bound = await svc.send({ requestId: 'bind-dirty', text: '', attachments: [dirtyId] });
    assert.equal(bound.status, 200, JSON.stringify(bound.data));
    const rebind = await svc.send({ requestId: 'rebind-dirty', text: 'again', attachments: [dirtyId] });
    assert.equal(rebind.status, 400);
    assert.equal(rebind.data.code, 'INVALID');
    const rewrite = await svc.putBlob(dirtyId, small);
    assert.equal(rewrite.status, 400);
    assert.equal((await rewrite.json()).code, 'INVALID');

    // A blob above the 400 KiB JSON body limit is accepted on the blob route.
    const big = Buffer.alloc(512 * 1024, 0x61);
    const bigSha = sha256(big);
    const bigMeta = await svc.uploadMeta({
      name: 'big.txt',
      mime: 'text/plain',
      bytes: big.length,
      sha256: bigSha,
    });
    assert.equal(bigMeta.status, 200, JSON.stringify(bigMeta.data));
    const bigUp = await svc.putBlob(bigMeta.data.id, big);
    assert.equal(bigUp.status, 200, JSON.stringify(await bigUp.clone().json().catch(() => null)));
    const bigGet = await svc.raw(`/v1/attachments/${bigMeta.data.id}/content`);
    assert.equal(bigGet.status, 200);
    assert.equal((await bigGet.arrayBuffer()).byteLength, big.length);

    // A body past 20 MiB + slack is stopped by the blob route's own limit.
    const hugeMeta = await svc.uploadMeta({
      name: 'huge.txt',
      mime: 'text/plain',
      bytes: 20 * 1024 * 1024,
      sha256: smallSha,
    });
    assert.equal(hugeMeta.status, 200, JSON.stringify(hugeMeta.data));
    const over = await svc.putBlob(hugeMeta.data.id, Buffer.alloc(21 * 1024 * 1024 + 2, 0x62));
    assert.equal(over.status, 413);
    assert.equal((await over.json()).code, 'TOO_LARGE');
    assert.deepEqual(await svc.strayFiles(), []);
  } finally {
    await svc.stop();
  }
});

test('send rules: count cap, unknown or unbound ids, quotes, and one message per attachment', async () => {
  const svc = await boot();
  try {
    const ids = [];
    for (let i = 0; i < 6; i++) {
      ids.push(await svc.addAttachment(`file-${i}.txt`, Buffer.from(`attachment number ${i}`)));
    }
    const noBlobBytes = Buffer.from('never uploaded');
    const noBlob = await svc.uploadMeta({
      name: 'pending.txt',
      mime: 'text/plain',
      bytes: noBlobBytes.length,
      sha256: sha256(noBlobBytes),
    });
    assert.equal(noBlob.status, 200, JSON.stringify(noBlob.data));
    const noBlobId = noBlob.data.id;

    // Six attachments is one over the cap.
    let res = await svc.send({ requestId: 'six', text: '', attachments: ids });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'INVALID');

    // Unknown ids, duplicate ids and metadata without a blob are all refused.
    res = await svc.send({ requestId: 'unknown', text: '', attachments: ['att-unknown'] });
    assert.equal(res.status, 400);
    res = await svc.send({ requestId: 'dupe', text: '', attachments: [ids[0], ids[0]] });
    assert.equal(res.status, 400);
    res = await svc.send({ requestId: 'noblob', text: '', attachments: [noBlobId] });
    assert.equal(res.status, 400);

    // Empty text with no attachments is still refused, including a quote-only reply.
    res = await svc.send({ requestId: 'empty', text: '   ' });
    assert.equal(res.status, 400);
    const first = await svc.send({ requestId: 'first', text: 'first message', attachments: [ids[0]] });
    assert.equal(first.status, 200, JSON.stringify(first.data));
    const firstId = first.data.message.id;
    res = await svc.send({ requestId: 'quote-only', text: '', replyToId: firstId });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'INVALID');

    // The rejected sends bound nothing: the five remaining ids still bind cleanly.
    const five = await svc.send({ requestId: 'five', text: '', attachments: ids.slice(1) });
    assert.equal(five.status, 200, JSON.stringify(five.data));
    assert.equal(five.data.message.text, '');
    assert.deepEqual(five.data.message.attachments.map((a) => a.id), ids.slice(1));

    // Same request id replays the original message without binding again.
    const replay = await svc.send({ requestId: 'five', text: '', attachments: ids.slice(1) });
    assert.equal(replay.status, 200, JSON.stringify(replay.data));
    assert.equal(replay.data.message.id, five.data.message.id);
    assert.deepEqual(replay.data.message.attachments, five.data.message.attachments);

    // Each attachment binds to one message only.
    res = await svc.send({ requestId: 'again', text: 'again', attachments: [ids[1]] });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, 'INVALID');

    // A quote plus an attachment with empty text is allowed.
    const extraId = await svc.addAttachment('extra.txt', Buffer.from('extra'));
    const withQuote = await svc.send({
      requestId: 'quote-and-file',
      text: '',
      replyToId: firstId,
      attachments: [extraId],
    });
    assert.equal(withQuote.status, 200, JSON.stringify(withQuote.data));
    assert.equal(withQuote.data.message.text, '');
    assert.equal(withQuote.data.message.replyTo.id, firstId);
    assert.deepEqual(withQuote.data.message.attachments.map((a) => a.id), [extraId]);

    // The unbound row whose blob never arrived stays out of every message.
    const events = await svc.api('/v1/events?after=0');
    assert.equal(events.status, 200, JSON.stringify(events.data));
    assert.equal(JSON.stringify(events.data).includes(noBlobId), false);
  } finally {
    await svc.stop();
  }
});
