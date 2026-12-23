import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;
let navigations: string[];
let offNav: () => void;
const home = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
const team = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const composer = () => screen.getByRole('textbox', { name: /发消息/ }) as HTMLTextAreaElement;
const destination = () => screen.getByRole('combobox', { name: '发到' }) as HTMLSelectElement;
const chip = (name: string) => within(screen.getByRole('group', { name: '发给' })).getByRole('button', { name: new RegExp(name) });
const teamNames = () => svc.channelList.filter((c) => c.kind === 'team').map((c) => c.name);

describe('New team and the Home composer', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
    navigations = [];
    offNav = onNavigateRequest((s) => navigations.push(s));
  });
  afterEach(() => {
    cleanup();
    offNav();
    setServiceBridge(undefined);
  });

  it('by default starts a new team with the selected partners and opens it', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    expect(destination().value).toBe('');
    fireEvent.click(chip('Claude'));
    fireEvent.click(chip('Gemini'));
    fireEvent.change(composer(), { target: { value: '帮我整理一下本周的会议记录\n第二行' } });
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await waitFor(() => expect(navigations).toEqual(['team']));
    expect(svc.createTeamRequests).toHaveLength(1);
    const req = svc.createTeamRequests[0]!;
    expect(req.name).toBeNull();
    expect(req.memberIds).toEqual(['claude', 'gemini']);
    expect(req.firstMessage?.text).toBe('帮我整理一下本周的会议记录\n第二行');
    const created = svc.channelList.find((c) => c.kind === 'team' && c.name === '帮我整理一下本周的会议记录')!;
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(created.id);
    expect(composer().value).toBe('');
  });

  it('with nobody selected the new team gets everyone', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.change(composer(), { target: { value: '大家好' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
    expect(svc.createTeamRequests[0]!.memberIds).toEqual(['claude', 'codex', 'gemini', 'deepseek']);
  });

  it('sends into a team the user picked, offering only its members', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.change(destination(), { target: { value: 'physics' } });
    const names = within(screen.getByRole('group', { name: '发给' }))
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(names).toEqual(['全体', 'Claude', 'Gemini']);
    fireEvent.click(chip('Gemini'));
    fireEvent.change(composer(), { target: { value: '这题再讲一次' } });
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await waitFor(() => expect(navigations).toEqual(['team']));
    expect(svc.createTeamRequests).toHaveLength(0);
    const page = await svc.messages('physics', null, 1);
    expect(page.ok && page.data.items[0]!.text).toBe('@Gemini 这题再讲一次');
    expect([...svc.sentRecipients.values()]).toEqual([['gemini']]);
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe('physics');
  });

  it('keeps the message after a failure and retries with the same request id', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    svc.createTeamFails = true;
    fireEvent.change(composer(), { target: { value: '再试一次' } });
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', '没发出去');
    expect(composer().value).toBe('再试一次');
    svc.createTeamFails = false;
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await waitFor(() => expect(navigations).toEqual(['team']));
    const ids = new Set(svc.createTeamRequests.map((r) => r.requestId));
    expect(ids.size).toBe(1);
    expect(teamNames().filter((n) => n === '再试一次')).toHaveLength(1);
  });

  it('"新建团队" creates a named team with the chosen members', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.click(screen.getByRole('button', { name: '+ 新建团队' }));
    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: '网站改版' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Codex/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    await waitFor(() => expect(navigations).toEqual(['team']));
    expect(svc.createTeamRequests[0]).toMatchObject({ name: '网站改版', memberIds: ['claude', 'gemini', 'deepseek'], firstMessage: null });
    const created = svc.channelList.find((c) => c.name === '网站改版')!;
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(created.id);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Escape closes the dialog without creating anything', async () => {
    home();
    await screen.findByRole('option', { name: '旅行计划' });
    fireEvent.click(screen.getByRole('button', { name: '+ 新建团队' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(svc.createTeamRequests).toHaveLength(0);
  });

  it('the Team screen "+" creates a team and switches to it', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.click(screen.getByRole('button', { name: '新建团队' }));
    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: '新的一队' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    const created = await waitFor(() => {
      const c = svc.channelList.find((x) => x.name === '新的一队');
      expect(c).toBeTruthy();
      return c!;
    });
    await waitFor(() => expect(document.querySelector<HTMLElement>('.tl-rooms [aria-current]')?.dataset.roomId).toBe(created.id));
  });
  it('adds the first partner and sets the responder on the team behind an imported channel', async () => {
    const channel = svc.channelList.find(c => c.id === 'physics')!;
    Object.assign(channel, { teamId: 'old-team', members: [], memberIds: [] });
    localStorage.setItem(CURRENT_TEAM_KEY, channel.id);
    team();
    await screen.findByText(/会议的要点/);
    fireEvent.click(screen.getByRole('button', { name: '团队设置' }));
    const dialog = screen.getByRole('dialog', { name: '团队设置' });
    fireEvent.click(within(dialog).getByRole('button', { name: /Codex/ }));
    fireEvent.change(within(dialog).getByLabelText('回话模型'), { target: { value: 'off' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.patchTeamRequests[0]).toMatchObject({ teamId: 'old-team', req: { memberIds: ['codex'] } });
    expect(svc.setTeamResponderRequests[0]).toMatchObject({ teamId: 'old-team', responder: 'off' });
    expect(svc.channelList.find(c => c.id === channel.id)).toMatchObject({ memberIds: ['codex'], responder: 'off' });
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe('physics');
  });

  it('team settings rename a team and add a member, sending only what changed', async () => {
    localStorage.setItem(CURRENT_TEAM_KEY, 'physics');
    team();
    await screen.findByText(/会议的要点/);
    fireEvent.click(screen.getByRole('button', { name: '团队设置' }));
    const dialog = screen.getByRole('dialog', { name: '团队设置' });
    const save = within(dialog).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: '示例团队' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /Codex/ }));
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.patchTeamRequests).toHaveLength(1);
    expect(svc.patchTeamRequests[0]!.teamId).toBe('physics');
    expect(svc.patchTeamRequests[0]!.req).toMatchObject({ name: '示例团队', memberIds: ['claude', 'codex', 'gemini'] });
    await screen.findByText('示例团队', { selector: '.tl-rooms [aria-current] bdi' });
    await waitFor(() => {
      const chips = document.querySelectorAll('.team-top .partner-chip-bar .partner-chip-name');
      expect([...chips].map((c) => c.textContent)).toEqual(['Claude', 'Codex', 'Gemini']);
    });
  });

  it('S159: team settings change the responder model and send only the responder', async () => {
    localStorage.setItem(CURRENT_TEAM_KEY, 'physics');
    team();
    await screen.findByText(/会议的要点/);
    fireEvent.click(screen.getByRole('button', { name: '团队设置' }));
    const dialog = screen.getByRole('dialog', { name: '团队设置' });
    const select = within(dialog).getByLabelText('回话模型') as HTMLSelectElement;
    expect(select.value).toBe('auto');
    // the hint names the model auto would pick right now
    await waitFor(() => expect(dialog.textContent).toContain('目前是 DeepSeek'));
    fireEvent.change(select, { target: { value: 'claude' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.patchTeamRequests).toHaveLength(0);
    expect(svc.setTeamResponderRequests).toHaveLength(1);
    expect(svc.setTeamResponderRequests[0]).toMatchObject({ teamId: 'physics', responder: 'claude' });
    expect(svc.channelList.find((c) => c.id === 'physics')!.responder).toBe('claude');
  });

  it('removing a member sends only the members; a failed save keeps the dialog and retries the same request', async () => {
    localStorage.setItem(CURRENT_TEAM_KEY, 'physics');
    svc.patchTeamFails = true;
    team();
    await screen.findByText(/会议的要点/);
    fireEvent.click(screen.getByRole('button', { name: '团队设置' }));
    const dialog = screen.getByRole('dialog', { name: '团队设置' });
    fireEvent.click(within(dialog).getByRole('button', { name: /Gemini/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('没保存成功');
    svc.patchTeamFails = false;
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const reqs = svc.patchTeamRequests.map((r) => r.req);
    expect(reqs.at(-1)).toEqual({ requestId: reqs[0]!.requestId, memberIds: ['claude'] });
  });
});
