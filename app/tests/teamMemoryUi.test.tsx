import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { MEMORY_PROPOSAL_CLOSE, MEMORY_PROPOSAL_OPEN } from '@/lib/memoryProposals';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
let svc: MemoryService;

const block = (s: string) => MEMORY_PROPOSAL_OPEN + s + MEMORY_PROPOSAL_CLOSE;

function seedReply(text: string): string {
  const ev = svc.writeMessage('tellurion', `req-${Math.random().toString(36).slice(2)}`, text, 'desktop', { id: 'claude', name: 'claude' }, NOW - 60_000);
  return ev.message!.id;
}

async function openDrawerTab(): Promise<HTMLElement> {
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
  await screen.findByText(/后端第一版已提交/);
  const drawer = document.querySelector('.team-drawer') as HTMLElement;
  fireEvent.click(within(drawer).getByRole('tab', { name: '记忆本' }));
  await waitFor(() => expect(drawer.querySelector('.mem-book')).toBeTruthy());
  return drawer;
}

const rows = (drawer: HTMLElement) => Array.from(drawer.querySelectorAll('.mem-item')) as HTMLElement[];

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(NOW);
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

describe('S114 team memory book (drawer tab)', () => {
  it('lists rows newest first, adds one, edits it, and deletes after a confirmation', async () => {
    await svc.addTeamMemory('tellurion', { requestId: 'seed-1', text: '每周五下午整理一次看板。', sourceMessageId: null });
    const drawer = await openDrawerTab();
    await waitFor(() => expect(rows(drawer).length).toBe(1));
    expect(rows(drawer)[0].querySelector('.mem-text')?.textContent).toBe('每周五下午整理一次看板。');

    // add: trimmed, collapsed and counted
    fireEvent.click(within(drawer).getByRole('button', { name: '新增记忆' }));
    const addForm = drawer.querySelector('.mem-form') as HTMLElement;
    fireEvent.change(within(addForm).getByLabelText('要记住的内容'), { target: { value: '  回报先写\n简体中文。 ' } });
    expect(within(addForm).getByText('还可以写 190 字')).toBeTruthy();
    fireEvent.click(within(addForm).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(rows(drawer).length).toBe(2));
    expect(rows(drawer)[0].querySelector('.mem-text')?.textContent).toBe('回报先写 简体中文。');
    expect(svc.memoryBucket('tellurion').map((m) => m.text)).toEqual(['每周五下午整理一次看板。', '回报先写 简体中文。']);

    // edit in place: revision bumps
    fireEvent.click(within(rows(drawer)[0]).getByRole('button', { name: '编辑' }));
    const editForm = rows(drawer)[0].querySelector('.mem-form') as HTMLElement;
    fireEvent.change(within(editForm).getByLabelText('编辑记忆内容'), { target: { value: '回报和定时任务都先写简体中文。' } });
    fireEvent.click(within(editForm).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(rows(drawer)[0].querySelector('.mem-text')?.textContent).toBe('回报和定时任务都先写简体中文。'));
    const edited = svc.memoryBucket('tellurion').find((m) => m.text.includes('定时任务'));
    expect(edited?.revision).toBe(2);

    // delete asks first; cancelling keeps the row
    fireEvent.click(within(rows(drawer)[0]).getByRole('button', { name: '删除' }));
    const confirm = rows(drawer)[0].querySelector('.mem-confirm') as HTMLElement;
    expect(confirm.textContent).toContain('删除这条记忆？');
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(rows(drawer).length).toBe(2);
    fireEvent.click(within(rows(drawer)[0]).getByRole('button', { name: '删除' }));
    const confirm2 = rows(drawer)[0].querySelector('.mem-confirm') as HTMLElement;
    fireEvent.click(within(confirm2).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(rows(drawer).length).toBe(1));
    expect(rows(drawer)[0].querySelector('.mem-text')?.textContent).toBe('每周五下午整理一次看板。');
    expect(svc.memoryBucket('tellurion').length).toBe(1);
  });

  it('shows the empty state and refuses an over-long memory before calling the service', async () => {
    const sent: string[] = [];
    const orig = svc.addTeamMemory.bind(svc);
    svc.addTeamMemory = async (teamId, req) => {
      sent.push(req.text);
      return orig(teamId, req);
    };
    const drawer = await openDrawerTab();
    await waitFor(() => expect(drawer.querySelector('.usage-empty')?.textContent).toBe('还没有记忆'));
    fireEvent.click(within(drawer).getByRole('button', { name: '新增记忆' }));
    const form = drawer.querySelector('.mem-form') as HTMLElement;
    fireEvent.change(within(form).getByLabelText('要记住的内容'), { target: { value: '字'.repeat(201) } });
    expect(within(form).getByText('已超出 1 字').className).toContain('over');
    expect(within(form).getByRole('alert').textContent).toBe('超过 200 字了');
    const save = within(form).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(sent).toEqual([]);
    expect(rows(drawer).length).toBe(0);
  });

  it('shows a plain-language error when the book cannot be loaded, and when the service says the book is full', async () => {
    svc.teamMemories = async () => ({ ok: false, code: 'NOT_FOUND', status: 404 });
    let drawer = await openDrawerTab();
    await waitFor(() => expect(drawer.querySelector('.usage-empty')?.textContent).toBe('找不到这个团队或这条记忆'));
    cleanup();

    svc = createDemoService(NOW);
    svc.addTeamMemory = async () => ({ ok: false, code: 'TOO_LARGE', status: 413 });
    setServiceBridge(svc);
    drawer = await openDrawerTab();
    await waitFor(() => expect(drawer.querySelector('.usage-empty')).toBeTruthy());
    fireEvent.click(within(drawer).getByRole('button', { name: '新增记忆' }));
    const form = drawer.querySelector('.mem-form') as HTMLElement;
    fireEvent.change(within(form).getByLabelText('要记住的内容'), { target: { value: '第五条之后的记忆' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(within(form).getByRole('alert').textContent).toBe('记忆本满了（最多 50 条），删掉一些再新增'));
    expect(rows(drawer).length).toBe(0);
  });

  it('warns on a revision conflict while editing, and reloads the newest text after cancel', async () => {
    await svc.addTeamMemory('tellurion', { requestId: 'seed-c1', text: '旧的写法', sourceMessageId: null });
    const drawer = await openDrawerTab();
    await waitFor(() => expect(rows(drawer).length).toBe(1));
    fireEvent.click(within(rows(drawer)[0]).getByRole('button', { name: '编辑' }));
    const editForm = rows(drawer)[0].querySelector('.mem-form') as HTMLElement;
    fireEvent.change(within(editForm).getByLabelText('编辑记忆内容'), { target: { value: '我这边改的' } });
    const current = svc.memoryBucket('tellurion')[0];
    await svc.patchTeamMemory('tellurion', current.id, {
      requestId: 'other-device-edit',
      text: '另一台电脑改过',
      expectedRevision: current.revision,
    });
    fireEvent.click(within(editForm).getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(within(editForm).getByRole('alert').textContent).toBe('这条记忆刚被改过，请重新加载后再试'),
    );
    fireEvent.click(within(editForm).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(rows(drawer)[0].querySelector('.mem-text')?.textContent).toBe('另一台电脑改过'));
  });

  it('warns on a revision conflict when deleting a memory that changed elsewhere', async () => {
    await svc.addTeamMemory('tellurion', { requestId: 'seed-c2', text: '删之前别人刚改过', sourceMessageId: null });
    const drawer = await openDrawerTab();
    await waitFor(() => expect(rows(drawer).length).toBe(1));
    fireEvent.click(within(rows(drawer)[0]).getByRole('button', { name: '删除' }));
    const confirm = rows(drawer)[0].querySelector('.mem-confirm') as HTMLElement;
    const current = svc.memoryBucket('tellurion')[0];
    await svc.patchTeamMemory('tellurion', current.id, {
      requestId: 'other-device-edit-2',
      text: '另一台电脑改过',
      expectedRevision: current.revision,
    });
    fireEvent.click(within(confirm).getByRole('button', { name: '删除' }));
    await waitFor(() =>
      expect(within(rows(drawer)[0]).getByRole('alert').textContent).toBe('这条记忆刚被改过，请重新加载后再试'),
    );
    expect(svc.memoryBucket('tellurion').length).toBe(1);
  });
});

describe('S114 【记忆提议】 cards in the team feed', () => {
  it('strips the block from the body, shows a card, and saves an edited proposal tagged with the message id', async () => {
    const messageId = seedReply(`方案我写好了。\n\n${block('提示语统一用简体中文。')}\n`);
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText('方案我写好了。');
    expect(document.body.textContent).not.toContain(MEMORY_PROPOSAL_OPEN);
    expect(document.body.textContent).not.toContain(MEMORY_PROPOSAL_CLOSE);
    const cards = Array.from(document.querySelectorAll('.mem-proposal')) as HTMLElement[];
    expect(cards.length).toBe(1);
    expect(cards[0].querySelector('.mem-proposal-text')?.textContent).toBe('提示语统一用简体中文。');

    fireEvent.click(within(cards[0]).getByRole('button', { name: '记下来' }));
    const input = within(cards[0]).getByLabelText('要记下的内容（200 字以内）') as HTMLTextAreaElement;
    expect(input.value).toBe('提示语统一用简体中文。');

    // too long: refused in place, nothing sent
    fireEvent.change(input, { target: { value: '字'.repeat(201) } });
    expect(within(cards[0]).getByText('已超出 1 字').className).toContain('over');
    const tooLongSave = within(cards[0]).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(tooLongSave.disabled).toBe(true);
    expect(within(cards[0]).getByRole('alert').textContent).toBe('超过 200 字了');
    fireEvent.click(tooLongSave);
    expect(svc.memoryBucket('tellurion').length).toBe(0);

    // shorten, save → card flips to the saved mark and the row carries the message id
    fireEvent.change(input, { target: { value: '提示语统一用简体中文；回报也先写简体。' } });
    fireEvent.click(within(cards[0]).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(document.querySelector('.mem-proposal-saved')?.textContent).toContain('已记进记忆本'));
    const saved = svc.memoryBucket('tellurion');
    expect(saved.length).toBe(1);
    expect(saved[0].text).toBe('提示语统一用简体中文；回报也先写简体。');
    expect(saved[0].sourceMessageId).toBe(messageId);

    // the saved mark is remembered on this device
    const marks = JSON.parse(localStorage.getItem('tellurion.memoryProposals') ?? '{}') as Record<string, string>;
    expect(Object.values(marks)).toContain('saved');
  });

  it('hides a dismissed card (不用了) and remembers that on this device', async () => {
    seedReply(`两个提议：\n${block('建议甲')}${block('建议乙')}`);
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText('两个提议：');
    const cards = Array.from(document.querySelectorAll('.mem-proposal')) as HTMLElement[];
    expect(cards.length).toBe(2);
    fireEvent.click(within(cards[1]).getByRole('button', { name: '不用了' }));
    await waitFor(() => expect(document.querySelectorAll('.mem-proposal').length).toBe(1));
    expect(document.body.textContent).toContain('建议甲');
    expect(document.body.textContent).not.toContain('建议乙');
    expect(svc.memoryBucket('tellurion').length).toBe(0);
    expect(localStorage.getItem('tellurion.memoryProposals')).toContain('ignored');
  });

  it('keeps only the first 3 proposals as cards and strips the rest from the body', async () => {
    seedReply(`收起这段：\n${block('建议甲')}\n${block('建议乙')}\n${block('建议丙')}\n${block('建议丁')}`);
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText('收起这段：');
    expect(document.querySelectorAll('.mem-proposal').length).toBe(3);
    expect(document.body.textContent).not.toContain('建议丁');
    expect(document.body.textContent).not.toContain(MEMORY_PROPOSAL_OPEN);
  });
});
