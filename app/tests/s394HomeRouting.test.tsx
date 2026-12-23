import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { onNavigateRequest } from '@/lib/teams';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings, setPartnerDefaults } from '@/lib/partnerSettings';

let svc: MemoryService;
beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  svc = createDemoService(Date.now());
  vi.spyOn(svc, 'send');
  setServiceBridge(svc);
});
afterEach(() => { cleanup(); setServiceBridge(undefined); vi.restoreAllMocks(); });
const home = async () => {
  render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
  await screen.findByRole('option', { name: '官网改版' });
};
const dest = () => document.querySelector<HTMLSelectElement>('.dest-pick select')!;
const box = () => document.querySelector<HTMLTextAreaElement>('.spot-input')!;
const write = (value: string) => fireEvent.change(box(), { target: { value } });
const pick = (value: string) => fireEvent.change(dest(), { target: { value } });
const chip = (name: string) => within(screen.getByRole('group', { name: '发给' })).getByRole('button', { name });
const send = () => screen.getByRole('button', { name: /开始协作/ }) as HTMLButtonElement;
const enter = () => fireEvent.keyDown(box(), { key: 'Enter' });
function blocked() {
  enter();
  expect(svc.send).not.toHaveBeenCalled();
  expect(svc.createTeamRequests).toHaveLength(0);
  expect(send().disabled).toBe(true);
  expect(document.querySelector('.home-composer [role=alert]')).toBeTruthy();
}

it('routes a leading full-width team alias, previews the recipient and prefixes only once', async () => {
  svc.channelList.find(c => c.id === 'physics')!.members = [{ partnerId: 'gemini', nickname: '观察员' }];
  await home(); pick('physics'); write('＠观察员，检查');
  expect(chip('观察员').getAttribute('aria-pressed')).toBe('true');
  enter();
  await waitFor(() => expect(svc.send).toHaveBeenCalledTimes(1));
  const call = vi.mocked(svc.send).mock.calls[0]!;
  expect([call[0],call[2],call[4]]).toEqual(['physics','@观察员 检查',['gemini']]);
});

it('clears the draft before navigating away, including an immediate unmount', async () => {
  await home(); pick('physics'); write('已发送');
  const off = onNavigateRequest(() => cleanup());
  try {
    enter();
    await waitFor(() => expect(box()).toBeNull());
    await home();
    expect(box().value).toBe('');
  } finally { off(); }
});

it('blocks a new team even with cached roster during reconnect', async () => {
  vi.spyOn(svc,'status').mockResolvedValue({state:'reconnecting',attempt:1});
  const create = vi.spyOn(svc,'createTeam');
  await home();
  write('hello');
  expect(send().disabled).toBe(true);
  enter();
  expect(create).not.toHaveBeenCalled();
  expect(box().value).toBe('hello');
});

it('typed @ affects the first dispatch but not the new team roster', async () => {
  await home(); write('@Claude 检查'); fireEvent.click(send());
  await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
  const team = svc.channelList.find(c => c.kind === 'team' && c.id.startsWith('t-'))!;
  expect(svc.store.get(team.id)?.[0]?.recipientIds).toEqual(['claude']);
  expect(svc.createTeamRequests[0]).toMatchObject({
    memberIds: ['claude','codex','gemini','deepseek'], firstMessage: { text: '@Claude 检查', recipientIds: ['claude'] },
  });
});

it('a new team can include three partners and address just one of them', async () => {
  await home();
  for (const id of ['Claude', 'Codex', 'Gemini']) fireEvent.click(chip(id));
  write('@Gemini 请检查');
  expect(screen.getByRole('group', {name: '发给'}).textContent).toContain('首条发给 @Gemini');
  enter();
  await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
  expect(svc.createTeamRequests[0]).toMatchObject({
    memberIds: ['claude', 'codex', 'gemini'],
    firstMessage: { text: '@Gemini 请检查', recipientIds: ['gemini'] },
  });
});
it('rejects a new-team mention outside the selected roster until that person is added', async () => {
  await home(); fireEvent.click(chip('Claude')); write('@Gemini 请检查'); blocked();
  expect(screen.getByRole('alert').textContent).toContain('加入');
  fireEvent.click(chip('Gemini')); enter();
  await waitFor(() => expect(svc.createTeamRequests[0]?.firstMessage?.recipientIds).toEqual(['gemini']));
});
it('existing-team manual picks are recipients, so even a subset conflicts', async () => {
  await home(); pick('physics'); fireEvent.click(chip('Claude')); fireEvent.click(chip('Gemini'));
  write('@Gemini 请检查'); blocked();
  fireEvent.click(chip('Claude')); enter();
  await waitFor(() => expect(vi.mocked(svc.send).mock.calls[0]?.[4]).toEqual(['gemini']));
  expect(vi.mocked(svc.send).mock.calls[0]?.[0]).toBe('physics');
});

it('conflicting, unknown and duplicate names do not dispatch or discard the draft', async () => {
  setPartnerDefaults('codex', { nickname: '同名' });
  setPartnerDefaults('deepseek', { nickname: '同名' });
  await home(); pick('tellurion');
  for (const text of ['@同名 检查', '@不存在 检查']) {
    write(text); blocked(); expect(box().value).toBe(text);
  }
  write('检查'); fireEvent.click(chip('Claude')); write('@Gemini 检查'); blocked();
  expect(screen.getByRole('alert').textContent).toContain('重新选');
  write('@Claude 检查'); fireEvent.click(send());
  await waitFor(() => expect(vi.mocked(svc.send).mock.calls[0]?.[4]).toEqual(['claude']));
  expect(vi.mocked(svc.send).mock.calls[0]?.[2]).toBe('@Claude 检查');
});

it('returns to the same team and recipient and clears that draft after sending', async () => {
  await home(); pick('physics'); fireEvent.click(chip('Gemini')); write('带回来');
  cleanup(); await home();
  expect(box().value).toBe('带回来');
  expect(dest().value).toBe('physics');
  expect(chip('Gemini').getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(send());
  await waitFor(() => expect(box().value).toBe(''));
  const call = vi.mocked(svc.send).mock.calls[0]!;
  expect([call[0],call[4]]).toEqual(['physics',['gemini']]);
  expect(svc.createTeamRequests).toHaveLength(0);
  cleanup(); await home(); expect(box().value).toBe('');
});

it.each(['removed team','lost member','changed audience','reassigned alias'])('requires explicit re-selection on %s even after further typing', async mode => {
  const team = svc.channelList.find(c => c.id === 'physics')!;
  team.members = [{ partnerId: 'gemini', nickname: '观察员' }];
  await home(); pick('physics');
  if (mode === 'lost member') fireEvent.click(chip('Claude'));
  const text = mode === 'reassigned alias' ? '@观察员 检查' : '未发送的草稿';
  write(text); cleanup();
  if (mode === 'removed team') svc.channelList = svc.channelList.filter(c => c.id !== 'physics');
  if (mode === 'lost member') team.memberIds = ['gemini'];
  if (mode === 'changed audience') team.memberIds = ['claude','gemini','codex'];
  if (mode === 'reassigned alias') team.members = [{partnerId:'claude',nickname:'观察员'}];
  await home(); expect(box().value).toBe(text); blocked();
  if (mode === 'removed team') expect(document.querySelector('.pa-empty')).toBeNull();
  write(text+'！'); cleanup(); await home(); blocked();
  pick('tellurion'); fireEvent.click(chip('Claude')); write('明确发送给一人'); enter();
  await waitFor(() => expect(vi.mocked(svc.send).mock.calls[0]?.[4]).toEqual(['claude']));
  expect(vi.mocked(svc.send).mock.calls[0]?.[0]).toBe('tellurion');
});

it('restores selected partners before the first keystroke', async () => {
  await home(); pick('physics'); fireEvent.click(chip('Gemini'));
  cleanup(); await home();
  expect(dest().value).toBe('physics');
  expect(chip('Gemini').getAttribute('aria-pressed')).toBe('true');
  write('刚开始打字'); enter();
  await waitFor(() => expect(vi.mocked(svc.send).mock.calls[0]?.[4]).toEqual(['gemini']));
  expect(vi.mocked(svc.send).mock.calls[0]?.[0]).toBe('physics');
});

it('waits without a false removal alert and distinguishes an offline read', async () => {
  await home(); pick('physics'); fireEvent.click(chip('Gemini')); write('草稿保留'); cleanup();
  const reply = await svc.channels();
  let release!: (data: typeof reply) => void;
  const pending = new Promise<typeof reply>(resolve => { release = resolve; });
  const spy = vi.spyOn(svc, 'channels').mockReturnValue(pending);
  render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
  expect(box().value).toBe('草稿保留');
  expect(send().disabled).toBe(true);
  expect(document.querySelector('.home-composer [role=alert]')).toBeNull();
  expect(dest().value).toBe('physics');
  expect(dest().textContent).not.toContain('请重新选团队');
  release(reply);
  await waitFor(() => expect(send().disabled).toBe(false));
  expect(chip('Gemini').getAttribute('aria-pressed')).toBe('true');
  cleanup(); spy.mockResolvedValue({ok:false,code:'OFFLINE'});
  render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
  await waitFor(() => expect(document.querySelector('.home-composer [role=alert]')?.textContent).toContain('本机服务'));
  expect(send().disabled).toBe(true);
  expect(box().value).toBe('草稿保留');
  expect(dest().textContent).not.toContain('请重新选团队');
});

it('keeps pre-upgrade text with no saved target blocked until the user picks a destination', async () => {
  localStorage.setItem('tellurion.draft.home', '旧草稿');
  await home(); expect(box().value).toBe('旧草稿'); blocked();
});
