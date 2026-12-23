// S221: "带上我自己的 Claude 设置" — renderer hook + the switch row in the partners card of SettingsScreen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { setClaudeUserSettingsBridge, type ClaudeUserSettingsBridge } from '@/lib/claudeUserSettings';
import type { ClaudeUserSettingsResult } from '../src/shared/claudeSettings/types';

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: {
    resize: () => {},
    drag: () => {},
    open: () => {},
    setVisible: () => {},
    isVisible: () => Promise.resolve(true),
    onVisibility: () => () => {},
  },
} as unknown as NonNullable<Window['tellurion']>;

const ui = (locale: Locale = 'zh-CN') =>
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>
  );

function makeBridge(initial = false, options: { failSet?: boolean } = {}) {
  let enabled = initial;
  const get = vi.fn(async (): Promise<ClaudeUserSettingsResult> => ({ ok: true, data: { enabled } }));
  const set = vi.fn(async (value: boolean): Promise<ClaudeUserSettingsResult> => {
    if (options.failSet) return { ok: false, code: 'STORAGE' };
    if (typeof value !== 'boolean') return { ok: false, code: 'INVALID' };
    enabled = value;
    return { ok: true, data: { enabled } };
  });
  return { bridge: { get, set } as ClaudeUserSettingsBridge, get, set };
}

const switchEl = (name = '带上我自己的 Claude 设置') => screen.getByRole('switch', { name }) as HTMLButtonElement;

describe('S221 Claude user-settings switch in SettingsScreen', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    setClaudeUserSettingsBridge(null);
    delete window.tellurion;
  });

  it('reads the switch on mount and toggling calls the IPC bridge', async () => {
    const { bridge, get, set } = makeBridge(false);
    setClaudeUserSettingsBridge(bridge);
    ui();
    expect(screen.getByText('带上我自己的 Claude 设置')).toBeTruthy();
    expect(
      screen.getByText('伙伴会读你电脑上的 Claude 设置、CLAUDE.md、技能和插件，每次多用约 5 千 token')
    ).toBeTruthy();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const sw = switchEl();
    expect(sw.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(sw);
    expect(set).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(switchEl());
    expect(set).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('false'));
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('shows the stored on state when the bridge answers true', async () => {
    const { bridge, get, set } = makeBridge(true);
    setClaudeUserSettingsBridge(bridge);
    ui();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('true'));
    expect(set).not.toHaveBeenCalled();
  });

  it('reverts the switch when the store rejects the write (e.g. STORAGE)', async () => {
    const { bridge, set } = makeBridge(false, { failSet: true });
    setClaudeUserSettingsBridge(bridge);
    ui();
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(switchEl());
    expect(set).toHaveBeenCalledWith(true);
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('false'));
  });

  it('is hidden when no bridge exists (browser / phone shell / older preload)', () => {
    ui();
    expect(screen.queryByTestId('claude-user-settings')).toBeNull();
    expect(screen.queryByRole('switch', { name: '带上我自己的 Claude 设置' })).toBeNull();
  });

  it('sits in the partners card (not a new page) and is found by the settings search', async () => {
    const { bridge } = makeBridge(false);
    setClaudeUserSettingsBridge(bridge);
    ui();
    const row = screen.getByTestId('claude-user-settings');
    // Inside the card that holds the partner list heading.
    const card = document.getElementById('settings-partners-title')?.closest('section') ?? null;
    expect(card).not.toBeNull();
    expect(card!.contains(row)).toBe(true);
    const searchBox = screen.getByRole('searchbox', { name: /搜索设置项/ }) as HTMLInputElement;
    fireEvent.change(searchBox, { target: { value: 'Claude 设置' } });
    expect(screen.getByTestId('claude-user-settings')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });

  it('has the four locale texts (zh-CN, zh-TW, en, ja)', async () => {
    const expected: Array<[Locale, string]> = [
      ['zh-CN', '带上我自己的 Claude 设置'],
      ['zh-TW', '帶上我自己的 Claude 設定'],
      ['en', 'Use my own Claude settings'],
      ['ja', '自分の Claude 設定を使う'],
    ];
    for (const [locale, title] of expected) {
      const { bridge } = makeBridge(false);
      setClaudeUserSettingsBridge(bridge);
      ui(locale);
      expect(screen.getByRole('switch', { name: title })).toBeTruthy();
      expect(screen.getByText(title)).toBeTruthy();
      cleanup();
    }
  });
});
