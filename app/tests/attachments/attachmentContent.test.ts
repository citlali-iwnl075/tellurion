// @vitest-environment node
// S71: protocol/local.mjs attachmentContent(id) reads GET /v1/attachments/{id}/content as raw bytes,
// caps the body at 20 MiB and maps every failure to fixed codes (NOT_FOUND / TOO_LARGE / UNAVAILABLE).
// Runs against a tiny fake service child process (no real Rust service).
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
const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7b, 0x22]);
const hits = [];
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && url.pathname === '/v1/session') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token: 'test-token' }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/v1/hits') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(hits));
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/v1/attachments/') && url.pathname.endsWith('/content')) {
    const id = url.pathname.split('/')[3];
    hits.push({ id, auth: req.headers.authorization });
    if (id === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.end(payload);
      return;
    }
    if (id === 'chunked') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' });
      res.write(payload.subarray(0, 5));
      res.write(payload.subarray(5));
      res.end();
      return;
    }
    if (id === 'not_found') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'NOT_FOUND' }));
      return;
    }
    if (id === 'not_found_plain') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      return;
    }
    if (id === 'server_error') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'STORAGE' }));
      return;
    }
    if (id === 'bad_request') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'INVALID' }));
      return;
    }
    if (id === 'reset') {
      req.socket.destroy();
      return;
    }
    if (id === 'huge_declared') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(20 * 1024 * 1024 + 1) });
      res.write(Buffer.alloc(1024));
      res.on('error', () => {});
      return;
    }
    if (id === 'huge_stream') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Transfer-Encoding': 'chunked' });
      res.on('error', () => {});
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      const target = 20 * 1024 * 1024 + 1;
      let sent = 0;
      const pump = () => {
        while (sent < target) {
          sent += chunk.length;
          if (!res.write(chunk)) { res.once('drain', pump); return; }
        }
        res.end();
      };
      pump();
      return;
    }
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
  dir = mkdtempSync(join(tmpdir(), 'tellurion-attcontent-'));
  const script = join(dir, 'fake-service.mjs');
  writeFileSync(script, FAKE_SERVICE, 'utf8');
  client = await startLocal(process.execPath, script);
});

afterAll(async () => {
  await client?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function contentError(id: string): Promise<Error & { status?: number }> {
  try {
    await client.attachmentContent(id);
  } catch (e) {
    return e as Error & { status?: number };
  }
  throw new Error('expected attachmentContent to reject');
}

describe('local.mjs attachmentContent', () => {
  it('GETs the content with the auth header and returns the exact bytes as a Uint8Array', async () => {
    const bytes = await client.attachmentContent('ok');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7b, 0x22]);
  });

  it('reassembles a chunked (no Content-Length) response in order', async () => {
    const bytes = await client.attachmentContent('chunked');
    expect(Array.from(bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x7b, 0x22]);
  });

  it('maps 404 to NOT_FOUND and every other HTTP failure to UNAVAILABLE, with status', async () => {
    const nf = await contentError('not_found');
    expect(nf.message).toBe('NOT_FOUND');
    expect(nf.status).toBe(404);
    const nfPlain = await contentError('not_found_plain');
    expect(nfPlain.message).toBe('NOT_FOUND');
    expect(nfPlain.status).toBe(404);

    for (const [id, status] of [
      ['server_error', 500],
      ['bad_request', 400],
    ] as const) {
      const err = await contentError(id);
      expect(err.message).toBe('UNAVAILABLE');
      expect(err.status).toBe(status);
    }
  });

  it('maps a dropped connection to UNAVAILABLE with status 0', async () => {
    const err = await contentError('reset');
    expect(err.message).toBe('UNAVAILABLE');
    expect(err.status).toBe(0);
  });

  it('answers TOO_LARGE over 20 MiB, whether declared or streamed', async () => {
    for (const id of ['huge_declared', 'huge_stream']) {
      const start = Date.now();
      const err = await contentError(id);
      expect(err.message).toBe('TOO_LARGE');
      expect(err.status).toBe(200);
      expect(Date.now() - start).toBeLessThan(10000);
    }
  });

  it('rejects malformed ids before any request', async () => {
    for (const id of ['', 'a/b', '../etc/passwd', 'a b', 'a'.repeat(129), '附件']) {
      await expect(client.attachmentContent(id)).rejects.toThrow('Invalid local path');
    }
    await expect(client.attachmentContent(123 as unknown as string)).rejects.toThrow('Invalid local path');
    // Only the earlier successful/attempted requests reached the service, none for bad ids.
    const hits = (await (client.request as unknown as (path: string) => Promise<unknown>)('/v1/hits')) as Array<{ id: string }>;
    expect(hits.map((h) => h.id)).not.toContain('a');
    expect(hits[0]).toEqual({ id: 'ok', auth: 'Bearer test-token' });
  });
});
