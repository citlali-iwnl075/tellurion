// S493: title bar resource pill. Replaces the S348 sidebar panel.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { ResourcePill } from '@/components/ResourcePill';
import { parseDetails, readSystemResourceDetails } from '../src/main/systemResourceDetails';
import type { SystemResourcesSnapshot } from '../src/shared/systemResources/types';

const GB = 1024 ** 3;
const SNAP: SystemResourcesSnapshot = { memoryPercent: 49, memoryFreeGb: 14.2, cpuPercent: 11, gpuPercent: null, vramPercent: 91.6, diskFreeGb: 29.5 };
const DETAILS = {
  memory: { freeGb: 14.2, totalGb: 31.6 }, commit: { freeGb: 2, totalGb: 33.6 },
  disks: [{ name: 'C:', freeGb: 29.5, totalGb: 199.7 }, { name: 'D:', freeGb: 5, totalGb: 1682.3 }],
  processes: [{ name: 'editor', gb: 0.8 }, { name: 'browser', gb: 0.4 }],
};
const visible = (state: string) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setup(snap: Partial<SystemResourcesSnapshot> | null = {}) {
  const read = vi.fn(async () => (snap ? { ok: true, data: { ...SNAP, ...snap } } : { ok: false, code: 'UNAVAILABLE' }));
  const details = vi.fn(async () => ({ ok: true, data: DETAILS }));
  window.tellurion = { platform: 'win32', isDesktop: true, systemResources: { read, details } } as never;
  render(<I18nProvider locale="zh-CN"><ResourcePill /></I18nProvider>);
  return { read, details };
}
const pill = () => screen.getByTestId('resource-pill');
const row = (id: string) => document.querySelector<HTMLElement>(`[data-resource="${id}"]`);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); delete window.tellurion; visible('visible'); });

describe('ResourcePill', () => {
  it('is absent without the desktop bridge', () => {
    render(<I18nProvider locale="zh-CN"><ResourcePill /></I18nProvider>);
    expect(screen.queryByTestId('resource-pill')).toBeNull();
  });

  it('shows free memory and disk, and reads details only while open', async () => {
    const { read, details } = setup();
    await wait(0);
    expect(pill().textContent).toContain('14.2 GB');
    expect(pill().textContent).toContain('29.5 GB');
    expect(pill().dataset.state).toBe('ok');
    await wait(15000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(details).not.toHaveBeenCalled();

    fireEvent.click(pill());
    await wait(0);
    expect(screen.getByRole('dialog').textContent).toContain('充足');
    expect(row('memory')?.textContent).toBe('内存可用 14.2 / 31.6 GB');
    expect(row('commit')?.dataset.high).toBe('true');
    expect(row('cpu')?.textContent).toBe('CPU11%');
    expect(row('gpu')).toBeNull();
    expect(row('vram')?.dataset.high).toBe('true');
    expect(row('C:')?.dataset.high).toBe('false');
    expect(row('D:')?.dataset.high).toBe('true');
    expect(document.querySelectorAll('.res-panel ol li')).toHaveLength(2);
    await wait(10000);
    expect(details).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(pill());
    await wait(30000);
    expect(details).toHaveBeenCalledTimes(2);
  });

  it('closes on an outside press, not on one inside', async () => {
    setup();
    fireEvent.click(pill());
    await wait(0);
    fireEvent.pointerDown(screen.getByRole('dialog'));
    expect(screen.queryByRole('dialog')).not.toBeNull();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([{ memoryPercent: 86 }, { diskFreeGb: 9.9 }])('warns when %o', async (snap) => {
    setup(snap);
    await wait(0);
    expect(pill().dataset.state).toBe('tight');
  });

  it('clears old disk and process readings on failure and recovers on the next poll', async () => {
    const { details } = setup();
    fireEvent.click(pill());
    await wait(0);
    expect(row('D:')).not.toBeNull();
    details.mockRejectedValueOnce(new Error('unavailable'));
    await wait(10000);
    expect(row('D:')).toBeNull();
    expect(screen.queryByText('editor')).toBeNull();
    await wait(10000);
    expect(row('D:')).not.toBeNull();
    fireEvent.click(pill());
    details.mockImplementationOnce(() => new Promise(() => {}));
    fireEvent.click(pill());
    expect(row('D:')).toBeNull();
  });

  it('shows dashes when nothing can be read', async () => {
    setup(null);
    await wait(0);
    expect(pill().textContent).toContain('—');
    expect(pill().dataset.state).toBe('unknown');
  });

  it('stops asking while the window is hidden', async () => {
    visible('hidden');
    const { read } = setup();
    await wait(30000);
    expect(read).not.toHaveBeenCalled();
    visible('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('details probe', () => {
  it('converts sizes and drops unusable entries', () => {
    expect(parseDetails(JSON.stringify({
      memory: { free: 8 * GB, total: 16 * GB }, commit: { free: 1, total: 0 },
      disks: [{ name: 'C:', free: 10 * GB, total: 100 * GB }, { name: '../', free: 1, total: 2 }],
      processes: [{ name: 'a', bytes: GB }, { name: 'b', bytes: null }],
    }))).toEqual({
      memory: { freeGb: 8, totalGb: 16 }, commit: null,
      disks: [{ name: 'C:', freeGb: 10, totalGb: 100 }], processes: [{ name: 'a', gb: 1 }],
    });
  });

  it('shares one probe between overlapping calls and never runs off Windows', async () => {
    const probe = vi.fn(async () => '{}');
    await Promise.all([readSystemResourceDetails(probe, 'win32'), readSystemResourceDetails(probe, 'win32')]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await readSystemResourceDetails(probe, 'linux')).toBeNull();
    expect(probe).toHaveBeenCalledTimes(1);
  });
});
