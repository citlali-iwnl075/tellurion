import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetProfile } from '@/lib/profile';
import { focusMessage, onOpenTeam, QUOTE_TEXT_CHARS, type OpenTeamRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const scrolled: HTMLElement[] = [];
const scrollArgs: unknown[] = [];

const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });
const box = () => document.querySelector('.team-composer textarea') as HTMLTextAreaElement;
/** Scoped to the composer on purpose: a screen-wide getByRole with an accessible name walks every button in the
 *  feed (~0.25-0.35 s per call in jsdom, measured), which alone pushed these tests close to vitest's 5 s timeout. */
const composer = () => document.querySelector('.team-composer') as HTMLElement;
const sendBtn = () => within(composer()).getByRole('button', { name: '发送' }) as HTMLButtonElement;
const quoteBar = () => document.querySelector('.quote-bar') as HTMLElement | null;
const rowOf = (text: string | RegExp, scope: HTMLElement = document.body) =>
  within(scope).getByText(text).closest('[data-mid], [data-seq]') as HTMLElement;
/** The message row whose own body text (not a quote card) matches — quote cards repeat the original text. */
const findRow = (text: string, scope: HTMLElement = document.body) =>
  waitFor(() => {
    const rows = Array.from(scope.querySelectorAll<HTMLElement>('[data-seq]'));
    const row = rows.find((r) => r.querySelector('.script-text, .pv-text')?.textContent?.includes(text));
    if (!row) throw new Error(`no message row with text: ${text}`);
    return row;
  });
const quoteBtnOf = (row: HTMLElement) => within(row).getByRole('button', { name: '引用' });

describe('Quote replies in the UI (S62)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    scrolled.length = 0;
    scrollArgs.length = 0;
    (Element.prototype as unknown as { scrollIntoView: (arg?: unknown) => void }).scrollIntoView = vi.fn(function (
      this: HTMLElement,
      arg?: unknown,
    ) {
      scrolled.push(this);
      scrollArgs.push(arg);
    });
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('hover 「引用」 fills the quote bar, sending carries replyToId, and the new message shows a QuotedMessage card', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const src = svc.writeMessage('tellurion', 'q-src', '原本的讯息，用来引用', 'desktop', { id: 'claude', name: '小克' });
    const seq = src.message!.channelSeq;
    ui();
    const row = await waitFor(() => rowOf('原本的讯息，用来引用'));

    fireEvent.click(quoteBtnOf(row));
    const bar = quoteBar()!;
    expect(bar).toBeTruthy();
    expect(within(bar).getByText('回复 小克')).toBeTruthy();
    expect(within(bar).getByText('原本的讯息，用来引用')).toBeTruthy();

    fireEvent.change(box(), { target: { value: '说得对' } });
    fireEvent.keyDown(box(), { key: 'Enter' });

    await waitFor(() => expect(box().value).toBe(''));
    const list = svc.store.get('tellurion')!;
    const sent = list[list.length - 1]!;
    expect(sent.text).toBe('说得对');
    expect(sent.replyTo).toMatchObject({ id: src.message!.id, channelSeq: seq, authorId: 'claude', authorName: '小克' });
    expect(sent.replyTo!.text).toContain('原本的讯息，用来引用');

    await waitFor(() => expect(quoteBar()).toBeNull());
    const replyRow = await waitFor(() => rowOf('说得对'));
    const card = replyRow.querySelector('.quote-card') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.querySelector('.quote-card-author')!.textContent).toBe('小克');
    expect(card.querySelector('.quote-card-text')!.textContent).toContain('原本的讯息，用来引用');
    expect(card.classList.contains('quote-card-clickable')).toBe(true);
    // The original message has no card of its own (it is not a reply).
    expect(row.querySelector('.quote-card')).toBeNull();
  });

  it('quoting a message the owner wrote shows 「我」 (same as the feed), not the stored 「You」', async () => {
    // The real desktop app has no saved profile name, so the feed and quote cards show 「我」 for the owner.
    window.tellurion = {
      platform: 'win32',
      isDesktop: true,
      onNavigate: () => () => {},
      pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
    } as unknown as NonNullable<Window['tellurion']>;
    resetProfile();
    try {
      localStorage.setItem('tellurion.currentTeam', 'tellurion');
      // Written without an explicit author: the service stores the owner as { id: 'owner', name: 'You' }.
      svc.writeMessage('tellurion', 'q-own', '我自己写的讯息，用来引用', 'desktop');
      ui();
      const row = await waitFor(() => rowOf('我自己写的讯息，用来引用'));
      expect(row.querySelector('.script-speaker')!.textContent).toBe('我');

      fireEvent.click(quoteBtnOf(row));
      const bar = quoteBar()!;
      expect(within(bar).getByText('回复 我')).toBeTruthy();

      fireEvent.change(box(), { target: { value: '补充一句' } });
      fireEvent.keyDown(box(), { key: 'Enter' });
      const replyRow = await findRow('补充一句');
      const card = replyRow.querySelector('.quote-card') as HTMLElement;
      expect(card.querySelector('.quote-card-author')!.textContent).toBe('我');
      expect(svc.store.get('tellurion')!.at(-1)!.replyTo?.authorId).toBe('owner');
    } finally {
      delete window.tellurion;
      resetProfile();
    }
  });

  it('× and Esc both cancel the quote', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'q-cancel', '要取消的引用', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await waitFor(() => rowOf('要取消的引用'));

    fireEvent.click(quoteBtnOf(row));
    expect(quoteBar()).toBeTruthy();
    fireEvent.click(within(quoteBar()!).getByRole('button', { name: '取消引用' }));
    expect(quoteBar()).toBeNull();

    fireEvent.click(quoteBtnOf(row));
    expect(quoteBar()).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(quoteBar()).toBeNull();
  });

  it('changing the team clears the quote', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'q-switch', '换频道前的引用', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await waitFor(() => rowOf('换频道前的引用'));
    fireEvent.click(quoteBtnOf(row));
    expect(quoteBar()).toBeTruthy();

    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="physics"]')!);
    await screen.findByText(/会议的要点/);
    expect(quoteBar()).toBeNull();

    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="tellurion"]')!);
    await screen.findByText('换频道前的引用');
    expect(quoteBar()).toBeNull();
  });

  it('a long quoted text is shortened to the 200-character excerpt', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const long = '长'.repeat(300);
    svc.writeMessage('tellurion', 'q-long', long, 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await waitFor(() => rowOf(long));
    fireEvent.click(quoteBtnOf(row));
    const barText = quoteBar()!.querySelector('.quote-bar-text')!.textContent!;
    expect(Array.from(barText)).toHaveLength(QUOTE_TEXT_CHARS + 1);
    expect(barText.endsWith('…')).toBe(true);

    fireEvent.change(box(), { target: { value: '这句长引用收到啦' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    const replyRow = await findRow('这句长引用收到啦');
    const cardText = replyRow.querySelector('.quote-card-text')!.textContent!;
    expect(Array.from(cardText).length).toBeLessThanOrEqual(QUOTE_TEXT_CHARS + 1);
    expect(cardText.startsWith('长长长')).toBe(true);
  });

  it('clicking a QuotedMessage scrolls the original into view and flashes it', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const src = svc.writeMessage('tellurion', 'q-jump-src', '跳回去看这则', 'desktop', { id: 'claude', name: '小克' });
    svc.writeMessage('tellurion', 'q-jump-reply', '我回了这则', 'desktop', { id: 'deepseek', name: '小鲸鱼' }, Date.now(), src.message!.id);
    ui();
    const srcRow = await findRow('跳回去看这则');
    const replyRow = await findRow('我回了这则');
    expect(scrolled).toHaveLength(0);

    fireEvent.click(replyRow.querySelector('.quote-card') as HTMLElement);
    expect(scrolled).toEqual([srcRow]);
    expect(scrollArgs[0]).toEqual({ block: 'center', behavior: 'smooth' });
    expect(srcRow.classList.contains('msg-focus')).toBe(true);
    // Consumed by the click: the card sits inside the reply row, not in the feed body itself.
    expect(replyRow.querySelector('.msg-focus')).toBeNull();
  });

  it('a quoted message that is not loaded yet opens the channel with a focus request and pulls older pages', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const first = svc.writeMessage('tellurion', 'old-0', '最早的原始讯息', 'desktop', { id: 'claude', name: '小克' }, Date.now() - 200_000);
    for (let i = 1; i <= 130; i++) svc.writeMessage('tellurion', `old-${i}`, `较早的讯息 ${i}`, 'desktop', { id: 'claude', name: '小克' }, Date.now() - 190_000 + i * 1000);
    svc.writeMessage('tellurion', 'old-reply', '回复最早那则', 'desktop', { id: 'deepseek', name: '小鲸鱼' }, Date.now(), first.message!.id);
    const calls: Array<number | null> = [];
    const orig = svc.messages.bind(svc);
    vi.spyOn(svc, 'messages').mockImplementation((ch, before, limit) => {
      calls.push(before);
      return orig(ch, before, limit);
    });
    ui();
    const replyRow = await findRow('回复最早那则');
    const targetSeq = first.message!.channelSeq;
    expect(document.querySelector(`.script-feed [data-seq="${targetSeq}"]`)).toBeNull();
    const before = calls.length;

    fireEvent.click(replyRow.querySelector('.quote-card') as HTMLElement);
    await waitFor(
      () => {
        const node = document.querySelector<HTMLElement>(`.script-feed [data-seq="${targetSeq}"]`);
        expect(node).toBeTruthy();
        expect(node!.textContent).toContain('最早的原始讯息');
        expect(node!.classList.contains('msg-focus')).toBe(true);
        expect(scrolled).toContain(node);
      },
      { timeout: 4000 },
    );
    expect(calls.slice(before).filter((b) => b !== null).length).toBeGreaterThan(0);
  });

  it('only a quote and no text: the send button stays disabled, nothing is sent, and the quote stays', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'q-only', '只引用不写字', 'desktop', { id: 'claude', name: '小克' });
    const sendSpy = vi.spyOn(svc, 'send');
    ui();
    const row = await waitFor(() => rowOf('只引用不写字'));
    fireEvent.click(quoteBtnOf(row));
    expect(quoteBar()).toBeTruthy();
    const before = svc.store.get('tellurion')!.length;

    expect(sendBtn().disabled).toBe(true);
    fireEvent.click(sendBtn());
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(quoteBar()).toBeTruthy();
    expect(svc.store.get('tellurion')!.length).toBe(before);

    // Whitespace only is still "no text": the button stays disabled with the quote up.
    fireEvent.change(box(), { target: { value: '   ' } });
    expect(sendBtn().disabled).toBe(true);
    // Typing text enables the button and the quote goes out with the message.
    fireEvent.change(box(), { target: { value: '补上文字' } });
    expect(sendBtn().disabled).toBe(false);
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(svc.store.get('tellurion')!.length).toBe(before + 1));
    expect(svc.store.get('tellurion')!.at(-1)!.replyTo!.id).toBe(svc.store.get('tellurion')!.find((m) => m.text === '只引用不写字')!.id);
    await waitFor(() => expect(quoteBar()).toBeNull());
  });

  it('a failed send keeps the quote, and retrying reuses the same requestId and the same replyToId', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const src = svc.writeMessage('tellurion', 'retry-src', '重试时要引用的', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await waitFor(() => rowOf('重试时要引用的'));
    fireEvent.click(quoteBtnOf(row));
    fireEvent.change(box(), { target: { value: '会失败再重试' } });

    const calls: Array<{ requestId: string; replyToId: string | null | undefined }> = [];
    const orig = svc.send.bind(svc);
    let failOnce = true;
    vi.spyOn(svc, 'send').mockImplementation((ch, requestId, text, rev, recips, replyToId) => {
      calls.push({ requestId, replyToId });
      if (failOnce) {
        failOnce = false;
        return Promise.resolve({ ok: false as const, code: 'INTERNAL' } as never);
      }
      return orig(ch, requestId, text, rev, recips, replyToId);
    });

    fireEvent.click(sendBtn());
    expect(await screen.findByText('没发出去，字还在，可以再发一次')).toBeTruthy();
    expect(quoteBar()).toBeTruthy();
    expect(within(quoteBar()!).getByText('回复 小克')).toBeTruthy();
    expect(box().value).toBe('会失败再重试');

    fireEvent.click(await within(composer()).findByRole('button', { name: '重新发送' }));
    await waitFor(() => expect(svc.store.get('tellurion')!.at(-1)!.text).toBe('会失败再重试'));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.requestId).toBe(calls[0]!.requestId);
    expect(calls[0]!.replyToId).toBe(src.message!.id);
    expect(calls[1]!.replyToId).toBe(src.message!.id);
    await waitFor(() => expect(quoteBar()).toBeNull());
  });

  it('parallel view keeps one quote per column across maximize / restore, and sending uses that column’s replyToId', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    const codexMsg = '频道回复内容';
    const claudeMsg = '频道提问内容';
    svc.writeMessage('tellurion', 'quote-answer', codexMsg, 'desktop', { id: 'codex', name: 'Codex' });
    svc.sentRecipients.set('quote-request', ['claude']);
    svc.writeMessage('tellurion', 'quote-request', claudeMsg, 'desktop');
    const target = svc.store.get('tellurion')!.find((m) => m.text === codexMsg)!;
    const claudeTarget = svc.store.get('tellurion')!.find((m) => m.text === claudeMsg)!;
    ui();
    const claude = await waitFor(() => column('Claude'));
    const codex = await waitFor(() => column('Codex'));
    await within(codex).findByText(codexMsg, { selector: '.pv-text p' });

    // Quote in Codex's column only.
    fireEvent.click(quoteBtnOf(rowOf(codexMsg, codex)));
    expect(within(codex).getByRole('group', { name: '引用回复' })).toBeTruthy();
    expect(within(claude).queryByRole('group', { name: '引用回复' })).toBeNull();

    // Maximize Claude (Codex unmounts) and come back: Codex's quote is still there.
    fireEvent.click(within(claude).getByRole('button', { name: '放大这一栏' }));
    expect(within(claude).queryByRole('group', { name: '引用回复' })).toBeNull();
    fireEvent.click(within(claude).getByRole('button', { name: '回到并排' }));
    const codex2 = await waitFor(() => column('Codex'));
    await within(codex2).findByText(codexMsg, { selector: '.pv-text p' });
    expect(within(codex2).getByRole('group', { name: '引用回复' })).toBeTruthy();
    expect(within(codex2).getByText(`回复 ${target.authorName}`)).toBeTruthy();

    // Claude's column gets its own, different quote.
    const claude2 = await waitFor(() => column('Claude'));
    await within(claude2).findByText(claudeMsg, { selector: '.pv-text p' });
    fireEvent.click(quoteBtnOf(rowOf(claudeMsg, claude2)));
    expect(within(claude2).getByRole('group', { name: '引用回复' })).toBeTruthy();
    // Claude's message was written by the owner, so its quote names the local person (browser preview: 示例用户), not the stored 「You」.
    expect(claudeTarget.authorId).toBe('owner');
    expect(within(claude2).getByText('回复 示例用户')).toBeTruthy();
    expect(within(codex2).getByText(`回复 ${target.authorName}`)).toBeTruthy();

    // Send from Codex's column: the team channel message carries the quoted message's id.
    fireEvent.change(within(codex2).getByRole('textbox'), { target: { value: '收到，我来改' } });
    fireEvent.keyDown(within(codex2).getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(svc.store.get('tellurion')!.at(-1)!.text).toBe('收到，我来改'));
    const sent = svc.store.get('tellurion')!.at(-1)!;
    expect(sent.replyTo?.id).toBe(target.id);
    expect(sent.replyTo?.channelSeq).toBe(target.channelSeq);
    await waitFor(() => expect(within(codex2).queryByRole('group', { name: '引用回复' })).toBeNull());
    // Claude's column kept its own quote.
    expect(within(await waitFor(() => column('Claude'))).getByRole('group', { name: '引用回复' })).toBeTruthy();
  });

  it('parallel column: a quote without text keeps that column’s send button disabled', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const codex = await waitFor(() => column('Codex'));
    const msg = '频道回复内容';
    svc.writeMessage('tellurion', 'quote-answer', msg, 'desktop', { id: 'codex', name: 'Codex' });
    await within(codex).findByText(msg, { selector: '.pv-text p' });
    fireEvent.click(quoteBtnOf(rowOf(msg, codex)));
    const send = () => within(codex).getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    expect(within(codex).getByRole('group', { name: '引用回复' })).toBeTruthy();
    // Whitespace only is still "no text": disabled even with the quote up.
    fireEvent.change(within(codex).getByRole('textbox'), { target: { value: '   ' } });
    expect(send().disabled).toBe(true);
    fireEvent.change(within(codex).getByRole('textbox'), { target: { value: '收到' } });
    expect(send().disabled).toBe(false);
  });

  it('S86: the hover 「引用」 button sits inside the message card, not outside it (chat view)', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'q-inside-other', '引用钮在卡片里的测试（伙伴）', 'desktop', { id: 'claude', name: '小克' });
    svc.writeMessage('tellurion', 'q-inside-own', '引用钮在卡片里的测试（自己）', 'desktop');
    ui();
    const otherRow = await findRow('引用钮在卡片里的测试（伙伴）');
    const otherBtn = quoteBtnOf(otherRow);
    // S162: the hover actions are grouped in .msg-acts so 「引用」 and 「分享」 sit side by side;
    // the group itself is still a direct child of the card body.
    expect(otherBtn.parentElement!.classList.contains('msg-acts')).toBe(true);
    expect(otherBtn.parentElement!.parentElement!.classList.contains('script-entry')).toBe(true);
    expect(otherBtn.parentElement!.parentElement).not.toBe(otherRow);
    const ownRow = await findRow('引用钮在卡片里的测试（自己）');
    const ownBtn = quoteBtnOf(ownRow);
    expect(ownBtn.parentElement!.classList.contains('script-user')).toBe(true);
    expect(ownBtn.parentElement).not.toBe(ownRow);
  });

  it('S86: in parallel view the hover 「引用」 button sits inside the .pv-line card', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    ui();
    const claude = await waitFor(() => column('Claude'));
    const msg = '频道提问内容';
    svc.sentRecipients.set('quote-request', ['claude']);
    svc.writeMessage('tellurion', 'quote-request', msg, 'desktop');
    await within(claude).findByText(msg, { selector: '.pv-text p' });
    const btn = quoteBtnOf(rowOf(msg, claude));
    expect(btn.parentElement!.classList.contains('pv-line')).toBe(true);
    expect(btn.parentElement!.parentElement!.classList.contains('msg-row')).toBe(true);
  });

  it('focusMessage on a direct channel that is not on screen routes back to its team in parallel view', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    ui();
    // Waiting for the feed means useTeams has loaded the channel list focusMessage looks at.
    await screen.findByText(/后端第一版已提交/);
    const seen: OpenTeamRequest[] = [];
    const off = onOpenTeam((req) => seen.push(req));
    // Not loaded (no [data-channel] node for that thread in chat view): must reopen via openTeam.
    act(() => {
      expect(focusMessage('d-tellurion-codex', 99999)).toBe(false);
    });
    off();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ channelId: 'tellurion', view: 'parallel', focus: { channelId: 'd-tellurion-codex', channelSeq: 99999 } });
  });
});
