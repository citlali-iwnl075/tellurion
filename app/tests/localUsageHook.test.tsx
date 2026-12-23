import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { setLocalUsageBridge, useLocalUsage } from '@/lib/localUsage';
import type { LocalUsageData, LocalUsageResult } from '../src/shared/usageLocal/types';

function makeData(scanning: boolean, requests = 0): LocalUsageData {
  return {
    scanning,
    partial: scanning,
    updatedAt: scanning ? null : 1000,
    rows: requests
      ? [
          {
            partner: 'claude',
            day: '2026-12-15',
            model: 'claude-sonnet-4-5',
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            requests,
          },
        ]
      : [],
    totals: { input: scanning ? 0 : 10, output: scanning ? 0 : 2, cacheRead: 0, cacheWrite: 0, requests: scanning ? 0 : requests },
    skipped: { tooLarge: 0, unreadable: 0, pending: scanning ? 1 : 0 },
  };
}

const ok = (data: LocalUsageData): LocalUsageResult => ({ ok: true, data });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLocalUsageBridge(undefined);
  delete (window as unknown as { tellurion?: unknown }).tellurion;
});

describe('useLocalUsage', () => {
  it('is not live without the desktop bridge', () => {
    const { result } = renderHook(() => useLocalUsage(100));
    expect(result.current.live).toBe(false);
    expect(result.current.data).toBeNull();
    expect(result.current.failed).toBe(false);
    result.current.refresh(); // no bridge: must be a safe no-op
    expect(result.current.data).toBeNull();
  });

  it('reads through window.tellurion.usageLocal when no test bridge is injected', async () => {
    const usageLocal = vi.fn(async () => ok(makeData(false, 1)));
    (window as unknown as { tellurion?: { usageLocal: typeof usageLocal } }).tellurion = { usageLocal };
    const { result } = renderHook(() => useLocalUsage(100));
    expect(result.current.live).toBe(true);
    await act(async () => {});
    expect(usageLocal).toHaveBeenCalledTimes(1);
    expect(result.current.failed).toBe(false);
    expect(result.current.data?.totals.requests).toBe(1);
  });

  it('polls while the scan is running and stops once scanning is false', async () => {
    vi.useFakeTimers();
    const usageLocal = vi
      .fn<() => Promise<LocalUsageResult>>()
      .mockResolvedValueOnce(ok(makeData(true)))
      .mockResolvedValueOnce(ok(makeData(false, 2)));
    setLocalUsageBridge({ usageLocal });
    const { result } = renderHook(() => useLocalUsage(500));

    await act(async () => {});
    expect(usageLocal).toHaveBeenCalledTimes(1);
    expect(result.current.data?.scanning).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(499);
    });
    expect(usageLocal).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(usageLocal).toHaveBeenCalledTimes(2);
    expect(result.current.data?.scanning).toBe(false);
    expect(result.current.data?.totals.requests).toBe(2);

    // No more polling after a ready answer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(usageLocal).toHaveBeenCalledTimes(2);
  });

  it('sets failed on { ok: false } and recovers on refresh()', async () => {
    const usageLocal = vi
      .fn<() => Promise<LocalUsageResult>>()
      .mockResolvedValueOnce({ ok: false, code: 'SCAN_FAILED' })
      .mockResolvedValueOnce(ok(makeData(false, 3)));
    setLocalUsageBridge({ usageLocal });
    const { result } = renderHook(() => useLocalUsage(100));
    await act(async () => {});
    expect(result.current.failed).toBe(true);
    expect(result.current.data).toBeNull();

    await act(async () => {
      result.current.refresh();
    });
    expect(usageLocal).toHaveBeenCalledTimes(2);
    expect(result.current.failed).toBe(false);
    expect(result.current.data?.totals.requests).toBe(3);
  });

  it('sets failed when the bridge rejects and recovers on refresh()', async () => {
    const usageLocal = vi
      .fn<() => Promise<LocalUsageResult>>()
      .mockRejectedValueOnce(new Error('ipc down'))
      .mockResolvedValueOnce(ok(makeData(false, 1)));
    setLocalUsageBridge({ usageLocal });
    const { result } = renderHook(() => useLocalUsage(100));
    await act(async () => {});
    expect(result.current.failed).toBe(true);

    await act(async () => {
      result.current.refresh();
    });
    expect(result.current.failed).toBe(false);
    expect(result.current.data?.totals.requests).toBe(1);
  });

  it('stops polling after unmount', async () => {
    vi.useFakeTimers();
    const usageLocal = vi.fn(async () => ok(makeData(true)));
    setLocalUsageBridge({ usageLocal });
    const { unmount } = renderHook(() => useLocalUsage(500));
    await act(async () => {});
    expect(usageLocal).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(usageLocal).toHaveBeenCalledTimes(1);
  });

  it('ignores a stale answer that resolves after a newer refresh()', async () => {
    let resolveFirst: (r: LocalUsageResult) => void = () => {};
    let resolveSecond: (r: LocalUsageResult) => void = () => {};
    const usageLocal = vi
      .fn<() => Promise<LocalUsageResult>>()
      .mockImplementationOnce(() => new Promise<LocalUsageResult>((res) => (resolveFirst = res)))
      .mockImplementationOnce(() => new Promise<LocalUsageResult>((res) => (resolveSecond = res)));
    setLocalUsageBridge({ usageLocal });
    const { result } = renderHook(() => useLocalUsage(100));
    await act(async () => {});
    expect(usageLocal).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.refresh();
    });
    expect(usageLocal).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond(ok(makeData(false, 9)));
    });
    expect(result.current.data?.totals.requests).toBe(9);

    // The older request lands late with stale data: it must not overwrite the newer answer.
    await act(async () => {
      resolveFirst(ok(makeData(false, 4)));
    });
    expect(result.current.data?.totals.requests).toBe(9);
  });
});
