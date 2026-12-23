// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { agentCatalog } from '../../protocol/acpAgents.mjs';
import { validAccessChange } from '../src/main/partnerAccess';
import type { ServiceBridge } from '../src/renderer/src/lib/service';

const fake = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: fake.expose },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
}));

it('only exposes a zero-argument ACP catalog to the renderer', async () => {
  await import('../src/preload/index');
  const bridge: ServiceBridge = fake.expose.mock.calls.find(([name]) => name === 'tellurion')![1].service;
  const list = bridge.acpAgents!;
  await list();
  expect(await Reflect.apply(list, bridge, [{ command: 'untrusted' }])).toEqual({ ok: false, code: 'INVALID' });
  expect(fake.invoke.mock.calls).toEqual([['svc:acpAgents']]);
});

it('allows registered ACP agents but no arbitrary launch commands or ids', () => {
  const change = { requestId: 'new', expectedSeq: 1, partnerId: 'qwen', state: 'active' };
  expect(validAccessChange(change)).toBe(true);
  expect(validAccessChange({ ...change, command: 'not-allowed' })).toBe(false);
  expect(validAccessChange({ ...change, partnerId: 'unknown' })).toBe(false);
  for (const { id: partnerId, enabled } of agentCatalog('')) {
    expect(validAccessChange({ ...change, partnerId }), partnerId).toBe(enabled);
  }
});
