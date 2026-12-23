import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Event } from '../../protocol/index';
import type { DesktopTrace } from '../src/shared/control/desktopTrace';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge, type Result } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDesktopControl, setDesktopControl } from '@/lib/desktopControl';
import { setDesktopTaskBridge, type DesktopTaskBridge } from '@/lib/desktopTask';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const CHANNEL = 'd-tellurion-deepseek';

const TRACE: DesktopTrace = {
  version: 1,
  userText: '在记事本里输入周报',
  partnerId: 'deepseek',
  targetProgram: 'notepad.exe',
  startedAt: 1000,
  durationMs: 2300,
  truncated: false,
  steps: [
    { index: 0, atMs: 0, tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：记事本' },
    { index: 1, atMs: 200, tool: 'desktop_focus', ok: true, summary: '把目标窗口切到前台' },
  ],
};

let svc: MemoryService;
let bridge: {
  send: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  lastTrace: ReturnType<typeof vi.fn>;
  discardTrace: ReturnType<typeof vi.fn>;
  draftSkill: ReturnType<typeof vi.fn>;
};
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });
const accepted: Result<Event> = { ok: true, data: { seq: 1, type: 'messageCreated', entityId: CHANNEL, at: 0 } as unknown as Event };

async function whale() {
  localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
  ui();
  return waitFor(() => column('DeepSeek'));
}

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  resetDesktopControl();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
  bridge = {
    send: vi.fn(async () => accepted),
    stop: vi.fn(async () => true),
    lastTrace: vi.fn(async () => ({ ok: true as const, data: null })),
    discardTrace: vi.fn(async () => ({ ok: true as const, data: true })),
    draftSkill: vi.fn(async () => ({ ok: false as const, code: 'NO_PROVIDER' })),
  };
  setDesktopTaskBridge(bridge as unknown as DesktopTaskBridge, 'win32');
});

afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
  setDesktopTaskBridge(undefined);
  resetDesktopControl();
});

describe('「把这次操作存成技能」 entry in a private column (S214 B2)', () => {
  it('never shows when there is no trace (no successful step)', async () => {
    const col = await whale();
    await waitFor(() => expect(bridge.lastTrace).toHaveBeenCalledWith(CHANNEL));
    expect(within(col).queryByRole('button', { name: '把这次操作存成技能' })).toBeNull();
  });

  it('shows only in the channel column that has a trace and opens the preview dialog', async () => {
    bridge.lastTrace.mockImplementation(async (id: string) => ({ ok: true as const, data: id === CHANNEL ? TRACE : null }));
    const col = await whale();
    const offer = await within(col).findByRole('button', { name: '把这次操作存成技能' });
    expect(within(column('Claude')).queryByRole('button', { name: '把这次操作存成技能' })).toBeNull();
    fireEvent.click(offer);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('可用窗口：记事本')).toBeTruthy();
    // Cancel closes the dialog, the entry stays.
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(col).getByRole('button', { name: '把这次操作存成技能' })).toBeTruthy();
  });

  it('discarding from the dialog clears the entry without asking main again', async () => {
    bridge.lastTrace.mockImplementation(async (id: string) => ({ ok: true as const, data: id === CHANNEL ? TRACE : null }));
    const col = await whale();
    fireEvent.click(await within(col).findByRole('button', { name: '把这次操作存成技能' }));
    const dialog = await screen.findByRole('dialog');
    const callsBefore = bridge.lastTrace.mock.calls.length;
    fireEvent.click(within(dialog).getByRole('button', { name: '丢弃这次记录' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bridge.discardTrace).toHaveBeenCalledWith(CHANNEL);
    await waitFor(() => expect(within(col).queryByRole('button', { name: '把这次操作存成技能' })).toBeNull());
    expect(bridge.lastTrace.mock.calls.length).toBe(callsBefore);
  });

  it('refreshes after a desktop task finishes and then offers the new trace', async () => {
    act(() => setDesktopControl({ enabled: true }));
    const col = await whale();
    await waitFor(() => expect(bridge.lastTrace).toHaveBeenCalled());
    expect(within(col).queryByRole('button', { name: '把这次操作存成技能' })).toBeNull();
    // From now on main reports a trace (the task that is about to run).
    bridge.lastTrace.mockImplementation(async () => ({ ok: true as const, data: TRACE }));
    const toggle = await within(col).findByRole('button', { name: '电脑任务' });
    fireEvent.click(toggle);
    const box = within(col).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '在记事本里输入周报' } });
    fireEvent.click(within(col).getByRole('button', { name: '发送' }));
    await waitFor(() => expect(bridge.send).toHaveBeenCalledTimes(1));
    // While the task is live the entry is hidden even though main already has a trace snapshot.
    expect(within(col).getByText('DeepSeek正在操控这台电脑')).toBeTruthy();
    expect(within(col).queryByRole('button', { name: '把这次操作存成技能' })).toBeNull();
    // The task ends (急停) -> taskLive goes false -> lastTrace is read again and the entry appears.
    fireEvent.click(within(col).getByRole('button', { name: '急停' }));
    expect(await within(col).findByRole('button', { name: '把这次操作存成技能' })).toBeTruthy();
  });
});
