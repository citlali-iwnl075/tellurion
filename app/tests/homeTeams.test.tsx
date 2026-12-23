import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
const cardTitles = () => [...document.querySelectorAll('.t-card-btn .t-title')].map((e) => e.textContent);

describe('Home team cards', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('lists the service teams with their newest message, newest first, and moves a team up on a new message', async () => {
    ui();
    await screen.findByText(/后端第一版已提交/);
    const before = cardTitles();
    expect(before).toHaveLength(3);
    const last = before[before.length - 1]!;
    const list = await svc.channels();
    const channelId = list.ok ? list.data.items.find((c) => c.name === last)!.id : '';
    act(() => {
      svc.writeMessage(channelId, 'r-new', '刚从手机发的', 'phone');
    });
    await waitFor(() => expect(cardTitles()[0]).toBe(last));
    expect(screen.getByText('示例用户：刚从手机发的')).toBeTruthy();
  });

  it('clicking a card opens that team', async () => {
    const nav = vi.fn();
    const off = onNavigateRequest(nav);
    ui();
    await screen.findByText(/后端第一版已提交/);
    const card = screen.getAllByRole('button').find((b) => b.classList.contains('t-card-btn'))!;
    fireEvent.click(card);
    expect(nav).toHaveBeenCalledWith('team');
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBeTruthy();
    off();
  });
});

describe('Home focus bar', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('a late reply about the previous approval does not disable or mark the next one', async () => {
    const later = Date.now() + 3600_000;
    svc.ask('physics', { approvals: [{ id: 'ap-b', partnerId: 'claude', summary: '物理审批 B', resourceVersion: 'v1', expiresAt: later }] });
    let release: (r: Awaited<ReturnType<MemoryService['decide']>>) => void = () => {};
    const original = svc.decide.bind(svc);
    svc.decide = (id, ...rest) =>
      id === 'ap-1' ? new Promise((r) => (release = r)) : original(id, ...rest);
    ui();
    await screen.findByText(/cargo test/);
    fireEvent.click(screen.getByRole('button', { name: '允许一次' }));
    expect((screen.getByRole('button', { name: '允许一次' }) as HTMLButtonElement).disabled).toBe(true);

    // Handled somewhere else: the service drops it and the bar moves on to B.
    act(() => {
      svc.collab.get('tellurion')!.approvals = [];
      svc.ask('tellurion', {});
    });
    await screen.findByText(/物理审批 B/);
    expect((screen.getByRole('button', { name: '允许一次' }) as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      release({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
    });
    expect(screen.queryByText('这项已经处理过或过期了')).toBeNull();
  });
});
