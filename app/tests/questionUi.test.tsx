import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
let svc: MemoryService;

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
const drawer = () => document.querySelector('.team-drawer') as HTMLElement;
const cardsIn = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('.q-card'));
const cardWith = (root: HTMLElement, text: string) => {
  const card = cardsIn(root).find((c) => c.textContent?.includes(text));
  if (!card) throw new Error(`no question card with: ${text}`);
  return card;
};

async function openAsks(): Promise<HTMLElement> {
  const d = drawer();
  fireEvent.click(within(d).getByRole('tab', { name: /给你的/ }));
  return d;
}

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(NOW, { questions: true });
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
  vi.restoreAllMocks();
});

describe('S127 question options in the 「给你的」 card', () => {
  it('shows clickable options; clicking one sends that option text, disables the buttons while busy, and leaves the free input / 回复 / 不用了 in place', async () => {
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    await waitFor(() => expect(cardWith(d, 'Token 战绩页要不要放首页卡片？')).toBeTruthy());
    const card = cardWith(d, 'Token 战绩页要不要放首页卡片？');

    const yes = within(card).getByRole('button', { name: '要，放在首页卡片' }) as HTMLButtonElement;
    const no = within(card).getByRole('button', { name: '先不做，放着' }) as HTMLButtonElement;
    expect(card.querySelector('.q-options')).toBeTruthy();
    expect(card.querySelectorAll('.q-option')).toHaveLength(2);
    // The free-form path is still there below the options.
    expect(within(card).getByRole('button', { name: '回复' })).toBeTruthy();
    expect(within(card).getByRole('button', { name: '不用回了' })).toBeTruthy();

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const original = svc.answer.bind(svc);
    const spy = vi.spyOn(svc, 'answer').mockImplementation(async (id, requestId, reply) => {
      await gate;
      return original(id, requestId, reply);
    });

    fireEvent.click(yes);
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    expect(spy.mock.calls[0]![0]).toBe('q-1');
    expect(typeof spy.mock.calls[0]![1]).toBe('string');
    expect(spy.mock.calls[0]![2]).toBe('要，放在首页卡片');
    // Busy: both option buttons are disabled and keep their wording.
    expect(yes.disabled).toBe(true);
    expect(no.disabled).toBe(true);
    expect(yes.textContent).toBe('要，放在首页卡片');
    expect(no.textContent).toBe('先不做，放着');

    release();
    await waitFor(() => expect(cardsIn(d).some((c) => c.textContent?.includes('Token 战绩页要不要放首页卡片？'))).toBe(false));
    // The mock also delivers the answer as a user message quoting the partner's question message, only to that partner.
    expect(svc.answers.some((a) => a.id === 'q-1' && a.reply === '要，放在首页卡片')).toBe(true);
    const sourceId = svc.questionSources.get('q-1')!;
    expect(sourceId).toBeTruthy();
    const sent = (svc.store.get('tellurion') ?? []).find((m) => m.text === '要，放在首页卡片');
    expect(sent).toBeTruthy();
    expect(sent!.authorId).toBe('owner');
    expect(sent!.replyTo?.id).toBe(sourceId);
    expect(svc.directedRecipients.get(sent!.id)).toEqual(['claude']);
  }, 15000);

  it('a question without options keeps the old layout: no option row, free input → 回复 still answers', async () => {
    svc.ask('tellurion', { questions: [{ id: 'q-2', partnerId: 'codex', body: '先写哪一个页面？' }] });
    const spy = vi.spyOn(svc, 'answer');
    ui();
    await screen.findByText(/后端第一版已提交/);
    const d = await openAsks();
    await waitFor(() => expect(cardWith(d, '先写哪一个页面？')).toBeTruthy());
    const card = cardWith(d, '先写哪一个页面？');
    expect(card.querySelector('.q-options')).toBeNull();
    expect(within(card).queryByRole('button', { name: '回复' })).toBeTruthy();
    expect(within(card).queryByRole('button', { name: '不用回了' })).toBeTruthy();

    fireEvent.click(within(card).getByRole('button', { name: '回复' }));
    const box = card.querySelector('textarea') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '先做首页' } });
    fireEvent.click(within(card).getByRole('button', { name: '发送' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('q-2', expect.any(String), '先做首页'));
  }, 15000);
});

describe('S127 question blocks in team chat (ChatFeed)', () => {
  it('strips valid blocks from the partner reply, shows 「向你提了一个问题」, and clicking it opens the 「给你的」 tab', async () => {
    ui();
    await screen.findByText(/Token 战绩页的首页卡片我排了两版/);
    const row = document.querySelector('.team-feed [data-mid], .chat-scroll [data-mid]') as HTMLElement | null;
    const body = screen.getByText(/Token 战绩页的首页卡片我排了两版/);
    const rowEl = body.closest('[data-mid]') as HTMLElement;
    expect(rowEl || row).toBeTruthy();
    // The fence and options are gone from the message body.
    expect(rowEl.textContent).not.toContain('【提问】');
    expect(rowEl.textContent).not.toContain('【/提问】');
    expect(rowEl.textContent).not.toContain('要，放在首页卡片');
    expect(rowEl.textContent).not.toContain('先不做，放着');
    const hint = within(rowEl).getByRole('button', { name: '向你提了一个问题' });

    fireEvent.click(hint);
    const d = drawer();
    await waitFor(() => expect(within(d).getByRole('tab', { name: /给你的/ }).getAttribute('aria-selected')).toBe('true'));
    await waitFor(() => expect(cardWith(d, 'Token 战绩页要不要放首页卡片？')).toBeTruthy());
  }, 15000);

  it('two valid blocks in one reply show the plural hint, and a malformed block stays as plain text with no hint', async () => {
    svc.writeMessage(
      'tellurion',
      'req-q-two',
      '两次确认：\n【提问】先做哪一页？\n- 首页\n- 看板\n【/提问】\n【提问】谁来做？【/提问】',
      'desktop',
      { id: 'claude', name: 'claude' },
      NOW - 30_000,
    );
    svc.writeMessage(
      'tellurion',
      'req-q-bad',
      '坏的：\n【提问】只有一个选项\n- 只有它\n【/提问】',
      'desktop',
      { id: 'claude', name: 'claude' },
      NOW - 20_000,
    );
    ui();
    await screen.findByText(/两次确认/);
    const two = screen.getByText(/两次确认/).closest('[data-mid]') as HTMLElement;
    expect(two.textContent).not.toContain('【提问】');
    expect(within(two).getByRole('button', { name: '向你提了 2 个问题' })).toBeTruthy();
    // Only one hint row even with two blocks.
    expect(two.querySelectorAll('.msg-qhint')).toHaveLength(1);

    const bad = screen.getByText(/坏的/).closest('[data-mid]') as HTMLElement;
    await waitFor(() => expect(bad.textContent).toContain('【提问】只有一个选项'));
    expect(bad.textContent).toContain('只有它');
    expect(bad.textContent).toContain('【/提问】');
    expect(bad.querySelector('.msg-qhint')).toBeNull();
  }, 15000);

  it('direct (partner column) messages are not stripped', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    const ev = svc.writeMessage(
      'd-tellurion-codex',
      'req-pv-q',
      '直接问：\n【提问】用哪一个资料库？\n- 甲\n- 乙\n【/提问】',
      'desktop',
      { id: 'codex', name: '龙娘' },
      NOW - 10_000,
    );
    ui();
    const col = await waitFor(() => screen.getByRole('region', { name: 'Codex' }));
    const row = await waitFor(() => {
      const el = col.querySelector(`[data-seq="${ev.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(row.textContent).toContain('【提问】用哪一个资料库？');
    expect(row.textContent).toContain('甲');
    expect(row.textContent).toContain('乙');
    expect(row.querySelector('.msg-qhint')).toBeNull();
  }, 15000);
});
