// S424 (#115): the mail and calendar card in settings.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { MailCalendarCard } from '@/components/MailCalendarCard';
import { createDemoMailCalendar, setMailCalendarBridge } from '@/lib/mailCalendar';
import type { MailCalendarBridge, MailCalendarView } from '../src/shared/mailCalendar/types';

const show = (initial: Partial<MailCalendarView> = {}, over: Partial<MailCalendarBridge> = {}) => {
  const bridge = { ...createDemoMailCalendar(initial), ...over };
  setMailCalendarBridge(bridge);
  render(<I18nProvider locale="zh-CN"><MailCalendarCard /></I18nProvider>);
  return bridge;
};
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const master = () => screen.findByRole('switch', { name: '让伙伴读邮件和日历' }) as Promise<HTMLButtonElement>;

afterEach(() => {
  cleanup();
  setMailCalendarBridge(null);
});

describe('S424 mail and calendar card', () => {
  it('saves a mailbox without switching anything on', async () => {
    const bridge = show();
    const setMail = vi.spyOn(bridge, 'setMail');
    const setEnabled = vi.spyOn(bridge, 'setEnabled');
    expect((await master()).disabled).toBe(true);
    expect(button('保存邮箱').disabled).toBe(true);
    type('邮箱地址', 'alex@gmail.com');
    expect(field('IMAP 服务器').value).toBe('imap.gmail.com');
    type('应用专用密码', 'app-pass');
    fireEvent.click(button('保存邮箱'));
    expect(setMail).toHaveBeenCalledExactlyOnceWith({ user: 'alex@gmail.com', password: 'app-pass', host: 'imap.gmail.com' });
    await screen.findByRole('button', { name: '删除邮箱' });
    expect(setEnabled).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '测试连接' })).toBeNull();
    await waitFor(async () => expect((await master()).disabled).toBe(false));
    fireEvent.click(await master());
    await waitFor(async () => expect((await master()).getAttribute('aria-checked')).toBe('true'));
    expect(button('测试连接')).toBeTruthy();
  });

  it('leaves a server the user typed alone', async () => {
    show();
    await master();
    type('IMAP 服务器', 'mail.work.example');
    type('邮箱地址', 'alex@gmail.com');
    expect(field('IMAP 服务器').value).toBe('mail.work.example');
  });

  it('keeps what was typed and says why when saving fails', async () => {
    show({}, { setCalendar: async () => ({ ok: false, code: 'INVALID' }) });
    await master();
    type('日历', 'https://calendar.example.com/x');
    expect(field('日历').type).toBe('password');
    fireEvent.click(button('保存日历'));
    expect((await screen.findByRole('alert')).textContent).toContain('读不到日历');
    expect(field('日历').value).toBe('https://calendar.example.com/x');
  });

  it.each([
    ['AUTH_FAILED', '邮箱没接受'],
    ['TIMEOUT', '连不上邮箱服务器'],
  ])('explains a failed mail test (%s)', async (code, text) => {
    show({ enabled: true, hasMail: true }, { check: async () => ({ ok: false, code }) });
    fireEvent.click(await screen.findByRole('button', { name: '测试连接' }));
    expect((await screen.findByRole('alert')).textContent).toContain(text);
  });

  it('says so when a test connects', async () => {
    show({ enabled: true, hasCalendar: true });
    fireEvent.click(await screen.findByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('连上了')).toBeTruthy();
  });

  it('can switch off even when encryption is gone', async () => {
    const bridge = show({ enabled: true, hasMail: true, encryption: 'unavailable' });
    const setEnabled = vi.spyOn(bridge, 'setEnabled');
    fireEvent.click(await master());
    expect(setEnabled).toHaveBeenCalledWith(false);
    await waitFor(async () => expect((await master()).getAttribute('aria-checked')).toBe('false'));
    expect((await master()).disabled).toBe(true);
  });

  it('offers a fresh start when the saved file cannot be read', async () => {
    const demo = createDemoMailCalendar();
    let broken = true;
    show({}, {
      status: async () => (broken ? { ok: false, code: 'CORRUPT' } : demo.status()),
      reset: async () => {
        broken = false;
        return { ok: true, data: null };
      },
    });
    fireEvent.click(await screen.findByRole('button', { name: '清掉重新设置' }));
    expect(await master()).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
