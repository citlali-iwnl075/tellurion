import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '@/App';
import { I18nProvider } from '@/i18n';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { openTeam } from '@/lib/teams';
import { createDemoService } from '@/mock/memoryService';
import { TeamScreen } from '@/screens/TeamScreen';

const key = 'tellurion.teamDrawerCollapsed';
const width = window.innerWidth;
const resize = (value: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value });
  act(() => { window.dispatchEvent(new Event('resize')); });
};
const renderRoom = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const drawer = () => document.querySelector<HTMLElement>('.team-drawer')!;
const toggle = () => document.querySelector<HTMLButtonElement>('.team-drawer-toggle')!;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('tellurion.currentTeam', 'tellurion');
  resetDrafts();
  resetAttachmentDrafts();
  resetPartnerSettings();
  setServiceBridge(createDemoService(new Date(2026, 11, 17, 1, 30).getTime()));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resize(width);
  delete document.documentElement.dataset.device;
  localStorage.clear();
  setServiceBridge(undefined);
  resetDrafts();
  resetAttachmentDrafts();
  resetPartnerSettings();
});

describe('S330 team drawer', () => {
  it.each(['approval', 'question', 'summary'])('opens For You from Home for %s without overwriting preferences', async kind => {
    resize(1280);
    localStorage.setItem(key, '1');
    const svc = createDemoService(Date.now());
    for (const c of svc.collab.values()) {
      if (kind !== 'approval') c.approvals = [];
      if (kind === 'summary') c.questions = [];
    }
    if (kind === 'summary') svc.deliverSummary('tellurion', '## 结论\n继续核对', { partnerId: 'codex' });
    const viewKey = 'tellurion.teamView.tellurion';
    if (kind === 'question') localStorage.setItem(viewKey, 'parallel');
    setServiceBridge(svc);
    render(<I18nProvider locale="zh-CN"><App /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /查看全部/ }));
    await waitFor(() => expect(drawer()?.hidden).toBe(false));
    expect(within(drawer()).getByRole('tab', { name: /给你的/ }).getAttribute('aria-selected')).toBe('true');
    expect(localStorage.getItem(key)).toBe('1');
    if (kind === 'question') expect(localStorage.getItem(viewKey)).toBe('parallel');
    act(() => openTeam('physics'));
    await waitFor(() => expect(drawer()?.hidden).toBe(true));
  });

  it('keeps an unfinished reply and the selected tab when collapsing and expanding', async () => {
    renderRoom();
    const btn = await screen.findByRole('button', { name: '收起侧栏' });
    fireEvent.click(await within(drawer()).findByRole('button', { name: '回复' }));
    const reply = await within(drawer()).findByRole('textbox', { name: '回复Claude' });
    fireEvent.change(reply, { target: { value: '等我确认' } });
    expect(btn.getAttribute('aria-controls')).toBe(drawer().id);
    btn.focus();
    fireEvent.click(btn);
    expect(drawer().hidden).toBe(true);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.getAttribute('aria-label')).toBe('展开侧栏');
    expect(document.activeElement).toBe(btn);
    expect(localStorage.getItem(key)).toBe('1');
    fireEvent.click(btn);
    expect(drawer().hidden).toBe(false);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(localStorage.getItem(key)).toBe('0');
    expect((within(drawer()).getByRole('textbox', { name: '回复Claude' }) as HTMLTextAreaElement).value).toBe('等我确认');
    const board = within(drawer()).getByRole('tab', { name: '看板' });
    fireEvent.click(board);
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(board.getAttribute('aria-selected')).toBe('true');
  });

  it('shares one preference across rooms and reloads, and reveals a specifically requested tab', async () => {
    const first = renderRoom();
    fireEvent.click(await screen.findByRole('button', { name: '收起侧栏' }));
    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="physics"]')!);
    await screen.findByText(/会议的要点/);
    expect(drawer().hidden).toBe(true);
    first.unmount();
    renderRoom();
    await screen.findByRole('button', { name: '展开侧栏' });
    expect(drawer().hidden).toBe(true);
    act(() => openTeam('physics', { tab: 'files' }));
    expect(drawer().hidden).toBe(false);
    expect(within(drawer()).getByRole('tab', { name: '提交' }).getAttribute('aria-selected')).toBe('true');
    expect(localStorage.getItem('tellurion.homeSideCollapsed')).toBeNull();
  });

  it('keeps phone tabs usable across resizes without overwriting the tablet preference', async () => {
    resize(900);
    render(<I18nProvider locale="zh-CN"><App /></I18nProvider>);
    act(() => openTeam('tellurion'));
    await waitFor(() => expect(toggle()).toBeTruthy());
    fireEvent.click(toggle());
    expect(drawer().hidden).toBe(true);
    resize(390);
    expect(toggle()).toBeNull();
    const bar = within(document.querySelector<HTMLElement>('.phone-drawer-bar')!);
    fireEvent.click(bar.getByRole('tab', { name: '看板' }));
    expect(drawer().hidden).toBe(false);
    expect(await within(drawer()).findByText('最后截图验收')).toBeTruthy();
    act(() => openTeam('tellurion', { tab: 'files' }));
    expect(bar.getByRole('tab', { name: '提交' }).getAttribute('aria-selected')).toBe('true');
    resize(1366);
    expect(drawer().hidden).toBe(true);
    expect(localStorage.getItem(key)).toBe('1');
    fireEvent.click(toggle());
    fireEvent.click(within(drawer()).getByRole('tab', { name: '看板' }));
    expect(await within(drawer()).findByText('最后截图验收')).toBeTruthy();
  });

  it('reveals the drawer for a summary link from Home without changing parallel view', async () => {
    resize(1280);
    localStorage.setItem(key, '1');
    render(<I18nProvider locale="zh-CN"><App /></I18nProvider>);
    act(() => openTeam('tellurion', { tab: 'asks' }));
    await waitFor(() => expect(drawer()?.hidden).toBe(false));
    expect(within(drawer()).getByRole('tab', { name: /给你的/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(toggle());
    act(() => openTeam('tellurion', { teamId: 'tellurion', view: 'parallel' }));
    await waitFor(() => expect(document.querySelector('.team-parallel')).toBeTruthy());
    expect(toggle()).toBeNull();
    expect(localStorage.getItem(key)).toBe('1');
  });

  it('ignores invalid preferences and still toggles if the browser cannot save', async () => {
    localStorage.setItem(key, 'not-set');
    renderRoom();
    const btn = await screen.findByRole('button', { name: '收起侧栏' });
    const save = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k, v) {
      if (k === key) throw new Error('storage unavailable');
      save.call(this, k, v);
    });
    fireEvent.click(btn);
    expect(drawer().hidden).toBe(true);
    fireEvent.click(btn);
    expect(drawer().hidden).toBe(false);
  });
});
