import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HousematesImportCard } from '@/components/HousematesImport';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { setServiceBridge } from '@/lib/service';
import { getReportDetail } from '@/lib/reportProblem';
import { createDemoService, MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><HousematesImportCard /></I18nProvider>);
const slow = { timeout: 4000 };

describe('Housemates import card', () => {
  beforeEach(() => {
    svc = new MemoryService();
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('pick → dry run lists the teams → import → done, and the teams appear in the service', async () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    expect(await screen.findByText('housemates-backup.db 里有 2 个团队，2 个有新内容。其中新消息 4 条。', undefined, slow)).toBeTruthy();
    expect(screen.getByText('新团队、3 条新消息').title).toBe('原库累计 1 条手机发送的消息');
    const before = await svc.channels();
    expect(before.ok && before.data.items).toHaveLength(0); // dry run wrote nothing
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    expect(await screen.findByText('已导入 2 个团队的新内容。新增 4 条消息。', undefined, slow)).toBeTruthy();
    const list = await svc.channels();
    expect(list.ok && list.data.items.map((c) => c.name)).toEqual(['产品官网改版', '读书笔记']);
    expect(list.ok && list.data.items.map(c => c.memberIds)).toEqual([[], []]);
    const msgs = await svc.messages('hm-0', null, 10);
    expect(msgs.data.items.map((m) => m.deviceId)).toEqual(['phone', 'desktop', 'desktop']);
    localStorage.setItem(CURRENT_TEAM_KEY, 'general');
    fireEvent.click(screen.getByRole('button', { name: '去看团队' }));
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe('hm-0');
    localStorage.removeItem(CURRENT_TEAM_KEY);
  });

  it('importing the same file again adds nothing', async () => {
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始导入' }, slow));
    await screen.findByText(/已导入 2 个团队/, undefined, slow);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    expect(await screen.findAllByText('没有新内容', undefined, slow)).toHaveLength(2);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('没有要导入的新内容。')).toBeTruthy();
    expect((screen.getByRole('button', { name: '开始导入' }) as HTMLButtonElement).disabled).toBe(true);
  });


  it('can bring over a new empty team, then blocks a fully duplicate import', async () => {
    svc.importSourceTeams = [{ name: '刚建立的团队', messages: [], phone: 0 }];
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const start = await screen.findByRole('button', { name: '开始导入' }, slow) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    expect(screen.getByText('新团队')).toBeTruthy();
    const before = await svc.channels();
    expect(before.ok && before.data.items).toHaveLength(0);
    fireEvent.click(start);
    await screen.findByText('已导入 1 个团队的新内容。', undefined, slow);
    const after = await svc.channels();
    expect(after.ok && after.data.items.map(x => x.name)).toEqual(['刚建立的团队']);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    expect(await screen.findByText('没有新内容', undefined, slow)).toBeTruthy();
    expect((screen.getByRole('button', { name: '开始导入' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('reports only teams with updates when all messages already existed', async () => {
    svc.importStart = async (_token, requestId, preview) => ({
      ok: true, data: { requestId, preview, state: 'done', totalTeams: 2, error: null,
        teams: [true, false].map((hasChanges, i) => ({
          teamId: 't' + i, channelId: 'c' + i, name: '同名',
          delta: { changed: hasChanges, newTeam: false, tasks: +hasChanges, cards: +hasChanges, mailbox: 0 },
          added: 0, messages: 12, roomSends: 0, phoneSends: 0, tasks: 1, cards: 1, mailbox: 0,
        })),
      },
    });
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const start = await screen.findByRole('button', { name: '开始导入' }, slow) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    expect(screen.getByText('1 个任务、1 张卡片')).toBeTruthy();
    expect(screen.queryByText(/0 条/)).toBeNull();
    expect(screen.getByText('没有新内容')).toBeTruthy();
    expect(screen.getByText(/2 个团队，1 个有新内容/)).toBeTruthy();
    fireEvent.click(start);
    expect(await screen.findByText('已导入 1 个团队的新内容。', undefined, slow)).toBeTruthy();
  });


  it('shows only this import’s increments, with the cumulative phone count in the title', async () => {
    svc.importStart = async (_token, requestId, preview) => ({
      ok: true, data: { requestId, preview, state: 'done', totalTeams: 1, error: null, teams: [{
        teamId: 't', channelId: 'c', name: '项目', added: 3, messages: 200, roomSends: 42, phoneSends: 35,
        tasks: 90, cards: 20, mailbox: 120, delta: { changed: true, newTeam: false, tasks: 2, cards: 0, mailbox: 1 },
      }] },
    });
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const row = await screen.findByText('3 条新消息、2 个任务、1 条伙伴传讯', undefined, slow);
    expect(row.title).toBe('原库累计 35 条手机发送的消息');
    expect(screen.queryByText(/35 条|20 张卡片|0 张卡片|90 个任务/)).toBeNull();
  });

  it('can still read receipts that predate the per-team change summary', async () => {
    svc.importStart = async (_token, requestId, preview) => ({
      ok: true, data: { requestId, preview, state: 'done', totalTeams: 2, error: null, teams: [0, 2].map(added => ({
        teamId: 't' + added, channelId: 'c' + added, name: '旧档', added, messages: 8, roomSends: 3,
        phoneSends: 0, tasks: 9, cards: 2, mailbox: 0,
      })) },
    });
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    expect(await screen.findByText('2 条新消息', undefined, slow)).toBeTruthy();
    expect(screen.getByText('没有新内容')).toBeTruthy();
    expect((screen.getByRole('button', { name: '开始导入' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('closing the file picker leaves everything as it was', async () => {
    svc.importPickResult = { ok: false, code: 'CANCELLED' };
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByRole('button', { name: '选择资料库' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed import says so and offers to retry', async () => {
    svc.importFailOn = 'import';
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始导入' }, slow));
    expect((await screen.findByRole('alert', undefined, slow)).textContent).toBe('没导入成功，请再试一次。');
    expect(screen.queryByText(/SOURCE_LOCKED/)).toBeNull();
    expect(getReportDetail()).toBe('Import failed: SOURCE_LOCKED');
    expect(screen.getByRole('button', { name: '重新预览' })).toBeTruthy();
  });

  it('selects by ID, blocks an empty choice, and offers only the omitted team next time', async () => {
    svc.importSourceTeams = [{ name: '同名', messages: ['第一队'], phone: 0 }, { name: '同名', messages: [], phone: 0 }];
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const start = await screen.findByRole('button', { name: '开始导入' }, slow) as HTMLButtonElement;
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes.map(x => x.checked)).toEqual([true, true]);
    expect(screen.getByRole('checkbox', { name: /同名.*hm-1/ })).toBe(boxes[1]);
    fireEvent.click(screen.getByRole('button', { name: '取消全选' }));
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(start.disabled).toBe(false);
    fireEvent.click(boxes[0]!);
    expect(screen.getByText('已选 1 / 2 个有新内容的团队')).toBeTruthy();
    fireEvent.click(start);
    await screen.findByText('已导入 1 个团队的新内容。', undefined, slow);
    const list = await svc.channels();
    expect(list.ok && list.data.items.map(c => c.id)).toEqual(['hm-1']);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const next = await screen.findAllByRole('checkbox', undefined, slow) as HTMLInputElement[];
    expect(next.map(x => [x.checked, x.disabled])).toEqual([[true, false], [false, true]]);
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await screen.findByText('已导入 1 个团队的新内容。新增 1 条消息。', undefined, slow);
    const remaining = await svc.channels();
    expect(remaining.ok && remaining.data.items.map(c => c.id)).toEqual(['hm-1', 'hm-0']);
  }, 10000);

  it('re-previews instead of committing after a conflict and never expands the old selection', async () => {
    const calls: unknown[] = [];
    const original = svc.importStart.bind(svc);
    svc.importStart = async (token, requestId, preview, selection) => {
      calls.push(selection);
      if (preview) return original(token, requestId, preview, selection);
      return { ok: true, data: { requestId, preview, state:'failed', teams:[], totalTeams:0, error:'PREVIEW_CHANGED' } };
    };
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const boxes = await screen.findAllByRole('checkbox', undefined, slow);
    fireEvent.click(boxes[1]!);
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    expect((await screen.findByRole('alert', undefined, slow)).textContent).toContain('预览已经失效');
    expect(calls[1]).toEqual({ previewId: expect.any(String), teamIds:['hm-0'], memberPolicy: 'manual' });
    svc.importSourceTeams.push({name:'后来加入',messages:['不应导入'],phone:0});
    fireEvent.click(screen.getByRole('button', { name: '重新预览' }));
    const next = await screen.findAllByRole('checkbox', undefined, slow) as HTMLInputElement[];
    expect(next.map(x => x.checked)).toEqual([true, false, false]);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toBeUndefined();
    const channels = await svc.channels();
    expect(channels.ok && channels.data.items).toHaveLength(0);
  });

  it('matches enabled members only on explicit opt-in and resets the option after changing scope', async () => {
    const partner = createDemoService().partnerList[0]!;
    svc.partnerList = [partner];
    svc.importSourceTeams[0]!.memberIds = [partner.id, 'not-available'];
    ui();
    fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
    const boxes = await screen.findAllByRole('checkbox', undefined, slow);
    const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement;
    expect(radio('稍后自己选').checked).toBe(true);
    fireEvent.click(radio('按旧名单匹配'));
    expect(radio('按旧名单匹配').checked).toBe(true);
    fireEvent.click(boxes[1]!);
    expect(radio('稍后自己选').checked).toBe(true);
    fireEvent.click(boxes[0]!);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(boxes[0]!);
    fireEvent.click(radio('按旧名单匹配'));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await screen.findByText(/已导入 1 个团队/, undefined, slow);
    const list = await svc.channels();
    expect(list.ok && list.data.items.find(c => c.kind === 'team')?.memberIds).toEqual([partner.id]);
  });

  it('without the desktop app there is no import button', () => {
    const bare = new MemoryService();
    Object.defineProperty(bare, 'importPick', { value: undefined });
    setServiceBridge(bare);
    ui();
    expect(screen.getByText('桌面版才能导入。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '选择资料库' })).toBeNull();
  });
});
