// S222 G0: the team goal panel picture (demo data only).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider, LOCALES, format } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { GOAL_PANEL_KEY, GoalPanel } from '@/screens/team/GoalPanel';
import {
  demoGoal,
  goalCounts,
  goalLeaves,
  goalTimeline,
  itemProgress,
  newLocalItem,
  type Goal,
} from '@/screens/team/goalModel';

const ui = (goal: Goal = demoGoal()) =>
  render(
    <I18nProvider locale="zh-CN">
      <GoalPanel goal={goal} partners={PARTNERS} />
    </I18nProvider>,
  );

beforeEach(() => {
  localStorage.clear();
  // S370: the panel starts closed everywhere; most cases below exercise the open card.
  localStorage.setItem(GOAL_PANEL_KEY, 'open');
  delete document.documentElement.dataset.device;
});
afterEach(() => cleanup());

describe('goal model', () => {
  it('counts leaves through branches and ignores the branch card itself', () => {
    const goal = demoGoal();
    const leaves = goalLeaves(goal.items);
    expect(leaves.some((l) => l.id === 'g6')).toBe(false);
    expect(leaves.some((l) => l.id === 'g6a')).toBe(true);
    expect(goalCounts(goal.items)).toEqual({ done: 2, total: leaves.length });
  });

  it('progress: done and reviewing are full, working follows its steps, unclaimed is empty', () => {
    const base = newLocalItem('x');
    expect(itemProgress({ ...base, state: 'done' })).toBe(1);
    expect(itemProgress({ ...base, state: 'reviewing' })).toBe(1);
    expect(itemProgress({ ...base, state: 'unclaimed' })).toBe(0);
    expect(
      itemProgress({ ...base, state: 'working', steps: [{ title: 'a', done: true }, { title: 'b', done: false }] }),
    ).toBe(0.5);
  });

  it('copy exists in all four languages', () => {
    for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja'] as const) {
      expect(format(LOCALES[locale]['goal.pause'])).not.toBe('');
      expect(format(LOCALES[locale]['goal.progress'], { done: 1, total: 3 })).toMatch(/1/);
      expect(format(LOCALES[locale]['goal.emptyTitle'])).not.toBe('');
      for (const key of ['goal.editTitle', 'goal.titlePlaceholder', 'goal.titleSave'] as const) {
        expect(format(LOCALES[locale][key])).not.toBe('');
      }
    }
  });
});

describe('GoalPanel', () => {
  it('starts closed on desktop too when nothing is remembered (S370)', () => {
    localStorage.clear();
    ui();
    expect(screen.queryByRole('region', { name: '目标' })).toBeNull();
    expect(screen.getByRole('button', { name: /展开目标/ })).toBeTruthy();
  });

  it('open, shows the first working item expanded', () => {
    ui();
    const card = screen.getByRole('region', { name: '目标' });
    expect(within(card).getByText('把 Tellurion 做到够用')).toBeTruthy();
    expect(within(card).getByText(/2\/\d+ 已完成/)).toBeTruthy();
    // 接上 Codex is open: its steps and the steer box for 龙娘 show.
    expect(within(card).getByText('工具投送')).toBeTruthy();
    expect(within(card).getByLabelText('补一句给Codex…')).toBeTruthy();
  });

  it('links each leaf once, separates reviews and opens a nested next item', () => {
    ui();
    const rail = screen.getByRole('list', { name: '任务时间轴' });
    expect(rail.querySelectorAll('li')).toHaveLength(goalCounts(demoGoal().items).total);
    expect(rail.querySelectorAll('[data-state="done"]')).toHaveLength(2);
    expect(rail.querySelectorAll('[aria-current="step"]')).toHaveLength(1);
    expect(rail.querySelectorAll('[data-state="reviewing"]')).toHaveLength(1);
    fireEvent.click(screen.getByText('下一项 · 工具：send_message'));
    expect(screen.getByText('工具：send_message')).toBeTruthy();
  });

  it('keeps assigned pending tasks dim and skips blocked or missing dependencies', () => {
    const ready = { ...newLocalItem('能做'), state: 'working' as const, queued: true, ownerId: 'codex' };
    const blocked = { ...newLocalItem('等待'), blockedBy: ['missing'] };
    const group = { ...blocked, id: 'g', children: [newLocalItem('子任务')] };
    expect(goalTimeline([blocked, group, ready]).ready.map(n => n.item)).toEqual([ready]);
    ui({ title: '测试', autopilot: false, items: [blocked, ready] });
    expect(screen.getByText('下一项 · 能做')).toBeTruthy();
    expect(document.querySelector('.goal-timeline [data-state="working"]')).toBeNull();
  });

  it('starts closed on phones and remembers open / closed', () => {
    localStorage.clear();
    document.documentElement.dataset.device = 'phone';
    ui();
    expect(screen.queryByRole('region', { name: '目标' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /展开目标/ }));
    expect(screen.getByRole('region', { name: '目标' })).toBeTruthy();
    expect(localStorage.getItem(GOAL_PANEL_KEY)).toBe('open');
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.queryByRole('region', { name: '目标' })).toBeNull();
    expect(localStorage.getItem(GOAL_PANEL_KEY)).toBe('closed');
  });

  it('Escape closes the card', () => {
    ui();
    fireEvent.keyDown(screen.getByRole('region', { name: '目标' }), { key: 'Escape' });
    expect(screen.queryByRole('region', { name: '目标' })).toBeNull();
  });

  it('a branch opens to show its items', () => {
    ui();
    expect(screen.queryByText('工具：send_message')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /伙伴之间互相派工/ }));
    expect(screen.getByText('工具：send_message')).toBeTruthy();
  });

  it('steering clears the box and says who got it', () => {
    ui();
    const box = screen.getByLabelText('补一句给Codex…') as HTMLInputElement;
    const send = screen.getAllByRole('button', { name: '送出' })[0] as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(box, { target: { value: '超时那一项也测' } });
    fireEvent.click(send);
    expect(box.value).toBe('');
    expect(screen.getByRole('status').textContent).toBe('已送给Codex');
  });

  it('pause shows the paused line and resume brings it back', () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: '暂停自动分配' }));
    expect(screen.getByText('已暂停自动分配')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    expect(screen.queryByText('已暂停自动分配')).toBeNull();
  });

  it('adds an unclaimed item at the end', () => {
    ui();
    const before = goalCounts(demoGoal().items).total;
    fireEvent.click(screen.getByRole('button', { name: '加项目' }));
    fireEvent.change(screen.getByLabelText('要做的事'), { target: { value: '写更新说明' } });
    fireEvent.click(screen.getByRole('button', { name: '加入' }));
    expect(screen.getByText('写更新说明')).toBeTruthy();
    expect(screen.getByText(`2/${before + 1} 已完成`)).toBeTruthy();
  });

  it('shows the set-a-goal prompt when the title is empty', () => {
    ui({ ...demoGoal(), title: '   ' });
    expect(screen.getByRole('heading', { name: '设一个目标' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.getByText('设一个目标')).toBeTruthy();
  });

  // S253: the title is the edit control; empty reads as 设一个目标 and opens the same field.
  it('demo mode: clicking the title edits it locally, Escape cancels without collapsing the panel', () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: '把 Tellurion 做到够用 · 改目标' }));
    const field = screen.getByRole('textbox', { name: '目标' }) as HTMLInputElement;
    expect(field.value).toBe('把 Tellurion 做到够用');
    expect(field.maxLength).toBe(200);
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: '目标' })).toBeNull();
    expect(screen.getByRole('region', { name: '目标' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '把 Tellurion 做到够用 · 改目标' }));
    fireEvent.change(screen.getByRole('textbox', { name: '目标' }), { target: { value: '  发布第一版  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('button', { name: '发布第一版 · 改目标' })).toBeTruthy();
  });

  it('live mode: an empty goal opens the field from 设一个目标; failure keeps it open, success closes it', async () => {
    const calls: string[] = [];
    let answer = false;
    render(
      <I18nProvider locale="zh-CN">
        <GoalPanel
          goal={{ ...demoGoal(), title: '' }}
          partners={PARTNERS}
          demo={false}
          onSetTitle={async (title) => {
            calls.push(title);
            return answer;
          }}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '设一个目标' }));
    const field = screen.getByRole('textbox', { name: '目标' }) as HTMLInputElement;
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('比如：把 App 做到可以发布');
    fireEvent.change(field, { target: { value: '发布第一版' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls).toEqual(['发布第一版']));
    await waitFor(() => expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByRole('textbox', { name: '目标' }) as HTMLInputElement).value).toBe('发布第一版');
    answer = true;
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: '目标' })).toBeNull());
    expect(calls).toEqual(['发布第一版', '发布第一版']);
    // The view refresh owns the new title; until it arrives the prompt stays.
    expect(screen.getByRole('button', { name: '设一个目标' })).toBeTruthy();
  });

  it('saving an unchanged title closes the field without calling the service', () => {
    const calls: string[] = [];
    render(
      <I18nProvider locale="zh-CN">
        <GoalPanel goal={demoGoal()} partners={PARTNERS} demo={false} onSetTitle={(title) => void calls.push(title)} />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '把 Tellurion 做到够用 · 改目标' }));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.queryByRole('textbox', { name: '目标' })).toBeNull();
    expect(calls).toEqual([]);
  });

  // S241: live mode hands the two writes to the caller; a failed write keeps the text and adds nothing locally.
  it('live mode: add item goes through onAddItem, failure keeps the form, success closes it without a local row', async () => {
    const calls: string[] = [];
    let answer = false;
    render(
      <I18nProvider locale="zh-CN">
        <GoalPanel
          goal={demoGoal()}
          partners={PARTNERS}
          demo={false}
          onAddItem={async (title) => {
            calls.push(title);
            return answer;
          }}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '加项目' }));
    const input = screen.getByLabelText('要做的事') as HTMLInputElement;
    fireEvent.change(input, { target: { value: ' 写更新说明 ' } });
    fireEvent.click(screen.getByRole('button', { name: '加入' }));
    await waitFor(() => expect(calls).toEqual(['写更新说明']));
    // failed: the form stays open with the text, nothing is added locally
    await waitFor(() => expect((screen.getByRole('button', { name: '加入' }) as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByLabelText('要做的事') as HTMLInputElement).value).toBe(' 写更新说明 ');
    expect(screen.queryByText('写更新说明')).toBeNull();
    answer = true;
    fireEvent.click(screen.getByRole('button', { name: '加入' }));
    await waitFor(() => expect(calls).toEqual(['写更新说明', '写更新说明']));
    await waitFor(() => expect(screen.queryByLabelText('要做的事')).toBeNull());
    expect(screen.queryByText('写更新说明')).toBeNull();
  });

  it('live mode: steering goes through onSteer, success says who got it, failure keeps the box silent', async () => {
    const calls: string[] = [];
    let answer = false;
    render(
      <I18nProvider locale="zh-CN">
        <GoalPanel
          goal={demoGoal()}
          partners={PARTNERS}
          demo={false}
          onSteer={async (_item, text) => {
            calls.push(text);
            return answer;
          }}
        />
      </I18nProvider>,
    );
    const box = screen.getByLabelText('补一句给Codex…') as HTMLInputElement;
    const send = screen.getAllByRole('button', { name: '送出' })[0] as HTMLButtonElement;
    fireEvent.change(box, { target: { value: '超时那一项也测' } });
    fireEvent.click(send);
    await waitFor(() => expect(calls).toEqual(['超时那一项也测']));
    await waitFor(() => expect(send.disabled).toBe(false));
    expect(box.value).toBe('超时那一项也测');
    expect(screen.queryByRole('status')).toBeNull();
    answer = true;
    fireEvent.click(send);
    await waitFor(() => expect(calls).toEqual(['超时那一项也测', '超时那一项也测']));
    await waitFor(() => expect(box.value).toBe(''));
    expect(screen.getByRole('status').textContent).toBe('已送给Codex');
  });
});
