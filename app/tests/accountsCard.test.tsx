// S344c/S344d: AccountsCard component (now mounted from SettingsScreen when the accounts bridge exists).
// Covers: list rendering (系统默认 + accounts), current badge, all four row actions,
// rename trimming/validation, two-step remove confirmation, error/notice display,
// the 新增账号 form (auto id / typed id / local validation), and four-locale copy in locales.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AccountsCard, type AccountsCardProps } from '@/components/AccountsCard';
import { I18nProvider, LOCALES, type Locale } from '@/i18n';
import { suggestAccountId, accountIdFromLabel } from '@/lib/accounts';
import type { AccountsSettings } from '../src/shared/accounts/types';

afterEach(cleanup);

function makeSettings(over: {
  claudeActive?: string | null;
  claudeAccounts?: AccountsSettings['providers']['claude']['accounts'];
  codexActive?: string | null;
  codexAccounts?: AccountsSettings['providers']['codex']['accounts'];
} = {}): AccountsSettings {
  return {
    version: 1,
    root: 'D:\\Tellurion\\accounts',
    autoSwitch: false,
    providers: {
      claude: {
        activeId: over.claudeActive === undefined ? null : over.claudeActive,
        accounts: over.claudeAccounts ?? [
          { id: 'work', label: '工作', createdAt: 1 },
          { id: 'backup', label: '备用', createdAt: 2 },
        ],
      },
      codex: {
        activeId: over.codexActive === undefined ? null : over.codexActive,
        accounts: over.codexAccounts ?? [],
      },
    },
  };
}

function renderCard(
  settings: AccountsSettings = makeSettings(),
  props: Partial<AccountsCardProps> = {},
  locale: Locale = 'zh-CN',
) {
  return render(
    <I18nProvider locale={locale}>
      <AccountsCard settings={settings} {...props} />
    </I18nProvider>,
  );
}

describe('S344d AccountsCard — locale copy', () => {
  it('ships the accounts copy in all four locales (settings.accounts.*)', () => {
    const keys = [
      'settings.accounts.title',
      'settings.accounts.desc',
      'settings.accounts.defaultAccount',
      'settings.accounts.defaultHint',
      'settings.accounts.currentBadge',
      'settings.accounts.setActive',
      'settings.accounts.login',
      'settings.accounts.rename',
      'settings.accounts.remove',
      'settings.accounts.confirmRemove',
      'settings.accounts.cancel',
      'settings.accounts.save',
      'settings.accounts.renameLabel',
      'settings.accounts.empty',
      'settings.accounts.loginOpened',
      'settings.accounts.labelInvalid',
      'settings.accounts.removeConfirm',
      'settings.accounts.actionFailed',
      'settings.accounts.add',
      'settings.accounts.addLabel',
      'settings.accounts.addLabelPlaceholder',
      'settings.accounts.addId',
      'settings.accounts.addIdPlaceholder',
      'settings.accounts.addSubmit',
      'settings.accounts.idInvalid',
      'settings.accounts.idReserved',
      'settings.accounts.idTaken',
      'settings.accounts.error.INVALID',
      'settings.accounts.error.UNKNOWN_PROVIDER',
      'settings.accounts.error.UNKNOWN_ACCOUNT',
      'settings.accounts.error.CORRUPT',
      'settings.accounts.error.STORAGE',
      'settings.accounts.error.BUSY',
      'settings.accounts.error.UNAVAILABLE',
      'settings.accounts.error.FORBIDDEN',
    ] as const;
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja'] as const) {
      const table = LOCALES[locale] as Record<string, string>;
      for (const key of keys) {
        expect(typeof table[key], `${locale}.${key}`).toBe('string');
        expect(table[key].length, `${locale}.${key}`).toBeGreaterThan(0);
      }
      expect(table['settings.accounts.removeConfirm'], locale).toContain('{{label}}');
    }
    // The zh-CN strings differ per locale (copy was really translated, not copied).
    expect((LOCALES.en as Record<string, string>)['settings.accounts.title']).not.toBe(
      (LOCALES['zh-CN'] as Record<string, string>)['settings.accounts.title'],
    );
    expect((LOCALES.ja as Record<string, string>)['settings.accounts.title']).not.toBe(
      (LOCALES['zh-CN'] as Record<string, string>)['settings.accounts.title'],
    );
  });
});

describe('S344c AccountsCard — words and list', () => {
  it('lists 系统默认 first and every account with its four actions', () => {
    renderCard();
    expect(screen.getByTestId('accounts-card')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '伙伴账号' })).toBeTruthy();

    const systemRow = within(screen.getByTestId('account-row-claude-system'));
    expect(systemRow.getByText('系统默认')).toBeTruthy();
    expect(systemRow.getByTestId('account-current-claude-system').textContent).toBe('当前使用');
    expect(systemRow.getByRole('button', { name: '设为当前' })).toHaveProperty('disabled', true);
    // 系统默认 row has no login / rename / remove.
    expect(systemRow.queryByRole('button', { name: '登录' })).toBeNull();
    expect(systemRow.queryByRole('button', { name: '改名' })).toBeNull();
    expect(systemRow.queryByRole('button', { name: '删除' })).toBeNull();

    const workRow = within(screen.getByTestId('account-row-claude-work'));
    expect(workRow.getByText('工作')).toBeTruthy();
    expect(workRow.getByText('work')).toBeTruthy();
    expect(workRow.getByRole('button', { name: '设为当前' })).toHaveProperty('disabled', false);
    expect(workRow.getByRole('button', { name: '登录' })).toBeTruthy();
    expect(workRow.getByRole('button', { name: '改名' })).toBeTruthy();
    expect(workRow.getByRole('button', { name: '删除' })).toBeTruthy();
    expect(workRow.queryByTestId('account-current-claude-work')).toBeNull();

    const backupRow = within(screen.getByTestId('account-row-claude-backup'));
    expect(backupRow.getByText('备用')).toBeTruthy();
  });

  it('marks the selected account as current and disables its own 设为当前', () => {
    renderCard(makeSettings({ claudeActive: 'work' }));
    const systemRow = within(screen.getByTestId('account-row-claude-system'));
    expect(systemRow.queryByTestId('account-current-claude-system')).toBeNull();
    expect(systemRow.getByRole('button', { name: '设为当前' })).toHaveProperty('disabled', false);

    const workRow = within(screen.getByTestId('account-row-claude-work'));
    expect(workRow.getByTestId('account-current-claude-work').textContent).toBe('当前使用');
    expect(workRow.getByRole('button', { name: '设为当前' })).toHaveProperty('disabled', true);
    expect(workRow.getByRole('button', { name: '登录' })).toHaveProperty('disabled', false);
  });

  it('shows the empty hint when a provider has no extra accounts', () => {
    renderCard(makeSettings({ claudeAccounts: [] }));
    expect(screen.getByTestId('accounts-empty').textContent).toBe('还没有额外账号，目前用的是系统默认。');
    expect(screen.getByTestId('account-row-claude-system')).toBeTruthy();
  });
});

describe('S344c AccountsCard — actions', () => {
  it('设为当前 on an account calls onSetActive(provider, id)', async () => {
    const onSetActive = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onSetActive });
    fireEvent.click(screen.getByTestId('account-set-active-claude-work'));
    await waitFor(() => expect(onSetActive).toHaveBeenCalledWith('claude', 'work'));
    expect(onSetActive).toHaveBeenCalledTimes(1);
  });

  it('设为当前 on 系统默认 calls onSetActive(provider, null)', async () => {
    const onSetActive = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings({ claudeActive: 'work' }), { onSetActive });
    fireEvent.click(screen.getByTestId('account-set-active-claude-system'));
    await waitFor(() => expect(onSetActive).toHaveBeenCalledWith('claude', null));
  });

  it('登录 calls onLogin and shows the window-opened notice on success', async () => {
    const onLogin = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onLogin });
    fireEvent.click(screen.getByTestId('account-login-claude-work'));
    await waitFor(() => expect(onLogin).toHaveBeenCalledWith('claude', 'work'));
    await waitFor(() =>
      expect(screen.getByTestId('accounts-notice').textContent).toBe('已打开登录窗口，请在窗口里完成登录。'),
    );
    expect(screen.queryByTestId('accounts-error')).toBeNull();
  });

  it('改名: trims the label, calls onRename and closes the editor on success', async () => {
    const onRename = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onRename });
    fireEvent.click(screen.getByTestId('account-rename-claude-work'));
    const input = screen.getByTestId('account-rename-input-claude-work') as HTMLInputElement;
    expect(input.value).toBe('工作');
    fireEvent.change(input, { target: { value: '  新名字 ' } });
    fireEvent.click(screen.getByTestId('account-rename-save-claude-work'));
    await waitFor(() => expect(onRename).toHaveBeenCalledWith('claude', 'work', '新名字'));
    await waitFor(() => expect(screen.queryByTestId('account-rename-input-claude-work')).toBeNull());
    expect(screen.getByTestId('account-row-claude-work')).toBeTruthy();
  });

  it('改名: rejects an empty / control-character label without calling onRename', async () => {
    const onRename = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onRename });
    fireEvent.click(screen.getByTestId('account-rename-claude-work'));
    fireEvent.change(screen.getByTestId('account-rename-input-claude-work'), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('account-rename-save-claude-work'));
    await waitFor(() =>
      expect(screen.getByTestId('accounts-error').textContent).toBe('名称为 1～40 个字，不能包含控制字符。'),
    );
    expect(onRename).not.toHaveBeenCalled();
    // Editor stays open so the user can fix it.
    expect(screen.getByTestId('account-rename-input-claude-work')).toBeTruthy();

    // A single-line text input strips newlines, so use a control character it keeps.
    fireEvent.change(screen.getByTestId('account-rename-input-claude-work'), { target: { value: 'a\u0001b' } });
    fireEvent.click(screen.getByTestId('account-rename-save-claude-work'));
    expect(onRename).not.toHaveBeenCalled();
    expect(screen.getByTestId('accounts-error').textContent).toBe('名称为 1～40 个字，不能包含控制字符。');
  });

  it('改名: cancel returns to the row without calling onRename', () => {
    const onRename = vi.fn();
    renderCard(makeSettings(), { onRename });
    fireEvent.click(screen.getByTestId('account-rename-claude-work'));
    fireEvent.change(screen.getByTestId('account-rename-input-claude-work'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('account-rename-cancel-claude-work'));
    expect(screen.queryByTestId('account-rename-input-claude-work')).toBeNull();
    expect(screen.getByTestId('account-rename-claude-work')).toBeTruthy();
    expect(onRename).not.toHaveBeenCalled();
  });

  it('删除: asks for confirmation first, cancel keeps the account', async () => {
    const onRemove = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onRemove });
    fireEvent.click(screen.getByTestId('account-remove-claude-work'));
    expect(screen.getByText('确定删除账号「工作」？凭证文件不会删掉。')).toBeTruthy();
    expect(onRemove).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('account-remove-cancel-claude-work'));
    expect(screen.queryByText('确定删除账号「工作」？凭证文件不会删掉。')).toBeNull();
    expect(screen.getByTestId('account-remove-claude-work')).toBeTruthy();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it('删除: 确认删除 calls onRemove and closes the confirmation on success', async () => {
    const onRemove = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onRemove });
    fireEvent.click(screen.getByTestId('account-remove-claude-work'));
    fireEvent.click(screen.getByTestId('account-remove-confirm-claude-work'));
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith('claude', 'work'));
    await waitFor(() => expect(screen.queryByText('确定删除账号「工作」？凭证文件不会删掉。')).toBeNull());
  });

  it('shows the localized message for a failed result (BUSY / STORAGE)', async () => {
    const onSetActive = vi.fn(async () => ({ ok: false as const, code: 'BUSY' as const }));
    renderCard(makeSettings({ claudeActive: 'work' }), { onSetActive });
    fireEvent.click(screen.getByTestId('account-set-active-claude-backup'));
    await waitFor(() =>
      expect(screen.getByTestId('accounts-error').textContent).toBe('现在正在切换账号，请稍等一下。'),
    );
  });

  it('a rejected promise shows the generic failure message', async () => {
    const onLogin = vi.fn(async () => {
      throw new Error('boom');
    });
    renderCard(makeSettings(), { onLogin });
    fireEvent.click(screen.getByTestId('account-login-claude-work'));
    await waitFor(() => expect(screen.getByTestId('accounts-error').textContent).toBe('操作失败，请再试一次。'));
    expect(screen.queryByTestId('accounts-notice')).toBeNull();
  });

  it('keeps the editor open when onRename returns a failure', async () => {
    const onRename = vi.fn(async () => ({ ok: false as const, code: 'CORRUPT' as const }));
    renderCard(makeSettings(), { onRename });
    fireEvent.click(screen.getByTestId('account-rename-claude-work'));
    fireEvent.change(screen.getByTestId('account-rename-input-claude-work'), { target: { value: '新名字' } });
    fireEvent.click(screen.getByTestId('account-rename-save-claude-work'));
    await waitFor(() => expect(onRename).toHaveBeenCalledWith('claude', 'work', '新名字'));
    await waitFor(() => expect(screen.getByTestId('accounts-error')).toBeTruthy());
    expect(screen.getByTestId('account-rename-input-claude-work')).toBeTruthy();
  });
});

describe('S344d AccountsCard — 新增账号', () => {
  it('opens the add form, derives the id from the name and calls onAdd(provider, { id, label })', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings({ claudeAccounts: [] }), { onAdd });
    expect(screen.queryByTestId('accounts-add-form')).toBeNull();
    fireEvent.click(screen.getByTestId('accounts-add'));
    expect(screen.getByTestId('accounts-add-form')).toBeTruthy();

    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '  Work 2026  ' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('claude', { id: 'work-2026', label: 'Work 2026' }));
    await waitFor(() => expect(screen.queryByTestId('accounts-add-form')).toBeNull());
  });

  it('a pure-CJK name gets an acc-<6 hex> id when the id field is left blank', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '备用号' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
    const [, input] = onAdd.mock.calls[0] as unknown as [string, { id: string; label: string }];
    expect(input.label).toBe('备用号');
    expect(input.id).toMatch(/^acc-[0-9a-f]{6}$/);
  });

  it('uses the typed id when it is valid and free', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '新工作' } });
    fireEvent.change(screen.getByTestId('accounts-add-id'), { target: { value: '  new-job ' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('claude', { id: 'new-job', label: '新工作' }));
  });

  it('rejects an empty / control-character name locally', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    expect(screen.getByTestId('accounts-add-error').textContent).toBe('名称为 1～40 个字，不能包含控制字符。');

    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: 'a\u0001b' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    expect(screen.getByTestId('accounts-add-error').textContent).toBe('名称为 1～40 个字，不能包含控制字符。');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('rejects a malformed typed id locally', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '新工作' } });
    fireEvent.change(screen.getByTestId('accounts-add-id'), { target: { value: 'Bad_ID' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    expect(screen.getByTestId('accounts-add-error').textContent).toContain('账号 ID 只能用 a–z、0–9 和连字符（-）');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('rejects the reserved id "system" and an id already taken by another account', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '新工作' } });

    fireEvent.change(screen.getByTestId('accounts-add-id'), { target: { value: 'system' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    expect(screen.getByTestId('accounts-add-error').textContent).toBe('这个 ID 为系统保留，请换一个。');

    fireEvent.change(screen.getByTestId('accounts-add-id'), { target: { value: 'work' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    expect(screen.getByTestId('accounts-add-error').textContent).toBe('已经有账号使用这个 ID，请换一个。');
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('keeps the add form open and shows the error when onAdd fails', async () => {
    const onAdd = vi.fn(async () => ({ ok: false as const, code: 'STORAGE' as const }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '新工作' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('accounts-error').textContent).toContain('读写账号设置失败'));
    expect(screen.getByTestId('accounts-add-form')).toBeTruthy();
    expect(screen.getByTestId('accounts-add-label')).toBeTruthy();
  });

  it('cancel closes the add form without calling onAdd; switching tabs resets it', async () => {
    const onAdd = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(makeSettings(), { onAdd });
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: 'x' } });
    fireEvent.click(screen.getByTestId('accounts-add-cancel'));
    expect(screen.queryByTestId('accounts-add-form')).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.click(screen.getByTestId('accounts-tab-codex'));
    expect(screen.queryByTestId('accounts-add-form')).toBeNull();
    fireEvent.click(screen.getByTestId('accounts-add'));
    fireEvent.change(screen.getByTestId('accounts-add-label'), { target: { value: '家里' } });
    fireEvent.click(screen.getByTestId('accounts-add-submit'));
    await waitFor(() => expect(onAdd).toHaveBeenCalledWith('codex', expect.objectContaining({ label: '家里' })));
  });
});

describe('S344d account id helpers', () => {
  it('accountIdFromLabel slugifies ASCII names and returns empty for unusable ones', () => {
    expect(accountIdFromLabel('Work 2026')).toBe('work-2026');
    expect(accountIdFromLabel('  Cafe\u0301  ')).toBe('cafe');
    expect(accountIdFromLabel('备用号')).toBe('');
    expect(accountIdFromLabel('system')).toBe('');
    expect(accountIdFromLabel('---')).toBe('');
  });

  it('suggestAccountId uses the slug when free and falls back to acc-<6 hex> when taken or CJK', () => {
    expect(suggestAccountId('Work', [])).toBe('work');
    expect(suggestAccountId('Work', ['work'])).toMatch(/^acc-[0-9a-f]{6}$/);
    expect(suggestAccountId('备用号', ['work'], () => 0)).toBe('acc-000000');
    expect(suggestAccountId('备用号', ['acc-000000'], () => 0)).toBe('acc-000001');
  });
});

describe('S344c AccountsCard — provider tabs and locales', () => {
  it('switches between Claude and Codex lists and routes actions to the selected provider', async () => {
    const onSetActive = vi.fn(async () => ({ ok: true as const, data: null }));
    renderCard(
      makeSettings({ codexAccounts: [{ id: 'home', label: '家里', createdAt: 3 }] }),
      { onSetActive },
    );
    expect(screen.getByTestId('accounts-tab-claude').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('accounts-tab-codex').getAttribute('aria-selected')).toBe('false');
    // Claude rows are visible, codex rows are not.
    expect(screen.getByTestId('account-row-claude-work')).toBeTruthy();
    expect(screen.queryByTestId('account-row-codex-home')).toBeNull();

    fireEvent.click(screen.getByTestId('accounts-tab-codex'));
    expect(screen.getByTestId('accounts-tab-codex').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('account-row-codex-system')).toBeTruthy();
    expect(screen.getByTestId('account-row-codex-home')).toBeTruthy();
    expect(screen.queryByTestId('account-row-claude-work')).toBeNull();

    fireEvent.click(screen.getByTestId('account-set-active-codex-home'));
    await waitFor(() => expect(onSetActive).toHaveBeenCalledWith('codex', 'home'));
  });

  it('initialProvider opens on the requested tab', () => {
    renderCard(makeSettings(), { initialProvider: 'codex' });
    expect(screen.getByTestId('accounts-tab-codex').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('account-row-codex-system')).toBeTruthy();
  });

  it('renders English copy when the provider locale is en', () => {
    renderCard(makeSettings(), {}, 'en');
    expect(screen.getByRole('heading', { name: 'Partner accounts' })).toBeTruthy();
    expect(screen.getByText('System default')).toBeTruthy();
    const workRow = within(screen.getByTestId('account-row-claude-work'));
    expect(workRow.getByRole('button', { name: 'Use this account' })).toBeTruthy();
    expect(workRow.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(workRow.getByRole('button', { name: 'Rename' })).toBeTruthy();
    expect(workRow.getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add account' })).toBeTruthy();
  });

  it('renders Japanese copy when the provider locale is ja', () => {
    renderCard(makeSettings(), {}, 'ja');
    expect(screen.getByRole('heading', { name: 'パートナーのアカウント' })).toBeTruthy();
    expect(screen.getByText('システム既定')).toBeTruthy();
    const workRow = within(screen.getByTestId('account-row-claude-work'));
    expect(workRow.getByRole('button', { name: 'このアカウントを使う' })).toBeTruthy();
    expect(workRow.getByRole('button', { name: 'ログイン' })).toBeTruthy();
  });
});
