/**
 * S237 (G3a): 团队目标面板接真资料。
 * 验证 TeamScreen + useChannelGoal + GoalPanel 的整条线：
 * 进频道读一次 GET /v1/channels/{c}/goal、有真资料用真资料、失败不显示、
 * 事件驱动重抓（不轮询）、暂停／继续走 patchChannelGoal、?goalDemo=1 仍用 demoGoal()。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { TeamScreen } from '@/screens/TeamScreen';
import { GOAL_PANEL_KEY } from '@/screens/team/GoalPanel';
import type { GoalView, TeamTaskRow } from '../../../protocol/index';

const NOW = 1_700_000_000_000;

function row(over: Partial<TeamTaskRow> & { id: string; title: string }): TeamTaskRow {
  return {
    status: 'pending',
    owner: null,
    blockedBy: [],
    parentId: null,
    position: 0,
    checklist: [],
    updatedAt: NOW - 5 * 60_000,
    reviewState: 'none',
    ...over,
  } as TeamTaskRow;
}

function liveView(goalTitle: string, autopilot = true): GoalView {
  return {
    goalTitle,
    autopilot,
    tasks: [
      row({ id: 't-1', title: '切版首页', status: 'in_progress', owner: 'codex', reviewState: 'none' }),
      row({ id: 't-2', title: '补测试', status: 'pending', owner: null }),
      row({ id: 't-3', title: '等审查', status: 'in_progress', owner: 'codex', reviewState: 'waiting', reviewer: 'claude' }),
    ],
  };
}

let svc: MemoryService;
let cleanup: (() => void) | null = null;

function ui() {
  setServiceBridge(svc);
  resetDrafts();
  resetPartnerSettings();
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
  cleanup = render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  ).unmount;
}

/**
 * S269: `getByRole('button', { name })` 对整页 TeamScreen（约 170 个按钮）会逐个计算无障碍名称与 computed style，
 * jsdom 里一次约 0.5 秒；全套并行负载下多查几次就会撞上 5 秒逾时。
 * 目标面板只有少数几个按钮，把同样的 role/name/可见性查询限定在 `.goal` 里约 2 毫秒。
 */
function goalButton(name: string): HTMLButtonElement {
  const panel = document.querySelector<HTMLElement>('.goal');
  if (!panel) throw new Error('goal panel is not rendered');
  return within(panel).getByRole('button', { name }) as HTMLButtonElement;
}

async function flush(ms = 0) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

beforeEach(() => {
  // S370: the goal card starts closed; these cases drive the open card.
  localStorage.setItem(GOAL_PANEL_KEY, 'open');
  svc = createDemoService(NOW);
  cleanup = null;
});

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.resetModules();
});

describe('S237 团队目标面板真资料', () => {
  it('进频道读一次，用真资料渲染（无演示标记）', async () => {
    svc.goalViews.set('tellurion', liveView('把首页做出来'));
    ui();
    await waitFor(() => expect(screen.getByText('把首页做出来')).toBeTruthy());
    expect(svc.channelGoalCalls).toEqual(['tellurion']);
    expect(document.querySelectorAll('.goal')).toHaveLength(1);
    expect(document.querySelector('.goal-demo')).toBeNull();
    expect(screen.queryByText('演示')).toBeNull();
    // S358: the「进行中」panel repeats some task names, so check inside the goal panel only.
    const goal = within(document.querySelector('.goal') as HTMLElement);
    expect(goal.getByText('切版首页')).toBeTruthy();
    expect(goal.getByText('补测试')).toBeTruthy();
    expect(goal.getByText('没人认领')).toBeTruthy();
    expect(goal.getByText('等审查')).toBeTruthy();
    expect(screen.getByLabelText('暂停自动分配')).toBeTruthy();
  });

  it('路由失败：整个面板不显示、不报错', async () => {
    svc.channelGoalFails = { ok: false, code: 'NOT_FOUND', status: 404 };
    ui();
    await waitFor(() => expect(svc.channelGoalCalls.length).toBe(1));
    await flush(30);
    expect(document.querySelector('.goal')).toBeNull();
    expect(document.querySelector('.goal-demo')).toBeNull();
    expect(screen.queryByText('演示')).toBeNull();
    expect(screen.queryByText('把首页做出来')).toBeNull();
  });

  it('不轮询，只在 messageCreated／activityChanged／collaborationChanged 时重抓', async () => {
    svc.goalViews.set('tellurion', liveView('第一版'));
    ui();
    await waitFor(() => expect(screen.getByText('第一版')).toBeTruthy());
    expect(svc.channelGoalCalls.length).toBe(1);
    await flush(80);
    expect(svc.channelGoalCalls.length).toBe(1);

    svc.goalViews.set('tellurion', liveView('第二版'));
    act(() => {
      svc.writeMessage('tellurion', 'c-1', 'ping', 'desktop', { id: 'claude', name: 'claude' });
    });
    await waitFor(() => expect(screen.getByText('第二版')).toBeTruthy());
    expect(svc.channelGoalCalls.length).toBe(2);

    svc.goalViews.set('tellurion', liveView('第三版'));
    act(() => {
      svc.setTeamActivity('tellurion', 'claude', { thinkingSeconds: 3 });
    });
    await waitFor(() => expect(screen.getByText('第三版')).toBeTruthy());
    expect(svc.channelGoalCalls.length).toBe(3);

    svc.goalViews.set('tellurion', liveView('第四版'));
    act(() => {
      svc.ask('tellurion', {});
    });
    await waitFor(() => expect(screen.getByText('第四版')).toBeTruthy());
    expect(svc.channelGoalCalls.length).toBe(4);
  });

  it('暂停／继续：点按钮调 patchChannelGoal，并采用回传的 view', async () => {
    svc.goalViews.set('tellurion', liveView('把首页做出来', true));
    ui();
    await waitFor(() => expect(screen.getByLabelText('暂停自动分配')).toBeTruthy());

    act(() => {
      screen.getByLabelText('暂停自动分配').click();
    });
    await waitFor(() => expect(screen.getByLabelText('继续')).toBeTruthy());
    expect(svc.patchChannelGoalCalls).toEqual([{ channelId: 'tellurion', patch: { autopilot: false } }]);
    expect(svc.goalViews.get('tellurion')?.autopilot).toBe(false);

    act(() => {
      screen.getByLabelText('继续').click();
    });
    await waitFor(() => expect(screen.getByLabelText('暂停自动分配')).toBeTruthy());
    expect(svc.patchChannelGoalCalls).toEqual([
      { channelId: 'tellurion', patch: { autopilot: false } },
      { channelId: 'tellurion', patch: { autopilot: true } },
    ]);
    expect(svc.goalViews.get('tellurion')?.autopilot).toBe(true);
    // 暂停／继续本身不发消息，也不该触发重抓。
    expect(svc.channelGoalCalls.length).toBe(1);
  });

  it('暂停失败：按钮回滚回原状', async () => {
    svc.goalViews.set('tellurion', liveView('把首页做出来', true));
    svc.patchChannelGoalFails = { ok: false, code: 'STORAGE', status: 500 };
    ui();
    await waitFor(() => expect(screen.getByLabelText('暂停自动分配')).toBeTruthy());

    act(() => {
      screen.getByLabelText('暂停自动分配').click();
    });
    await waitFor(() => expect(svc.patchChannelGoalCalls.length).toBe(1));
    await waitFor(() => expect(screen.getByLabelText('暂停自动分配')).toBeTruthy());
    expect(svc.goalViews.get('tellurion')?.autopilot).toBe(true);
  });

  it('?goalDemo=1 仍然用 demoGoal()，不读目标路由', async () => {
    const prev = window.location.href;
    window.history.replaceState({}, '', '/?goalDemo=1');
    try {
      vi.resetModules();
      const freshService = await import('@/lib/service');
      const freshI18n = await import('@/i18n');
      const freshMock = await import('@/mock/memoryService');
      const freshDrafts = await import('@/lib/drafts');
      const freshPartners = await import('@/lib/partnerSettings');
      const freshScreen = await import('@/screens/TeamScreen');
      const freshTeams = await import('@/lib/teams');
      const local = freshMock.createDemoService(NOW);
      local.goalViews.set('tellurion', liveView('真资料标题'));
      freshService.setServiceBridge(local);
      freshDrafts.resetDrafts();
      freshPartners.resetPartnerSettings();
      localStorage.setItem(freshTeams.CURRENT_TEAM_KEY, 'tellurion');
      const out = render(
        <freshI18n.I18nProvider locale="zh-CN">
          <freshScreen.TeamScreen />
        </freshI18n.I18nProvider>,
      );
      await waitFor(() => expect(document.querySelector('.goal-demo')).not.toBeNull());
      expect(document.querySelector('.goal-demo')!.textContent).toBe('演示');
      expect(screen.getByText('把 Tellurion 做到够用')).toBeTruthy();
      expect(screen.queryByText('真资料标题')).toBeNull();
      expect(local.channelGoalCalls).toEqual([]);
      out.unmount();
    } finally {
      window.history.replaceState({}, '', prev);
    }
  });

  // S241: 加项目 / 补一句 in live mode write through the existing IPCs and re-read the goal.
  it('S241 加项目：走 createTask 建任务，成功后重读 goal 显示新项目', async () => {
    svc.goalViews.set('tellurion', liveView('把首页做出来'));
    const orig = svc.createTask.bind(svc);
    const calls: unknown[][] = [];
    svc.createTask = async (...args) => {
      calls.push(args);
      const r = await orig(...args);
      if (r.ok) {
        const v = svc.goalViews.get('tellurion')!;
        svc.goalViews.set('tellurion', {
          ...v,
          tasks: [...v.tasks, row({ id: 't-4', title: args[2], status: 'pending', owner: null })],
        });
      }
      return r;
    };
    ui();
    await waitFor(() => expect(screen.getByText('把首页做出来')).toBeTruthy());
    const reads = svc.channelGoalCalls.length;

    fireEvent.click(goalButton('加项目'));
    fireEvent.change(screen.getByLabelText('要做的事'), { target: { value: '写更新说明' } });
    await act(async () => {
      fireEvent.click(goalButton('加入'));
    });

    await waitFor(() => expect(screen.getByText('写更新说明')).toBeTruthy());
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('tellurion');
    expect(typeof calls[0][1]).toBe('string');
    expect(calls[0].slice(2)).toEqual(['写更新说明', null, null, null]);
    expect(svc.channelGoalCalls.length).toBeGreaterThan(reads);
    expect(screen.queryByLabelText('要做的事')).toBeNull();
  });

  it('S241 加项目失败：保留表单与文字，不加项目也不重读', async () => {
    svc.goalViews.set('tellurion', liveView('把首页做出来'));
    svc.createTask = async () => ({ ok: false as const, code: 'STORAGE', status: 500 });
    ui();
    await waitFor(() => expect(screen.getByText('把首页做出来')).toBeTruthy());
    const reads = svc.channelGoalCalls.length;

    fireEvent.click(goalButton('加项目'));
    fireEvent.change(screen.getByLabelText('要做的事'), { target: { value: '写更新说明' } });
    await act(async () => {
      fireEvent.click(goalButton('加入'));
    });

    await waitFor(() => expect(goalButton('加入').disabled).toBe(false));
    expect((screen.getByLabelText('要做的事') as HTMLInputElement).value).toBe('写更新说明');
    expect(screen.queryByText('写更新说明')).toBeNull();
    expect(svc.channelGoalCalls.length).toBe(reads);
  });

  it('S241 补一句：往频道送一条给负责人的消息，成功后清空并重读 goal', async () => {
    svc.goalViews.set('tellurion', liveView('把首页做出来'));
    ui();
    await waitFor(() => expect(screen.getByText('切版首页')).toBeTruthy());

    // 切版首页 is the first working item, so its row starts expanded and shows the steer box.
    const box = (await screen.findByLabelText('补一句给Codex…')) as HTMLInputElement;
    const reads = svc.channelGoalCalls.length;
    fireEvent.change(box, { target: { value: '先补测试再改样式' } });
    await act(async () => {
      fireEvent.submit(box.closest('form')!);
    });

    await waitFor(() => expect(svc.sentRecipients.size).toBe(1));
    expect([...svc.sentRecipients.values()]).toEqual([['codex']]);
    const last = svc.store.get('tellurion')!.at(-1)!;
    expect(last.text).toBe('@Codex 先补测试再改样式');
    await waitFor(() => expect(box.value).toBe(''));
    expect(screen.getByText('已送给Codex')).toBeTruthy();
    expect(svc.channelGoalCalls.length).toBeGreaterThan(reads);
  });
});
