import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BoardRow } from '../../protocol/index';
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

function seed(rows: BoardRow[]) {
  svc.collab.get('tellurion')!.board = rows;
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

const statusSel = (card: HTMLElement, title: string) => within(card).getByLabelText(`「${title}」的状态`) as HTMLSelectElement;
const assignSel = (card: HTMLElement, title: string) => within(card).getByLabelText(`「${title}」指派给`) as HTMLSelectElement;

describe('Board tab actions (S82)', () => {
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

  it('asks for a title, then creates a card with the title and details (Enter submits)', async () => {
    seed([task('t0', '旧卡')]);
    const calls: { channelId: string; requestId: string; title: string; desc: string | null }[] = [];
    const orig = svc.createTask.bind(svc);
    svc.createTask = async (channelId, requestId, title, description, blockedBy, ownerId) => {
      calls.push({ channelId, requestId, title, desc: description });
      return orig(channelId, requestId, title, description, blockedBy, ownerId);
    };
    const drawer = await openBoard();
    const newBtn = within(drawer).getByRole('button', { name: '新建任务' });
    expect(newBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(newBtn);
    expect(newBtn.getAttribute('aria-expanded')).toBe('true');
    const form = drawer.querySelector('#board-new-form') as HTMLFormElement;
    const titleInput = within(form).getByLabelText('标题') as HTMLInputElement;
    const descInput = within(form).getByLabelText('说明（选填）') as HTMLTextAreaElement;
    expect(document.activeElement).toBe(titleInput);

    // Empty title: plain-language error, nothing sent.
    fireEvent.click(within(form).getByRole('button', { name: '创建' }));
    expect((await within(form).findByRole('alert')).textContent).toBe('标题不能是空的');
    expect(calls).toHaveLength(0);
    expect(boardRows()).toHaveLength(1);

    fireEvent.change(titleInput, { target: { value: '  写验收报告  ' } });
    fireEvent.change(descInput, { target: { value: '第一行\n第二行' } });
    // Enter in the form = submit.
    fireEvent.submit(form);

    const card = await waitFor(() => cardOf(drawer, '写验收报告'));
    expect(within(card).getByText('待处理', { selector: '.pill' })).toBeTruthy();
    expect(within(card).getByText(/第一行/)).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.channelId).toBe('tellurion');
    expect(calls[0]!.requestId).toBeTruthy();
    expect(calls[0]!.title).toBe('写验收报告');
    expect(calls[0]!.desc).toBe('第一行\n第二行');
    const row = boardRows().find((b) => b.title === '写验收报告')!;
    expect(row.status).toBe('pending');
    expect(row.ownerId).toBeNull();
    expect(row.blockedBy).toEqual([]);
    expect(within(drawer).getByRole('button', { name: '新建任务' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('switches between the three states, keeps the text fixed, disables while busy, sends updatedAt', async () => {
    seed([task('t1', '写报告')]);
    const calls: { requestId: string; status: string; expected: number }[] = [];
    let release!: () => void;
    let gated = true;
    const orig = svc.setTaskStatus.bind(svc);
    svc.setTaskStatus = (taskId, requestId, status, expectedUpdatedAt) => {
      calls.push({ requestId, status, expected: expectedUpdatedAt });
      if (gated) {
        return new Promise((resolve) => {
          release = () => void orig(taskId, requestId, status, expectedUpdatedAt).then(resolve);
        });
      }
      return orig(taskId, requestId, status, expectedUpdatedAt);
    };
    const drawer = await openBoard();
    let card = cardOf(drawer, '写报告');
    const sel = statusSel(card, '写报告');
    expect(sel.value).toBe('pending');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['待处理', '进行中', '已完成']);

    fireEvent.change(sel, { target: { value: 'in_progress' } });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ status: 'in_progress', expected: 100 });
    expect(calls[0]!.requestId).toBeTruthy();
    // While in flight only disabled, text stays put.
    await waitFor(() => expect(statusSel(cardOf(drawer, '写报告'), '写报告').disabled).toBe(true));
    const depsBtn = within(cardOf(drawer, '写报告')).getByRole('button', { name: '设依赖' }) as HTMLButtonElement;
    expect(depsBtn.disabled).toBe(true);
    expect(depsBtn.textContent).toBe('设依赖');

    await act(async () => {
      release();
    });
    await waitFor(() => expect(statusSel(cardOf(drawer, '写报告'), '写报告').value).toBe('in_progress'));
    const afterFirst = boardRows().find((b) => b.id === 't1')!;
    expect(afterFirst.status).toBe('in_progress');
    expect(afterFirst.updatedAt).not.toBe(100);

    gated = false;
    card = cardOf(drawer, '写报告');
    fireEvent.change(statusSel(card, '写报告'), { target: { value: 'completed' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 't1')!.status).toBe('completed'));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ status: 'completed', expected: afterFirst.updatedAt });
    expect(calls[1]!.requestId).not.toBe(calls[0]!.requestId);
    await waitFor(() => expect(statusSel(cardOf(drawer, '写报告'), '写报告').value).toBe('completed'));
    expect(within(cardOf(drawer, '写报告')).getByText('已完成', { selector: '.pill' })).toBeTruthy();
  });

  it('assigns a team partner and can go back to unassigned', async () => {
    seed([task('t1', '写报告')]);
    const drawer = await openBoard();
    const sel = assignSel(cardOf(drawer, '写报告'), '写报告');
    expect(sel.value).toBe('');
    expect([...sel.options].map((o) => o.textContent)).toEqual(['不指派', 'Claude', 'Codex', 'Gemini', 'DeepSeek']);

    fireEvent.change(sel, { target: { value: 'gemini' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 't1')!.ownerId).toBe('gemini'));
    await waitFor(() => expect(assignSel(cardOf(drawer, '写报告'), '写报告').value).toBe('gemini'));
    expect(within(cardOf(drawer, '写报告')).getByText('Gemini 认领')).toBeTruthy();

    fireEvent.change(assignSel(cardOf(drawer, '写报告'), '写报告'), { target: { value: '' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 't1')!.ownerId).toBeNull());
    await waitFor(() => expect(assignSel(cardOf(drawer, '写报告'), '写报告').value).toBe(''));
    expect(within(cardOf(drawer, '写报告')).queryByText(/认领$/)).toBeNull();
  });

  it('sets dependencies from the same channel (never itself), shows 等待, and reports a loop in plain words', async () => {
    seed([task('a', '买菜'), task('b', '做饭'), task('c', '洗碗')]);
    const drawer = await openBoard();

    fireEvent.click(within(cardOf(drawer, '洗碗')).getByRole('button', { name: '设依赖' }));
    const group = within(drawer).getByRole('group', { name: '「洗碗」依赖哪些任务' });
    expect(within(group).getByLabelText('买菜')).toBeTruthy();
    expect(within(group).getByLabelText('做饭')).toBeTruthy();
    expect(within(group).queryByLabelText('洗碗')).toBeNull();
    fireEvent.click(within(group).getByLabelText('买菜'));
    fireEvent.click(within(group).getByRole('button', { name: '保存依赖' }));

    await waitFor(() => expect(boardRows().find((b) => b.id === 'c')!.blockedBy).toEqual(['a']));
    await waitFor(() => expect(within(cardOf(drawer, '洗碗')).getByText('等待：买菜')).toBeTruthy());
    expect(within(drawer).queryByRole('group', { name: '「洗碗」依赖哪些任务' })).toBeNull();

    // 买菜 waits for 洗碗 while 洗碗 already waits for 买菜 → loop.
    fireEvent.click(within(cardOf(drawer, '买菜')).getByRole('button', { name: '设依赖' }));
    const groupA = within(drawer).getByRole('group', { name: '「买菜」依赖哪些任务' });
    fireEvent.click(within(groupA).getByLabelText('洗碗'));
    fireEvent.click(within(groupA).getByRole('button', { name: '保存依赖' }));
    expect((await within(cardOf(drawer, '买菜')).findByRole('alert')).textContent).toBe('这样会变成循环依赖，任务不能互相等待');
    expect(boardRows().find((b) => b.id === 'a')!.blockedBy).toEqual([]);
  });

  it('reports a cross-channel dependency with its own message', async () => {
    seed([task('a', '买菜'), task('b', '做饭')]);
    const drawer = await openBoard();
    fireEvent.click(within(cardOf(drawer, '做饭')).getByRole('button', { name: '设依赖' }));
    const group = within(drawer).getByRole('group', { name: '「做饭」依赖哪些任务' });
    fireEvent.click(within(group).getByLabelText('买菜'));
    // The other task disappears from the board before saving (e.g. deleted on another device).
    act(() => {
      seed([task('b', '做饭')]);
      svc.ask('tellurion', {});
    });
    await waitFor(() => expect(within(drawer).queryByText('买菜', { selector: '.board-title' })).toBeNull());
    const stillOpen = within(drawer).getByRole('group', { name: '「做饭」依赖哪些任务' });
    fireEvent.click(within(stillOpen).getByRole('button', { name: '保存依赖' }));
    expect((await within(cardOf(drawer, '做饭')).findByRole('alert')).textContent).toBe('只能依赖同一个团队里的任务');
    expect(boardRows().find((b) => b.id === 'b')!.blockedBy).toEqual([]);
  });

  it('refuses to complete a card while a dependency is not done, and says so after the 409', async () => {
    seed([task('a', '买菜'), task('b', '做饭', { blockedBy: ['a'] })]);
    const drawer = await openBoard();
    expect(within(cardOf(drawer, '做饭')).getByText('等待：买菜')).toBeTruthy();

    fireEvent.change(statusSel(cardOf(drawer, '做饭'), '做饭'), { target: { value: 'completed' } });
    expect((await within(cardOf(drawer, '做饭')).findByRole('alert')).textContent).toBe('还有没完成的依赖');
    expect(boardRows().find((b) => b.id === 'b')!.status).toBe('pending');
    await waitFor(() => expect(statusSel(cardOf(drawer, '做饭'), '做饭').value).toBe('pending'));
    expect(within(cardOf(drawer, '做饭')).getByText('等待：买菜')).toBeTruthy();

    // Finish the dependency first, then it works.
    fireEvent.change(statusSel(cardOf(drawer, '买菜'), '买菜'), { target: { value: 'completed' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 'a')!.status).toBe('completed'));
    await waitFor(() => expect(within(cardOf(drawer, '做饭')).queryByText('等待：买菜')).toBeNull());
    fireEvent.change(statusSel(cardOf(drawer, '做饭'), '做饭'), { target: { value: 'completed' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 'b')!.status).toBe('completed'));
  });

  it('on a stale 409 re-reads the board, shows the new state and asks to try again', async () => {
    seed([task('x', '写报告')]);
    const drawer = await openBoard();
    // Someone else changed the card first; this device still holds the old card (updatedAt 100).
    act(() => {
      const c = svc.collab.get('tellurion')!;
      c.board = c.board.map((b) => (b.id === 'x' ? { ...b, status: 'in_progress', updatedAt: 200 } : b));
    });
    fireEvent.change(statusSel(cardOf(drawer, '写报告'), '写报告'), { target: { value: 'completed' } });
    expect((await within(cardOf(drawer, '写报告')).findByRole('alert')).textContent).toBe('这个任务刚被改过，已经刷新，再操作一次');
    await waitFor(() => expect(statusSel(cardOf(drawer, '写报告'), '写报告').value).toBe('in_progress'));
    expect(boardRows().find((b) => b.id === 'x')!.status).toBe('in_progress');

    // Now that the fresh state is on screen, the same action goes through.
    fireEvent.change(statusSel(cardOf(drawer, '写报告'), '写报告'), { target: { value: 'completed' } });
    await waitFor(() => expect(boardRows().find((b) => b.id === 'x')!.status).toBe('completed'));
  });

  it('reuses the same requestId when retrying the same action after a failure', async () => {
    seed([task('t1', '写报告')]);
    const ids: string[] = [];
    const orig = svc.assignTask.bind(svc);
    svc.assignTask = async (taskId, requestId, partnerId, expectedUpdatedAt) => {
      ids.push(requestId);
      if (ids.length === 1) return { ok: false, code: 'REVISION_CONFLICT', status: 409 };
      return orig(taskId, requestId, partnerId, expectedUpdatedAt);
    };
    const drawer = await openBoard();
    const sel = assignSel(cardOf(drawer, '写报告'), '写报告');
    fireEvent.change(sel, { target: { value: 'gemini' } });
    expect((await within(cardOf(drawer, '写报告')).findByRole('alert')).textContent).toBe('这个任务刚被改过，已经刷新，再操作一次');
    await waitFor(() => expect(ids).toHaveLength(1));
    await waitFor(() => expect(assignSel(cardOf(drawer, '写报告'), '写报告').disabled).toBe(false));

    fireEvent.change(assignSel(cardOf(drawer, '写报告'), '写报告'), { target: { value: 'gemini' } });
    await waitFor(() => expect(ids).toHaveLength(2));
    expect(ids[1]).toBe(ids[0]);
    await waitFor(() => expect(boardRows().find((b) => b.id === 't1')!.ownerId).toBe('gemini'));
  });

  it('works from the keyboard: focus lands in the form, Esc closes it and returns focus, labels toggle checkboxes', async () => {
    seed([task('k1', '键盘卡'), task('k2', '另一张')]);
    const drawer = await openBoard();
    const newBtn = within(drawer).getByRole('button', { name: '新建任务' }) as HTMLButtonElement;
    newBtn.focus();
    expect(document.activeElement).toBe(newBtn);
    fireEvent.click(newBtn);
    const form = drawer.querySelector('#board-new-form') as HTMLFormElement;
    expect(document.activeElement).toBe(within(form).getByLabelText('标题'));
    fireEvent.keyDown(within(form).getByLabelText('标题'), { key: 'Escape' });
    expect(drawer.querySelector('#board-new-form')).toBeNull();
    expect(document.activeElement).toBe(within(drawer).getByRole('button', { name: '新建任务' }));

    // Esc in the dependency editor closes it too; clicking the label text toggles the checkbox.
    const card = cardOf(drawer, '键盘卡');
    fireEvent.click(within(card).getByRole('button', { name: '设依赖' }));
    const group = within(drawer).getByRole('group', { name: '「键盘卡」依赖哪些任务' });
    const box = within(group).getByLabelText('另一张') as HTMLInputElement;
    expect(box.checked).toBe(false);
    fireEvent.click(within(group).getByText('另一张'));
    expect(box.checked).toBe(true);
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(within(drawer).queryByRole('group', { name: '「键盘卡」依赖哪些任务' })).toBeNull();
  });
});
