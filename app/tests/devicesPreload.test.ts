// @vitest-environment node
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: {} as Record<string, any>,
  invoke: vi.fn(async (..._args: unknown[]) => ({ ok: true, data: null })),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (key: string, api: unknown) => (fake.exposed[key] = api) },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}));

let service: Record<string, (...args: unknown[]) => Promise<unknown>>;
beforeAll(async () => {
  await import('../src/preload/index');
  service = fake.exposed['tellurion'].service;
});
beforeEach(() => fake.invoke.mockClear());

describe('设备配对 preload: argument counts are exact', () => {
  it('exposes both replacement and listener while supporting the S438 reader', async () => {
    const identity = {state:'valid',pin:'b'.repeat(32)};
    const listener = {enabled:false};
    vi.mocked((await import('electron')).ipcRenderer.invoke).mockResolvedValueOnce({ok:true,data:{identity,listener}});
    expect(await service.rebuildPhoneIdentity!('a'.repeat(32))).toEqual({ok:true,data:{...identity,identity,listener}});
  });

  it('unsubscribes the exact identity change listener', async () => {
    const { ipcRenderer } = await import('electron');
    const cb = vi.fn();
    const off = fake.exposed.tellurion.service.onPhoneIdentity(cb);
    const [channel, handler] = vi.mocked(ipcRenderer.on).mock.calls.at(-1)!;
    expect(channel).toBe('svc:phoneIdentityChanged');
    handler({} as never);
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(channel,handler);
  });

  it('forwards well-formed calls to their channels', async () => {
    await service.devices!();
    await service.phoneLink!('read');
    await service.phoneIdentity!();
    await service.rebuildPhoneIdentity!('a'.repeat(32));
    await service.createPairing!();
    await service.decidePairing!('inv', true, 'f'.repeat(64));
    await service.decidePairing!('inv', true, 'f'.repeat(64), true);
    await service.revokeDevice!('device-1', 2);
    expect(fake.invoke.mock.calls).toEqual([
      ['svc:devices'],
      ['svc:phoneLink', 'read'],
      ['svc:phoneIdentity'],
      ['svc:rebuildPhoneIdentity', 'a'.repeat(32)],
      ['svc:createPairing'],
      ['svc:decidePairing', 'inv', true, 'f'.repeat(64)],
      ['svc:decidePairing', 'inv', true, 'f'.repeat(64), true],
      ['svc:revokeDevice', 'device-1', 2],
    ]);
  });

  it('answers INVALID without IPC for too many or too few arguments (no new code, no decision)', async () => {
    const bad: Array<[string, unknown[]]> = [
      ['devices', ['extra']],
      ['phoneLink', []],
      ['phoneIdentity', [true]],
      ['rebuildPhoneIdentity', []],
      ['rebuildPhoneIdentity', ['a'.repeat(32), true]],
      ['phoneLink', ['stop', true]],
      ['createPairing', ['extra']],
      ['decidePairing', ['inv', false]],
      ['decidePairing', ['inv', false, null, 'extra']],
      ['decidePairing', ['inv', false, null, true]],
      ['decidePairing', ['inv', true, 'f'.repeat(64), 1]],
      ['revokeDevice', ['device-1']],
      ['revokeDevice', ['device-1', 2, 'extra']],
    ];
    for (const [name, args] of bad) expect(await service[name]!(...args)).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});

describe('远程会话 preload: argument counts are exact', () => {
  it('forwards well-formed calls and refuses others without IPC', async () => {
    await service.remote!();
    await service.decideRemote!('req-1', true);
    await service.takeBackRemote!('ses-1');
    await service.stopRemote!('ses-1');
    expect(fake.invoke.mock.calls).toEqual([
      ['svc:remote'],
      ['svc:decideRemote', 'req-1', true],
      ['svc:takeBackRemote', 'ses-1'],
      ['svc:stopRemote', 'ses-1'],
    ]);
    fake.invoke.mockClear();
    const bad: Array<[string, unknown[]]> = [
      ['remote', ['extra']],
      ['decideRemote', ['req-1']],
      ['decideRemote', ['req-1', true, 'extra']],
      ['takeBackRemote', []],
      ['stopRemote', ['ses-1', 'extra']],
    ];
    for (const [name, args] of bad) expect(await service[name]!(...args)).toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
