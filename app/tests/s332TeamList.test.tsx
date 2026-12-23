import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService } from '@/mock/memoryService';
import { TeamScreen } from '@/screens/TeamScreen';
import type { Pulse } from '@/lib/host';

const state = vi.hoisted(() => ({ pulse: null as Pulse | null }));
vi.mock('@/lib/host', async (original) => ({
  ...await original<typeof import('@/lib/host')>(),
  usePulse: () => state.pulse,
}));

let service: ReturnType<typeof createDemoService>;
const room = (isPhone = false, isTablet = false) =>
  <I18nProvider locale="zh-CN"><TeamScreen isPhone={isPhone} isTablet={isTablet} /></I18nProvider>;
beforeEach(() => {
  localStorage.clear();
  resetDrafts();
  service = createDemoService(Date.now());
  setServiceBridge(service);
  localStorage.setItem('tellurion.currentTeam', 'tellurion');
});
afterEach(() => {
  cleanup();
  state.pulse = null;
  localStorage.clear();
  setServiceBridge(undefined);
});

it('differentiates the seed, local and imported names without renaming or conflating their channels', async () => {
  const rows = service.channelList.filter(c => c.kind === 'team');
  const ids = ['home', 'ordinary', 'hm-' + 'a'.repeat(64)];
  rows.forEach((c, i) => { c.name = 'Tellurion'; c.teamId = ids[i]!; });
  rows[1]!.memberIds = [];
  const snapshot = JSON.stringify(rows);
  render(room());
  const list = await screen.findByRole('complementary', { name: '选择团队' });
  const scoped = within(list);
  expect(scoped.getAllByText('Tellurion')).toHaveLength(3);
  expect(scoped.getByText('默认团队')).toBeTruthy();
  expect(scoped.getByText('已导入')).toBeTruthy();
  const local = scoped.getByText('本机新建').closest('button')!;
  expect(local.textContent).toContain('0 位成员');
  expect(local.querySelector('.hs-ico-team')).not.toBeNull();
  expect(list.querySelector('.hs-ico-cover')).not.toBeNull();
  fireEvent.click(local);
  expect(local.getAttribute('aria-current')).toBe('page');
  expect(localStorage.getItem('tellurion.currentTeam')).toBe(rows[1]!.id);
  expect(JSON.stringify(rows)).toBe(snapshot);
  expect(service.patchTeamRequests).toHaveLength(0);
});

it('remembers the left preference alone, with usable phone and tablet controls across sizes', async () => {
  const first = render(room());
  const toggle = await screen.findByRole('button', { name: '收起团队列表' });
  fireEvent.click(toggle);
  expect(document.querySelector('.tl-pane')).toBeNull();
  expect(document.querySelector<HTMLElement>('.team-drawer')!.hidden).toBe(false);
  expect(screen.getByRole('button', {name:'新建团队'})).toBeTruthy();
  first.unmount();
  const next = render(room());
  await screen.findByRole('button', { name: '展开团队列表' });
  next.rerender(room(false, true));
  fireEvent.click(screen.getByRole('button', { name: '展开团队列表' }));
  expect(document.querySelector('.tl-dialog .tl-rooms')).not.toBeNull();
  fireEvent.click(document.querySelector('[data-room-id="physics"]')!);
  expect(document.querySelector('.tl-dialog')).toBeNull();
  next.rerender(room(true));
  expect(screen.getByRole<HTMLSelectElement>('combobox', {name:'选择团队'}).value).toBe('physics');
  expect(document.querySelector('.tl-toggle')).toBeNull();
  next.rerender(room());
  fireEvent.click(screen.getByRole('button', {name:'展开团队列表'}));
  expect(document.querySelector('.tl-rooms [aria-current]')!.getAttribute('data-room-id')).toBe('physics');
});

it('keeps all partners below the team list and never treats missing, stale or metered data as fresh', async () => {
  const now = Date.now();
  state.pulse = {asks: 0, working: [], quota: [
    {partnerId:'codex',limitId:'codex',windowMinutes:300,usedPercent:99,observedAt:now,resetsAt:now+60000},
    {partnerId:'codex',limitId:'codex',windowMinutes:10080,usedPercent:12,observedAt:now-40*60000,resetsAt:null},
  ]};
  localStorage.setItem('tellurion.currentTeam', 'physics');
  render(room());
  const section = await screen.findByRole('region', {name:'额度 · 百分比为已用'});
  expect(section.querySelectorAll('li')).toHaveLength(4);
  const item = within(section.querySelector<HTMLElement>('[data-partner-id="codex"]')!);
  expect(item.getByText('99%')).toBeTruthy();
  expect(item.getByLabelText('每周额度资料太旧').textContent).toContain('—');
  expect(item.queryByText('12%')).toBeNull();
  expect(within(section).getByText('按量计费')).toBeTruthy();
});
