// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const opts = vi.hoisted(() => ({
  dir: '', packaged: true,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => opts.dir, get isPackaged() { return opts.packaged; } },
  ipcMain: { handle: (id: string, cb: (...args: unknown[]) => unknown) => opts.handlers.set(id, cb) },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('../src/main/ipcGuard', () => ({ senderIs: (e: unknown) => e === 'main' }));

const settings = () => join(opts.dir, 'providers.json');
const invoke = (id: string, ...args: unknown[]) => opts.handlers.get('providers:' + id)!('main', ...args);
async function launch(fetchImpl?: typeof fetch) {
  vi.resetModules();
  const api = await import('../src/main/providers');
  api.registerProviderIpc(() => null, { fetchImpl, codexDir: opts.dir });
  return api;
}

beforeEach(() => {
  opts.dir = mkdtempSync(join(tmpdir(), 'tellurion-trial-'));
  opts.packaged = true;
  vi.stubEnv('TELLURION_DISPATCH', '1');
  vi.stubEnv('TELLURION_SMOKE', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  opts.handlers.clear();
  rmSync(opts.dir, { recursive: true, force: true });
});

describe('packaged dispatch consent', () => {
  it.each([undefined, '{', 'null', '{"codex":{}}', '{"dispatchOnStart":"true"}', '{"dispatchOnStart":1}'])(
    'defaults to preview for missing, legacy or invalid preferences (%s)', async (saved) => {
      if (saved !== undefined) writeFileSync(settings(), saved);
      const api = await launch();
      expect(api.dispatchEnabled()).toBe(false);
      expect(invoke('dispatchState')).toEqual({ ok: true, data: { active: false, next: false } });
    },
  );
  it('accepts only a main-window boolean and applies it only on a fresh launch', async () => {
    const api = await launch();
    const set = opts.handlers.get('providers:setDispatchNextStart')!;
    for (const args of [[], [1], ['true'], [{}], [true, false]]) {
      expect(set('main', ...args)).toMatchObject({ ok: false, code: 'INVALID' });
    }
    expect(set('pet', true)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(invoke('dispatchState', false)).toMatchObject({ ok: false, code: 'INVALID' });
    expect(invoke('setDefaults', { dispatchOnStart: true })).toMatchObject({ ok: false });
    expect(set('main', true)).toEqual({ ok: true, data: { active: false, next: true } });
    expect(api.dispatchEnabled()).toBe(false);
    expect(invoke('setDefaults', { codex: { model: 'trial' } })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(settings(), 'utf8'))).toMatchObject({ dispatchOnStart: true, codex: { model: 'trial' } });
    const next = await launch();
    expect(next.dispatchEnabled()).toBe(true);
    expect(invoke('setDispatchNextStart', false)).toEqual({ ok: true, data: { active: true, next: false } });
    expect(next.dispatchEnabled()).toBe(true);
    expect((await launch()).dispatchEnabled()).toBe(false);
  });
  it('keeps a smoke run off even if the profile had opted in', async () => {
    writeFileSync(settings(), '{"dispatchOnStart":true}');
    vi.stubEnv('TELLURION_SMOKE', 'package');
    expect((await launch()).dispatchEnabled()).toBe(false);
    expect(invoke('setDispatchNextStart', true)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });
  it('preserves the explicit dev switch without changing preferences', async () => {
    opts.packaged = false;
    const api = await launch();
    expect(api.dispatchEnabled()).toBe(true);
    expect(invoke('dispatchState')).toEqual({ ok: true, data: null });
    expect(invoke('setDispatchNextStart', true)).toMatchObject({ ok: false });
    vi.stubEnv('TELLURION_DISPATCH', '');
    expect(api.dispatchEnabled()).toBe(false);
  });
  it('allows a read-only model list, never the paid chat fallback when off', async () => {
    const http = vi.fn(async (_url: unknown, _options?: RequestInit) => new Response(null, { status: 404 }));
    await launch(http);
    const args = { baseUrl: 'http://127.0.0.1:8811/v1', model: 'sample' };
    expect(await invoke('testConnection', args)).toEqual({ ok: false, code: 'DISPATCH_OFF' });
    expect(http).toHaveBeenCalledTimes(1);
    expect(http.mock.calls[0]![0]).toBe(args.baseUrl + '/models');
    expect(http.mock.calls[0]![1]?.method).toBe('GET');
    http.mockResolvedValueOnce(Response.json({ data: [{ id: 'sample' }] }));
    expect(await invoke('testConnection', args)).toMatchObject({ ok: true, data: { via: 'models' } });
  });
});

describe('S307 Codex speed consent', () => {
  const model = 'test-codex';
  const source = () => join(opts.dir, 'models_cache.json');
  const writeCache = () => writeFileSync(source(), JSON.stringify({
    client_version: '0.177.3',
    models: [
      { slug: model, visibility: 'list', additional_speed_tiers: ['fast'] },
      { slug: 'other', visibility: 'list', service_tiers: [{ id:'priority' }] },
      { slug: 'unknown', visibility: 'list', service_tiers: [{ name:'Fast' }] },
      { slug: 'ultra-only', visibility: 'list', additional_speed_tiers: ['ultrafast'] },
      { slug: 'hidden', visibility: 'hide', additional_speed_tiers: ['fast'] },
    ],
  }));

  it('requires exact scope and main window, including while dispatch is off', async () => {
    writeCache();
    const api = await launch();
    const set = opts.handlers.get('providers:setCodexFast')!;
    expect(await set('pet', model, null, true)).toMatchObject({ ok:false, code:'FORBIDDEN' });
    expect(await opts.handlers.get('providers:codexFast')!('pet',model,null)).toMatchObject({ ok:false, code:'FORBIDDEN' });
    for (const args of [[], [model,undefined,true], [model,null,'false'], [model,{},true], [model,'',true],
      [model,null,1], [model,null,true,1], ['bad name',null,true], ['other\n',null,true]]) {
      expect(await invoke('setCodexFast', ...args)).toMatchObject({ ok:false, code:'INVALID' });
    }
    expect(await invoke('codexFast',model)).toMatchObject({ ok:false });
    for (const name of ['unknown','ultra-only','missing','hidden']) {
      expect(await invoke('setCodexFast',name,null,true)).toMatchObject({ ok:false, code:'UNSUPPORTED' });
    }
    expect(await invoke('codexFast',model,null)).toEqual({ok:true,data:false});
    expect(await invoke('setCodexFast',model,null,true)).toEqual({ok:true,data:true});
    expect(await invoke('setCodexFast','other','B',true)).toEqual({ok:true,data:true});
    expect(api.dispatchEnabled()).toBe(false);
    expect(invoke('dispatchState')).toMatchObject({ data:{active:false,next:false} });
    expect((await launch()).dispatchEnabled()).toBe(false);
  });

  it('keeps team opt-outs across defaults, restarts and model changes, and rechecks capability', async () => {
    writeCache();
    await launch();
    await invoke('setCodexFast',model,null,true);
    await invoke('setCodexFast',model,'A',false);
    expect(await invoke('codexFast',model,'A')).toMatchObject({data:false});
    expect(await invoke('codexFast',model,'B')).toMatchObject({data:true});
    expect(await invoke('codexFast','other','B')).toMatchObject({data:false});
    expect(invoke('setDefaults',{codex:{model:'other',effort:'low',codexFast:true}})).toMatchObject({ok:true});
    await launch();
    expect(await invoke('codexFast','other','B')).toMatchObject({data:false});
    expect(await invoke('codexFast',model,'A')).toMatchObject({data:false});
    expect(await invoke('codexFast',model,'B')).toMatchObject({data:true});
    writeFileSync(source(), '{}');
    expect(await invoke('codexFast',model,'B')).toMatchObject({data:false});
    expect(await invoke('setCodexFast',model,null,false)).toEqual({ok:true,data:false});
    writeCache();
    expect(await invoke('codexFast',model,'B')).toMatchObject({data:false});
  });

  it('rejects damaged settings and preserves a later off while an enabling write is pending', async () => {
    writeCache();
    writeFileSync(settings(), JSON.stringify({codexFast:[
      {model,teamId:null,enabled:true},{model,teamId:'team',enabled:'no'},
    ]}));
    const api = await launch();
    expect(await invoke('codexFast',model,'team')).toMatchObject({data:false});
    await Promise.all([invoke('setCodexFast',model,null,true),invoke('setCodexFast',model,null,false)]);
    expect(api.providerStore().codexFast(model,null)).toBe(false);
    expect((await launch()).providerStore().codexFast(model,null)).toBe(false);
  });
});
