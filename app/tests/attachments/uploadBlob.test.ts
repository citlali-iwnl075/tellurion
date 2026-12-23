// @vitest-environment node
// S67: protocol/local.mjs uploadBlob sends raw bytes (never JSON.stringify'd) as application/octet-stream
// and maps every failure to a fixed code. Runs against a tiny fake service child process (no real Rust service).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocal } from '../../../protocol/local.mjs';

const FAKE_SERVICE = `
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
const secret = await new Promise((resolve) => rl.once('line', (line) => resolve(line.trim())));
rl.on('close', () => process.exit(0));
const received = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/v1/session') {
    if (req.headers.authorization !== 'Bearer ' + secret) { res.writeHead(401); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: 'test-token' }));
    return;
  }
  if (req.method === 'PUT' && url.pathname.startsWith('/v1/attachments/')) {
    const id = url.pathname.split('/')[3];
    received.push({
      id, contentType: req.headers['content-type'], authorization: req.headers.authorization,
      bodyHex: body.toString('hex'),
    });
    if (id === 'ok') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ id: 'att_1' })); return; }
    if (id === 'too_large') { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'TOO_LARGE' })); return; }
    if (id === 'not_found') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'NOT_FOUND' })); return; }
    if (id === 'unknown') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ code: 'SOMETHING_ELSE' })); return; }
    if (id === 'bad_json') { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('oops'); return; }
    if (id === 'no_id') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
    if (id === 'reset') { req.socket.destroy(); return; }
  }
  if (req.method === 'GET' && url.pathname === '/v1/received') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(received));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code: 'NOT_FOUND' }));
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  process.stdout.write(JSON.stringify({ port, protocol: 1 }) + '\\n');
});
`;

let dir = '';
let client: Awaited<ReturnType<typeof startLocal>>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'tellurion-uploadblob-'));
  const script = join(dir, 'fake-service.mjs');
  writeFileSync(script, FAKE_SERVICE, 'utf8');
  client = await startLocal(process.execPath, script);
});

afterAll(async () => {
  await client?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const raw = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xef, 0x7b, 0x22, 0x80]);

const requestAny = (path: string): Promise<unknown> =>
  (client.request as unknown as (path: string) => Promise<unknown>)(path);

async function uploadError(path: string, bytes: Uint8Array): Promise<Error & { status?: number }> {
  try {
    await client.uploadBlob(path as `/v1/attachments/${string}/blob`, bytes);
  } catch (e) {
    return e as Error & { status?: number };
  }
  throw new Error('expected uploadBlob to reject');
}

describe('local.mjs uploadBlob', () => {
  it('PUTs the exact raw bytes with application/octet-stream and the auth header, without JSON encoding', async () => {
    const created = await client.uploadBlob('/v1/attachments/ok/blob', raw);
    expect(created).toEqual({ id: 'att_1' });
    const received = (await requestAny('/v1/received')) as Array<Record<string, unknown>>;
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      id: 'ok',
      contentType: 'application/octet-stream',
      authorization: 'Bearer test-token',
      bodyHex: raw.toString('hex'),
    });
    // JSON.stringify(Buffer) would have produced {"type":"Buffer","data":[...]}: prove it did not.
    expect(received[0].bodyHex).toBe(raw.toString('hex'));
    expect(Buffer.from(String(received[0].bodyHex), 'hex').equals(raw)).toBe(true);
  });

  it('passes through the fixed server codes INVALID / NOT_FOUND / TOO_LARGE', async () => {
    for (const [id, code, status] of [
      ['too_large', 'TOO_LARGE', 413],
      ['not_found', 'NOT_FOUND', 404],
    ] as const) {
      const err = await uploadError(`/v1/attachments/${id}/blob`, raw);
      expect(err.message).toBe(code);
      expect(err.status).toBe(status);
    }
  });

  it('maps unknown codes, non-JSON errors and a missing id to UPLOAD_FAILED', async () => {
    for (const [id, status] of [
      ['unknown', 400],
      ['bad_json', 500],
      ['no_id', 200],
    ] as const) {
      const err = await uploadError(`/v1/attachments/${id}/blob`, raw);
      expect(err.message).toBe('UPLOAD_FAILED');
      expect(err.status).toBe(status);
    }
  });

  it('maps a dropped connection to UPLOAD_FAILED with status 0', async () => {
    const err = await uploadError('/v1/attachments/reset/blob', raw);
    expect(err.message).toBe('UPLOAD_FAILED');
    expect(err.status).toBe(0);
  });

  it('rejects a bad path and non-Uint8Array input before any request', async () => {
    const call = (path: string, bytes: unknown) => client.uploadBlob(path as `/v1/attachments/${string}/blob`, bytes as Uint8Array);
    await expect(call('/v1/other', raw)).rejects.toThrow('Invalid local path');
    await expect(call('/v1/attachments/ok/other', raw)).rejects.toThrow('Invalid local path');
    await expect(call('/v1/attachments/ok/blob', 'not bytes')).rejects.toThrow('INVALID');
    await expect(call('/v1/attachments/ok/blob', { 0: 1 })).rejects.toThrow('INVALID');
    const received = (await requestAny('/v1/received')) as Array<{ id: string }>;
    expect(received.map((r) => r.id)).not.toContain('other');
    // Only the earlier successful upload recorded; none of these four attempts reached the service.
    expect(received.filter((r) => r.id === 'ok')).toHaveLength(1);
  });
});
