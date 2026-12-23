// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchDeepseekBalance, parseDeepseekBalance } from '../src/main/providers';

const fake = vi.hoisted(() => ({
  dir: '',
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => fake.dir },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(name, handler) },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(s.split('').reverse().join('')),
    decryptString: (s: Buffer) => s.toString().split('').reverse().join(''),
  },
}));
vi.mock('../src/main/ipcGuard', () => ({ senderIs: (e: unknown) => e === 'main' }));

const KEY = 'sk-test-deepseek-0000000000';
const URL = 'https://api.deepseek.com/user/balance';
const fetchImpl = vi.fn();
const invoke = (method: string, ...args: unknown[]) => fake.handlers.get('providers:' + method)!('main', ...args);
const balance = () => invoke('deepseekBalance') as Promise<{ ok: boolean; code?: string; data?: unknown }>;

beforeAll(async () => {
  fake.dir = mkdtempSync(join(tmpdir(), 'tellurion-ds-'));
  const { registerProviderIpc } = await import('../src/main/providers');
  registerProviderIpc(() => null, { fetchImpl: fetchImpl as unknown as typeof fetch });
});
beforeEach(async () => {
  fetchImpl.mockReset();
  await invoke('setKey', KEY);
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => rmSync(fake.dir, { recursive: true, force: true }));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('DeepSeek balance IPC', () => {
  it('is restricted to the main window and never calls fetch for other senders', async () => {
    const res = await fake.handlers.get('providers:deepseekBalance')!('pet');
    expect(res).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks DeepSeek with the fixed URL and only Authorization + Accept headers', async () => {
    fetchImpl.mockResolvedValue(json({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '10.00', topped_up_balance: '2.34' }],
    }));
    expect(await balance()).toEqual({ ok: true, data: { available: true, balances: [{ currency: 'CNY', total: '12.34' }] } });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(URL);
    expect(init.method).toBe('GET');
    expect(init.headers).toEqual({ Authorization: 'Bearer ' + KEY, Accept: 'application/json' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns CNY and USD balances and available=false as-is', async () => {
    fetchImpl.mockResolvedValue(json({
      is_available: true,
      balance_infos: [
        { currency: 'USD', total_balance: '0.50' },
        { currency: 'CNY', total_balance: '100' },
      ],
    }));
    expect(await balance()).toEqual({
      ok: true,
      data: { available: true, balances: [{ currency: 'USD', total: '0.50' }, { currency: 'CNY', total: '100' }] },
    });
    fetchImpl.mockResolvedValue(json({ is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00' }] }));
    expect(await balance()).toEqual({
      ok: true,
      data: { available: false, balances: [{ currency: 'CNY', total: '0.00' }] },
    });
  });

  it('returns NO_KEY when no DeepSeek key is saved', async () => {
    await invoke('setKey', null);
    expect(await balance()).toEqual({ ok: false, code: 'NO_KEY' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps 401 to UNAUTHORIZED and other non-2xx to FAILED', async () => {
    fetchImpl.mockResolvedValueOnce(new Response('{"error":"nope"}', { status: 401 }));
    expect(await balance()).toEqual({ ok: false, code: 'UNAUTHORIZED' });
    fetchImpl.mockResolvedValueOnce(new Response('oops', { status: 500 }));
    expect(await balance()).toEqual({ ok: false, code: 'FAILED' });
    fetchImpl.mockResolvedValueOnce(new Response('', { status: 429 }));
    expect(await balance()).toEqual({ ok: false, code: 'FAILED' });
  });

  it('rejects bad JSON, bad shapes and bad currency/total strings', async () => {
    const bad: Array<[unknown, number?]> = [
      ['not json', 200],
      [{ is_available: 'yes', balance_infos: [] }, 200],
      [{ is_available: true }, 200],
      [{ is_available: true, balance_infos: 'x' }, 200],
      [{ is_available: true, balance_infos: [null] }, 200],
      [{ is_available: true, balance_infos: [{ currency: 'cny', total_balance: '1.00' }] }, 200],
      [{ is_available: true, balance_infos: [{ currency: 'CNYYYYYYYYY', total_balance: '1.00' }] }, 200],
      [{ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.3.4' }] }, 200],
      [{ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: -5 }] }, 200],
      [{ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1e3' }] }, 200],
      [{ is_available: true, balance_infos: [{ currency: 'CNY' }] }, 200],
    ];
    for (const [body] of bad) {
      fetchImpl.mockResolvedValueOnce(typeof body === 'string' ? new Response(body, { status: 200 }) : json(body));
      expect(await balance()).toEqual({ ok: false, code: 'BAD_RESPONSE' });
    }
  });

  it('rejects a response body larger than 64 KB', async () => {
    fetchImpl.mockResolvedValueOnce(new Response('x'.repeat(65 * 1024), { status: 200 }));
    expect(await balance()).toEqual({ ok: false, code: 'BAD_RESPONSE' });
    // Exactly at the limit with a valid payload still parses.
    const valid = JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] });
    fetchImpl.mockResolvedValueOnce(new Response(valid + ' '.repeat(64 * 1024 - valid.length), { status: 200 }));
    expect(await balance()).toEqual({ ok: true, data: { available: true, balances: [{ currency: 'CNY', total: '1.00' }] } });
  });

  it('times out after 10 seconds with NETWORK', async () => {
    vi.useFakeTimers();
    fetchImpl.mockImplementation((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    );
    const pending = balance();
    await vi.advanceTimersByTimeAsync(9_999);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(await pending).toEqual({ ok: false, code: 'NETWORK' });
  });

  it('maps fetch rejections to NETWORK and never leaks the key or upstream text', async () => {
    fetchImpl.mockRejectedValueOnce(new Error('connect failed for ' + KEY));
    const res = await balance();
    expect(res).toEqual({ ok: false, code: 'NETWORK' });
    fetchImpl.mockResolvedValueOnce(new Response('secret upstream body ' + KEY, { status: 500 }));
    const res2 = await balance();
    expect(res2).toEqual({ ok: false, code: 'FAILED' });
    for (const r of [res, res2]) {
      const text = JSON.stringify(r);
      expect(text).not.toContain(KEY);
      expect(text).not.toContain('secret upstream');
      expect(Object.keys(r).sort()).toEqual(['code', 'ok']);
    }
  });

  it('parseDeepseekBalance keeps only available + currency/total', () => {
    expect(parseDeepseekBalance({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '9.9', extra: 'x' }], more: 1 }))
      .toEqual({ available: true, balances: [{ currency: 'CNY', total: '9.9' }] });
  });

  it('fetchDeepseekBalance works with an injected fetch directly', async () => {
    const f = vi.fn(async () => json({ is_available: true, balance_infos: [] })) as unknown as typeof fetch;
    expect(await fetchDeepseekBalance(KEY, f)).toEqual({ ok: true, data: { available: true, balances: [] } });
  });
});

it('shares only a sanitized desktop balance in memory, discarding failed reads and late responses for an old key',async()=>{
  const {cachedDeepseekBalance} = await import('../src/main/providers');
  const response = () => json({is_available:true,balance_infos:[
    {currency:'CNY',total_balance:'12.30',hidden:'SECRET'},{currency:'USD',total_balance:'0.25'}]});
  expect(cachedDeepseekBalance()).toBeUndefined();
  fetchImpl.mockResolvedValueOnce(response());
  await balance();
  expect(cachedDeepseekBalance()).toEqual({text:'¥12.30 · US$0.25',checkedAt:expect.any(Number)});
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  fetchImpl.mockResolvedValueOnce(json({},503));
  await balance();
  expect(cachedDeepseekBalance()).toBeUndefined();
  let release!:(r:Response)=>void;
  fetchImpl.mockImplementationOnce(()=>new Promise<Response>(r=>{release=r;}));
  const pending=balance();
  await invoke('setKey',null);
  release(response());
  await pending;
  expect(cachedDeepseekBalance()).toBeUndefined();
});

describe('换了 DeepSeek 金钥就清空余额快照', () => {
  const history = async () => {
    const r = (await invoke('balanceHistory')) as { ok: boolean; data: Array<{ at: number; currency: string; total: number }> };
    expect(r.ok).toBe(true);
    return r.data;
  };
  const okBody = (total = '12.34') =>
    json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: total }] });
  const until = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 4000 });
  const fresh = async () => {
    await invoke('setKey', null);
    await invoke('setKey', KEY);
    await until(async () => expect(await history()).toEqual([]));
  };

  it('重存同一把金钥不清；换成别把、或删除金钥都清空', async () => {
    await fresh();
    fetchImpl.mockResolvedValueOnce(okBody());
    await balance();
    await until(async () => expect(await history()).toHaveLength(1));

    // 重存同一把：不清
    await invoke('setKey', KEY);
    await new Promise((r) => setTimeout(r, 30));
    expect(await history()).toHaveLength(1);

    // 换成另一把：清空
    await invoke('setKey', 'sk-another-key-1111111111');
    await until(async () => expect(await history()).toEqual([]));
    // 再换回原本那把：旧快照不会回来
    await invoke('setKey', KEY);
    await new Promise((r) => setTimeout(r, 30));
    expect(await history()).toEqual([]);

    // 重新攒一笔快照，然后删除金钥 → 清空
    fetchImpl.mockResolvedValueOnce(okBody());
    await balance();
    await until(async () => expect(await history()).toHaveLength(1));
    await invoke('setKey', null);
    await until(async () => expect(await history()).toEqual([]));
  }, 15000);

  it('快照档里只有时间、币种、余额：没有金钥，也没有金钥的杂凑', async () => {
    await fresh();
    fetchImpl.mockResolvedValueOnce(okBody());
    await balance();
    await until(async () => expect(await history()).toHaveLength(1));
    const text = readFileSync(join(fake.dir, 'deepseek-balance.json'), 'utf8');
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('sk-');
    const raw = JSON.parse(text);
    expect(Object.keys(raw).sort()).toEqual(['snapshots', 'version']);
    expect(Object.keys(raw.snapshots[0]).sort()).toEqual(['at', 'currency', 'total']);
  }, 15000);

  it('读余额途中金钥被换掉：那笔读数丢掉，不记快照', async () => {
    await fresh();
    let release!: (r: Response) => void;
    fetchImpl.mockImplementationOnce(() => new Promise<Response>((r) => { release = r; }));
    const pending = balance();
    await invoke('setKey', 'sk-another-key-2222222222');
    release(okBody());
    await pending;
    await new Promise((r) => setTimeout(r, 60));
    expect(await history()).toEqual([]);
  }, 15000);
});
