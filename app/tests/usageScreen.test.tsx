import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { UsageScreen } from '@/screens/UsageScreen';
import { dayKey } from '@/lib/usage';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><UsageScreen /></I18nProvider>);
const today = dayKey(new Date());
const cardOf = async (nick: string) =>
  (await screen.findAllByText(nick)).map((n) => n.closest('.v-card')).find(Boolean) as HTMLElement;
const row = (partnerId: string, model: string | null, input: number, cacheRead: number, output: number) => ({
  partnerId,
  teamId: null as string | null,
  channelId: '',
  channelKind: 'team' as const,
  day: today,
  model,
  billing: 'subscription',
  input,
  output,
  cacheRead,
  runs: 1,
});

describe('Token page on the service’s usage', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('shows recorded tokens instead of the sample, and says what it could not price', async () => {
    svc.usageRows = [
      // input includes the 1M cache read: 1M fresh + 1M cache + 1M output = 3.0M tokens.
      row('claude', 'claude-opus-5-5', 2_000_000, 1_000_000, 1_000_000),
      row('codex', 'no-such-model', 500, 0, 500),
    ];
    ui();
    expect(await screen.findByText('有 1 笔用量查不到模型价格，没算进价值')).toBeTruthy();
    expect(screen.getByText(/^3\.0M Token/)).toBeTruthy();
    // The sample's video-generation extras belong to the preview only.
    expect(screen.queryByText(/Seedance/)).toBeNull();
  });

  it('the price notes count only the month and partner on screen', async () => {
    const lastMonth = new Date();
    lastMonth.setDate(1);
    lastMonth.setMonth(lastMonth.getMonth() - 1);
    svc.usageRows = [
      row('codex', 'no-such-model', 500, 0, 500),
      { ...row('codex', 'no-such-model', 500, 0, 500), day: dayKey(lastMonth) },
      { ...row('deepseek', 'deepseek-flash', 1000, 0, 1000), window: null },
      { ...row('deepseek', 'deepseek-flash', 1000, 0, 1000), window: 'peak' as const },
    ];
    ui();
    expect(await screen.findByText('有 1 笔用量查不到模型价格，没算进价值')).toBeTruthy();
    expect(screen.getByText('有 1 笔 DeepSeek 用量没记到高峰还是低谷，先按低谷价算')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Claude/ }));
    expect(screen.queryByText(/查不到模型价格/)).toBeNull();
    expect(screen.queryByText(/先按低谷价算/)).toBeNull();
  });

  it('names usage groups after their team', async () => {
    svc.usageRows = [{ ...row('claude', 'claude-opus-5-5', 1_000_000, 0, 0), teamId: 'physics' }];
    ui();
    fireEvent.click(await screen.findByRole('tab', { name: /项目/ }));
    expect(await screen.findByText('旅行计划')).toBeTruthy();
  });

  it('without a working folder: a team is named after its team, a direct chat goes to 未分项目', async () => {
    svc.usageRows = [
      { ...row('claude', 'claude-opus-5-5', 1_000_000, 0, 0), teamId: 'tellurion', channelId: 'tellurion', channelKind: 'team' },
      { ...row('codex', 'claude-opus-5-5', 500_000, 0, 0), teamId: 'tellurion', channelId: 'd-tellurion-codex', channelKind: 'direct' },
    ];
    ui();
    // Overview's top projects keeps the team; an unassigned chat is not a top project.
    expect(await screen.findByText(/^1\. 官网改版$/)).toBeTruthy();
    expect(screen.queryByText(/· Codex/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /项目/ }));
    expect(await screen.findByText('官网改版')).toBeTruthy();
    expect(await screen.findByText('未分项目')).toBeTruthy();
  });

  it('merges a team and its direct chats into one project when they share a working folder', async () => {
    // Same folder on the team channel: the direct chats inherit it through their teamId.
    svc.channelList.find((c) => c.id === 'tellurion')!.workspaceDir = 'D:\\work\\Site';
    svc.usageRows = [
      { ...row('claude', 'claude-opus-5-5', 1_000_000, 0, 0), teamId: 'tellurion', channelId: 'tellurion', channelKind: 'team' },
      { ...row('codex', 'claude-opus-5-5', 500_000, 0, 0), teamId: 'tellurion', channelId: 'd-tellurion-codex', channelKind: 'direct' },
      { ...row('claude', 'claude-opus-5-5', 400_000, 0, 0), teamId: 'physics', channelId: 'physics', channelKind: 'team' },
      { ...row('codex', 'claude-opus-5-5', 100_000, 0, 0), teamId: 'budget', channelId: 'd-budget-codex', channelKind: 'direct' },
    ];
    ui();
    // Overview top projects: folder name first (1.0M + 500k merged), then the folderless team.
    expect(await screen.findByText(/^1\. Site$/)).toBeTruthy();
    expect(await screen.findByText(/^2\. 旅行计划$/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: /项目/ }));
    const site = await screen.findByText('Site');
    expect(site.closest('td')?.getAttribute('title')).toBe('D:\\work\\Site');
    // The team and its direct chat collapsed into one row; the folderless team keeps its name.
    expect(screen.queryByText('官网改版')).toBeNull();
    expect(await screen.findByText('旅行计划')).toBeTruthy();
    expect(await screen.findByText('未分项目')).toBeTruthy();
  });

  it('treats the same folder on two teams (different case or slashes) as one project', async () => {
    svc.channelList.find((c) => c.id === 'tellurion')!.workspaceDir = 'D:/work/Site/';
    svc.channelList.find((c) => c.id === 'physics')!.workspaceDir = 'd:\\WORK\\SITE';
    svc.usageRows = [
      { ...row('claude', 'claude-opus-5-5', 300_000, 0, 0), teamId: 'tellurion', channelId: 'tellurion', channelKind: 'team' },
      { ...row('claude', 'claude-opus-5-5', 200_000, 0, 0), teamId: 'physics', channelId: 'physics', channelKind: 'team' },
    ];
    ui();
    fireEvent.click(await screen.findByRole('tab', { name: /项目/ }));
    // One row named after the folder basename, carrying both teams' tokens (500k).
    const site = await screen.findByText('Site');
    const rowText = site.closest('tr')?.textContent ?? '';
    expect(rowText).toContain('500K');
    expect(screen.queryByText('官网改版')).toBeNull();
    expect(screen.queryByText('旅行计划')).toBeNull();
  });

  it('a channel id that is not in the team list still falls back to 其他团队', async () => {
    svc.usageRows = [
      { ...row('claude', 'claude-opus-5-5', 1_000_000, 0, 0), teamId: 'gone', channelId: 'd-gone-claude', channelKind: 'team' },
    ];
    ui();
    fireEvent.click(await screen.findByRole('tab', { name: /项目/ }));
    expect(await screen.findByText('其他团队')).toBeTruthy();
  });

  it('reads again after a reply completes', async () => {
    svc.usageRows = [row('claude', 'claude-opus-5-5', 1_000_000, 0, 0)];
    ui();
    await screen.findByText(/^1\.0M Token/);
    svc.usageRows = [...svc.usageRows, row('claude', 'claude-opus-5-5', 1_000_000, 0, 1_000_000)];
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'completed', runId: 'run-x' });
    });
    await waitFor(() => expect(screen.getByText(/^3\.0M Token/)).toBeTruthy(), { timeout: 2000 });
  });

  it('starts empty on a fresh install rather than showing sample numbers', async () => {
    ui();
    await waitFor(() => expect(screen.getAllByText(/^0 Token/).length).toBeGreaterThan(0));
    expect(screen.queryByText(/查不到模型价格/)).toBeNull();
  });

  it('the real app starts with no plan; picking one fills in its price and the card counts it', async () => {
    svc.usageRows = [row('claude', 'claude-opus-5-5', 1_000_000, 0, 1_000_000)]; // $24 of value
    ui();
    const card = await cardOf('Claude');
    expect(within(card).getByText('未选方案')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: '选方案' }));
    const plan = within(card).getByRole('combobox', { name: '方案' }) as HTMLSelectElement;
    expect(plan.value).toBe('Claude Pro');
    fireEvent.change(within(card).getByRole('combobox', { name: '币种' }), { target: { value: 'USD' } });
    expect((within(card).getByRole('textbox', { name: '每月实付' }) as HTMLInputElement).value).toBe('20');
    fireEvent.change(plan, { target: { value: 'Claude Max' } });
    expect((within(card).getByRole('textbox', { name: '每月实付' }) as HTMLInputElement).value).toBe('100');
    fireEvent.click(within(card).getByRole('button', { name: '保存' }));
    // $24 of value on a $100 plan.
    await within(card).findByText('未回本');
    expect(within(card).getByText(/Claude Max/)).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('tellurion.subscriptionPaid')!)).toEqual({
      claude: { plan: 'Claude Max', paid: { amount: 100, currency: 'USD' } },
    });
    // "不设方案" goes back to no plan.
    fireEvent.click(within(card).getByRole('button', { name: '修改方案' }));
    fireEvent.click(within(card).getByRole('button', { name: '不设方案' }));
    await within(card).findByText('未选方案');
  });

  it('S460 the subscription day is saved, shown as a paid month, and can be cleared', async () => {
    ui();
    const card = await cardOf('Claude');
    fireEvent.click(within(card).getByRole('button', { name: '选方案' }));
    const now = new Date();
    const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
    const since = within(card).getByLabelText('订阅日') as HTMLInputElement;
    fireEvent.change(since, { target: { value: '2999-01-01' } });
    expect((within(card).getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(since, { target: { value: today } });
    fireEvent.click(within(card).getByRole('button', { name: '保存' }));
    await within(card).findByText(/天后重置/);
    expect(JSON.parse(localStorage.getItem('tellurion.subscriptionPaid')!).claude.since).toBe(today);
    fireEvent.click(within(card).getByRole('button', { name: '修改方案' }));
    fireEvent.change(within(card).getByLabelText('订阅日'), { target: { value: '' } });
    fireEvent.click(within(card).getByRole('button', { name: '保存' }));
    expect(within(card).queryByText(/天后重置/)).toBeNull();
    expect(JSON.parse(localStorage.getItem('tellurion.subscriptionPaid')!).claude).not.toHaveProperty('since');
  });

  it('reads fees saved by the older version (amount only)', async () => {
    localStorage.setItem('tellurion.subscriptionPaid', JSON.stringify({ codex: { amount: 0, currency: 'TWD' } }));
    ui();
    const card = await cardOf('Codex');
    expect(within(card).getByText('不用付费')).toBeTruthy();
  });

  it('an older read that arrives late does not roll the numbers back', async () => {
    svc.usageRows = [row('claude', 'claude-opus-5-5', 1_000_000, 0, 0)];
    const real = svc.usage.bind(svc);
    let releaseFirst: () => void = () => {};
    let calls = 0;
    svc.usage = async () => {
      const snapshot = await real();
      if (++calls === 1) await new Promise<void>((res) => (releaseFirst = res));
      return snapshot;
    };
    ui();
    await waitFor(() => expect(calls).toBe(1));
    // Let the event stream start before the run finishes.
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    svc.usageRows = [...svc.usageRows, row('claude', 'claude-opus-5-5', 1_000_000, 0, 1_000_000)];
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'completed', runId: 'run-y' });
    });
    await waitFor(() => expect(screen.getByText(/^3\.0M Token/)).toBeTruthy(), { timeout: 2000 });
    await act(async () => releaseFirst());
    expect(screen.getByText(/^3\.0M Token/)).toBeTruthy();
  });

  it('a failed read says so instead of showing zeros as if nothing was used', async () => {
    svc.usage = async () => ({ ok: false, code: 'ERROR' });
    ui();
    expect((await screen.findByRole('alert')).textContent).toBe('用量没读到，显示的可能不是最新的');
  });
});
