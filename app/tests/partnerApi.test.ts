// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalClient } from '../../protocol/local.mjs';
import { apiEndpoint } from '../../protocol/apiEndpoint.mjs';
import { testConnection } from '../src/main/partnerApi';
import { createProviderStore } from '../src/main/providerStore';
import { bindPartnerRegistry, refreshPartnerKeys, registerProviderIpc } from '../src/main/providers';

const fake = vi.hoisted(() => ({
  dir: '',
  encryption: true,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => fake.dir },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(name, handler) },
  safeStorage: {
    isEncryptionAvailable: () => fake.encryption,
    encryptString: (s: string) => Buffer.from(s.split('').reverse().join('')),
    decryptString: (s: Buffer) => s.toString().split('').reverse().join(''),
  },
}));
vi.mock('../src/main/ipcGuard', () => ({ senderIs: (e: unknown) => e === 'main' }));

const nativeFetch = globalThis.fetch;
const baseUrl = 'https://example.org/Team/v1';
const id = 'custom-first';
const key = 'test-only-synthetic';
const record = { id, kind: 'api', baseUrl };
const marker = 'sensitive-error-marker';
const invoke = (method: string, ...args: unknown[]) => fake.handlers.get('providers:' + method)!('main', ...args);
const set = (...args: unknown[]) => invoke('setPartnerKey', ...args);
const connection = (body: unknown) => invoke('testConnection', body);
const response = () => Response.json({ data: [{ id: 'm' }, { id: 'm' }, { id: key }, { id: 'vendor/M:7b', extra: marker }] });
const list = vi.fn();
const client = { request: list } as unknown as LocalClient;
const file = () => join(fake.dir, 'providers.json');

beforeAll(() => {
  fake.dir = mkdtempSync(join(tmpdir(), 'tellurion-api-'));
  registerProviderIpc(() => null);
});
beforeEach(async () => {
  fake.encryption = true;
  vi.stubGlobal('fetch', vi.fn(async () => response()));
  list.mockReset().mockResolvedValue({ seq: 1, items: [record, { ...record, id: 'custom-second' }] });
  bindPartnerRegistry(client);
  await refreshPartnerKeys();
  await set(id, baseUrl, null);
});
afterEach(() => {
  bindPartnerRegistry(null);
  vi.unstubAllGlobals();
});
afterAll(() => rmSync(fake.dir, { recursive: true, force: true }));

describe('main process key binding', () => {
  it('restricts both operations to the main window', async () => {
    for (const name of ['state', 'setPartnerKey', 'testConnection']) {
      expect(await fake.handlers.get('providers:' + name)!('pet', id, baseUrl, key)).toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the active registry and returns only presence, never ciphertext or credentials', async () => {
    expect(await set('deepseek', baseUrl, key)).toEqual({ ok: false, code: 'INVALID' });
    expect(await set('custom-missing', baseUrl, key)).toEqual({ ok: false, code: 'INVALID' });
    expect(await set(id, baseUrl.toLowerCase(), key)).toEqual({ ok: false, code: 'BAD_URL' });
    expect(await set(id, baseUrl, 'bad\nkey')).toEqual({ ok: false, code: 'INVALID' });
    expect(await set(id, baseUrl + '/', key)).toEqual({ ok: true });
    expect(readFileSync(file(), 'utf8')).not.toContain(key);
    const result = await invoke('state') as { data: Array<{ id: string; hasKey: boolean }> };
    expect(result.data.find(v => v.id === id)).toEqual({ id, kind: 'api', hasKey: true, billing: 'api', path: null, source: null });
    expect(result.data.find(v => v.id === 'custom-second')?.hasKey).toBe(false);
    expect(await connection({ partnerId: 'custom-second', baseUrl })).toMatchObject({ code: 'AUTH' });
    expect(await connection({ partnerId: id, baseUrl: baseUrl + '/other' })).toMatchObject({ code: 'AUTH' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await connection({ partnerId: id, baseUrl })).toEqual({ ok: true, data: { via: 'models', models: ['m','vendor/M:7b'] } });
    expect(fetch).toHaveBeenCalledWith(baseUrl + '/models', expect.objectContaining({
      redirect: 'error', credentials: 'omit', headers: { Authorization: 'Bearer ' + key },
    }));
    expect(await set(id, baseUrl, null)).toEqual({ ok: true });
    expect(await connection({ partnerId: id, baseUrl })).toMatchObject({ code: 'AUTH' });
  });

  it('survives restart and built-in edits but rejects a copied or retargeted entry', () => {
    const path = join(fake.dir, 'restart.json');
    const make = () => createProviderStore({ file: path, env: {}, crypto: {
      available: () => true, encrypt: text => Buffer.from(text), decrypt: data => data.toString(),
    } });
    const first = make();
    const live = first.providers;
    expect(live.partnerKey?.(id, baseUrl)).toBeNull();
    expect(first.setPartnerKey(id, baseUrl, key)).toBeNull();
    expect(live.partnerKey?.(id, baseUrl)).toBe(key);
    expect(live.partnerKey?.(id, baseUrl + '/other')).toBeNull();
    expect(JSON.stringify(live)).not.toContain(key);
    expect(make().setApiKey('deepseek', 'fake-deepseek')).toBe(true);
    expect(make().partnerKey(id, baseUrl)).toBe(key);
    const json = JSON.parse(readFileSync(path, 'utf8'));
    json['custom-other'] = { ...json[id] };
    json[id].baseUrl += '/other';
    writeFileSync(path, JSON.stringify(json));
    expect(make().partnerKey('custom-other', baseUrl)).toBeNull();
    expect(make().partnerKey(id, baseUrl + '/other')).toBeNull();
  });

  it('fails closed without encryption or a registry while retaining a key during an outage', async () => {
    fake.encryption = false;
    expect(await set(id, baseUrl, key)).toEqual({ ok: false, code: 'NO_ENCRYPTION' });
    fake.encryption = true;
    await set(id, baseUrl, key);
    list.mockRejectedValueOnce(new Error(marker));
    expect(await connection({ partnerId: id, baseUrl })).toMatchObject({ code: 'AUTH' });
    expect(fetch).not.toHaveBeenCalled();
    expect(await connection({ partnerId: id, baseUrl })).toMatchObject({ ok: true });
    bindPartnerRegistry(null);
    expect(await set(id, baseUrl, null)).toMatchObject({ code: 'INVALID' });
  });

  it('preserves inactive encrypted bindings but cannot use them until the same partner is active', async () => {
    await set(id, baseUrl, key);
    const stored = JSON.parse(readFileSync(file(), 'utf8'))[id];
    expect(stored).toBeTruthy();
    for (const [seq, state] of [[2, 'paused'], [3, 'removed']] as const) {
      list.mockResolvedValue({ seq, items: [], inactive: [{ state, partner: record }] });
      expect(await connection({ partnerId: id, baseUrl })).toMatchObject({ code: 'AUTH' });
      expect(fetch).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(file(), 'utf8'))[id]).toEqual(stored);
    }
    list.mockResolvedValue({ seq: 4, items: [record] });
    expect(await connection({ partnerId: id, baseUrl })).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('discards stale snapshots, removes old bindings on edits and deletion', async () => {
    await set(id, baseUrl, key);
    let release!: (v: unknown) => void;
    list.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const old = refreshPartnerKeys();
    list.mockResolvedValue({ seq: 3, items: [record] });
    await refreshPartnerKeys();
    release({ seq: 2, items: [] });
    await old;
    expect(await connection({ partnerId: id, baseUrl })).toMatchObject({ ok: true });
    const changed = baseUrl + '/v2';
    list.mockResolvedValue({ seq: 4, items: [{ ...record, baseUrl: changed }] });
    await refreshPartnerKeys();
    expect(JSON.parse(readFileSync(file(), 'utf8'))[id]).toBeUndefined();
    expect(await set(id, changed, key)).toEqual({ ok: true });
    list.mockResolvedValue({ seq: 5, items: [] });
    await refreshPartnerKeys();
    expect(JSON.parse(readFileSync(file(), 'utf8'))[id]).toBeUndefined();
  });
});

describe('explicit connection test', () => {
  it('stops an actual loopback redirect before the next request', async () => {
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url ?? '');
      if (req.url === '/prefix/v1/models') res.writeHead(307, { Location: '/other' });
      res.end(marker);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('Missing test port');
      const url = 'http://127.0.0.1:' + addr.port + '/prefix/v1';
      expect(await testConnection({ baseUrl: url, model: 'm', apiKey: key }, vi.fn(), nativeFetch))
        .toEqual({ ok: false, code: 'NETWORK' });
      expect(requests).toEqual(['/prefix/v1/models']);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('allows only HTTPS or exact loopback hosts and preserves the base path', async () => {
    for (const bad of ['http://example.org', 'http://localhost.example.org', 'http://127.1', 'http://127.0.0.2',
      'https://x:y@example.org', baseUrl + '?secret', baseUrl + '#secret', baseUrl + '\\other', 'file:///test']) {
      expect(apiEndpoint(bad)).toBeUndefined();
      expect(await connection({ baseUrl: bad, apiKey: key })).toMatchObject({ code: 'BAD_URL' });
    }
    expect(fetch).not.toHaveBeenCalled();
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const local = 'http://' + host + ':1234/v1';
      expect(await connection({ baseUrl: local })).toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledWith(local + '/models', expect.objectContaining({ headers: {} }));
    }
  });

  it.each([404, 405, 501])('tries a single fixed chat only on unsupported models (%i) with a model', async status => {
    const http = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(marker, { status }))
      .mockResolvedValueOnce(new Response(marker, { status }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: marker } }] }));
    const request = { baseUrl, apiKey: key };
    const saved = vi.fn();
    expect(await testConnection(request, saved, http)).toEqual({ ok: false, code: 'NEED_MODEL' });
    expect(await testConnection({ ...request, model: 'm' }, saved, http))
      .toEqual({ ok: true, data: { via: 'chat', models: ['m'] } });
    expect(saved).not.toHaveBeenCalled();
    expect(http).toHaveBeenCalledTimes(3);
    const [url, init] = http.mock.calls[2]!;
    expect(url).toBe(baseUrl + '/chat/completions');
    expect(init).toMatchObject({ redirect: 'error', method: 'POST', headers: { Authorization: 'Bearer ' + key } });
    expect(JSON.parse(String(init!.body))).toEqual({ model: 'm', messages: [{ role: 'user', content: 'Reply OK' }], max_tokens: 4 });
  });

  it('does not retry errors, expose failure text, accept oversized data or return empty model lists', async () => {
    const request = { baseUrl, apiKey: key, model: 'm' };
    for (const [status, code] of [[401,'AUTH'],[403,'AUTH'],[429,'RATE_LIMITED'],[500,'NETWORK'],[504,'TIMEOUT'],
      [302,'BAD_FORMAT'],[200,'BAD_FORMAT']] as const) {
      const http = vi.fn(async () => new Response(marker, { status }));
      expect(await testConnection(request, vi.fn(), http)).toEqual({ ok: false, code });
      expect(http).toHaveBeenCalledTimes(1);
    }
    for (const json of [{ data: [] }, { data: [{ id: 'm' }], value: 'x'.repeat(2 ** 21) }]) {
      expect(await testConnection(request, vi.fn(), async () => Response.json(json))).toEqual({ ok: false, code: 'BAD_FORMAT' });
    }
    const timeout = new Error(marker);
    timeout.name = 'TimeoutError';
    expect(await testConnection(request, vi.fn(), async () => { throw timeout; })).toMatchObject({ code: 'TIMEOUT' });
    expect(await testConnection(request, vi.fn(), async () => { throw Error(marker); })).toEqual({ ok: false, code: 'NETWORK' });
  });
});
