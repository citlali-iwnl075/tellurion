// S404: the "out of quota" notice asks before changing accounts, and "wait" covers one failure only.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/renderer/src/i18n';
import { AccountSwitchNotice } from '../src/renderer/src/components/AccountSwitchNotice';
import { announceAccounts, setAccountsBridge } from '../src/renderer/src/lib/accounts';
import { defaultAccountsSettings, type AccountLimit } from '../src/shared/accounts/types';

const settings = defaultAccountsSettings();
const until = Date.now() + 3_600_000;
const work = { id: 'work', label: '工作' };
let list: AccountLimit[];
const setActive = vi.fn();
const limits = vi.fn(async () => ({ ok: true as const, data: list }));
const limit = (over: Partial<AccountLimit> = {}): AccountLimit => ({ provider: 'claude', until, key: 'a', options: [work], ...over });

beforeEach(() => {
  localStorage.setItem('tellurion.locale', 'zh-CN');
  list = [limit()];
  setActive.mockReset().mockResolvedValue({ ok: true, data: settings });
  limits.mockClear();
  setAccountsBridge({ limits, setActive } as never);
});
afterEach(() => { cleanup(); setAccountsBridge(null); });

const show = () => render(<I18nProvider><AccountSwitchNotice partners={[{ id: 'claude', nickname: '小克' }] as never} /></I18nProvider>);

it('names the partner and the one account, and switches only when pressed', async () => {
  show();
  await screen.findByText(/小克 的额度用完了，.*恢复/);
  expect(setActive).not.toHaveBeenCalled();
  list = [];
  fireEvent.click(screen.getByRole('button', { name: '换到「工作」继续' }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(setActive).toHaveBeenCalledExactlyOnceWith('claude', 'work');
});

it('lets the user pick when there are several accounts, including the system one', async () => {
  list = [limit({ options: [{ id: null, label: '' }, work] })];
  show();
  const pick = await screen.findByRole('combobox', { name: '换到哪个账号' });
  expect([...pick.querySelectorAll('option')].map((o) => o.textContent)).toEqual(['系统默认', '工作']);
  fireEvent.change(pick, { target: { value: 'work' } });
  fireEvent.click(screen.getByRole('button', { name: '换账号继续' }));
  await waitFor(() => expect(setActive).toHaveBeenCalledWith('claude', 'work'));
});

it('stays quiet after "wait" until the quota runs out again', async () => {
  show();
  fireEvent.click(await screen.findByRole('button', { name: '先等' }));
  act(() => announceAccounts(settings));
  await waitFor(() => expect(limits).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('status')).toBeNull();
  list = [limit({ key: 'b' })];
  act(() => announceAccounts(settings));
  await screen.findByRole('status');
  expect(setActive).not.toHaveBeenCalled();
});

it('keeps the question open when switching fails', async () => {
  setActive.mockResolvedValue({ ok: false, code: 'STORAGE' });
  show();
  fireEvent.click(await screen.findByRole('button', { name: '换到「工作」继续' }));
  expect((await screen.findByRole('alert')).textContent).toBe('没换成，请再试一次。');
  expect((screen.getByRole('button', { name: '换到「工作」继续' }) as HTMLButtonElement).disabled).toBe(false);
});

it('goes away by itself at the reset time', async () => {
  list = [limit({ until: Date.now() + 400 })];
  show();
  await screen.findByRole('status');
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull(), { timeout: 2000 });
});
