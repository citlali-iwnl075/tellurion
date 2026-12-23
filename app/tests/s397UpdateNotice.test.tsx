import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { TopBar } from '@/components/Navigation';
import { UpdateNotice } from '@/components/UpdatesCard';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { onNavigateRequest } from '@/lib/teams';
import type { UpdateBridge, UpdateState } from '../src/shared/updates';

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

function setup() {
  let state: UpdateState = { automatic: true, phase: 'idle' };
  const listeners = new Set<(s: UpdateState) => void>();
  const push = (s: UpdateState) => {
    state = s;
    for (const listener of listeners) listener(s);
    return s;
  };
  const bridge: UpdateBridge = {
    state: async () => state,
    onChange: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    ignore: vi.fn(async () => push({ ...state, ignored: true })),
    check: vi.fn(async () => state),
    download: vi.fn(async () => state),
    install: vi.fn(async () => state),
    setAutomatic: vi.fn(async automatic => push({ ...state, automatic })),
  };
  vi.stubGlobal('tellurion', { updates: bridge, pet: { isVisible: async () => false, onVisibility: () => () => {} } });
  return { bridge, push, listeners };
}
const release: UpdateState = { phase: 'available', automatic: true, portable: true, version: '2.3.4' };

it('shows a passive, accessible notice by Settings and navigates through a filtered category on click', async () => {
  const { bridge, push, listeners } = setup();
  const navigate = vi.fn();
  const off = onNavigateRequest(navigate);
  const view = render(<I18nProvider locale="zh-CN">
    <TopBar screen="settings" onNavigate={vi.fn()} teamBadge={0} partnerDots={[]} online={0} crumb="设置" />
    <SettingsScreen isPhone={false} />
  </I18nProvider>);
  const search = screen.getByRole('searchbox') as HTMLInputElement;
  search.focus();
  fireEvent.change(search, { target: { value: '发送键' } });
  await act(async () => { push(release); });
  const notice = screen.getByRole('button', { name: '有新版本 2.3.4，查看软件更新' });
  expect(notice.nextElementSibling?.classList.contains('topbar-settings')).toBe(true);
  expect(document.activeElement).toBe(search);
  expect(navigate).not.toHaveBeenCalled();
  expect(bridge.download).not.toHaveBeenCalled();
  fireEvent.click(notice);
  expect(navigate).toHaveBeenCalledWith('settings');
  const go = await screen.findByRole('button', { name: '前往下载' });
  expect(search.value).toBe('');
  expect(document.querySelector('.settings-nav [aria-current="page"]')?.textContent).toBe('其他');
  fireEvent.click(go);
  await act(async () => {});
  expect(bridge.download).toHaveBeenCalledTimes(1);
  expect(bridge.install).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '这版先不提醒' }));
  await act(async () => {});
  expect(bridge.ignore).toHaveBeenCalledWith('2.3.4');
  expect(document.querySelector('.update-notice')).toBeNull();
  expect(screen.getByRole('button', { name: '前往下载' })).toBeTruthy();
  act(() => { push({ ...release, version: '2.4.0', portable: false }); });
  expect(screen.getByRole('button', { name: /有新版本 2\.4\.0/ })).toBeTruthy();
  expect(screen.getByRole('button', { name: '下载新版本' })).toBeTruthy();
  view.unmount();
  expect(listeners.size).toBe(0);
  off();
});

it.each(['zh-CN', 'zh-TW', 'en', 'ja'] as const)('does not let a stale state read erase a newer notice in %s', async locale => {
  const { push } = setup();
  render(<I18nProvider locale={locale}><UpdateNotice /></I18nProvider>);
  expect(screen.queryByRole('button')).toBeNull();
  await act(async () => { push(release); });
  const label = screen.getByRole('button', { name: /2\.3\.4/ });
  expect(label.title).toBe(label.getAttribute('aria-label'));
  act(() => { push({ phase: 'current', automatic: true }); });
  expect(screen.queryByRole('button')).toBeNull();
});
