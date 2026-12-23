import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BoardRow, TeamTaskRow } from '../../protocol/index';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;

function task(id: string, title: string, extra: Partial<BoardRow> = {}): BoardRow {
  return { id, title, status: 'pending', version: 1, deviceId: 'desktop', partnerId: null, description: null, ownerId: null, blockedBy: [], updatedAt: 100, ...extra };
}

function goalTask(id: string, extra: Partial<TeamTaskRow> = {}): TeamTaskRow {
  return { id, title: id, status: 'pending', owner: null, blockedBy: [], updatedAt: 100, parentId: null, ...extra };
}

function seed(rows: BoardRow[]) {
  svc.collab.get('tellurion')!.board = rows;
}

function seedGoal(tasks: TeamTaskRow[] | null) {
  if (tasks === null) svc.goalViews.delete('tellurion');
  else svc.goalViews.set('tellurion', { goalTitle: '交付', autopilot: false, tasks });
}

function boardRows(): BoardRow[] {
  return svc.collab.get('tellurion')!.board;
}

async function openBoard() {
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
  await screen.findByText(/后端第一版已提交/);
  const drawer = document.querySelector('.team-drawer') as HTMLElement;
  fireEvent.click(within(drawer).getByRole('tab', { name: '看板' }));
  await waitFor(() => expect(drawer.querySelector('.board-bar')).toBeTruthy());
  return drawer;
}

function cardOf(drawer: HTMLElement, title: string): HTMLElement {
  return within(drawer).getByText(title, { selector: '.board-title' }).closest('.board-mini') as HTMLElement;
}

function titles(drawer: HTMLElement): string[] {
  return [...drawer.querySelectorAll('.board-title')].map((el) => el.textContent ?? '');
}

function depthOf(drawer: HTMLElement, title: string): string | null {
  return cardOf(drawer, title).getAttribute('data-depth');
}

const statusSel = (card: HTMLElement, title: string) => within(card).getByLabelText(`「${title}」的状态`) as HTMLSelectElement;
const assignSel = (card: HTMLElement, title: string) => within(card).getByLabelText(`「${title}」指派给`) as HTMLSelectElement;

describe('Board tab as a parent/child tree (S251)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('leaves moving and deleting off while a parent is unknown', async () => {
    seed([task('a', '甲'), task('b', '乙')]);
    seedGoal(null);
    const real = svc.collaboration.bind(svc);
    svc.collaboration = async (ch, after) => {
      const r = await real(ch, after);
      return r.ok ? { ...r, data: { ...r.data, board: r.data.board.map(({ parentId: _p, hasChildren: _h, ...row }) => row) } } : r;
    };
    const drawer = await openBoard();
    expect(within(drawer).getByRole<HTMLButtonElement>('button', { name: '删除「甲」' }).disabled).toBe(true);
    cleanup();
    svc.collaboration = real;
    const known = await openBoard();
    await waitFor(() => expect(within(known).getByRole<HTMLButtonElement>('button', { name: '删除「甲」' }).disabled).toBe(false));
  });

  it('nests children under their parent by parentId, indents them and keeps roots on top', async () => {
    seed([
      task('p', '父任务'),
      task('r', '另一个根'),
      task('c1', '子任务一', { status: 'completed' }),
      task('c2', '子任务二', { status: 'pending' }),
      task('g', '孙任务'),
    ]);
    seedGoal([
      goalTask('p'),
      goalTask('r'),
      goalTask('c1', { parentId: 'p', status: 'completed' }),
      goalTask('c2', { parentId: 'p' }),
      goalTask('g', { parentId: 'c1' }),
    ]);
    const drawer = await openBoard();

    await waitFor(() => expect(drawer.querySelector('.board-fold')).toBeTruthy());
    expect(titles(drawer)).toEqual(['父任务', '子任务一', '孙任务', '子任务二', '另一个根']);
    expect(depthOf(drawer, '父任务')).toBe('0');
    expect(depthOf(drawer, '子任务一')).toBe('1');
    expect(depthOf(drawer, '孙任务')).toBe('2');
    expect(depthOf(drawer, '子任务二')).toBe('1');
    expect(depthOf(drawer, '另一个根')).toBe('0');
    // Indented cards are pushed right by depth steps; top-level cards are not.
    expect(cardOf(drawer, '子任务一').style.marginLeft).toBe('20px');
    expect(cardOf(drawer, '孙任务').style.marginLeft).toBe('40px');
    expect(cardOf(drawer, '父任务').style.marginLeft).toBe('');

    // Progress next to the parent: direct children completed / direct children total.
    const parent = cardOf(drawer, '父任务');
    expect(within(parent).getByText('1/2', { selector: '.board-progress' })).toBeTruthy();
    expect(cardOf(drawer, '子任务一').querySelector('.board-progress')?.textContent).toBe('0/1');
    expect(cardOf(drawer, '子任务二').querySelector('.board-progress')).toBeNull();
    expect(cardOf(drawer, '孙任务').querySelector('.board-progress')).toBeNull();
    expect(cardOf(drawer, '另一个根').querySelector('.board-progress')).toBeNull();
  });

  it('collapses only the children of a parent and expands again', async () => {
    seed([task('p', '父任务'), task('c1', '子任务一'), task('c2', '子任务二'), task('g', '孙任务'), task('r', '另一个根')]);
    seedGoal([
      goalTask('p'),
      goalTask('c1', { parentId: 'p' }),
      goalTask('c2', { parentId: 'p' }),
      goalTask('g', { parentId: 'c1' }),
      goalTask('r'),
    ]);
    const drawer = await openBoard();
    const fold = await waitFor(() => {
      const btn = within(cardOf(drawer, '父任务')).getByRole('button', { name: '折叠 父任务' });
      expect(btn.getAttribute('aria-expanded')).toBe('true');
      return btn;
    });
    // Leaves have no fold button.
    expect(within(cardOf(drawer, '子任务二')).queryByRole('button', { name: /折叠|展开/ })).toBeNull();

    fireEvent.click(fold);
    await waitFor(() => expect(titles(drawer)).toEqual(['父任务', '另一个根']));
    expect(within(cardOf(drawer, '父任务')).getByRole('button', { name: '展开 父任务' }).getAttribute('aria-expanded')).toBe('false');
    // The collapsed parent keeps showing its progress.
    expect(within(cardOf(drawer, '父任务')).getByText('0/2', { selector: '.board-progress' })).toBeTruthy();

    fireEvent.click(within(cardOf(drawer, '父任务')).getByRole('button', { name: '展开 父任务' }));
    await waitFor(() => expect(titles(drawer)).toEqual(['父任务', '子任务一', '孙任务', '子任务二', '另一个根']));

    // Collapsing a middle node hides only its own subtree.
    fireEvent.click(within(cardOf(drawer, '子任务一')).getByRole('button', { name: '折叠 子任务一' }));
    await waitFor(() => expect(titles(drawer)).toEqual(['父任务', '子任务一', '子任务二', '另一个根']));
  });

  it('falls back to the plain flat list when a parent is missing from the board', async () => {
    seed([task('a', '甲'), task('b', '乙'), task('c', '丙')]);
    seedGoal([goalTask('a'), goalTask('b', { parentId: 'ghost' }), goalTask('c', { parentId: 'a' })]);
    const drawer = await openBoard();
    // The 「不用审查」 boxes prove the goal rows (parentId 等) really arrived — and still nothing was nested.
    await waitFor(() => expect(drawer.querySelectorAll('.board-check')).toHaveLength(3));
    expect(titles(drawer)).toEqual(['甲', '乙', '丙']);
    expect(depthOf(drawer, '甲')).toBe('0');
    expect(depthOf(drawer, '乙')).toBe('0');
    expect(depthOf(drawer, '丙')).toBe('0');
    expect(drawer.querySelector('.board-fold')).toBeNull();
    expect(drawer.querySelector('.board-progress')).toBeNull();
    // Editing still works on the flat list.
    expect(statusSel(cardOf(drawer, '丙'), '丙').value).toBe('pending');
  });

  it('falls back to the plain flat list when the parent links loop', async () => {
    seed([task('a', '甲'), task('b', '乙'), task('c', '丙')]);
    seedGoal([goalTask('a', { parentId: 'b' }), goalTask('b', { parentId: 'a' }), goalTask('c', { parentId: 'a' })]);
    const drawer = await openBoard();
    await waitFor(() => expect(drawer.querySelectorAll('.board-check')).toHaveLength(3));
    expect(titles(drawer)).toEqual(['甲', '乙', '丙']);
    expect(['甲', '乙', '丙'].map((t) => depthOf(drawer, t))).toEqual(['0', '0', '0']);
    expect(drawer.querySelector('.board-fold')).toBeNull();
    expect(drawer.querySelector('.board-progress')).toBeNull();
  });

  it('shows a tree only when a goal view is available; without one the board stays flat', async () => {
    seed([task('p', '父任务'), task('c', '子任务')]);
    seedGoal(null);
    const drawer = await openBoard();
    await waitFor(() => expect(svc.channelGoalCalls.length).toBeGreaterThan(0));
    expect(titles(drawer)).toEqual(['父任务', '子任务']);
    expect(depthOf(drawer, '子任务')).toBe('0');
    expect(drawer.querySelector('.board-fold')).toBeNull();
    expect(drawer.querySelector('.board-progress')).toBeNull();
    expect(drawer.querySelector('.board-check')).toBeNull();
  });

  it('keeps status, owner and dependency editing working on nested cards', async () => {
    seed([
      task('p', '父任务'),
      task('c1', '子任务一', { status: 'completed' }),
      task('c2', '子任务二'),
    ]);
    seedGoal([
      goalTask('p'),
      goalTask('c1', { parentId: 'p', status: 'completed' }),
      goalTask('c2', { parentId: 'p' }),
    ]);
    const drawer = await openBoard();
    await waitFor(() => expect(cardOf(drawer, '子任务二').getAttribute('data-depth')).toBe('1'));

    // Status on a nested card.
    fireEvent.change(statusSel(cardOf(drawer, '子任务二'), '子任务二'), { target: { value: 'in_progress' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 'c2')!.status).toBe('in_progress'));
    await waitFor(() => expect(statusSel(cardOf(drawer, '子任务二'), '子任务二').value).toBe('in_progress'));
    // Parent progress follows the child's new status.
    await waitFor(() => expect(within(cardOf(drawer, '父任务')).getByText('1/2', { selector: '.board-progress' })).toBeTruthy());

    // Owner on a nested card.
    fireEvent.change(assignSel(cardOf(drawer, '子任务二'), '子任务二'), { target: { value: 'gemini' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 'c2')!.ownerId).toBe('gemini'));
    await waitFor(() => expect(assignSel(cardOf(drawer, '子任务二'), '子任务二').value).toBe('gemini'));

    // Dependencies on a nested card.
    fireEvent.click(within(cardOf(drawer, '子任务二')).getByRole('button', { name: '设依赖' }));
    const group = within(drawer).getByRole('group', { name: '「子任务二」依赖哪些任务' });
    fireEvent.click(within(group).getByLabelText('父任务'));
    fireEvent.click(within(group).getByRole('button', { name: '保存依赖' }));
    await waitFor(() => expect(boardRows().find((b) => b.id === 'c2')!.blockedBy).toEqual(['p']));
    await waitFor(() => expect(within(cardOf(drawer, '子任务二')).getByText('等待：父任务')).toBeTruthy());

    // Editing the parent itself still works.
    fireEvent.change(statusSel(cardOf(drawer, '父任务'), '父任务'), { target: { value: 'in_progress' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 'p')!.status).toBe('in_progress'));
  });

  it('toggles 「不用审查」 through svc:setTaskNeedsReview with the requestId and updatedAt', async () => {
    seed([task('p', '父任务'), task('c', '子任务')]);
    seedGoal([goalTask('p', { needsReview: true }), goalTask('c', { parentId: 'p', needsReview: true })]);
    const calls: { taskId: string; requestId: string; needsReview: boolean; expected: number }[] = [];
    const orig = svc.setTaskNeedsReview.bind(svc);
    svc.setTaskNeedsReview = (taskId, body) => {
      calls.push({ taskId, requestId: body.requestId, needsReview: body.needsReview, expected: body.expectedUpdatedAt });
      return orig(taskId, body);
    };
    const drawer = await openBoard();
    const box = await waitFor(() => within(cardOf(drawer, '子任务')).getByRole('checkbox', { name: '不用审查：子任务' }) as HTMLInputElement);
    expect(box.checked).toBe(false);
    expect(box.closest('.board-review')).toBeTruthy();

    fireEvent.click(box);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ taskId: 'c', needsReview: false, expected: 100 });
    expect(calls[0]!.requestId).toBeTruthy();
    await waitFor(() => expect(svc.goalViews.get('tellurion')!.tasks.find((t) => t.id === 'c')!.needsReview).toBe(false));
    await waitFor(() => expect((within(cardOf(drawer, '子任务')).getByRole('checkbox', { name: '不用审查：子任务' }) as HTMLInputElement).checked).toBe(true));

    // Turning it back on (review again) sends needsReview: true with the fresh stamp.
    fireEvent.click(within(cardOf(drawer, '子任务')).getByRole('checkbox', { name: '不用审查：子任务' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ taskId: 'c', needsReview: true });
    expect(calls[1]!.expected).not.toBe(100);
    expect(calls[1]!.requestId).not.toBe(calls[0]!.requestId);
    await waitFor(() => expect(svc.goalViews.get('tellurion')!.tasks.find((t) => t.id === 'c')!.needsReview).toBe(true));

    // The parent has its own toggle.
    expect(within(cardOf(drawer, '父任务')).getByRole('checkbox', { name: '不用审查：父任务' })).toBeTruthy();
  });

  it('shows the toggle as checked for a task whose needsReview is already false', async () => {
    seed([task('a', '免审任务')]);
    seedGoal([goalTask('a', { needsReview: false })]);
    const drawer = await openBoard();
    const box = (await waitFor(() => within(cardOf(drawer, '免审任务')).getByRole('checkbox', { name: '不用审查：免审任务' }))) as HTMLInputElement;
    expect(box.checked).toBe(true);
  });

  it('hides the toggle when the bridge has no setTaskNeedsReview or the task has no goal row', async () => {
    seed([task('p', '父任务'), task('extra', '没有目标行的任务')]);
    seedGoal([goalTask('p', { needsReview: true })]);
    (svc as unknown as { setTaskNeedsReview?: unknown }).setTaskNeedsReview = undefined;
    const drawer = await openBoard();
    await waitFor(() => expect(cardOf(drawer, '父任务')).toBeTruthy());
    expect(drawer.querySelector('.board-check')).toBeNull();
    expect(within(cardOf(drawer, '父任务')).queryByRole('checkbox')).toBeNull();
    expect(within(cardOf(drawer, '没有目标行的任务')).queryByRole('checkbox')).toBeNull();
  });

  it('hides the toggle for a board row without a matching goal task, even when the API exists', async () => {
    seed([task('p', '父任务'), task('extra', '没有目标行的任务')]);
    seedGoal([goalTask('p', { needsReview: true })]);
    const drawer = await openBoard();
    const box = await waitFor(() => within(cardOf(drawer, '父任务')).getByRole('checkbox', { name: '不用审查：父任务' }));
    expect(box).toBeTruthy();
    expect(within(cardOf(drawer, '没有目标行的任务')).queryByRole('checkbox')).toBeNull();
  });
});
