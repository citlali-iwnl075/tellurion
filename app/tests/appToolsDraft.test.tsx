import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setServiceBridge } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import { SkillDraftNotice } from '@/components/SkillDraftNotice';
import { I18nProvider } from '@/i18n';
import type { PendingProposal } from '../src/shared/appTools/tool';
import { createDemoSkills, setSkillsBridge } from '@/lib/skills';

afterEach(() => { cleanup(); setSkillsBridge(null); setServiceBridge(undefined); });

function open() {
  const draft = { name: 'daily-plan', description: '每天的安排', content: '整理重点' };
  const proposal = { id: 'proposal', partnerId: 'codex', channelId: 'ch', kind: 'skill' as const, draft };
  const createLocal = vi.fn(createDemoSkills([]).createLocal);
  const dismissDraft = vi.fn(async () => ({ ok: true as const, data: true }));
  const off = vi.fn();
  setSkillsBridge({
    ...createDemoSkills([]), createLocal,
    pendingDraft: async () => ({ ok: true, data: proposal }), dismissDraft,
    onDraftChanged: () => off,
  });
  render(<I18nProvider locale="zh-CN"><SkillDraftNotice /></I18nProvider>);
  return { draft, createLocal, dismissDraft, off };
}

it('waits for a deliberate save and submits the edited draft through the original dialog', async () => {
  const { createLocal, draft } = open();
  fireEvent.click(await screen.findByText('审阅草稿'));
  expect(screen.getByDisplayValue(draft.name)).toBeTruthy();
  fireEvent.change(screen.getByDisplayValue(draft.content), { target: { value: '只整理今天的重点' } });
  expect(createLocal).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(createLocal).toHaveBeenCalledWith({ ...draft, content: '只整理今天的重点' }));
  expect(createLocal).toHaveBeenCalledTimes(1);
});

it('discarding or cancelling a proposal never saves a file', async () => {
  for (const review of [true, false]) {
    const { createLocal, dismissDraft, off } = open();
    if (review) {
      fireEvent.click(await screen.findByText('审阅草稿'));
      fireEvent.keyDown(window, { key: 'Escape' });
    } else fireEvent.click(await screen.findByText('丢弃'));
    await waitFor(() => expect(dismissDraft).toHaveBeenCalledWith('proposal'));
    expect(createLocal).not.toHaveBeenCalled();
    cleanup();
    expect(off).toHaveBeenCalled();
  }
});

function propose(data: PendingProposal) {
  const dismissDraft = vi.fn(async () => ({ ok: true as const, data: true }));
  setSkillsBridge({ ...createDemoSkills([]), pendingDraft: async () => ({ ok: true, data }), dismissDraft, onDraftChanged: () => () => undefined });
  render(<I18nProvider locale="zh-CN"><SkillDraftNotice /></I18nProvider>);
  return dismissDraft;
}

it('opens a suggested team in the normal dialog; closing it creates nothing and keeps the suggestion', async () => {
  const dismiss = propose({ id: 'p', partnerId: 'gone', channelId: 'ch', kind: 'team', team: { name: '网站改版', memberIds: ['unknown'] } });
  expect((await screen.findByRole('status')).textContent).toBe('gone 建议开一个新团队「网站改版」');
  fireEvent.click(screen.getByRole('button', { name: '查看' }));
  expect(await screen.findByDisplayValue('网站改版')).toBeTruthy();
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(await screen.findByRole('button', { name: '查看' })).toBeTruthy();
  expect(dismiss).not.toHaveBeenCalled();
});

it('a settings suggestion only opens the page', async () => {
  const dismiss = propose({ id: 'p', partnerId: 'gone', channelId: 'ch', kind: 'settings', page: 'skills', note: '装 PDF 技能' });
  fireEvent.click(await screen.findByRole('button', { name: '打开设置' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('p'));
  expect(screen.queryByRole('status')).toBeNull();
});

it('a conversation needs an explicit click and creates only an empty chat with the proposer', async () => {
  const svc = createDemoService(Date.now());
  const create = vi.spyOn(svc, 'createTeam');
  const send = vi.spyOn(svc, 'send');
  setServiceBridge(svc);
  const draft = {id:'proposal-1',kind:'conversation' as const,title:'单独讨论',partnerId:'codex',channelId:'general'};
  const decline = propose(draft);
  fireEvent.click(await screen.findByRole('button',{name:'丢弃'}));
  await waitFor(() => expect(decline).toHaveBeenCalled());
  cleanup();
  const dismiss = propose({...draft,id:'proposal-2'});
  const accept = await screen.findByRole('button',{name:'创建对话'});
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(accept);
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('proposal-2'));
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({requestId:'proposal-2',name:'单独讨论',memberIds:['codex'],firstMessage:null});
  expect(send).not.toHaveBeenCalled();
});
