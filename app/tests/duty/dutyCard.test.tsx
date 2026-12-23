// S242: the 「值班」 switch card on the Settings screen.
// Reads/writes the main-process setting through the preload bridge (`window.tellurion.dutyEnabled`)
// and is not rendered at all when that bridge is missing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider, type Locale } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile, setProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { setDutyEnabledBridge, type DutyEnabledBridge } from '@/lib/dutyEnabled';
import type { DutyEnabledResult } from '../../src/shared/duty/types';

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

const ui = (locale: Locale = 'zh-CN') => {
  render(
    <I18nProvider locale={locale}>
      <SettingsScreen />
    </I18nProvider>
  );
  fireEvent.click(document.querySelector('[data-settings-category="computer"]')!);
};

function makeBridge(initial = true, options: { failSet?: boolean } = {}) {
  let enabled = initial;
  const get = vi.fn(async (): Promise<DutyEnabledResult> => ({ ok: true, data: { enabled } }));
  const set = vi.fn(async (value: boolean): Promise<DutyEnabledResult> => {
    if (options.failSet) return { ok: false, code: 'STORAGE' };
    if (typeof value !== 'boolean') return { ok: false, code: 'INVALID' };
    enabled = value;
    return { ok: true, data: { enabled } };
  });
  return { bridge: { get, set } as DutyEnabledBridge, get, set };
}

const switchEl = (name = '值班') => screen.getByRole('switch', { name }) as HTMLButtonElement;

describe('S242 duty switch card in SettingsScreen', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    setDutyEnabledBridge(null);
    delete window.tellurion;
  });

  it('reads the switch on mount and toggling writes through the bridge', async () => {
    const { bridge, get, set } = makeBridge(true);
    setDutyEnabledBridge(bridge);
    ui();
    expect(screen.getByTestId('duty-card')).toBeTruthy();
    expect(screen.getByText('值班')).toBeTruthy();
    expect(screen.getByText('额度用完时，由回话模型判断要不要叫醒伙伴或提醒你')).toBeTruthy();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(switchEl().getAttribute('aria-checked')).toBe('true');

    fireEvent.click(switchEl());
    expect(set).toHaveBeenLastCalledWith(false);
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('false'));

    fireEvent.click(switchEl());
    expect(set).toHaveBeenLastCalledWith(true);
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('true'));
    expect(set).toHaveBeenCalledTimes(2);
  });

  it('shows the stored off state when the bridge answers false', async () => {
    const { bridge, get, set } = makeBridge(false);
    setDutyEnabledBridge(bridge);
    ui();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('false'));
    expect(set).not.toHaveBeenCalled();
  });

  it('reverts the switch when the main process rejects the write (e.g. STORAGE)', async () => {
    const { bridge, set } = makeBridge(true, { failSet: true });
    setDutyEnabledBridge(bridge);
    ui();
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(switchEl());
    expect(set).toHaveBeenCalledWith(false);
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('true'));
  });

  it('is not shown when window.tellurion has no dutyEnabled bridge (browser / phone shell / older preload)', () => {
    ui();
    expect(screen.queryByTestId('duty-card')).toBeNull();
    expect(screen.queryByRole('switch', { name: '值班' })).toBeNull();
    expect(screen.queryByText('值班')).toBeNull();
  });

  it('is not shown when there is no window.tellurion at all', () => {
    delete window.tellurion;
    ui();
    expect(screen.queryByTestId('duty-card')).toBeNull();
  });

  it('uses window.tellurion.dutyEnabled directly (no test override)', async () => {
    const { bridge, get } = makeBridge(false);
    window.tellurion = { ...hostStub, dutyEnabled: bridge };

    ui();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(switchEl().getAttribute('aria-checked')).toBe('false'));
  });

  it('never renders the user name in the card', async () => {
    setProfile({ name: '小明', avatar: null });
    const { bridge } = makeBridge(true);
    setDutyEnabledBridge(bridge);
    ui();
    const card = screen.getByTestId('duty-card');
    expect(card.textContent ?? '').not.toContain('小明');
    expect(card.textContent ?? '').not.toMatch(/小明/);
  });

  it('is found by the settings search', async () => {
    const { bridge } = makeBridge(true);
    setDutyEnabledBridge(bridge);
    ui();
    const searchBox = screen.getByRole('searchbox', { name: /搜索设置项/ }) as HTMLInputElement;
    fireEvent.change(searchBox, { target: { value: '额度用完' } });
    expect(screen.getByTestId('duty-card')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });

  it('has the four locale texts (zh-CN, zh-TW, en, ja)', () => {
    const expected: Array<[Locale, string, string]> = [
      ['zh-CN', '值班', '额度用完时，由回话模型判断要不要叫醒伙伴或提醒你'],
      ['zh-TW', '值班', '額度用完時，由回話模型判斷要不要叫醒夥伴或提醒你'],
      ['en', 'On duty', 'When a quota runs out, the responder model decides whether to wake partners or remind you'],
      [
        'ja',
        '当番',
        '利用枠を使い切ったとき、応答モデルがパートナーを起こすかあなたに知らせるかを判断します',
      ],
    ];
    for (const [locale, title, desc] of expected) {
      const { bridge } = makeBridge(true);
      setDutyEnabledBridge(bridge);
      ui(locale);
      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(desc)).toBeTruthy();
      expect(screen.getByRole('switch', { name: title })).toBeTruthy();
      cleanup();
    }
  });
});
