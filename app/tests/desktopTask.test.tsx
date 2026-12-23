import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Event } from '../../protocol/index';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge, type Result } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDesktopControl, setDesktopControl } from '@/lib/desktopControl';
import { setDesktopTaskBridge, type DesktopTaskBridge } from '@/lib/desktopTask';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
let bridge: DesktopTaskBridge & { send: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });
const accepted: Result<Event> = { ok: true, data: { seq: 1, type: 'messageCreated', entityId: 'd-tellurion-deepseek', at: 0 } as unknown as Event };

async function whale() {
  localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
  ui();
  return waitFor(() => column('DeepSeek'));
}
const box = (col: HTMLElement) => within(col).getByRole('textbox') as HTMLTextAreaElement;

describe('电脑任务 entry in a private column', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    resetDesktopControl();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    bridge = { send: vi.fn(async () => accepted), stop: vi.fn(async () => true) };
    setDesktopTaskBridge(bridge, 'win32');
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    setDesktopTaskBridge(undefined);
    resetDesktopControl();
  });

  it('shows only with 电脑操控 on, on Windows, for API partners', async () => {
    const col = await whale();
    expect(within(col).queryByRole('button', { name: '电脑任务' })).toBeNull();
    act(() => setDesktopControl({ enabled: true }));
    expect(await within(col).findByRole('button', { name: '电脑任务' })).toBeTruthy();
    // CLI partners keep the normal box only.
    expect(within(column('Claude')).queryByRole('button', { name: '电脑任务' })).toBeNull();
    // Not on other systems.
    cleanup();
    setDesktopTaskBridge(bridge, 'darwin');
    const mac = await whale();
    expect(within(mac).queryByRole('button', { name: '电脑任务' })).toBeNull();
  });

  it('a task goes through main once, then the box is back to normal; 急停 calls stop', async () => {
    act(() => setDesktopControl({ enabled: true }));
    const col = await whale();
    const toggle = await within(col).findByRole('button', { name: '电脑任务' });
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(box(col).placeholder).toBe('要DeepSeek在电脑上做什么…');
    fireEvent.change(box(col), { target: { value: '把记事本里的待办读给我' } });
    const before = (await svc.messages('d-tellurion-deepseek', null, 500)).data.items.length;
    fireEvent.click(within(col).getByRole('button', { name: '发送' }));
    await waitFor(() => expect(bridge.send).toHaveBeenCalledTimes(1));
    const [channelId, requestId, text] = bridge.send.mock.calls[0]!;
    expect([channelId, typeof requestId, text]).toEqual(['d-tellurion-deepseek', 'string', '把记事本里的待办读给我']);
    // Not also sent as a normal message.
    expect((await svc.messages('d-tellurion-deepseek', null, 500)).data.items.length).toBe(before);
    await waitFor(() => expect(toggle.getAttribute('aria-pressed')).toBe('false'));
    expect(box(col).placeholder).toBe('发给DeepSeek…');
    expect(within(col).getByText('DeepSeek正在操控这台电脑')).toBeTruthy();
    fireEvent.click(within(col).getByRole('button', { name: '急停' }));
    await waitFor(() => expect(bridge.stop).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(col).queryByText('DeepSeek正在操控这台电脑')).toBeNull());
  });

  it('a refused task keeps the text and can only be retried as a task, never sent normally', async () => {
    bridge.send.mockResolvedValue({ ok: false, code: 'CANCELLED' });
    act(() => setDesktopControl({ enabled: true }));
    const col = await whale();
    const toggle = await within(col).findByRole('button', { name: '电脑任务' });
    fireEvent.click(toggle);
    fireEvent.change(box(col), { target: { value: '打开计算器' } });
    const before = (await svc.messages('d-tellurion-deepseek', null, 500)).data.items.length;
    fireEvent.click(within(col).getByRole('button', { name: '发送' }));
    const retry = await within(col).findByRole('button', { name: '重新发送' });
    expect(box(col).value).toBe('打开计算器');
    expect(within(col).getByRole('alert').textContent).toBe('你取消了，这一条没发出去');
    // The toggle is locked on while this text is unchanged.
    expect((toggle as HTMLButtonElement).disabled).toBe(true);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(retry);
    await waitFor(() => expect(bridge.send).toHaveBeenCalledTimes(2));
    expect(bridge.send.mock.calls[1]![1]).toBe(bridge.send.mock.calls[0]![1]);
    // Turning 电脑操控 off does not turn the failed task into a normal message.
    act(() => setDesktopControl({ enabled: false }));
    await waitFor(() => expect(within(col).queryByRole('button', { name: '电脑任务' })).toBeNull());
    const send = within(col).getByRole('button', { name: '重新发送' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.keyDown(box(col), { key: 'Enter' });
    expect((await svc.messages('d-tellurion-deepseek', null, 500)).data.items.length).toBe(before);
  });
  it('a task’s approvals, written to the private channel, show and are decided in that column', async () => {
    const col = await whale();
    act(() => {
      svc.ask('d-tellurion-deepseek', {
        approvals: [{ id: 'ap-d', partnerId: 'deepseek', operation: 'desktop_focus', summary: '聚焦「记事本」', resourceVersion: 'v7', expiresAt: Date.now() + 3600_000 }],
      });
    });
    expect(await within(col).findByText('聚焦「记事本」')).toBeTruthy();
    // Only in its own column.
    expect(within(column('Claude')).queryByText('聚焦「记事本」')).toBeNull();
    fireEvent.click(within(col).getByRole('button', { name: '允许一次' }));
    await waitFor(() => expect(svc.decisions).toEqual([expect.objectContaining({ id: 'ap-d', allowed: true })]));
    await waitFor(() => expect(within(col).queryByText('聚焦「记事本」')).toBeNull());
  });
});
