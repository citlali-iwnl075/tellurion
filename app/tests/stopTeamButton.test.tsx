// S119: 「全部停下」button + confirm dialog in the team screen toolbar (renderer only).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;
let offNav: () => void;

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
  offNav = onNavigateRequest(() => {});
});

afterEach(() => {
  cleanup();
  offNav();
  setServiceBridge(undefined);
});

const team = () =>
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
const toolbarBtn = () => document.querySelector('.team-top .stop-team-btn') as HTMLButtonElement;
const dialog = () => screen.queryByRole('dialog');

describe('S119 stop the whole team', () => {
  it('shows「全部停下」in the team toolbar, enabled while someone is replying or waiting', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    const btn = toolbarBtn();
    expect(btn).toBeTruthy();
    expect(btn.closest('.team-top')).toBeTruthy();
    expect(btn.textContent).toBe('全部停下');
    await waitFor(() => expect(btn.disabled).toBe(false));
  });

  it('reads channel activity and stops its owning team when their ids differ', async () => {
    svc.channelList = svc.channelList.map(c => c.teamId === 'tellurion' ? { ...c, teamId: 'home' } : c);
    team();
    await screen.findByText(/后端第一版已提交/);
    await waitFor(() => expect(toolbarBtn().disabled).toBe(false));
    fireEvent.click(toolbarBtn());
    fireEvent.click(within(dialog()!).getByRole('button', { name: '全部停下' }));
    await waitFor(() => expect(svc.stopTeamCalls).toEqual(['home']));
    await waitFor(() => expect(toolbarBtn().disabled).toBe(true));
  });

  it('opens the confirm dialog with the consequences; cancel, Esc and clicking outside all leave the team alone', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    await waitFor(() => expect(toolbarBtn().disabled).toBe(false));

    fireEvent.click(toolbarBtn());
    const dlg = dialog()!;
    expect(dlg).toBeTruthy();
    expect(within(dlg).getByText('让全队停下？')).toBeTruthy();
    expect(within(dlg).getByText(/正在回复的伙伴会中断，还没轮到的消息会取消、要重发才会再跑/)).toBeTruthy();
    fireEvent.click(within(dlg).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(svc.stopTeamCalls).toEqual([]);
    expect(document.activeElement).toBe(toolbarBtn());

    fireEvent.click(toolbarBtn());
    expect(dialog()).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(dialog()).toBeNull());
    expect(svc.stopTeamCalls).toEqual([]);

    fireEvent.click(toolbarBtn());
    fireEvent.mouseDown(document.querySelector('.modal-backdrop')!);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(svc.stopTeamCalls).toEqual([]);
  });

  it('stops on confirm: dialog closes, no toast, partner rows turn interrupted and the button disables', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    await waitFor(() => expect(toolbarBtn().disabled).toBe(false));

    fireEvent.click(toolbarBtn());
    fireEvent.click(within(dialog()!).getByRole('button', { name: '全部停下' }));
    await waitFor(() => expect(svc.stopTeamCalls).toEqual(['tellurion']));
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(toolbarBtn().disabled).toBe(true));
    // the live rows show the partners as interrupted by themselves — no toast, no alert
    expect(await screen.findAllByText('上一个任务被中断了')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('reports a failed stop in one line beside the button and leaves the team running; a retry clears it', async () => {
    svc.stopTeamFails = { ok: false, code: 'INTERNAL', status: 500 };
    team();
    await screen.findByText(/后端第一版已提交/);
    await waitFor(() => expect(toolbarBtn().disabled).toBe(false));

    fireEvent.click(toolbarBtn());
    fireEvent.click(within(dialog()!).getByRole('button', { name: '全部停下' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('没停下来'));
    expect(dialog()).toBeNull();
    expect(toolbarBtn().parentElement!.querySelector('.stop-team-err')).toBeTruthy();
    expect(toolbarBtn().disabled).toBe(false);
    expect(screen.queryAllByText('上一个任务被中断了')).toHaveLength(0);

    // retry: the old error goes away as soon as the button is pressed again
    svc.stopTeamFails = null;
    fireEvent.click(toolbarBtn());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dialog()).toBeTruthy();
    fireEvent.click(within(dialog()!).getByRole('button', { name: '全部停下' }));
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(toolbarBtn().disabled).toBe(true));
  });

  it('is disabled when nobody is running or waiting', async () => {
    await svc.stopTeam('tellurion');
    svc.stopTeamCalls.length = 0;
    team();
    expect(await screen.findAllByText('上一个任务被中断了')).toHaveLength(2);
    expect(toolbarBtn().disabled).toBe(true);
    fireEvent.click(toolbarBtn());
    expect(dialog()).toBeNull();
    expect(svc.stopTeamCalls).toEqual([]);
  });

  it('demo stopTeam mirrors the service: running interrupted, waiting voided, unknown team refused', async () => {
    const r = await svc.stopTeam('tellurion');
    expect(r).toEqual({ ok: true, data: { interrupted: 1, voided: 3 } });
    const acts = await svc.activities('tellurion');
    expect(acts.ok).toBe(true);
    if (acts.ok) {
      const interrupted = acts.data.filter((a) => a.phase === 'interrupted');
      expect(interrupted).toHaveLength(2);
      expect(interrupted.every((a) => a.queued === 0 && (a.queue?.length ?? 0) === 0)).toBe(true);
      expect(acts.data.filter((a) => a.phase === 'running' || a.phase === 'queued')).toHaveLength(0);
    }
    expect(await svc.stopTeam('tellurion')).toEqual({ ok: true, data: { interrupted: 0, voided: 0 } });
    const missing = await svc.stopTeam('nope');
    expect(missing.ok).toBe(false);
  });
});
