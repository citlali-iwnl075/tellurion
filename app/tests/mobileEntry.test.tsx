import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MobileRoot } from '@/mobile/MobileRoot';
import { mobileLocale } from '@/mobile/copy';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('phone shell mode selection', () => {
  it('starts at the chooser even with preview flags and never touches the desktop bridge, storage or network', () => {
    history.replaceState(null, '', '/?peerDemo=1&sttDemo=1&remoteDemo=1&window=remote-capture&mode=local');
    const get = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('previous-channel');
    const set = vi.spyOn(Storage.prototype, 'setItem');
    const bridge = vi.fn();
    const request = vi.fn();
    vi.stubGlobal('tellurion', new Proxy({}, { get: bridge }));
    vi.stubGlobal('fetch', request);
    const { unmount } = render(<MobileRoot locale="zh-CN" />);
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(screen.getByRole('heading').textContent).toBe('选择使用模式');
    fireEvent.click(screen.getByRole('button', { name: /连电脑/ }));
    // No native plugin here, so say the build is at fault instead of blaming the computer.
    expect(screen.getByText('无法连接')).toBeTruthy();
    expect(screen.queryByText(/Tailscale/)).toBeNull();
    expect(screen.queryByText('手机本机')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('heading')).toBe(document.activeElement);
    fireEvent.click(screen.getByRole('button', { name: '返回选择模式' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /连电脑/ }));
    fireEvent.click(screen.getByRole('button', { name: /手机本机/ }));
    expect(screen.getByText('还没开放')).toBeTruthy();
    expect(screen.queryByText(/Tailscale/)).toBeNull();
    expect(screen.queryByText('离线')).toBeNull();
    expect(screen.queryByText('连电脑')).toBeNull();
    unmount();
    render(<MobileRoot locale="zh-CN" />);
    expect(screen.getByRole('heading').textContent).toBe('选择使用模式');
    // The language picked on this phone is the only thing read here.
    expect(get.mock.calls.every(([key]) => key === 'tellurion.phone.locale')).toBe(true);
    for (const spy of [set, bridge, request]) expect(spy).not.toHaveBeenCalled();
  });

  it('unmounts local content and never restores it in computer mode', () => {
    render(<MobileRoot locale="zh-CN" />);
    fireEvent.click(screen.getByRole('button', { name: /手机本机/ }));
    const local = screen.getByRole('heading');
    fireEvent.click(screen.getByRole('button', { name: '返回选择模式' }));
    expect(local.isConnected).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /手机本机/ }));
    fireEvent.click(screen.getByRole('button', { name: /连电脑/ }));
    expect(screen.queryByText(/文件只保存在/)).toBeNull();
    expect(screen.getByRole('heading').textContent).toBe('连电脑');
  });

  it.each([
    ['zh-Hans-CN', '选择使用模式', '离线', '还没开放'],
    ['zh-Hant-TW', '選擇使用模式', '離線', '還沒開放'],
    ['ja-JP', 'モードを選択', 'オフライン', '未提供'],
    ['en-US', 'Choose a mode', 'Offline', 'Not available yet'],
    ['fr', 'Choose a mode', 'Offline', 'Not available yet'],
  ])('uses the device language %s', (language, title, offline, local) => {
    render(<MobileRoot locale={mobileLocale(language)} />);
    expect(screen.getByRole('heading').textContent).toBe(title);
    expect(screen.getByText(offline)).toBeTruthy();
    expect(screen.getByText(local)).toBeTruthy();
  });
});
