// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DispatchNotice, DispatchScope, DispatchSettings, useDispatchBlocked } from '@/components/DispatchSettings';
import { I18nProvider } from '@/i18n';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';

afterEach(() => { cleanup(); setProviderBridge(undefined); });

function Send() {
  return <button disabled={useDispatchBlocked()}>发送</button>;
}
function mount(bridge?: Partial<ProviderBridge>) {
  setProviderBridge(bridge as ProviderBridge | undefined);
  const open = vi.fn();
  render(<I18nProvider locale="zh-CN"><DispatchScope>
    <DispatchNotice open={open} /><DispatchSettings /><Send />
  </DispatchScope></I18nProvider>);
  return open;
}
const sending = () => (screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled;

it('requires explicit confirmation and keeps the running preview blocked after opt-in', async () => {
  const save = vi.fn(async (next: boolean) => ({ ok: true as const, data: { active: false, next } }));
  const open = mount({ dispatchState: async () => ({ ok: true, data: { active: false, next: false } }), setDispatchNextStart: save });
  expect(sending()).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: '设置' }));
  expect(open).toHaveBeenCalledOnce();
  expect(screen.getAllByText('伙伴调用已关闭。可以建团队、写草稿，不会派工给伙伴。')).toHaveLength(2);
  const toggle = screen.getByRole('button', { name: '下次启动时开启' });
  fireEvent.click(toggle);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: '确认开启，可能产生费用' }));
  await screen.findByRole('button', { name: '下次启动时关闭' });
  expect(save).toHaveBeenCalledWith(true);
  expect(sending()).toBe(true);
  expect(screen.getAllByText('重启后才会开启伙伴调用。')).toHaveLength(2);
});
it('shows a pending shutdown without pretending the current session is stopped', async () => {
  mount({
    dispatchState: async () => ({ ok: true, data: { active: true, next: true } }),
    setDispatchNextStart: async next => ({ ok: true, data: { active: true, next } }),
  });
  fireEvent.click(await screen.findByRole('button', { name: '下次启动时关闭' }));
  await waitFor(() => expect(screen.getAllByText('本次仍可调用伙伴，重启后关闭。')).toHaveLength(2));
  expect(sending()).toBe(false);
});
it('fails closed on read failure and allows retry', async () => {
  const read = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce({ ok: true, data: { active: false, next: false } });
  mount({ dispatchState: read });
  expect((await screen.findByRole('alert')).textContent).toBe('无法读取伙伴调用设置。');
  expect(screen.getByText('无法读取或保存伙伴调用设置。请重试。')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: '下次启动时开启' });
  expect(sending()).toBe(true);
});
it('leaves the browser and old preloads alone', () => {
  mount();
  expect(sending()).toBe(false);
  expect(screen.queryByText('伙伴调用')).toBeNull();
});
