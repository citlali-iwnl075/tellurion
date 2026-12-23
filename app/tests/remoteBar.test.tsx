import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { RemoteBar } from '@/components/RemoteBar';
import { allowRemote, remoteAsked, remoteState, resetRemote } from '@/lib/remote';

const ui = () => render(<I18nProvider locale="zh-CN"><RemoteBar /></I18nProvider>);

describe('远程小条 (第 6 批, computer side, simulated)', () => {
  beforeEach(() => resetRemote());
  afterEach(() => {
    cleanup();
    resetRemote();
    vi.useRealTimers();
  });

  it('shows nothing when no device is asking or connected', () => {
    const { container } = ui();
    expect(container.textContent).toBe('');
  });

  it('seeing and controlling are asked separately; Esc takes control back; stop ends it all', () => {
    ui();
    act(() => void remoteAsked('d1', 'Pixel 8', 'view'));
    // Control cannot be asked before the screen is shared.
    expect(remoteAsked('d1', 'Pixel 8', 'control')).toBeNull();
    const ask = screen.getByRole('alertdialog', { name: '「Pixel 8」想看这台电脑的画面' });
    fireEvent.click(screen.getByRole('button', { name: '允许看屏' }));
    expect(ask.isConnected).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('「Pixel 8」正在看这台电脑');
    expect(screen.queryByRole('button', { name: '收回控制' })).toBeNull();

    act(() => void remoteAsked('d1', 'Pixel 8', 'control'));
    expect(screen.getByRole('alertdialog', { name: '「Pixel 8」想控制这台电脑的鼠标和键盘' })).toBeTruthy();
    expect(screen.getByText('你一动鼠标或按 Esc，控制就会收回。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '允许控制' }));
    expect(screen.getByRole('status').textContent).toContain('「Pixel 8」正在控制这台电脑');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(remoteState().session?.control).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('正在看这台电脑');

    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(remoteState().session).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('Esc cancels a waiting control request and keeps the picture', () => {
    ui();
    act(() => void remoteAsked('d1', 'Pixel 8', 'view'));
    act(() => void allowRemote(remoteState().requests[0]!.id));
    act(() => void remoteAsked('d1', 'Pixel 8', 'control'));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('正在看');
  });

  it('asking again while a request is pending keeps the same card and countdown', () => {
    vi.useFakeTimers();
    const first = remoteAsked('d1', 'Pixel 8', 'view');
    vi.advanceTimersByTime(10_000);
    const again = remoteAsked('d1', 'Pixel 8', 'view');
    expect(again?.id).toBe(first?.id);
    expect(again?.expiresAt).toBe(first?.expiresAt);
    expect(remoteState().requests).toHaveLength(1);
  });

  it('a reconnect starts without control, and a declined or expired request grants nothing', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    ui();
    act(() => void remoteAsked('d1', 'Pixel 8', 'view'));
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    expect(remoteState()).toEqual({ requests: [], session: null });

    const late = remoteAsked('d1', 'Pixel 8', 'view')!;
    vi.setSystemTime(Date.now() + 31_000);
    let granted = true;
    act(() => {
      granted = allowRemote(late.id);
    });
    expect(granted).toBe(false);
    expect(remoteState().session).toBeNull();

    act(() => {
      allowRemote(remoteAsked('d1', 'Pixel 8', 'view')!.id);
      allowRemote(remoteAsked('d1', 'Pixel 8', 'control')!.id);
    });
    expect(remoteState().session?.control).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    act(() => void allowRemote(remoteAsked('d1', 'Pixel 8', 'view')!.id));
    expect(remoteState().session?.control).toBe(false);
  });
});
