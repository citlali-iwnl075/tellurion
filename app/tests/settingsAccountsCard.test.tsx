// S344d: the accounts card mounted in SettingsScreen.
// - hidden when the preload has no `accounts` bridge (browser / phone shell)
// - visible when `window.tellurion.accounts` exists, showing what accounts:read returned
// - the settings search finds it by 「账号」
// - row actions and the 新增账号 form go through the bridge and redraw with the returned snapshot
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { resetProfile } from '@/lib/profile';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { setImageGenBridge } from '@/lib/imageGen';
import { setAccountsBridge } from '@/lib/accounts';
import type { AccountProvider, AccountsBridge, AccountsSettings } from '../src/shared/accounts/types';

function makeSettings(): AccountsSettings {
  return {
    version: 1,
    root: 'D:\\Tellurion\\accounts',
    autoSwitch: false,
    providers: {
      claude: {
        activeId: null,
        accounts: [{ id: 'work', label: '工作', createdAt: 1 }],
      },
      codex: { activeId: null, accounts: [] },
    },
  };
}

function makeBridge(initial: AccountsSettings = makeSettings()) {
  let settings = initial;
  const bridge: AccountsBridge = {
    read: vi.fn(async () => ({ ok: true as const, data: settings })),
    add: vi.fn(async (provider: AccountProvider, input: { id: string; label: string }) => {
      settings = {
        ...settings,
        providers: {
          ...settings.providers,
          [provider]: {
            ...settings.providers[provider],
            accounts: [...settings.providers[provider].accounts, { ...input, createdAt: 9 }],
          },
        },
      };
      return { ok: true as const, data: settings };
    }),
    remove: vi.fn(async (provider: AccountProvider, id: string) => {
      const block = settings.providers[provider];
      settings = {
        ...settings,
        providers: {
          ...settings.providers,
          [provider]: {
            activeId: block.activeId === id ? null : block.activeId,
            accounts: block.accounts.filter((entry) => entry.id !== id),
          },
        },
      };
      return { ok: true as const, data: settings };
    }),
    setLabel: vi.fn(async (provider: AccountProvider, id: string, label: string) => {
      settings = {
        ...settings,
        providers: {
          ...settings.providers,
          [provider]: {
            ...settings.providers[provider],
            accounts: settings.providers[provider].accounts.map((entry) =>
              entry.id === id ? { ...entry, label } : entry,
            ),
          },
        },
      };
      return { ok: true as const, data: settings };
    }),
    setActive: vi.fn(async (provider: AccountProvider, id: string | null) => {
      settings = {
        ...settings,
        providers: {
          ...settings.providers,
          [provider]: { ...settings.providers[provider], activeId: id },
        },
      };
      return { ok: true as const, data: settings };
    }),
    login: vi.fn(async () => ({ ok: true as const, data: null })),
  };
  return bridge;
}

function makeHost(accounts?: AccountsBridge) {
  return {
    platform: 'win32',
    isDesktop: true,
    onNavigate: () => () => {},
    pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
    ...(accounts ? { accounts } : {}),
  } as unknown as NonNullable<Window['tellurion']>;
}

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <SettingsScreen />
    </I18nProvider>,
  );

const searchBox = () => screen.getByRole('searchbox') as HTMLInputElement;

describe('S344d SettingsScreen — accounts card mount', () => {
  beforeEach(() => {
    localStorage.clear();
    resetProfile();
    resetPartnerSettings();
    resetDrafts();
    setAccountsBridge(null);
  });
  afterEach(() => {
    cleanup();
    setImageGenBridge(null);
    setAccountsBridge(null);
    delete window.tellurion;
  });

  it('stays hidden when the preload has no accounts bridge', async () => {
    window.tellurion = makeHost();
    ui();
    // Let any effect flush.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId('accounts-card')).toBeNull();
    expect(screen.queryByRole('heading', { name: '伙伴账号' })).toBeNull();
  });

  it('mounts the accounts card with the bridge and shows what accounts:read returned', async () => {
    const bridge = makeBridge();
    window.tellurion = makeHost(bridge);
    ui();
    const card = await screen.findByTestId('accounts-card');
    expect(within(card).getByRole('heading', { name: '伙伴账号' })).toBeTruthy();
    expect(within(card).getByTestId('account-row-claude-work').textContent).toContain('工作');
    expect(within(card).getByTestId('account-row-claude-system').textContent).toContain('系统默认');
    expect(bridge.read).toHaveBeenCalledTimes(1);
  });

  it('the settings search finds the accounts card by 「账号」', async () => {
    window.tellurion = makeHost(makeBridge());
    ui();
    await screen.findByTestId('accounts-card');
    expect(screen.getByText('设置助手')).toBeTruthy();

    fireEvent.change(searchBox(), { target: { value: '账号' } });
    expect(screen.getByRole('heading', { name: '伙伴账号' })).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();

    fireEvent.change(searchBox(), { target: { value: 'zzzz' } });
    expect(screen.queryByTestId('accounts-card')).toBeNull();
  });

  it('sets an account active through the bridge and redraws from the returned snapshot', async () => {
    const bridge = makeBridge();
    window.tellurion = makeHost(bridge);
    ui();
    await screen.findByTestId('accounts-card');
    fireEvent.click(screen.getByTestId('account-set-active-claude-work'));
    await waitFor(() => expect(bridge.setActive).toHaveBeenCalledWith('claude', 'work'));
    await waitFor(() => expect(screen.getByTestId('account-current-claude-work').textContent).toBe('当前使用'));
    const systemRow = within(screen.getByTestId('account-row-claude-system'));
    expect(systemRow.getByRole('button', { name: '设为当前' })).toHaveProperty('disabled', false);
  });

  it('adds an account from the card form through accounts:add and lists it after the snapshot returns', async () => {
    const bridge = makeBridge();
    window.tellurion = makeHost(bridge);
    ui();
    await screen.findByTestId('accounts-card');
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '备用' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    await waitFor(() => expect(bridge.add).toHaveBeenCalledTimes(1));
    const [provider, input] = vi.mocked(bridge.add).mock.calls[0] as unknown as [string, { id: string; label: string }];
    expect(provider).toBe('claude');
    expect(input.label).toBe('备用');
    expect(input.id).toMatch(/^acc-[0-9a-f]{6}$/);
    await waitFor(() => expect(screen.getByTestId(`account-row-claude-${input.id}`)).toBeTruthy());
    expect(screen.queryByTestId('accounts-add-form')).toBeNull();
  });

  it('removes an account after confirmation through accounts:remove', async () => {
    const bridge = makeBridge();
    window.tellurion = makeHost(bridge);
    ui();
    await screen.findByTestId('accounts-card');
    fireEvent.click(screen.getByTestId('account-remove-claude-work'));
    fireEvent.click(screen.getByTestId('account-remove-confirm-claude-work'));
    await waitFor(() => expect(bridge.remove).toHaveBeenCalledWith('claude', 'work'));
    await waitFor(() => expect(screen.queryByTestId('account-row-claude-work')).toBeNull());
  });

  it('shows the translated error when the bridge returns a failure', async () => {
    const bridge = makeBridge();
    bridge.setActive = vi.fn(async () => ({ ok: false as const, code: 'BUSY' as const }));
    window.tellurion = makeHost(bridge);
    ui();
    await screen.findByTestId('accounts-card');
    fireEvent.click(screen.getByTestId('account-set-active-claude-work'));
    await waitFor(() =>
      expect(screen.getByTestId('accounts-error').textContent).toBe('现在正在切换账号，请稍等一下。'),
    );
  });
});
