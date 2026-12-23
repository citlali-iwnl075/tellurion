// @vitest-environment node
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createImageGenBroker,
  IMAGE_BROKER_GENERATE_PATH,
  IMAGE_BROKER_MAX_TOKENS,
  IMAGE_BROKER_TOKEN_TTL_MS,
  type ImageGenBroker,
} from '../../src/main/imageGen/broker';
import type { ImageGenFetch } from '../../src/main/imageGen/providerApi';
import type { ImageGenSettings } from '../../src/shared/imageGen/types';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PNG_B64 = PNG_BYTES.toString('base64');
const KEY = 'sk-broker-secret-9999';
const ON_SETTINGS: ImageGenSettings = {
  enabled: true,
  vendor: 'minimax',
  model: 'image-01',
  origin: 'https://api.minimaxi.com',
};

function settingsStore(settings: ImageGenSettings, opts: { fail?: boolean } = {}) {
  return {
    read: async () => {
      if (opts.fail) throw new Error('disk gone');
      return { ok: true as const, data: settings };
    },
  };
}

function keyStore(key: string | null, opts: { fail?: boolean } = {}) {
  return {
    getForMain: async () => {
      if (opts.fail) return { ok: false as const, code: 'CORRUPT' as const };
      return { ok: true as const, data: key };
    },
  };
}

function okFetch(body: unknown = { base_resp: { status_code: 0 }, data: { image_base64: [PNG_B64] } }, status = 200) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch: ImageGenFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { fetch, calls };
}

interface Reply {
  status: number;
  text: string;
  json: { ok: boolean; code?: string; data?: { path: string; bytes: number; mime: string; size: string } } | null;
}

function call(
  base: string,
  opts: { method?: string; path?: string; token?: string; body?: string; raw?: string } = {}
): Promise<Reply> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: opts.path ?? IMAGE_BROKER_GENERATE_PATH,
        method: opts.method ?? 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Reply['json'] = null;
          try {
            json = JSON.parse(text) as Reply['json'];
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      }
    );
    req.on('error', reject);
    req.end(opts.raw !== undefined ? opts.raw : opts.body);
  });
}

describe('image generation broker over loopback (S195)', () => {
  const dirs: string[] = [];
  const brokers: ImageGenBroker[] = [];

  async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'tellurion-img-broker-'));
    dirs.push(dir);
    return dir;
  }

  function makeBroker(overrides: Partial<Parameters<typeof createImageGenBroker>[0]> = {}) {
    let seq = 0;
    const broker = createImageGenBroker({
      userDataPath: join(tmpdir(), 'tellurion-img-userdata'),
      fetch: okFetch().fetch,
      settingsStore: settingsStore(ON_SETTINGS),
      keyStore: keyStore(KEY),
      // Every issue() must get its own token, like randomBytes(32) in production.
      randomToken: () => `tok-${String(seq++).padStart(4, '0')}-${'a'.repeat(24)}`,
      now: () => Date.UTC(2026, 0, 2, 3, 4, 5),
      randomName: () => 'abcd1234',
      ...overrides,
    });
    brokers.push(broker);
    return broker;
  }

  afterEach(async () => {
    for (const b of brokers.splice(0)) await b.dispose();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('validates options and rejects relative cwd tokens', async () => {
    expect(() => createImageGenBroker({ userDataPath: '  ' })).toThrow(TypeError);
    expect(() => createImageGenBroker({ userDataPath: 'x', fetch: 'nope' as unknown as ImageGenFetch })).toThrow(TypeError);
    const broker = makeBroker();
    expect(broker.url).toBeNull();
    expect(() => broker.issue('relative/dir')).toThrow(TypeError);
    expect(() => broker.issue('')).toThrow(TypeError);
    expect(() => broker.issue(' \\\\server\\share')).toThrow(TypeError);
  });

  it('starts on 127.0.0.1 with an ephemeral port and is idempotent', async () => {
    const broker = makeBroker();
    const url = await broker.start();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(broker.url).toBe(url);
    expect(await broker.start()).toBe(url);
  });

  it('rejects bad path, method, token and malformed bodies without touching the provider', async () => {
    const { fetch, calls } = okFetch();
    const broker = makeBroker({ fetch });
    const base = await broker.start();
    const cwd = await tempDir();
    const token = broker.issue(cwd);

    expect(await call(base, { path: '/v2/generate', token })).toMatchObject({ status: 404, json: { ok: false, code: 'NOT_FOUND' } });
    expect(await call(base, { method: 'GET', token })).toMatchObject({
      status: 405,
      json: { ok: false, code: 'METHOD_NOT_ALLOWED' },
    });
    expect(await call(base, { token: undefined, body: '{}' })).toMatchObject({ status: 401, json: { ok: false, code: 'UNAUTHORIZED' } });
    expect(await call(base, { token: 'b'.repeat(32), body: '{}' })).toMatchObject({
      status: 401,
      json: { ok: false, code: 'UNAUTHORIZED' },
    });
    expect(await call(base, { token, body: '{not json' })).toMatchObject({ status: 400, json: { ok: false, code: 'BAD_REQUEST' } });
    expect(await call(base, { token, body: '[]' })).toMatchObject({ status: 400, json: { ok: false, code: 'BAD_REQUEST' } });
    expect(await call(base, { token, body: JSON.stringify({ prompt: 'a cat', extra: 1 }) })).toMatchObject({
      status: 400,
      json: { ok: false, code: 'BAD_REQUEST' },
    });
    expect(await call(base, { token, body: JSON.stringify({ prompt: '   ' }) })).toMatchObject({
      status: 400,
      json: { ok: false, code: 'INVALID_PROMPT' },
    });
    expect(await call(base, { token, body: JSON.stringify({ prompt: 'a cat', size: '512x512' }) })).toMatchObject({
      status: 400,
      json: { ok: false, code: 'INVALID_SIZE' },
    });
    // 16 KiB request cap.
    const huge = JSON.stringify({ prompt: 'a'.repeat(20_000) });
    expect(await call(base, { token, body: huge })).toMatchObject({ status: 413, json: { ok: false, code: 'PAYLOAD_TOO_LARGE' } });
    expect(calls).toHaveLength(0);
  });

  it('writes the image inside cwd/generated-images and returns a relative path', async () => {
    const { fetch, calls } = okFetch();
    const broker = makeBroker({ fetch });
    const base = await broker.start();
    const cwd = await tempDir();
    const token = broker.issue(cwd);

    const reply = await call(base, { token, body: JSON.stringify({ prompt: '  a cat  ' }) });
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({
      ok: true,
      data: {
        path: 'generated-images/image-20260102T030405Z-abcd1234.png',
        bytes: PNG_BYTES.length,
        mime: 'image/png',
        size: '1024x1024',
      },
    });
    const saved = await readFile(join(cwd, 'generated-images', 'image-20260102T030405Z-abcd1234.png'));
    expect(saved.equals(PNG_BYTES)).toBe(true);
    // Only the declared output folder exists inside cwd.
    expect(await readdir(cwd)).toEqual(['generated-images']);

    // Provider got the decrypted key, the trimmed prompt and a whitelisted URL; the reply leaks neither.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.minimaxi.com/v1/image_generation');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const sent = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    expect(sent.prompt).toBe('a cat');
    expect(reply.text).not.toContain(KEY);
    expect(reply.text).not.toContain('image_base64');
  });

  it('isolates tokens by cwd: one run cannot write into another run folder', async () => {
    const names = ['aaaa0001', 'bbbb0002', 'cccc0003', 'dddd0004', 'eeee0005'];
    let nameIndex = 0;
    const broker = makeBroker({ randomName: () => names[Math.min(nameIndex++, names.length - 1)] });
    const base = await broker.start();
    const cwdA = await tempDir();
    const cwdB = await tempDir();
    const tokenA = broker.issue(cwdA);
    const tokenB = broker.issue(cwdB);

    expect((await call(base, { token: tokenA, body: JSON.stringify({ prompt: 'cat' }) })).status).toBe(200);
    expect(await readdir(cwdA)).toEqual(['generated-images']);
    expect(await readdir(cwdB)).toEqual([]);

    expect((await call(base, { token: tokenB, body: JSON.stringify({ prompt: 'dog' }) })).status).toBe(200);
    expect(await readdir(cwdB)).toEqual(['generated-images']);

    // Revoking one token leaves the other intact.
    broker.revoke(tokenA);
    expect(await call(base, { token: tokenA, body: JSON.stringify({ prompt: 'cat' }) })).toMatchObject({ status: 401 });
    expect((await call(base, { token: tokenB, body: JSON.stringify({ prompt: 'dog' }) })).status).toBe(200);
  });

  it('retries file name collisions up to five times', async () => {
    const cwd = await tempDir();
    await mkdir(join(cwd, 'generated-images'), { recursive: true });
    await writeFile(join(cwd, 'generated-images', 'image-20260102T030405Z-abcd1234.png'), 'occupied');
    const names = ['abcd1234', 'abcd1234', 'ffff9999'];
    let n = 0;
    const broker = makeBroker({ randomName: () => names[Math.min(n++, names.length - 1)] });
    const base = await broker.start();
    const token = broker.issue(cwd);
    const reply = await call(base, { token, body: JSON.stringify({ prompt: 'cat' }) });
    expect(reply.status).toBe(200);
    expect(reply.json?.data?.path).toBe('generated-images/image-20260102T030405Z-ffff9999.png');
    expect(await readFile(join(cwd, 'generated-images', 'image-20260102T030405Z-abcd1234.png'), 'utf8')).toBe('occupied');
  });

  it('refuses to spend money while image generation is off, incomplete or without a key', async () => {
    const cases: { settings: ImageGenSettings; opts?: { fail?: boolean }; key: string | null; keysFail?: boolean; code: string; status: number }[] = [
      { settings: { ...ON_SETTINGS, enabled: false }, key: KEY, code: 'NOT_READY', status: 409 },
      { settings: ON_SETTINGS, opts: { fail: true }, key: KEY, code: 'NOT_READY', status: 409 },
      { settings: { enabled: true }, key: KEY, code: 'NOT_READY', status: 409 },
      { settings: ON_SETTINGS, key: null, code: 'NOT_READY', status: 409 },
      { settings: ON_SETTINGS, key: KEY, keysFail: true, code: 'KEY_UNAVAILABLE', status: 503 },
      {
        // A non-whitelisted origin fails config building, so the tool is simply not ready.
        settings: { ...ON_SETTINGS, origin: 'https://evil.example.com' },
        key: KEY,
        code: 'NOT_READY',
        status: 409,
      },
    ];
    for (const c of cases) {
      const { fetch, calls } = okFetch();
      const broker = makeBroker({
        fetch,
        settingsStore: settingsStore(c.settings, c.opts),
        keyStore: keyStore(c.key, { fail: c.keysFail }),
      });
      const base = await broker.start();
      const token = broker.issue(await tempDir());
      const reply = await call(base, { token, body: JSON.stringify({ prompt: 'cat' }) });
      expect(reply, c.code).toMatchObject({ status: c.status, json: { ok: false, code: c.code } });
      expect(calls).toHaveLength(0);
    }
  });

  it('maps provider failures to broker codes without leaking upstream text', async () => {
    const scenarios: { fetch: ImageGenFetch; code: string; status: number }[] = [
      { fetch: okFetch({ error: 'bad key' }, 401).fetch, code: 'PROVIDER_AUTH', status: 502 },
      { fetch: okFetch({ error: 'slow down' }, 429).fetch, code: 'PROVIDER_RATE_LIMIT', status: 429 },
      { fetch: okFetch({ error: 'boom' }, 500).fetch, code: 'PROVIDER_ERROR', status: 502 },
      {
        fetch: async () => new Response('<html>not json</html>', { status: 200 }),
        code: 'BAD_RESPONSE',
        status: 502,
      },
      {
        fetch: async () =>
          new Response(JSON.stringify({ base_resp: { status_code: 0 }, data: { image_base64: ['!!!'] } }), { status: 200 }),
        code: 'BAD_RESPONSE',
        status: 502,
      },
      {
        fetch: async () =>
          new Response(
            JSON.stringify({
              base_resp: { status_code: 0 },
              data: { image_base64: [Buffer.from('plain text!').toString('base64')] },
            }),
            { status: 200 }
          ),
        code: 'UNSUPPORTED_IMAGE',
        status: 502,
      },
      {
        fetch: async (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
        code: 'PROVIDER_TIMEOUT',
        status: 504,
      },
    ];
    for (const s of scenarios) {
      const broker = makeBroker({ fetch: s.fetch, timeoutMs: 20 });
      const base = await broker.start();
      const token = broker.issue(await tempDir());
      const reply = await call(base, { token, body: JSON.stringify({ prompt: 'cat' }) });
      expect(reply, s.code).toMatchObject({ status: s.status, json: { ok: false, code: s.code } });
      expect(reply.text).not.toContain(KEY);
      expect(reply.text).not.toContain('bad key');
      expect(reply.text).not.toContain('slow down');
      expect(reply.text).not.toContain('boom');
    }
  });

  it('returns IMAGE_TOO_LARGE for oversized images', async () => {
    const { fetch } = okFetch();
    const broker = makeBroker({ fetch, maxImageBytes: 4 });
    const base = await broker.start();
    const token = broker.issue(await tempDir());
    expect(await call(base, { token, body: JSON.stringify({ prompt: 'cat' }) })).toMatchObject({
      status: 413,
      json: { ok: false, code: 'IMAGE_TOO_LARGE' },
    });
  });

  it('returns STORAGE when the cwd cannot be written', async () => {
    const root = await tempDir();
    const notADir = join(root, 'file');
    await writeFile(notADir, 'x');
    const broker = makeBroker();
    const base = await broker.start();
    const token = broker.issue(notADir);
    expect(await call(base, { token, body: JSON.stringify({ prompt: 'cat' }) })).toMatchObject({
      status: 500,
      json: { ok: false, code: 'STORAGE' },
    });
  });

  it('pins the token defaults (6 h ttl, 32 live tokens) and validates both overrides', () => {
    expect(IMAGE_BROKER_TOKEN_TTL_MS).toBe(6 * 60 * 60 * 1000);
    expect(IMAGE_BROKER_MAX_TOKENS).toBe(32);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '1000' as unknown as number]) {
      expect(() => makeBroker({ tokenTtlMs: bad }), String(bad)).toThrow(TypeError);
    }
    for (const bad of [0, -2, 1.5, Number.NaN, '3' as unknown as number]) {
      expect(() => makeBroker({ maxTokens: bad }), String(bad)).toThrow(TypeError);
    }
    // Explicit positive overrides are accepted.
    expect(() => makeBroker({ tokenTtlMs: 1000, maxTokens: 2 })).not.toThrow();
  });

  it('expires a token once its ttl is reached: 401 at the boundary and from then on', async () => {
    let clock = 1_000_000;
    const broker = makeBroker({ now: () => clock, tokenTtlMs: 1000 });
    const base = await broker.start();
    const cwd = await tempDir();
    const token = broker.issue(cwd);
    const body = JSON.stringify({ prompt: 'cat' });

    clock += 999;
    expect((await call(base, { token, body })).status).toBe(200);
    clock += 1; // exactly ttl ms after issue
    expect(await call(base, { token, body })).toMatchObject({
      status: 401,
      json: { ok: false, code: 'UNAUTHORIZED' },
    });
    clock += 5000;
    expect((await call(base, { token, body })).status).toBe(401);
  });

  it('caps live tokens at maxTokens and evicts the oldest first', async () => {
    let clock = 5_000_000;
    const broker = makeBroker({ now: () => clock, maxTokens: 3 });
    const base = await broker.start();
    const body = JSON.stringify({ prompt: 'cat' });
    const cwdA = await tempDir();
    const cwdB = await tempDir();
    const cwdC = await tempDir();
    const cwdD = await tempDir();
    const t1 = broker.issue(cwdA);
    clock += 1;
    const t2 = broker.issue(cwdB);
    clock += 1;
    const t3 = broker.issue(cwdC);
    clock += 1;
    expect((await call(base, { token: t1, body })).status).toBe(200);

    clock += 1;
    const t4 = broker.issue(cwdD); // 4th live token: t1 must be evicted
    expect((await call(base, { token: t1, body })).status).toBe(401);
    expect((await call(base, { token: t2, body })).status).toBe(200);
    expect((await call(base, { token: t3, body })).status).toBe(200);
    expect((await call(base, { token: t4, body })).status).toBe(200);
  });

  it('defaults to a 32-token cap', async () => {
    const broker = makeBroker();
    const base = await broker.start();
    const tokens: string[] = [];
    for (let i = 0; i < IMAGE_BROKER_MAX_TOKENS; i += 1) {
      tokens.push(broker.issue(join(tmpdir(), `tellurion-img-cap-${i}`)));
    }
    const newestCwd = await tempDir();
    const newest = broker.issue(newestCwd); // 33rd token evicts tokens[0]
    const body = JSON.stringify({ prompt: 'cat' });
    expect((await call(base, { token: tokens[0], body })).status).toBe(401);
    expect((await call(base, { token: newest, body })).status).toBe(200);
  });

  it('re-issuing for the same cwd revokes the previous token', async () => {
    const broker = makeBroker();
    const base = await broker.start();
    const cwd = await tempDir();
    const body = JSON.stringify({ prompt: 'cat' });
    const first = broker.issue(cwd);
    const second = broker.issue(cwd);
    expect(first).not.toBe(second);
    expect((await call(base, { token: first, body })).status).toBe(401);
    expect((await call(base, { token: second, body })).status).toBe(200);
  });

  it('dispose closes the server and forgets tokens', async () => {
    const broker = makeBroker();
    const base = await broker.start();
    const token = broker.issue(await tempDir());
    await broker.dispose();
    expect(broker.url).toBeNull();
    await expect(call(base, { token, body: JSON.stringify({ prompt: 'cat' }) })).rejects.toBeTruthy();
    // Can be started again with a clean slate; the old token is gone.
    const fresh = await broker.start();
    expect(fresh).not.toBe(base);
    expect(await call(fresh, { token, body: JSON.stringify({ prompt: 'cat' }) })).toMatchObject({ status: 401 });
    await broker.dispose();
  });
});
