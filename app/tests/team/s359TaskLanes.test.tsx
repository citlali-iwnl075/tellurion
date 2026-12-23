import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { layoutLanes, TASK_HIDE_DONE_KEY, TASK_ZOOM_KEY, TaskLanes } from '@/screens/team/TaskLanes';
import type { Channel, GoalView, TeamTaskRow } from '../../../protocol/index';

afterEach(cleanup);
beforeEach(() => localStorage.clear());

const [a, b] = PARTNERS;
const task = (id: string, over: Partial<TeamTaskRow> = {}): TeamTaskRow => ({
  id, title: id, status: 'pending', blockedBy: [], updatedAt: 0, ...over,
});
const tasks = [
  task('写接口', { ownerId: b.id, createdBy: a.id, createdAt: 2, startedAt: 2000, completedAt: 65_000, status: 'completed' }),
  task('做面板', { ownerId: a.id, createdBy: 'user', createdAt: 1, status: 'in_progress' }),
  task('补测试', { createdAt: 3 }),
  task('旧任务', { ownerId: a.id, updatedAt: 0.5 }),
];

describe('layoutLanes', () => {
  it('orders by time, adds 你 / 没人认领 lanes only when used, and links creator → owner', () => {
    const { cards, lanes } = layoutLanes(tasks, [a.id, b.id], false);
    expect(cards.map((c) => c.row.id)).toEqual(['旧任务', '做面板', '补测试', '写接口']);
    expect(lanes).toEqual(['__user', a.id, b.id, '__none']);
    const byId = Object.fromEntries(cards.map((c) => [c.row.id, c]));
    expect(byId['做面板'].from).toBe('__user');
    expect(byId['写接口'].from).toBe(a.id);
    expect(byId['旧任务'].from).toBeNull();
    expect(byId['补测试'].lane).toBe('__none');
  });

  it('hides finished tasks when asked and never links a task to its own lane', () => {
    const { cards, lanes } = layoutLanes([...tasks, task('自己派', { ownerId: b.id, createdBy: b.id })], [a.id, b.id], true);
    expect(cards.some((c) => c.state === 'done')).toBe(false);
    expect(cards.find((c) => c.row.id === '自己派')!.from).toBeNull();
    expect(lanes).not.toContain(undefined);
  });
});

describe('TaskLanes', () => {
  const channel: Channel = { id: 'here', teamId: 't', kind: 'team', name: 'test', channelSeq: 0,
    members: [a, b].map((p) => ({ partnerId: p.id, nickname: null })) };
  const view: GoalView = { autopilot: true, tasks };
  const mount = () => render(<I18nProvider locale="zh-CN"><TaskLanes channel={channel} partners={[a, b]} view={view} /></I18nProvider>);

  it('shows status counts, cards, who dispatched and how long it took; read-only', () => {
    mount();
    expect(document.querySelector('.tl-stat[data-state="done"]')!.textContent).toBe('已完成 1');
    expect(document.querySelectorAll('.tl-card')).toHaveLength(4);
    expect(screen.getByText(/你 派的/)).toBeTruthy();
    expect(screen.getByText(/用时 1:03/)).toBeTruthy();
    expect(document.querySelectorAll('.tl-links path')).toHaveLength(2);
    expect(document.querySelector('[draggable="true"]')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('collapses finished tasks and zooms, remembering both', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: '收起已完成' }));
    expect(document.querySelectorAll('.tl-card')).toHaveLength(3);
    expect(localStorage.getItem(TASK_HIDE_DONE_KEY)).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    expect(screen.getByRole('button', { name: '恢复默认大小' }).textContent).toBe('125%');
    expect(localStorage.getItem(TASK_ZOOM_KEY)).toBe('1.25');
    fireEvent.click(screen.getByRole('button', { name: '恢复默认大小' }));
    expect(localStorage.getItem(TASK_ZOOM_KEY)).toBe('1');
  });

  it('says so when the team has no tasks', () => {
    render(<I18nProvider locale="zh-CN"><TaskLanes channel={channel} partners={[a, b]} view={{ autopilot: false, tasks: [] }} /></I18nProvider>);
    expect(screen.getByText('这个团队还没有任务')).toBeTruthy();
  });
});
