// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { columnsFor, fillColumns, swapIn } from '@/screens/team/columns';

it('fits one to four columns of the minimum width', () => {
  expect([200, 559, 560, 1119, 1120, 4000].map((w) => columnsFor(w, 280))).toEqual([1, 1, 2, 3, 4, 4]);
});

it('keeps opened columns in place, fills the rest in team order, drops members who left', () => {
  expect(fillColumns(['a', 'b', 'c', 'd'], [], 2)).toEqual(['a', 'b']);
  expect(fillColumns(['a', 'b', 'c', 'd'], ['a', 'd'], 3)).toEqual(['a', 'd', 'b']);
  expect(fillColumns(['a', 'b', 'c'], ['gone', 'c'], 2)).toEqual(['c', 'a']);
  expect(fillColumns(['a', 'b'], ['b', 'a'], 4)).toEqual(['a', 'b']);
});

it('swaps out the last idle column; a busy one only when all are', () => {
  expect(swapIn(['a', 'b', 'c'], 'd', (id) => id === 'c')).toEqual(['a', 'd', 'c']);
  expect(swapIn(['a', 'b'], 'd', () => true)).toEqual(['a', 'd']);
  expect(swapIn(['a', 'b'], 'a', () => false)).toEqual(['a', 'b']);
});

let svc: MemoryService;
let width = 0;
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  svc.teamActivities.clear();
  setServiceBridge(svc);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('pv') ? width : 0; });
});
afterEach(() => { cleanup(); setServiceBridge(undefined); vi.restoreAllMocks(); });
const names = () => screen.queryAllByRole('region').map((el) => el.getAttribute('aria-label'));

it('tucks partners that do not fit into chips, counts their new messages, and keeps the draft of a swapped column', async () => {
  width = 600;
  render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
  await waitFor(() => expect(names()).toHaveLength(2));
  const [first, second] = names() as [string, string];
  const more = screen.getByRole('group', { name: '其他伙伴' });
  expect(within(more).queryByText(first)).toBeNull();
  const box = within(screen.getByRole('region', { name: second })).getByRole('textbox');
  fireEvent.change(box, { target: { value: '写到一半' } });
  await act(async () => { svc.writeMessage('tellurion', 'later', '后面做完了', 'desktop', { id: 'gemini', name: 'Gemini' }, Date.now() + 1000); });
  const chip = await within(more).findByText('1 条新消息');
  fireEvent.click(chip);
  await waitFor(() => expect(names()).toContain('Gemini'));
  expect(names()).toHaveLength(2);
  const gone = [first, second].find((n) => !names().includes(n))!;
  fireEvent.click(within(screen.getByRole('group', { name: '其他伙伴' })).getByText(gone));
  expect(gone).toBe(second);
  await within(await waitFor(() => screen.getByRole('region', { name: second }))).findByDisplayValue('写到一半');
});

it('shows no strip when everyone fits', async () => {
  width = 1300;
  render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
  await waitFor(() => expect(names().length).toBeGreaterThan(2));
  expect(screen.queryByRole('group', { name: '其他伙伴' })).toBeNull();
});

const gemini = { id: 'gemini', name: 'Gemini' };
async function openTwo() {
  localStorage.setItem('tellurion.currentTeam', 'tellurion');
  width = 720;
  render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
  const group = await screen.findByRole('group', { name: '其他伙伴' });
  await waitFor(() => expect(names()).toContain('Codex'));
  return within(group);
}

it('S390 does not count an already loaded reply with a clock ahead of ours', async () => {
  svc.writeMessage('tellurion', 'future', '已有回复', 'desktop', gemini, Date.now() + 600_000);
  svc.writeMessage('tellurion', 'marker', '打开前已有', 'desktop', { id: 'claude', name: 'Claude' });
  const group = await openTwo();
  await screen.findAllByText('打开前已有');
  expect(group.queryByText(/条新消息/)).toBeNull();
});

it('S390 loading an older page cannot create unread replies', async () => {
  svc.writeMessage('tellurion', 'old', '较早的回复', 'desktop', gemini, Date.now() + 600_000);
  svc.writeMessage('tellurion', 'before', '上一页的起点', 'desktop', { id: 'claude', name: 'Claude' });
  for (let i = 0; i < 50; i++) svc.writeMessage('tellurion', 'filler-' + i, '历史 ' + i);
  const group = await openTwo();
  await waitFor(() => expect(document.querySelector('.pv-older')).toBeTruthy());
  expect(group.queryByText(/条新消息/)).toBeNull();
  fireEvent.click(document.querySelector('.pv-older')!);
  await screen.findAllByText('上一页的起点');
  expect(group.queryByText(/条新消息/)).toBeNull();
});

it('S390 counts only later replies from that partner even with an older clock, and reopening starts fresh', async () => {
  const group = await openTwo();
  await act(async () => {
    svc.writeMessage('tellurion', 'one', '刚到的回复', 'desktop', gemini, 1);
    svc.writeMessage('tellurion', 'mine', '从手机发的', 'phone');
    svc.writeMessage('tellurion', 'another', '其他伙伴的回复', 'desktop', { id: 'claude', name: 'Claude' });
  });
  fireEvent.click(await group.findByText('1 条新消息'));
  await waitFor(() => expect(names()).toContain('Gemini'));
  fireEvent.click(group.getByRole('button', { name: /Codex/ }));
  await waitFor(() => expect(names()).not.toContain('Gemini'));
  expect(group.queryByText(/条新消息/)).toBeNull();
  await act(async () => { svc.writeMessage('tellurion', 'two', '下一条', 'desktop', gemini, 2); });
  expect(await group.findByText('1 条新消息')).toBeTruthy();
});
