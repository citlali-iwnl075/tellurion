import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { addressedTo, timeline } from '@/lib/teamTimeline';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });

describe('S382 shared room and partner columns', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    svc.teamActivities.clear();
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('merges by time, deduplicates by id and includes assignments and reports', () => {
    const m = svc.store.get('d-tellurion-codex')![0]!;
    const q = { ...m, id: 'q', authorId: 'owner', createdAt: 1, recipientIds: ['codex'] };
    const answer = { ...m, id: 'a', authorId: 'codex', createdAt: 2 };
    expect(timeline([answer, q], [q])).toEqual([q, answer]);
    expect(addressedTo(q, 'codex')).toBeTruthy();
    expect(addressedTo(answer, 'codex')).toBeTruthy();
    expect(addressedTo(q, 'claude')).toBeFalsy();
    const peer = { to: ['claude'], reportTo: ['gemini'], all: false, chainId: 'c' };
    for (const id of ['claude', 'gemini']) expect(addressedTo({ ...answer, peer }, id)).toBeTruthy();
  });

  it('shows imported private history locally, never offers a public quote, and preserves the column draft', async () => {
    const old = svc.writeMessage('d-tellurion-codex', 'old', '旧记录', 'desktop', { id: 'codex', name: '旧昵称' });
    old.message!.imported = true;
    svc.sentRecipients.set('question', ['codex']);
    svc.writeMessage('tellurion', 'question', '只给这位', 'desktop');
    ui();
    const legacy = (await screen.findByText('旧记录')).closest<HTMLElement>('[data-mid]')!;
    expect(within(legacy).getByText('旧昵称')).toBeTruthy();
    expect(within(legacy).queryByTitle('引用')).toBeNull();
    fireEvent.click(screen.getByTitle('并排'));
    const codex = await waitFor(() => column('Codex'));
    await within(codex).findByText('旧记录');
    expect(within(codex).getAllByText('只给这位')).toHaveLength(1);
    expect(within(column('Claude')).queryByText('只给这位')).toBeNull();
    const box = within(codex).getByRole('textbox');
    fireEvent.change(box, { target: { value: '并排发言' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await within(within(codex).getByRole('log')).findByText('并排发言');
    fireEvent.change(box, { target: { value: '尚未发送' } });
    fireEvent.click(screen.getByTitle('聊天室'));
    const sent = (await screen.findByText('并排发言')).closest<HTMLElement>('[data-mid]')!;
    expect(within(sent).getByText(/发给 Codex/)).toBeTruthy();
    fireEvent.click(screen.getByTitle('并排'));
    await within(await waitFor(() => column('Codex'))).findByDisplayValue('尚未发送');
    expect([...svc.sentRecipients.values()]).toEqual([['codex'], ['codex']]);
  });

  it('keeps a room approval actionable only in its own column', async () => {
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    svc.ask('tellurion', { approvals: [{ id: 'only-one', partnerId: 'claude', summary: '测试审批请求',
      resourceVersion: 'v1', expiresAt: Date.now() + 60000 }] });
    ui();
    const claude = await waitFor(() => column('Claude'));
    const card = (await within(claude).findByText('测试审批请求')).closest<HTMLElement>('.q-approval')!;
    expect(within(card).getAllByRole('button').length).toBeGreaterThanOrEqual(2);
    expect(within(column('Codex')).queryByText('测试审批请求')).toBeNull();
  });

  it('reports unavailable private history and can retry just that source', async () => {
    const read = svc.messages.bind(svc);
    let fail = true;
    svc.messages = async (id, before, limit) => {
      if (fail && id === 'd-tellurion-codex') throw new Error('offline');
      return read(id, before, limit);
    };
    ui();
    const alert = await screen.findByText(/没能读取这段私聊/);
    fail = false;
    fireEvent.click(within(alert).getByRole('button'));
    await waitFor(() => expect(screen.queryByText(/没能读取这段私聊/)).toBeNull());
    expect(await screen.findByText(/检查完了：其他窗口的请求/)).toBeTruthy();
  });
});
