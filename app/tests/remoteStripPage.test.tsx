import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { RemoteStripRoot } from '@/components/RemoteStripRoot';
import { resetRemote, setRemoteStripBridge, type RemoteState } from '@/lib/remote';

// The strip window only listens to what the main process pushes and hands the owner's answers back.
const SESSION: RemoteState = { requests: [], session: { id: 'ses-1', deviceId: 'd1', deviceName: 'Pixel 8', startedAt: Date.now(), control: true } };

function fakeStrip(first: RemoteState) {
  let push: (s: RemoteState) => void = () => {};
  const strip = {
    state: vi.fn(async () => ({ ok: true as const, data: first })),
    decide: vi.fn(async () => undefined),
    takeBack: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    setHeight: vi.fn(async (_px: number) => undefined),
    onChanged: vi.fn((cb: (s: RemoteState) => void) => {
      push = cb;
      return () => (push = () => {});
    }),
  };
  setRemoteStripBridge(strip);
  return { strip, push: (s: RemoteState) => act(() => push(s)) };
}
const ui = () => render(<I18nProvider locale="zh-CN"><RemoteStripRoot /></I18nProvider>);
const flush = () => act(async () => void (await Promise.resolve()));

describe('远程置顶小窗页面 (第 6 批)', () => {
  beforeEach(() => resetRemote());
  afterEach(() => {
    cleanup();
    setRemoteStripBridge(null);
    resetRemote();
  });

  it('shows the first snapshot, then whatever the main process pushes', async () => {
    const { push } = fakeStrip(SESSION);
    ui();
    await flush();
    expect(screen.getByRole('status').textContent).toContain('「Pixel 8」正在控制这台电脑');
    push({ requests: [], session: null });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a push that arrives before the first read wins over it', async () => {
    const { push } = fakeStrip(SESSION);
    ui();
    push({ requests: [], session: null });
    await flush();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('answers go through the strip bridge; stop disappears at once; Esc takes back', async () => {
    const { strip } = fakeStrip(SESSION);
    ui();
    await flush();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(strip.takeBack).toHaveBeenCalledWith('ses-1');
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(strip.stop).toHaveBeenCalledWith('ses-1');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('request cards answer through the strip bridge', async () => {
    const { strip } = fakeStrip({ requests: [{ id: 'req-1', deviceId: 'd1', deviceName: 'Pixel 8', kind: 'view', expiresAt: Date.now() + 30_000 }], session: null });
    ui();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '允许看屏' }));
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(strip.decide.mock.calls).toEqual([
      ['req-1', true],
      ['req-1', false],
    ]);
  });

  it('reports its height to the main process within the allowed range', async () => {
    const { strip } = fakeStrip(SESSION);
    ui();
    await flush();
    const px = strip.setHeight.mock.calls[0]?.[0] ?? 0;
    expect(px).toBeGreaterThanOrEqual(60);
    expect(px).toBeLessThanOrEqual(400);
  });
});
