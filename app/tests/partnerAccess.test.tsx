import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { SetupGuide } from '@/components/SetupGuide';
import { HomeScreen } from '@/screens/HomeScreen';
import { resetCustomPartners, setPartnerAccess } from '@/lib/customPartners';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { createPartnerAccess, validAccessChange } from '../src/main/partnerAccess';
import type { LocalClient } from '../../protocol/local.mjs';

let svc: MemoryService;
const ui = (children: React.ReactNode) => render(<I18nProvider locale="zh-CN">{children}</I18nProvider>);
const setup = () => ui(<PartnerSettingsList />);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

describe('伙伴管理与零伙伴模式', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetCustomPartners();
    svc = createDemoService(Date.now());
    // The visual demo includes running conversations. Start with an idle roster.
    svc.directActivities.clear();
    svc.teamActivities.clear();
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('停用、重新启用、取消移除、确认移除和加回区分团队关系', async () => {
    const team = svc.channelList[0]!;
    team.memberIds = ['claude', 'codex'];
    const members = async () => {
      const res = await svc.channels();
      if (!res.ok) throw new Error(res.code);
      return res.data.items[0]!.memberIds;
    };
    setup();
    const group = await screen.findByRole('group', { name: '管理 Claude' });
    fireEvent.click(within(group).getByText('停用'));
    fireEvent.click(await screen.findByText(/已停用和已移除的伙伴/));
    expect(await members()).toEqual(['codex']);
    fireEvent.click(button('重新启用'));
    await waitFor(() => expect(screen.queryByText(/已停用和已移除的伙伴/)).toBeNull());
    expect(await members()).toEqual(['claude', 'codex']);
    const actions = within(screen.getByRole('group', { name: '管理 Claude' }));
    fireEvent.click(actions.getByText('移除'));
    expect(actions.getByRole('alertdialog').textContent).toContain('连接设置会保留');
    fireEvent.click(actions.getByText('取消'));
    expect(await members()).toEqual(['claude', 'codex']);
    fireEvent.click(actions.getByText('移除'));
    fireEvent.click(actions.getByText('确认移除'));
    fireEvent.click(await screen.findByText(/已停用和已移除的伙伴/));
    expect(await members()).toEqual(['codex']);
    fireEvent.click(button('加回伙伴'));
    await screen.findByRole('group', { name: '管理 Claude' });
    expect(await members()).toEqual(['codex']);
  });

  it('首次设置可以全不选，保留浏览、草稿和新增入口，不触发派工', async () => {
    const start = vi.spyOn(svc, 'createTeam');
    const guide = ui(<SetupGuide />);
    fireEvent.click(button('下一步'));
    const choices = within(await screen.findByRole('group', { name: '选择要使用的伙伴' }));
    const boxes = choices.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(4);
    for (const box of boxes) {
      fireEvent.click(box);
      await waitFor(() => expect(box.checked).toBe(false));
      await waitFor(() => expect(button('下一步')).toHaveProperty('disabled', false));
    }
    fireEvent.click(button('下一步'));
    expect(button('新增伙伴')).toBeTruthy();
    expect(screen.getByText(/已停用和已移除的伙伴/)).toBeTruthy();
    guide.unmount();
    ui(<HomeScreen />);
    expect(button('管理伙伴')).toBeTruthy();
    expect(screen.queryByRole('group', { name: '发给' })).toBeNull();
    const draft = screen.getByRole('textbox');
    fireEvent.change(draft, { target: { value: '保留这段草稿' } });
    fireEvent.keyDown(draft, { key: 'Enter', ctrlKey: true });
    expect(button(/开始协作/)).toHaveProperty('disabled', true);
    expect(start).not.toHaveBeenCalled();
    expect(draft).toHaveProperty('value', '保留这段草稿');
    await act(async () => { await setPartnerAccess('deepseek', 'active', svc.seq); });
    const row = within(await screen.findByRole('group', { name: '发给' }));
    expect(row.getByRole('button', { name: /DeepSeek/ })).toBeTruthy();
    expect(row.queryByRole('button', { name: /Claude/ })).toBeNull();
    expect(draft).toHaveProperty('value', '保留这段草稿');
  });

  it('已经点名的人停用后不默认发给全体，重新选择另一位后可以继续', async () => {
    ui(<HomeScreen />);
    const row = within(screen.getByRole('group', { name: '发给' }));
    fireEvent.click(row.getByRole('button', { name: /Codex/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '只发给选中的人' } });
    await act(async () => { await setPartnerAccess('codex', 'paused', svc.seq); });
    expect(await screen.findByText(/请重新选收件人/)).toBeTruthy();
    expect(button(/开始协作/)).toHaveProperty('disabled', true);
    fireEvent.click(row.getByRole('button', { name: /Gemini/ }));
    expect(button(/开始协作/)).toHaveProperty('disabled', false);
    expect(row.getByRole('button', { name: /Gemini/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('服务端拒绝时保留卡片，分别说明忙碌和设置已改变', async () => {
    vi.spyOn(svc, 'setPartnerAccess')
      .mockResolvedValueOnce({ ok: false, code: 'PARTNER_BUSY', status: 409 })
      .mockResolvedValueOnce({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
    setup();
    const row = within(await screen.findByRole('group', { name: '管理 DeepSeek' }));
    fireEvent.click(row.getByText('停用'));
    await row.findByText(/进行中或排队/);
    fireEvent.click(row.getByText('停用'));
    await row.findByText(/设置刚改过/);
    expect(row.getByText('停用')).toBeTruthy();
  });

  it('回执丢失后沿用同一个请求号，后端只应用一次', async () => {
    const original = svc.setPartnerAccess.bind(svc);
    const save = vi.spyOn(svc, 'setPartnerAccess').mockImplementationOnce(async cmd => {
      await original(cmd);
      return { ok: false, code: 'NETWORK' };
    });
    const before = svc.seq;
    expect((await setPartnerAccess('codex', 'removed', before)).ok).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
    expect(svc.seq).toBe(before + 1);
  });
});

describe('后台伙伴调用与主进程参数', () => {
  const change = { partnerId: 'codex', requestId: 'pause-1', state: 'paused', expectedSeq: 1 } as const;
  it('只收已登记种类、状态、请求号和版本，不接收凭据或强制绕过参数', () => {
    expect(validAccessChange(change)).toBe(true);
    for (const bad of [null, [], { ...change, force: true }, { ...change, state: 'deleted' },
      { ...change, partnerId: 'owner' }, { ...change, expectedSeq: -1 }, { ...change, expectedSeq: 0.5 },
      { ...change, partnerId: '../codex' }, { ...change, requestId: '' }]) {
      expect(validAccessChange(bad)).toBe(false);
    }
  });
  it('后台调用与停用互斥，包含读名单的等待时间，服务切换时不沿用旧授权', async () => {
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const request = vi.fn(async () => { await wait; return { items: [{ id: 'codex' }] }; });
    const client = { request } as unknown as LocalClient;
    let current: LocalClient | null = client;
    const access = createPartnerAccess(() => current);
    const invoke = vi.fn(async () => 'done');
    const running = access.run('codex', invoke);
    await expect(access.change(client, change)).rejects.toThrow('PARTNER_BUSY');
    current = null;
    finish();
    await expect(running).rejects.toThrow('NO_PROVIDER');
    expect(invoke).not.toHaveBeenCalled();
    current = client;
    const saving = access.change(client, change);
    await expect(access.run('codex', invoke)).rejects.toThrow('NO_PROVIDER');
    await saving;
    expect(await access.run('codex', invoke)).toBe('done');
    await expect(access.run('deepseek', invoke)).rejects.toThrow('NO_PROVIDER');
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
