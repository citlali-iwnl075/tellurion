// S71: attachment pipeline end to end through protocol/local.mjs (startLocal) against the real
// built Rust service, synthetic temp profile only:
//   POST /v1/attachments -> uploadBlob -> POST messages (attachments) -> GET messages
//   -> attachmentContent (GET .../content) returns the exact original bytes.
// Plus the three failures: sha256 mismatch, oversize blob, binding one attachment to a second
// message. Complements service/tests/attachments.mjs (raw HTTP layer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const root = fileURLToPath(new URL('../target', import.meta.url));
const exe = serviceExe();
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

async function setup(t) {
  const dir = await mkdtemp(join(root, 'attlocal-'));
  let client;
  t.after(async () => {
    await client?.stop();
    if (dirname(dir) === root) await rm(dir, { recursive: true, maxRetries: 3 });
  });
  client = await startLocal(exe, dir, { demo: true });
  return { dir, client };
}

async function errorOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

test('local.mjs: upload metadata + blob, send with attachments, read back metadata and exact bytes', async (t) => {
  const { client } = await setup(t);

  const textBytes = Buffer.from('第二季营收报告\n营业收入 2,345 万元\n', 'utf8');
  const excerpt = '第二季营收报告 营业收入 2,345 万元';
  const excerptChars = [...excerpt].length;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

  // 1) metadata POST, then raw-bytes uploadBlob.
  const txtMeta = await client.request('/v1/attachments', 'POST', {
    name: '第二季 报告.txt',
    mime: 'text/plain',
    bytes: textBytes.length,
    sha256: sha256(textBytes),
    textExcerpt: excerpt,
    excerptChars,
  });
  assert.match(txtMeta.id, /^att-[0-9a-f-]{36}$/);
  assert.deepEqual(await client.uploadBlob(`/v1/attachments/${txtMeta.id}/blob`, textBytes), { id: txtMeta.id });

  const pngMeta = await client.request('/v1/attachments', 'POST', {
    name: '图表 1.png',
    mime: 'image/png',
    bytes: png.length,
    sha256: sha256(png),
  });
  assert.deepEqual(await client.uploadBlob(`/v1/attachments/${pngMeta.id}/blob`, png), { id: pngMeta.id });

  // 2) send the message with attachments; empty text is allowed.
  const sent = await client.request('/v1/channels/general/messages', 'POST', {
    requestId: 's71-local-1',
    text: '',
    attachments: [txtMeta.id, pngMeta.id],
  });
  const message = sent.message;
  assert.equal(message.text, '');
  assert.deepEqual(message.attachments, [
    { id: txtMeta.id, name: '第二季 报告.txt', mime: 'text/plain', bytes: textBytes.length, kind: 'file', textChars: excerptChars },
    { id: pngMeta.id, name: '图表 1.png', mime: 'image/png', bytes: png.length, kind: 'image' },
  ]);
  assert.equal('textChars' in message.attachments[1], false);
  assert.equal('textExcerpt' in message.attachments[0], false);

  // 3) GET messages returns the same attachment metadata (and never the excerpt text).
  const page = await client.request('/v1/channels/general/messages?limit=20');
  const listed = page.items.find((m) => m.id === message.id);
  assert.ok(listed, 'sent message is in the page');
  assert.deepEqual(listed.attachments, message.attachments);
  assert.equal(JSON.stringify(page).includes('textExcerpt'), false);
  assert.equal(JSON.stringify(page).includes('第二季营收报告'), false);

  // 4) GET content via attachmentContent returns byte-identical copies of the originals.
  const gotText = await client.attachmentContent(txtMeta.id);
  assert.ok(gotText instanceof Uint8Array);
  assert.equal(Buffer.compare(Buffer.from(gotText), textBytes), 0);
  const gotPng = await client.attachmentContent(pngMeta.id);
  assert.equal(Buffer.compare(Buffer.from(gotPng), png), 0);

  // 4b) attachmentMeta (GET /v1/attachments/{id}) returns only id, name, mime and bytes.
  assert.deepEqual(await client.attachmentMeta(txtMeta.id), {
    id: txtMeta.id,
    name: '第二季 报告.txt',
    mime: 'text/plain',
    bytes: textBytes.length,
  });
  assert.deepEqual(await client.attachmentMeta(pngMeta.id), {
    id: pngMeta.id,
    name: '图表 1.png',
    mime: 'image/png',
    bytes: png.length,
  });

  // 5) Idempotent replay of the same requestId returns the same message and binds nothing twice.
  const replay = await client.request('/v1/channels/general/messages', 'POST', {
    requestId: 's71-local-1',
    text: '',
    attachments: [txtMeta.id, pngMeta.id],
  });
  assert.equal(replay.message.id, message.id);
  assert.deepEqual(replay.message.attachments, message.attachments);
});

test('local.mjs failure codes: sha mismatch, oversize blob, re-binding an attachment to a second message', async (t) => {
  const { client } = await setup(t);

  // ---- sha256 mismatch: the uploaded bytes are not the bytes the metadata declared.
  const bytes = Buffer.from('sha mismatch body', 'utf8');
  const wrongMeta = await client.request('/v1/attachments', 'POST', {
    name: 'note.txt',
    mime: 'text/plain',
    bytes: bytes.length,
    sha256: sha256(Buffer.from('something else')),
  });
  const mismatch = await errorOf(client.uploadBlob(`/v1/attachments/${wrongMeta.id}/blob`, bytes));
  assert.equal(mismatch.message, 'INVALID');
  assert.equal(mismatch.status, 400);
  // The refused blob is never served.
  const missing = await errorOf(client.attachmentContent(wrongMeta.id));
  assert.equal(missing.message, 'NOT_FOUND');
  assert.equal(missing.status, 404);

  // ---- attachmentMeta: an unknown id is NOT_FOUND (404); a malformed id never leaves the process.
  const noMeta = await errorOf(client.attachmentMeta('att-00000000-0000-0000-0000-000000000000'));
  assert.equal(noMeta.message, 'NOT_FOUND');
  assert.equal(noMeta.status, 404);
  const badMeta = await errorOf(client.attachmentMeta('../etc/passwd'));
  assert.equal(badMeta.message, 'Invalid local path');
  assert.equal(badMeta.status, undefined);

  // ---- oversize: 20 MiB + 1 MiB + 2 bytes exceeds the blob route body limit (20 MiB + 1 MiB).
  const huge = Buffer.alloc(20 * 1024 * 1024 + 1024 * 1024 + 2, 0x41);
  const hugeMeta = await client.request('/v1/attachments', 'POST', {
    name: 'huge.txt',
    mime: 'text/plain',
    bytes: 20 * 1024 * 1024,
    sha256: sha256(bytes),
  });
  const over = await errorOf(client.uploadBlob(`/v1/attachments/${hugeMeta.id}/blob`, huge));
  assert.equal(over.message, 'TOO_LARGE');
  assert.equal(over.status, 413);

  // A metadata declaration over 20 MiB is refused before any blob is uploaded.
  const declared = await errorOf(
    client.request('/v1/attachments', 'POST', {
      name: 'huge.txt',
      mime: 'text/plain',
      bytes: 20 * 1024 * 1024 + 1,
      sha256: sha256(bytes),
    }),
  );
  assert.equal(declared.message, 'INVALID');
  assert.equal(declared.status, 400);

  // ---- re-binding: one attachment cannot be attached to a second message.
  const onceMeta = await client.request('/v1/attachments', 'POST', {
    name: 'once.txt',
    mime: 'text/plain',
    bytes: bytes.length,
    sha256: sha256(bytes),
  });
  await client.uploadBlob(`/v1/attachments/${onceMeta.id}/blob`, bytes);
  const first = await client.request('/v1/channels/general/messages', 'POST', {
    requestId: 's71-local-rebind-1',
    text: 'first',
    attachments: [onceMeta.id],
  });
  assert.equal(first.message.attachments[0].id, onceMeta.id);

  const rebind = await errorOf(
    client.request('/v1/channels/general/messages', 'POST', {
      requestId: 's71-local-rebind-2',
      text: 'second',
      attachments: [onceMeta.id],
    }),
  );
  assert.equal(rebind.message, 'INVALID');
  assert.equal(rebind.status, 400);

  // Replaying the first request id is still idempotent (not a re-bind).
  const replay = await client.request('/v1/channels/general/messages', 'POST', {
    requestId: 's71-local-rebind-1',
    text: 'first',
    attachments: [onceMeta.id],
  });
  assert.equal(replay.message.id, first.message.id);
  assert.equal(replay.message.attachments[0].id, onceMeta.id);
});
