import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { DesktopControlCard } from '@/components/DesktopControlCard';
import { resetDesktopControl, setDesktopControl, useDesktopControl } from '@/lib/desktopControl';
import type { DesktopControlBridge, DesktopControlSettings, SettingsResult } from '../src/shared/control/settings';
import { TeamDrawerBody } from '@/screens/team/TeamDrawer';
import { createDemoService } from '@/mock/memoryService';
import { PARTNERS } from '@/mock/data';
import type { Collaboration } from '../../protocol/index';

function Probe() {
  const s = useDesktopControl();
  return <output data-testid="state">{JSON.stringify(s)}</output>;
}

// Batch 7 screens (shape agreed with 龙娘 12/17): the switch only lets partners ask; every step is still approved.
describe('电脑操控 settings', () => {
  beforeEach(() => {
    localStorage.clear();
    resetDesktopControl();
  });
  afterEach(cleanup);

  it('starts off; turning it on offers the scope; the command bar has its own switch and shortcut', () => {
    render(
      <I18nProvider locale="zh-CN">
        <DesktopControlCard />
        <Probe />
      </I18nProvider>,
    );
    const state = () => JSON.parse(screen.getByTestId('state').textContent!);
    expect(state()).toEqual({ enabled: false, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' });
    expect(screen.queryByRole('radiogroup', { name: '范围' })).toBeNull();

    fireEvent.click(screen.getByRole('switch', { name: '让伙伴操控这台电脑' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '范围' })).getByRole('radio', { name: '只限一个窗口' }));
    expect(state()).toMatchObject({ enabled: true, scope: 'window' });

    fireEvent.click(screen.getByRole('switch', { name: '悬浮指令条' }));
    fireEvent.change(screen.getByRole('combobox', { name: '快捷键' }), { target: { value: 'Alt+Shift+Space' } });
    expect(state()).toMatchObject({ commandBarEnabled: true, shortcut: 'Alt+Shift+Space' });
    expect(JSON.parse(localStorage.getItem('tellurion.desktopControl')!)).toMatchObject({ enabled: true, shortcut: 'Alt+Shift+Space' });
  });
});

describe('「给你的」computer-control approvals', () => {
  afterEach(cleanup);

  it('names the operation and shows the summary as plain text', async () => {
    const svc = createDemoService(Date.now());
    const c = (await svc.collaboration('tellurion', null)) as { ok: true; data: Collaboration };
    const base = c.data.approvals[0]!;
    const collab: Collaboration = {
      ...c.data,
      approvals: [{ ...base, id: 'ap-desk', summary: '在「记事本」输入 12 个字 **不是粗体**', operation: 'desktop_type' }],
    };
    render(
      <I18nProvider locale="zh-CN">
        <TeamDrawerBody tab="asks" partners={PARTNERS} collab={collab} onMoreBoard={() => {}} />
      </I18nProvider>,
    );
    expect(screen.getByText('电脑操控 · 输入文字')).toBeTruthy();
    expect(screen.getByText('在「记事本」输入 12 个字 **不是粗体**')).toBeTruthy();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeTruthy();
  });
});

// Batch 7 settings live in main on the desktop: renderer only reads/patches through the bridge.
describe('电脑操控 settings on the desktop bridge', () => {
  beforeEach(() => {
    localStorage.clear();
    resetDesktopControl();
  });
  afterEach(() => {
    cleanup();
    resetDesktopControl();
    delete (window as unknown as { tellurion?: unknown }).tellurion;
  });

  const OFF: DesktopControlSettings = { enabled: false, scope: 'desktop', commandBarEnabled: false, shortcut: 'Ctrl+Alt+Space' };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function installHost(desktopControl?: DesktopControlBridge) {
    (window as unknown as { tellurion?: unknown }).tellurion = {
      platform: 'win32',
      isDesktop: true,
      onNavigate: () => () => {},
      pet: {},
      desktopControl,
    };
  }

  const stateOf = () => JSON.parse(screen.getByTestId('state').textContent!) as DesktopControlSettings;

  it('starts off, waits for main, and a late first read never overwrites a newer write', async () => {
    const firstRead = deferred<SettingsResult>();
    const bridge: DesktopControlBridge = {
      get: () => firstRead.promise,
      patch: async (p) => ({ ok: true, data: { ...OFF, ...p } }),
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    expect(stateOf()).toEqual(OFF);

    act(() => setDesktopControl({ enabled: true }));
    await waitFor(() => expect(stateOf()).toEqual({ ...OFF, enabled: true }));

    await act(async () => {
      firstRead.resolve({ ok: true, data: OFF });
      await firstRead.promise;
    });
    expect(stateOf()).toEqual({ ...OFF, enabled: true });
  });

  it('sends every patch immediately in call order, never optimistically, and shows only the newest confirmed value', async () => {
    const calls: unknown[] = [];
    const gates: Array<ReturnType<typeof deferred<SettingsResult>>> = [];
    let confirmed: DesktopControlSettings = { ...OFF };
    const bridge: DesktopControlBridge = {
      get: async () => ({ ok: true, data: OFF }),
      patch: (p) => {
        calls.push({ ...p });
        confirmed = { ...confirmed, ...p };
        const next: DesktopControlSettings = confirmed;
        const gate = deferred<SettingsResult>();
        gates.push(gate);
        return gate.promise.then((extra) => (extra.ok ? { ok: true as const, data: next } : extra));
      },
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );

    act(() => {
      setDesktopControl({ enabled: true });
      setDesktopControl({ scope: 'window' });
      setDesktopControl({ commandBarEnabled: true });
    });

    // All three are sent right away in call order; none waits for a previous reply.
    expect(calls).toEqual([{ enabled: true }, { scope: 'window' }, { commandBarEnabled: true }]);
    expect(stateOf()).toEqual(OFF); // main has not confirmed anything yet

    // Replies for older calls arriving before the newest one are stale and ignored.
    await act(async () => {
      gates[0]!.resolve({ ok: true, data: OFF });
      gates[1]!.resolve({ ok: true, data: OFF });
      await Promise.resolve();
    });
    expect(stateOf()).toEqual(OFF);

    await act(async () => {
      gates[2]!.resolve({ ok: true, data: OFF });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(stateOf()).toEqual({ ...OFF, enabled: true, scope: 'window', commandBarEnabled: true }),
    );
  });

  it('sends the closing patch even when the previous patch never answers, and a late old reply cannot bring it back', async () => {
    const calls: unknown[] = [];
    const gates: Array<ReturnType<typeof deferred<SettingsResult>>> = [];
    const bridge: DesktopControlBridge = {
      get: async () => ({ ok: true, data: { ...OFF, enabled: true } }),
      patch: (p) => {
        calls.push({ ...p });
        const gate = deferred<SettingsResult>();
        gates.push(gate);
        return gate.promise;
      },
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    await waitFor(() => expect(stateOf()).toEqual({ ...OFF, enabled: true }));

    act(() => {
      setDesktopControl({ shortcut: 'Ctrl+Shift+Space' });
      setDesktopControl({ enabled: false });
    });
    // Both patches were sent although the first reply has not arrived yet.
    expect(calls).toEqual([{ shortcut: 'Ctrl+Shift+Space' }, { enabled: false }]);

    const closed: DesktopControlSettings = { ...OFF, shortcut: 'Ctrl+Shift+Space' };
    await act(async () => {
      gates[1]!.resolve({ ok: true, data: closed });
      await Promise.resolve();
    });
    await waitFor(() => expect(stateOf()).toEqual(closed));

    // The first patch's reply arrives late with the old enabled=true; it must not be shown.
    await act(async () => {
      gates[0]!.resolve({ ok: true, data: { ...OFF, enabled: true, shortcut: 'Ctrl+Shift+Space' } });
      await Promise.resolve();
    });
    expect(stateOf()).toEqual(closed);
  });

  it('ignores a failed patch re-read that finishes after a newer patch was issued', async () => {
    let holdReads = false;
    const rereadGate = deferred<SettingsResult>();
    let readCalls = 0;
    const patchGates: Array<ReturnType<typeof deferred<SettingsResult>>> = [];
    const bridge: DesktopControlBridge = {
      get: () => {
        readCalls += 1;
        if (holdReads) return rereadGate.promise;
        return Promise.resolve({ ok: true, data: OFF });
      },
      patch: () => {
        const gate = deferred<SettingsResult>();
        patchGates.push(gate);
        return gate.promise;
      },
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    await waitFor(() => expect(readCalls).toBe(1)); // initial read
    holdReads = true;

    // First patch fails → the renderer re-reads main (held open).
    act(() => setDesktopControl({ enabled: false }));
    expect(patchGates).toHaveLength(1);
    await act(async () => {
      patchGates[0]!.resolve({ ok: false, code: 'IO' });
      await Promise.resolve();
    });
    await waitFor(() => expect(readCalls).toBe(2)); // stale re-read started

    // A newer patch is issued and confirmed while that re-read is still pending.
    act(() => setDesktopControl({ enabled: true }));
    expect(patchGates).toHaveLength(2);
    await act(async () => {
      patchGates[1]!.resolve({ ok: true, data: { ...OFF, enabled: true } });
      await Promise.resolve();
    });
    await waitFor(() => expect(stateOf()).toEqual({ ...OFF, enabled: true }));

    // The old re-read now answers with the stale off state and must be ignored.
    await act(async () => {
      rereadGate.resolve({ ok: true, data: OFF });
      await Promise.resolve();
    });
    expect(stateOf()).toEqual({ ...OFF, enabled: true });
  });

  it('catches bridge failures, re-reads main, and goes back to off when that read fails too', async () => {
    const enabled: SettingsResult = { ok: true, data: { ...OFF, enabled: true } };
    let getImpl: () => Promise<SettingsResult> = async () => enabled;
    let patchImpl: () => Promise<SettingsResult> = async () => {
      throw new Error('ipc down');
    };
    const bridge: DesktopControlBridge = {
      get: () => getImpl(),
      patch: () => patchImpl(),
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    await waitFor(() => expect(stateOf()).toEqual({ ...OFF, enabled: true }));

    let getCalls = 0;
    getImpl = async () => {
      getCalls += 1;
      return enabled;
    };
    act(() => setDesktopControl({ enabled: false }));
    await waitFor(() => expect(getCalls).toBe(1)); // rejected patch → re-read
    expect(stateOf()).toEqual({ ...OFF, enabled: true }); // confirmed value from main again

    getImpl = async () => {
      throw new Error('ipc down');
    };
    act(() => setDesktopControl({ enabled: false }));
    await waitFor(() => expect(stateOf()).toEqual(OFF)); // re-read failed → off
  });

  it('ignores an old localStorage cache (enabled=true) on the desktop: no read, write or migration', async () => {
    localStorage.setItem(
      'tellurion.desktopControl',
      JSON.stringify({ enabled: true, scope: 'window', commandBarEnabled: true, shortcut: 'Alt+Shift+Space' }),
    );
    const cacheBefore = localStorage.getItem('tellurion.desktopControl');
    let getCalls = 0;
    const bridge: DesktopControlBridge = {
      get: async () => {
        getCalls += 1;
        return { ok: true, data: OFF };
      },
      patch: async (p) => ({ ok: true, data: { ...OFF, ...p } }),
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    expect(stateOf()).toEqual(OFF); // defaults to off, not the cached enabled=true
    await waitFor(() => expect(getCalls).toBe(1));
    expect(stateOf()).toEqual(OFF);

    act(() => setDesktopControl({ enabled: true }));
    await waitFor(() => expect(stateOf()).toEqual({ ...OFF, enabled: true }));
    expect(localStorage.getItem('tellurion.desktopControl')).toBe(cacheBefore);
  });

  it('stays off when the host has no desktopControl bridge, without touching localStorage', async () => {
    localStorage.setItem('tellurion.desktopControl', JSON.stringify({ ...OFF, enabled: true }));
    const cacheBefore = localStorage.getItem('tellurion.desktopControl');
    installHost(undefined);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    expect(stateOf()).toEqual(OFF);
    act(() => setDesktopControl({ enabled: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(stateOf()).toEqual(OFF);
    expect(localStorage.getItem('tellurion.desktopControl')).toBe(cacheBefore);
  });

  it('discards responses of requests started before resetDesktopControl', async () => {
    const pendingRead = deferred<SettingsResult>();
    const pendingPatch = deferred<SettingsResult>();
    const bridge: DesktopControlBridge = {
      get: () => pendingRead.promise,
      patch: () => pendingPatch.promise,
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <Probe />
      </I18nProvider>,
    );
    act(() => setDesktopControl({ enabled: true }));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => resetDesktopControl());
    expect(stateOf()).toEqual(OFF);

    await act(async () => {
      pendingPatch.resolve({ ok: true, data: { ...OFF, enabled: true } });
      pendingRead.resolve({ ok: true, data: { ...OFF, enabled: true } });
      await Promise.resolve();
    });
    expect(stateOf()).toEqual(OFF);
  });

  it('DesktopControlCard clicks send only patches through the bridge on the desktop', async () => {
    let mainState: DesktopControlSettings = { ...OFF };
    const sent: unknown[] = [];
    const bridge: DesktopControlBridge = {
      get: async () => ({ ok: true, data: { ...mainState } }),
      patch: async (p) => {
        sent.push({ ...p });
        mainState = { ...mainState, ...p };
        return { ok: true, data: { ...mainState } };
      },
    };
    installHost(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <DesktopControlCard />
        <Probe />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('switch', { name: '让伙伴操控这台电脑' }));
    await waitFor(() => expect(stateOf()).toMatchObject({ enabled: true }));
    expect(sent).toEqual([{ enabled: true }]);

    fireEvent.click(screen.getByRole('switch', { name: '悬浮指令条' }));
    await waitFor(() => expect(stateOf()).toMatchObject({ commandBarEnabled: true }));
    expect(sent[sent.length - 1]).toEqual({ commandBarEnabled: true });
    expect(localStorage.getItem('tellurion.desktopControl')).toBeNull();
  });
});
