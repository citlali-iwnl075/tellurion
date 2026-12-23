// S348: 「系统资源」panel (TeamResources + useSystemResources).
// - not rendered without the preload bridge (web view / phone / older preload)
// - renders four mini bars (memory / CPU / GPU / VRAM), a C: free line and「—」
//   for whatever the main process could not read
// - values over 85% are marked as warning rows
// - polls every 5 s only while the window is visible
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { RESOURCE_WARN_PERCENT, TeamResources } from '@/components/TeamResources';
import { SYSTEM_RESOURCES_POLL_MS } from '@/lib/systemResources';
import type { SystemResourcesBridge, SystemResourcesResult, SystemResourcesSnapshot } from '../src/shared/systemResources/types';

const SNAP: SystemResourcesSnapshot = {
  memoryPercent: 62.5,
  cpuPercent: 12,
  gpuPercent: null,
  vramPercent: 91.6,
  diskFreeGb: 123.44,
};

function makeBridge(results: Array<SystemResourcesResult | Error> = [{ ok: true, data: SNAP }]) {
  let index = 0;
  const read = vi.fn(async (): Promise<SystemResourcesResult> => {
    const next = results[Math.min(index, results.length - 1)]!;
    index += 1;
    if (next instanceof Error) throw next;
    return next;
  });
  return { read } as SystemResourcesBridge & { read: typeof read };
}

function setHost(systemResources?: SystemResourcesBridge) {
  window.tellurion = {
    platform: 'win32',
    isDesktop: true,
    ...(systemResources ? { systemResources } : {}),
  } as unknown as NonNullable<Window['tellurion']>;
}

function ui() {
  return render(
    <I18nProvider locale="zh-CN">
      <TeamResources />
    </I18nProvider>,
  );
}

function row(metric: string): HTMLElement {
  const node = document.querySelector(`[data-resource="${metric}"]`);
  if (!node) throw new Error(`missing row ${metric}`);
  return node as HTMLElement;
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe('S348 TeamResources panel', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete window.tellurion;
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('renders nothing without the preload bridge (web view / phone)', async () => {
    delete window.tellurion;
    ui();
    await flush();
    expect(screen.queryByTestId('team-resources')).toBeNull();

    setHost();
    ui();
    await flush();
    expect(screen.queryByTestId('team-resources')).toBeNull();
  });

  it('shows four mini bars + C: free line from the main snapshot,「—」for missing items', async () => {
    const bridge = makeBridge();
    setHost(bridge);
    ui();
    const panel = await screen.findByTestId('team-resources');
    await waitFor(() => expect(row('memory').querySelector('.tl-res-val')?.textContent).toBe('63%'));
    expect(panel.querySelector('h3')?.textContent).toBe('系统资源');
    expect(panel.getAttribute('aria-label')).toBe('系统资源');

    expect(row('memory').querySelector('.tl-res-name')?.textContent).toBe('内存');
    expect((row('memory').querySelector('.tl-res-bar i') as HTMLElement).style.width).toBe('62.5%');
    expect(row('memory').dataset.high).toBe('false');

    expect(row('cpu').querySelector('.tl-res-val')?.textContent).toBe('12%');
    expect(row('cpu').dataset.high).toBe('false');

    expect(row('gpu').querySelector('.tl-res-name')?.textContent).toBe('GPU');
    expect(row('gpu').querySelector('.tl-res-val')?.textContent).toBe('—');
    expect((row('gpu').querySelector('.tl-res-bar i') as HTMLElement).style.width).toBe('0%');
    expect(row('gpu').dataset.high).toBe('false');

    expect(row('vram').querySelector('.tl-res-name')?.textContent).toBe('显存');
    expect(row('vram').querySelector('.tl-res-val')?.textContent).toBe('92%');
    expect(row('vram').dataset.high).toBe('true');

    expect(row('disk').querySelector('.tl-res-name')?.textContent).toBe('C 盘剩余');
    expect(row('disk').querySelector('.tl-res-val')?.textContent).toBe('123.4 GB');
    expect(row('disk').querySelector('.tl-res-bar')).toBeNull();
    expect(bridge.read).toHaveBeenCalledTimes(1);
  });

  it('marks exactly values above 85% as warning rows', async () => {
    expect(RESOURCE_WARN_PERCENT).toBe(85);
    const bridge = makeBridge([
      {
        ok: true,
        data: { memoryPercent: 85, cpuPercent: 85.1, gpuPercent: 100, vramPercent: 0, diskFreeGb: 1 },
      },
    ]);
    setHost(bridge);
    ui();
    await screen.findByTestId('team-resources');
    await waitFor(() => expect(row('cpu').querySelector('.tl-res-val')?.textContent).toBe('85%'));
    expect(row('memory').dataset.high).toBe('false');
    expect(row('cpu').dataset.high).toBe('true');
    expect(row('gpu').dataset.high).toBe('true');
    expect(row('gpu').querySelector('.tl-res-val')?.textContent).toBe('100%');
    expect(row('vram').dataset.high).toBe('false');
    expect(row('vram').querySelector('.tl-res-val')?.textContent).toBe('0%');
  });

  it('shows「—」for every item when the IPC answers an error or rejects (no crash)', async () => {
    setHost(makeBridge([{ ok: false, code: 'UNAVAILABLE' }]));
    ui();
    await screen.findByTestId('team-resources');
    await flush();
    for (const metric of ['memory', 'cpu', 'gpu', 'vram', 'disk']) {
      expect(row(metric).querySelector('.tl-res-val')?.textContent).toBe('—');
    }
    cleanup();

    setHost(makeBridge([new Error('ipc gone')]));
    ui();
    await screen.findByTestId('team-resources');
    await flush();
    expect(row('memory').querySelector('.tl-res-val')?.textContent).toBe('—');
    expect(row('disk').querySelector('.tl-res-val')?.textContent).toBe('—');
  });

  it('polls every 5 seconds and stops while the window is hidden, resuming on visible', async () => {
    vi.useFakeTimers();
    const bridge = makeBridge([{ ok: true, data: SNAP }]);
    setHost(bridge);
    ui();
    expect(bridge.read).toHaveBeenCalledTimes(1);
    expect(SYSTEM_RESOURCES_POLL_MS).toBe(5000);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(bridge.read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(bridge.read).toHaveBeenCalledTimes(4);

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15000);
    });
    expect(bridge.read).toHaveBeenCalledTimes(4);

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(bridge.read).toHaveBeenCalledTimes(5);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(bridge.read).toHaveBeenCalledTimes(6);
  });

  it('does not poll at all while mounted hidden and picks up once visible', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const bridge = makeBridge([{ ok: true, data: SNAP }]);
    setHost(bridge);
    ui();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(bridge.read).not.toHaveBeenCalled();
    expect(screen.getByTestId('team-resources')).toBeTruthy();

    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(bridge.read).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    await waitFor(() => expect(row('memory').querySelector('.tl-res-val')?.textContent).toBe('63%'));
  });
});
