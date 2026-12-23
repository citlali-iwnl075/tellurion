import { it, expect, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { setServiceBridge, type ServiceBridge, type ServiceStatus } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import { useTeams } from '@/lib/teams';

it('a dead service invalidates a late team snapshot until ready', async () => {
  const svc: ServiceBridge = createDemoService(Date.now());
  let status!: (s: ServiceStatus) => void;
  const off = vi.fn();
  const listeners = new Set<typeof status>();
  status = s => listeners.forEach(fn => fn(s));
  svc.onStatus = cb => { listeners.add(cb); return () => { listeners.delete(cb); off(); }; };
  const snapshot = await svc.channels();
  let release!: () => void;
  vi.spyOn(svc, 'channels').mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(snapshot);
  }));
  setServiceBridge(svc);
  const hook = renderHook(useTeams);
  try {
    await act(async () => { status({ state: 'offline', reason: 'service_exited' }); release(); });
    expect(hook.result.current.error).toBe('OFFLINE');
    act(() => status({ state: 'ready' }));
    await waitFor(() => expect(hook.result.current.teams).not.toBeNull());
    expect(hook.result.current.error).toBeNull();
  } finally {
    hook.unmount();
    setServiceBridge(undefined);
  }
  expect(off).toHaveBeenCalledTimes(2);
});

it('replaces the old stream and reloads snapshots after a new handshake', async () => {
  const svc: ServiceBridge = createDemoService(Date.now());
  let update!: (s: ServiceStatus) => void;
  svc.onStatus = cb => { update = cb; return () => {}; };
  const sub = vi.spyOn(svc, 'subscribe');
  const events = vi.spyOn(svc, 'onEvent');
  setServiceBridge(svc);
  const { onServiceEvent } = await import('@/lib/service');
  const receive = vi.fn();
  const off = onServiceEvent(receive);
  try {
    await waitFor(() => expect(sub).toHaveBeenCalledTimes(1));
    const old = events.mock.calls[0][0];
    update({state:'reconnecting',attempt:1});
    update({state:'ready'});
    await waitFor(() => expect(sub).toHaveBeenCalledTimes(2));
    expect(receive).toHaveBeenCalledWith('reset');
    receive.mockClear();
    old({seq:99999} as Parameters<typeof old>[0]);
    expect(receive).not.toHaveBeenCalled();
  } finally { off(); setServiceBridge(undefined); }
});
