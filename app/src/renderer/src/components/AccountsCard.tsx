/**
 * S344d: 伙伴账号卡片（挂在 SettingsScreen 的伙伴设定之后，只有桌面端 preload 有 accounts 桥
 * 时才显示）。S344c 的四语文案已搬进 locales（settings.accounts.*）。
 *
 * 纯展示 + 回呼：由父层传 settings（main 的 AccountsSettings 快照）与动作回呼；每个回呼可回
 * AccountsIpcResult，失败时按错误码显示白话提示。组件自己不读写任何存储。
 * 列表：每个 provider（Claude / Codex）一份清单，「系统默认」排第一，其后是额外账号；
 * 额外账号有「设为当前」「登录」「改名」「删除」（删除要点一次确认），系统默认只有「设为当前」。
 * 「新增账号」：填名称，ID 可由名称自动产生（ASCII slug，纯中文名时用 acc-<6 位十六进制>），
 * 也可以自填；格式、保留字、撞名都在本地先挡一次，再交 main 的 accounts:add 验。
 */
import { useState } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { suggestAccountId } from '@/lib/accounts';
import {
  ACCOUNT_PROVIDERS,
  RESERVED_ACCOUNT_IDS,
  isValidAccountId,
  normalizeAccountLabel,
  type AccountEntry,
  type AccountProvider,
  type AccountsIpcErrorCode,
  type AccountsIpcResult,
  type AccountsSettings,
} from '../../../shared/accounts/types';

export const PROVIDER_NAMES: Record<AccountProvider, string> = { claude: 'Claude', codex: 'Codex' };

const ERROR_KEYS: Record<AccountsIpcErrorCode, MessageKey> = {
  INVALID: 'settings.accounts.error.INVALID',
  UNKNOWN_PROVIDER: 'settings.accounts.error.UNKNOWN_PROVIDER',
  UNKNOWN_ACCOUNT: 'settings.accounts.error.UNKNOWN_ACCOUNT',
  CORRUPT: 'settings.accounts.error.CORRUPT',
  STORAGE: 'settings.accounts.error.STORAGE',
  BUSY: 'settings.accounts.error.BUSY',
  UNAVAILABLE: 'settings.accounts.error.UNAVAILABLE',
  FORBIDDEN: 'settings.accounts.error.FORBIDDEN',
};

export type AccountsActionResult =
  | void
  | AccountsIpcResult<unknown>
  | Promise<void | AccountsIpcResult<unknown>>;

export interface AccountsCardProps {
  settings: AccountsSettings;
  initialProvider?: AccountProvider;
  onAdd?: (provider: AccountProvider, input: { id: string; label: string }) => AccountsActionResult;
  onSetActive?: (provider: AccountProvider, id: string | null) => AccountsActionResult;
  canLogin?: boolean;
  onLogin?: (provider: AccountProvider, id: string) => AccountsActionResult;
  onRename?: (provider: AccountProvider, id: string, label: string) => AccountsActionResult;
  onRemove?: (provider: AccountProvider, id: string) => AccountsActionResult;
}

function isFailure(result: void | AccountsIpcResult<unknown>): result is { ok: false; code: AccountsIpcErrorCode } {
  return typeof result === 'object' && result !== null && 'ok' in result && result.ok === false;
}

export function AccountsCard({
  settings,
  initialProvider = 'claude',
  onAdd,
  onSetActive,
  canLogin = true,
  onLogin,
  onRename,
  onRemove,
}: AccountsCardProps) {
  const { t } = useI18n();
  const [provider, setProvider] = useState<AccountProvider>(initialProvider);
  const [editing, setEditing] = useState<{ id: string; value: string } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addLabel, setAddLabel] = useState('');
  const [addId, setAddId] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const block = settings.providers[provider];
  const activeId = block.activeId;

  const errorText = (code: AccountsIpcErrorCode): string =>
    t(ERROR_KEYS[code] ?? 'settings.accounts.error.other');

  const run = async (action: () => AccountsActionResult): Promise<boolean> => {
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (isFailure(result)) {
        setError(errorText(result.code));
        return false;
      }
      return true;
    } catch {
      setError(t('settings.accounts.actionFailed'));
      return false;
    } finally {
      setPending(false);
    }
  };

  const switchProvider = (next: AccountProvider) => {
    setProvider(next);
    setEditing(null);
    setConfirming(null);
    setAdding(false);
    setAddLabel('');
    setAddId('');
    setAddError(null);
    setError(null);
    setNotice(null);
  };

  const openAdd = () => {
    setAdding(true);
    setAddLabel('');
    setAddId('');
    setAddError(null);
    setEditing(null);
    setConfirming(null);
    setError(null);
    setNotice(null);
  };

  const closeAdd = () => {
    setAdding(false);
    setAddLabel('');
    setAddId('');
    setAddError(null);
  };

  const submitAdd = async () => {
    if (!onAdd) return;
    const label = normalizeAccountLabel(addLabel);
    if (!label) {
      setAddError(t('settings.accounts.labelInvalid'));
      return;
    }
    const taken = block.accounts.map((entry) => entry.id);
    const typed = addId.trim();
    let id: string;
    if (typed) {
      if (RESERVED_ACCOUNT_IDS.has(typed)) {
        setAddError(t('settings.accounts.idReserved'));
        return;
      }
      if (!isValidAccountId(typed)) {
        setAddError(t('settings.accounts.idInvalid'));
        return;
      }
      if (taken.includes(typed)) {
        setAddError(t('settings.accounts.idTaken'));
        return;
      }
      id = typed;
    } else {
      id = suggestAccountId(label, taken);
    }
    setAddError(null);
    const ok = await run(() => onAdd(provider, { id, label }));
    if (ok) closeAdd();
  };

  const selectAccount = async (id: string | null) => {
    if (!onSetActive) return;
    await run(() => onSetActive(provider, id));
  };

  const loginAccount = async (id: string) => {
    if (!onLogin) return;
    const ok = await run(() => onLogin(provider, id));
    if (ok) setNotice(t('settings.accounts.loginOpened'));
  };

  const submitRename = async (account: AccountEntry) => {
    if (!editing || editing.id !== account.id) return;
    const label = normalizeAccountLabel(editing.value);
    if (!label) {
      setError(t('settings.accounts.labelInvalid'));
      return;
    }
    if (!onRename) return;
    const ok = await run(() => onRename(provider, account.id, label));
    if (ok) setEditing(null);
  };

  const removeAccount = async (id: string) => {
    if (!onRemove) return;
    const ok = await run(() => onRemove(provider, id));
    if (ok) setConfirming(null);
  };

  return (
    <section className="card s-card accounts-card" data-testid="accounts-card">
      <div className="s-card-head">
        <h3 className="s-card-title">{t('settings.accounts.title')}</h3>
        <p className="s-card-sub">{t('settings.accounts.desc')}</p>
      </div>
      <div className="acc-tabs" role="tablist" aria-label={t('settings.accounts.title')}>
        {ACCOUNT_PROVIDERS.map((p) => (
          <button
            key={p}
            type="button"
            role="tab"
            aria-selected={provider === p}
            disabled={pending}
            data-testid={`accounts-tab-${p}`}
            onClick={() => switchProvider(p)}
          >
            {PROVIDER_NAMES[p]}
          </button>
        ))}
      </div>
      <div className="acc-toolbar">
        <button
          type="button"
          className="link-btn"
          disabled={pending || adding}
          data-testid="accounts-add"
          onClick={openAdd}
        >
          {t('settings.accounts.add')}
        </button>
      </div>
      {adding && (
        <form
          className="acc-add"
          data-testid="accounts-add-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submitAdd();
          }}
        >
          <label>
            {t('settings.accounts.addLabel')}
            <input
              type="text"
              value={addLabel}
              autoFocus
              disabled={pending}
              placeholder={t('settings.accounts.addLabelPlaceholder')}
              data-testid="accounts-add-label"
              onChange={(event) => setAddLabel(event.target.value)}
            />
          </label>
          <label>
            {t('settings.accounts.addId')}
            <input
              type="text"
              value={addId}
              disabled={pending}
              placeholder={t('settings.accounts.addIdPlaceholder')}
              data-testid="accounts-add-id"
              onChange={(event) => setAddId(event.target.value)}
            />
          </label>
          {addError && (
            <p role="alert" className="acc-error" data-testid="accounts-add-error">
              {addError}
            </p>
          )}
          <button type="submit" className="link-btn" disabled={pending} data-testid="accounts-add-submit">
            {t('settings.accounts.addSubmit')}
          </button>
          <button
            type="button"
            className="link-btn"
            disabled={pending}
            data-testid="accounts-add-cancel"
            onClick={closeAdd}
          >
            {t('settings.accounts.cancel')}
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="acc-error" data-testid="accounts-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="acc-notice" data-testid="accounts-notice">
          {notice}
        </p>
      )}
      <ul className="acc-list">
        <li
          className={`acc-row${activeId === null ? ' active' : ''}`}
          data-testid={`account-row-${provider}-system`}
        >
          <div className="acc-main">
            <strong>{t('settings.accounts.defaultAccount')}</strong>
            {activeId === null && (
              <span className="acc-badge" data-testid={`account-current-${provider}-system`}>
                {t('settings.accounts.currentBadge')}
              </span>
            )}
            <small className="acc-hint">{t('settings.accounts.defaultHint')}</small>
          </div>
          <div className="acc-actions">
            <button
              type="button"
              className="link-btn"
              disabled={activeId === null || pending}
              data-testid={`account-set-active-${provider}-system`}
              onClick={() => void selectAccount(null)}
            >
              {t('settings.accounts.setActive')}
            </button>
          </div>
        </li>
        {block.accounts.map((account) => {
          const active = activeId === account.id;
          const editingThis = editing?.id === account.id;
          const confirmingThis = confirming === account.id;
          return (
            <li
              key={account.id}
              className={`acc-row${active ? ' active' : ''}`}
              data-testid={`account-row-${provider}-${account.id}`}
            >
              {editingThis ? (
                <form
                  className="acc-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitRename(account);
                  }}
                >
                  <label>
                    {t('settings.accounts.renameLabel')}
                    <input
                      type="text"
                      value={editing.value}
                      autoFocus
                      disabled={pending}
                      data-testid={`account-rename-input-${provider}-${account.id}`}
                      onChange={(event) => setEditing({ id: account.id, value: event.target.value })}
                    />
                  </label>
                  <button type="submit" className="link-btn" disabled={pending} data-testid={`account-rename-save-${provider}-${account.id}`}>
                    {t('settings.accounts.save')}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={pending}
                    data-testid={`account-rename-cancel-${provider}-${account.id}`}
                    onClick={() => {
                      setEditing(null);
                      setError(null);
                    }}
                  >
                    {t('settings.accounts.cancel')}
                  </button>
                </form>
              ) : confirmingThis ? (
                <div className="acc-confirm">
                  <span role="status">{t('settings.accounts.removeConfirm', { label: account.label })}</span>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={pending}
                    data-testid={`account-remove-confirm-${provider}-${account.id}`}
                    onClick={() => void removeAccount(account.id)}
                  >
                    {t('settings.accounts.confirmRemove')}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={pending}
                    data-testid={`account-remove-cancel-${provider}-${account.id}`}
                    onClick={() => setConfirming(null)}
                  >
                    {t('settings.accounts.cancel')}
                  </button>
                </div>
              ) : (
                <>
                  <div className="acc-main">
                    <strong>{account.label}</strong>
                    {active && (
                      <span className="acc-badge" data-testid={`account-current-${provider}-${account.id}`}>
                        {t('settings.accounts.currentBadge')}
                      </span>
                    )}
                    <small className="acc-id">{account.id}</small>
                  </div>
                  <div className="acc-actions">
                    <button
                      type="button"
                      className="link-btn"
                      disabled={active || pending}
                      data-testid={`account-set-active-${provider}-${account.id}`}
                      onClick={() => void selectAccount(account.id)}
                    >
                      {t('settings.accounts.setActive')}
                    </button>
                    {canLogin && <button
                      type="button"
                      className="link-btn"
                      disabled={pending}
                      data-testid={`account-login-${provider}-${account.id}`}
                      onClick={() => void loginAccount(account.id)}
                    >
                      {t('settings.accounts.login')}
                    </button>}
                    <button
                      type="button"
                      className="link-btn"
                      disabled={pending}
                      data-testid={`account-rename-${provider}-${account.id}`}
                      onClick={() => {
                        setEditing({ id: account.id, value: account.label });
                        setConfirming(null);
                        setError(null);
                        setNotice(null);
                      }}
                    >
                      {t('settings.accounts.rename')}
                    </button>
                    <button
                      type="button"
                      className="link-btn"
                      disabled={pending}
                      data-testid={`account-remove-${provider}-${account.id}`}
                      onClick={() => {
                        setConfirming(account.id);
                        setEditing(null);
                        setError(null);
                        setNotice(null);
                      }}
                    >
                      {t('settings.accounts.remove')}
                    </button>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {block.accounts.length === 0 && (
        <p className="acc-empty" data-testid="accounts-empty">
          {t('settings.accounts.empty')}
        </p>
      )}
    </section>
  );
}

export default AccountsCard;
