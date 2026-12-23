import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { currentBatch, durationSeconds, formatDuration, progressState } from '@/lib/progressBoard';
import { PROGRESS_COLLAPSED_KEY, ProgressPanel } from '@/screens/team/ProgressPanel';
import type { Channel, GoalView, TeamTaskRow } from '../../../protocol/index';

afterEach(cleanup);
beforeEach(() => localStorage.clear());

const task = (id: string, over: Partial<TeamTaskRow> = {}): TeamTaskRow => ({
  id, title: id, status: 'pending', blockedBy: [], updatedAt: 0, ...over,
});

describe('progressBoard', () => {
  it('maps status, review and blockers to one state', () => {
    const done = new Set(['a']);
    expect(progressState(task('a', { status: 'completed' }), done)).toBe('done');
    expect(progressState(task('b', { status: 'in_progress', reviewState: 'waiting' }), done)).toBe('review');
    expect(progressState(task('c', { status: 'in_progress' }), done)).toBe('working');
    expect(progressState(task('d', { blockedBy: ['x'] }), done)).toBe('blocked');
    expect(progressState(task('e', { blockedBy: ['a'] }), done)).toBe('pending');
  });

  it('picks the newest batch that still has open work, ordered by creation time, skipping branches', () => {
    const tasks = [
      task('old1', { batchId: 'b1', createdAt: 1, status: 'completed' }),
      task('new2', { batchId: 'b2', createdAt: 20 }),
      task('new1', { batchId: 'b2', createdAt: 10, status: 'in_progress' }),
      task('branch', { batchId: 'b2', createdAt: 5 }),
      task('leaf', { batchId: 'b2', createdAt: 30, parentId: 'branch' }),
      task('done3', { batchId: 'b3', createdAt: 99, status: 'completed' }),
    ];
    const batch = currentBatch(tasks)!;
    expect(batch.id).toBe('b2');
    expect(batch.nodes.map((n) => n.row.id)).toEqual(['new1', 'new2', 'leaf']);
    expect(batch.nodes[0].state).toBe('working');
  });

  it('keeps old tasks without a batch as one group and returns null when empty', () => {
    expect(currentBatch([])).toBeNull();
    const batch = currentBatch([task('x'), task('y', { status: 'completed' })])!;
    expect(batch.id).toBeNull();
    expect(batch.done).toBe(1);
  });

  it('never guesses a duration without a start time', () => {
    expect(durationSeconds(null, null, 5000)).toBeNull();
    expect(durationSeconds(1000, null, 62_000)).toBe(61);
    expect(durationSeconds(1000, 4000, 99_000)).toBe(3);
    expect(formatDuration(61)).toBe('1:01');
    expect(formatDuration(3723)).toBe('1:02:03');
  });
});

describe('ProgressPanel', () => {
  const channel: Channel = { id: 'here', teamId: 't', kind: 'team', name: 'test', channelSeq: 0,
    members: PARTNERS.slice(0, 2).map((p) => ({ partnerId: p.id, nickname: null })) };
  const view: GoalView = { autopilot: true, tasks: [
    task('t-a', { title: '写接口', batchId: 'b', createdAt: 1, status: 'completed' }),
    task('t-b', { title: '做面板', batchId: 'b', createdAt: 2, status: 'in_progress', ownerId: PARTNERS[0].id }),
    task('t-c', { title: '补测试', batchId: 'b', createdAt: 3 }),
  ] };
  const mount = (askCount = 0, onOpenAsks = vi.fn(), open = true) => {
    if (open) localStorage.setItem(PROGRESS_COLLAPSED_KEY, '0');
    return render(<I18nProvider locale="zh-CN"><ProgressPanel channel={channel} partners={PARTNERS} view={view}
      askCount={askCount} onOpenAsks={onOpenAsks} /></I18nProvider>);
  };

  it('shows the summary, counts and the t1…tn rail with who is working', () => {
    mount();
    const head = screen.getByRole('button', { expanded: true });
    expect(head.textContent).toMatch(/在做 t2 做面板/);
    expect(head.textContent).toMatch(/1\/3 完成/);
    const items = document.querySelectorAll('.pp-rail li');
    expect([...items].map((li) => li.getAttribute('data-state'))).toEqual(['done', 'working', 'pending']);
    expect(items[1].querySelector('.pp-who')).toBeTruthy();
    expect(screen.getByText('没有等你处理的事')).toBeTruthy();
  });

  it('collapses and remembers the choice; it starts collapsed', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    expect(document.querySelector('.pp-body')).toBeNull();
    expect(localStorage.getItem(PROGRESS_COLLAPSED_KEY)).toBe('1');
    cleanup();
    localStorage.clear();
    mount(0, vi.fn(), false);
    expect(screen.getByRole('button', { expanded: false })).toBeTruthy();
  });

  it('opens the「给你的」tab from 等你处理', () => {
    const open = vi.fn();
    mount(2, open);
    expect(screen.getByText('等你 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '给你的 (2)' }));
    expect(open).toHaveBeenCalledTimes(1);
  });
});
