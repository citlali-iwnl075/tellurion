// S182 (#27): 「重开时检查未送达讯息」——重开后输入框空着、上一轮送出又被中断时，
// 从历史里找到本人那条触发消息，在输入框上方提示「上次发送被中断了，可以重送」；
// 按「放回输入框」只把原文放回并聚焦，不自动送出，也不覆盖已打的字。
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import {
  dismissResendNotice,
  interruptedSendOf,
  isResendDismissed,
  newestInterrupted,
  rememberUserStopped,
  resentSendOf,
  wasUserStopped,
} from '@/lib/interruptedResend';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import type { DirectActivity, Message } from '../../protocol/index';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });
// S410: the notice names the partner and the reason; it offers the text back next to 「接着做」.
const HINT = /的工作中断了：原因不明/;
const ACTION = '放回输入框';

const message = (over: Partial<Message> = {}): Message => ({
  id: 'm1',
  channelId: 'c',
  channelSeq: 1,
  authorId: 'owner',
  authorName: 'You',
  avatar: '',
  deviceId: 'desktop',
  text: '请整理一下部署步骤',
  createdAt: 1,
  requestId: 'r1',
  ...over,
});

const activity = (over: Partial<DirectActivity> = {}): DirectActivity => ({
  channelId: 'c',
  partnerId: 'claude',
  seq: 5,
  runId: 'run-1',
  messageId: 'm1',
  phase: 'interrupted',
  queued: 0,
  busySince: null,
  thinkingSeconds: 0,
  steps: [],
  ...over,
});

const interruptedTeamActivity = (messageId: string) => ({
  runId: 'run-tr',
  messageId,
  phase: 'interrupted' as const,
  queued: 0,
  queue: [],
  busySince: null,
  thinkingSeconds: 0,
  steps: [],
});

describe('interrupted resend helpers (S182)', () => {
  it('returns the user message that started an interrupted run', () => {
    expect(interruptedSendOf(activity(), [message()])).toEqual({ messageId: 'm1', text: '请整理一下部署步骤' });
  });

  it('ignores other authors, idle/running runs, a missing message and blank text', () => {
    expect(interruptedSendOf(activity(), [message({ authorId: 'claude', authorName: '小克' })])).toBeNull();
    expect(interruptedSendOf(activity({ phase: 'running' }), [message()])).toBeNull();
    expect(interruptedSendOf(activity({ phase: 'idle', messageId: null }), [message()])).toBeNull();
    expect(interruptedSendOf(activity({ messageId: 'gone' }), [message()])).toBeNull();
    expect(interruptedSendOf(activity(), [message({ text: '   ' })])).toBeNull();
    expect(interruptedSendOf(null, [message()])).toBeNull();
  });

  it('ignores typed messages such as summary requests', () => {
    for (const kind of ['summary_request', 'summary', 'cron', 'system']) {
      expect(interruptedSendOf(activity(), [message({ kind })])).toBeNull();
    }
  });

  it('remembers messages the user stopped on purpose, and closed notices, for good', () => {
    rememberUserStopped(['m-stop', '  ', null, undefined, '']);
    expect(wasUserStopped('m-stop')).toBe(true);
    expect(wasUserStopped('m-other')).toBe(false);
    dismissResendNotice('m-closed');
    expect(isResendDismissed('m-closed')).toBe(true);
    expect(isResendDismissed('m-other')).toBe(false);
    // Corrupt storage is tolerated and does not throw.
    localStorage.setItem('tellurion.userStopped', '{bad json');
    localStorage.setItem('tellurion.resendDismissed', '{"not":"an array"}');
    expect(wasUserStopped('m-stop')).toBe(false);
    expect(isResendDismissed('m-closed')).toBe(false);
    // The list is capped so it cannot grow without bound.
    rememberUserStopped(Array.from({ length: 260 }, (_, i) => `cap-${i}`));
    expect(wasUserStopped('cap-259')).toBe(true);
    expect(wasUserStopped('cap-0')).toBe(false);
  });

  it('picks the newest interrupted run with a trigger message', () => {
    const newest = newestInterrupted([
      activity({ partnerId: 'claude', seq: 3, messageId: 'm-old' }),
      activity({ partnerId: 'codex', seq: 9, messageId: 'm-new' }),
      activity({ partnerId: 'gemini', seq: 12, messageId: 'm-lost', phase: 'running' }),
      activity({ partnerId: 'deepseek', seq: 20, messageId: null }),
      null,
      undefined,
    ]);
    expect(newest?.seq).toBe(9);
    expect(newest?.messageId).toBe('m-new');
    expect(newestInterrupted([activity({ phase: 'idle' }), null])).toBeNull();
  });

  it('finds the newer sent-again message for the same recipient + text (S188)', () => {
    const target = { messageId: 'm1', text: '请整理一下部署步骤' };
    const again = message({ id: 'm2', channelSeq: 4, createdAt: 4, requestId: 'r2' });
    expect(resentSendOf(target, [message(), again])?.id).toBe('m2');
    // Newest wins; surrounding spaces do not matter.
    const third = message({ id: 'm3', channelSeq: 7, createdAt: 7, requestId: 'r3', text: ' 请整理一下部署步骤 ' });
    expect(resentSendOf(target, [message(), again, third])?.id).toBe('m3');
    // Only messages after the interrupted one count (an older equal text is not a resend).
    const older = message({ id: 'm0', channelSeq: 0, createdAt: 0, requestId: 'r0' });
    expect(resentSendOf(target, [older, message()])).toBeNull();
    // Same channel sequence falls back to createdAt.
    expect(resentSendOf(target, [message({ createdAt: 1 }), message({ id: 'm2', channelSeq: 1, createdAt: 9, requestId: 'r2' })])?.id).toBe('m2');
    // Different text, other author, other channel, typed messages and a missing original do not count.
    expect(resentSendOf(target, [message(), message({ id: 'm2', channelSeq: 4, text: '别的消息', requestId: 'r2' })])).toBeNull();
    expect(resentSendOf(target, [message(), message({ id: 'm2', channelSeq: 4, authorId: 'claude', requestId: 'r2' })])).toBeNull();
    expect(resentSendOf(target, [message(), message({ id: 'm2', channelId: 'other', channelSeq: 4, requestId: 'r2' })])).toBeNull();
    expect(resentSendOf(target, [message(), message({ id: 'm2', channelSeq: 4, kind: 'summary', requestId: 'r2' })])).toBeNull();
    expect(resentSendOf({ messageId: 'gone', text: '请整理一下部署步骤' }, [message()])).toBeNull();
  });
});

describe('reopened team room offers the interrupted send back (S182)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('shows the notice, puts the text back into the empty box on click, and never auto-sends', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    const before = (await svc.messages('tellurion', null, 500)).data.items.length;
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-182', '请整理一下部署步骤', 'desktop');
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trig.message!.id));
    });
    expect(await screen.findByText(HINT)).toBeTruthy();
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(box.value).toBe('');
    // No message was sent just by showing the notice.
    expect((await svc.messages('tellurion', null, 500)).data.items.length).toBe(before + 1);

    fireEvent.click(screen.getByRole('button', { name: ACTION }));
    await waitFor(() => expect(box.value).toBe('请整理一下部署步骤'));
    expect(screen.queryByText(HINT)).toBeNull();
    expect(document.activeElement).toBe(box);
    await waitFor(() => expect(svc.drafts.get('tellurion')?.text).toBe('请整理一下部署步骤'));
    // Putting the text back does not send anything either.
    expect((await svc.messages('tellurion', null, 500)).data.items.length).toBe(before + 1);
  });

  it('keeps what the user already typed and shows no notice', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '我正在打别的' } });
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-182-b', '请整理一下部署步骤', 'desktop');
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trig.message!.id));
    });
    await waitFor(() => expect(document.querySelector('.team-live-row[data-partner="claude"]')?.textContent).toContain('上一个任务被中断了'));
    expect(screen.queryByText(HINT)).toBeNull();
    expect(box.value).toBe('我正在打别的');
  });

  it('offers to continue, but no text to put back, when someone else started the interrupted run', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-182-c', '小克自己跑的', 'desktop', { id: 'claude', name: '小克' });
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trig.message!.id));
    });
    await waitFor(() => expect(document.querySelector('.team-live-row[data-partner="claude"]')?.textContent).toContain('上一个任务被中断了'));
    expect(screen.getByText(HINT)).toBeTruthy();
    expect(screen.queryByRole('button', { name: ACTION })).toBeNull();
  });

  it('lets the user close the notice, and keeps it closed after reopening', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    let trigId = '';
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-182-d', '请整理一下部署步骤', 'desktop');
      trigId = trig.message!.id;
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trigId));
    });
    expect(await screen.findByText(HINT)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }));
    await waitFor(() => expect(screen.queryByText(HINT)).toBeNull());
    expect(isResendDismissed(trigId)).toBe(true);
    expect(wasUserStopped(trigId)).toBe(false);
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');

    // Reopening the app (fresh drafts, same localStorage) never shows that notice again.
    cleanup();
    resetDrafts();
    ui();
    await waitFor(() => expect(document.querySelector('.team-live-row[data-partner="claude"]')?.textContent).toContain('上一个任务被中断了'));
    expect(screen.queryByText(HINT)).toBeNull();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('shows no notice for a run the user stopped on purpose', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    let trigId = '';
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-182-e', '请整理一下部署步骤', 'desktop');
      trigId = trig.message!.id;
      rememberUserStopped([trigId]);
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trigId));
    });
    await waitFor(() => expect(document.querySelector('.team-live-row[data-partner="claude"]')?.textContent).toContain('上一个任务被中断了'));
    expect(wasUserStopped(trigId)).toBe(true);
    expect(screen.queryByText(HINT)).toBeNull();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('remembers what「全部停下」interrupted (team and one-on-one lanes), so reopening shows no notice', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    let teamMsg = '';
    let laneMsg = '';
    act(() => {
      teamMsg = svc.writeMessage('tellurion', 'trig-182-f', '请整理一下部署步骤', 'desktop').message!.id;
      laneMsg = svc.writeMessage('d-tellurion-claude', 'trig-182-g', '单独问小克的一件事', 'desktop').message!.id;
      svc.setTeamActivity('tellurion', 'claude', {
        runId: 'run-t182',
        messageId: teamMsg,
        phase: 'running',
        queued: 0,
        queue: [],
        busySince: Date.now(),
        thinkingSeconds: 0,
        steps: [],
      });
      svc.setActivity('d-tellurion-claude', { runId: 'run-l182', messageId: laneMsg, phase: 'running', queued: 0, queue: [], busySince: Date.now() });
    });
    const btn = document.querySelector('.team-top .stop-team-btn') as HTMLButtonElement;
    await waitFor(() => expect(btn.disabled).toBe(false));
    fireEvent.click(btn);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部停下' }));
    await waitFor(() => expect(svc.stopTeamCalls).toEqual(['tellurion']));
    await waitFor(() => expect(wasUserStopped(teamMsg)).toBe(true));
    expect(wasUserStopped(laneMsg)).toBe(true);

    // Reopen: even if the interrupted activity still names the message, nothing is offered back.
    cleanup();
    resetDrafts();
    act(() => {
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(teamMsg));
    });
    ui();
    await waitFor(() => expect(document.querySelector('.team-live-row[data-partner="claude"]')?.textContent).toContain('上一个任务被中断了'));
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('keeps the notice hidden after the text is sent again, even while the old activity stays interrupted (S188)', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-188-a', '请整理一下部署步骤', 'desktop');
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trig.message!.id));
    });
    expect(await screen.findByText(HINT)).toBeTruthy();
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: ACTION }));
    await waitFor(() => expect(box.value).toBe('请整理一下部署步骤'));
    expect(screen.queryByText(HINT)).toBeNull();

    // The user sends the restored text again; the team-channel send leaves the partner's
    // activity on the old interrupted run, yet this round is now in history.
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.value).toBe(''));
    const items = (await svc.messages('tellurion', null, 500)).data.items;
    expect(items.at(-1)!.text).toBe('请整理一下部署步骤');
    await waitFor(() => expect(screen.queryByText(HINT)).toBeNull());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it('offers the notice again while the resend is not visible in history (S188)', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-188-b', '请整理一下部署步骤', 'desktop');
      svc.setTeamActivity('tellurion', 'claude', interruptedTeamActivity(trig.message!.id));
    });
    expect(await screen.findByText(HINT)).toBeTruthy();
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: ACTION }));
    await waitFor(() => expect(box.value).toBe('请整理一下部署步骤'));
    expect(screen.queryByText(HINT)).toBeNull();

    // The box is emptied without a sent message reaching history → the notice may show again.
    fireEvent.change(box, { target: { value: '' } });
    expect(await screen.findByText(HINT)).toBeTruthy();
    // A newer message from me with a different text is not this round.
    act(() => {
      svc.writeMessage('tellurion', 'trig-188-c', '另一件事', 'desktop');
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(HINT)).toBeTruthy();
  });
});

describe('reopened parallel column offers the interrupted send back (S182)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime(), { interrupted: true });
    svc.teamActivities.clear();
    setServiceBridge(svc);
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('shows the notice in the interrupted column and fills that column box only', async () => {
    const page = await svc.messages('d-tellurion-claude', null, 50);
    const mine = [...page.data.items].reverse().find((m) => m.authorId === 'owner' && m.text.trim() !== '')!;
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText(HINT);
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    expect(box.value).toBe('');
    // Other columns have no interrupted run, so no notice.
    const codex = await waitFor(() => column('Codex'));
    expect(within(codex).queryByText(HINT)).toBeNull();

    fireEvent.click(within(claude).getByRole('button', { name: ACTION }));
    await waitFor(() => expect(box.value).toBe(mine.text));
    expect(within(claude).queryByText(HINT)).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it('same-session interrupt still restores the text directly, without the notice', async () => {
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    svc.teamActivities.clear();
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    await within(within(claude).getByRole('log')).findByText('把 Token 战绩页做出来，四个分页都要有。');
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '帮我写一个火箭发射模拟器' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await within(within(claude).getByRole('log')).findByText('帮我写一个火箭发射模拟器')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe(''));
    const sent = (await svc.messages('tellurion', null, 50)).data.items.at(-1)!;
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'completed', queued: 0, queue: [], runId: null, busySince: null });
      svc.setTeamActivity('tellurion', 'claude', { runId: 'run-claude-9', messageId: sent.id, phase: 'running', queued: 0, queue: [], busySince: Date.now() });
      svc.partialTexts.set('run-claude-9', '火箭已经升空。');
    });
    fireEvent.click(await within(claude).findByRole('button', { name: '中断' }));
    expect(await within(within(claude).getByRole('log')).findByText('火箭已经升空。')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe('帮我写一个火箭发射模拟器'));
    expect(within(claude).queryByText(HINT)).toBeNull();
  });

  it('lets the user close the column notice, and keeps it closed after reopening', async () => {
    const before = await svc.activity('d-tellurion-claude');
    const id = before.ok ? before.data.messageId : null;
    expect(id).toBeTruthy();
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText(HINT);
    fireEvent.click(within(claude).getByRole('button', { name: '关闭提示' }));
    await waitFor(() => expect(within(claude).queryByText(HINT)).toBeNull());
    expect(isResendDismissed(id!)).toBe(true);
    expect((within(claude).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');

    cleanup();
    resetDrafts();
    ui();
    const again = await waitFor(() => column('Claude'));
    await within(again).findByText('已中断 · 原因不明');
    expect(within(again).queryByText(HINT)).toBeNull();
    expect((within(again).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('shows no column notice for a run the user stopped on purpose', async () => {
    const before = await svc.activity('d-tellurion-claude');
    const id = before.ok ? before.data.messageId : null;
    expect(id).toBeTruthy();
    rememberUserStopped([id]);
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('已中断 · 你按了停止');
    expect(within(claude).queryByText(HINT)).toBeNull();
    expect((within(claude).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
    // The other columns are untouched.
    const codex = await waitFor(() => column('Codex'));
    expect(within(codex).queryByText(HINT)).toBeNull();
  });

  it('interrupting a column by hand marks it as a user stop, so reopening never offers it back', async () => {
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    svc.teamActivities.clear();
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    await within(within(claude).getByRole('log')).findByText('把 Token 战绩页做出来，四个分页都要有。');
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '帮我写一个火箭发射模拟器' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await within(within(claude).getByRole('log')).findByText('帮我写一个火箭发射模拟器')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe(''));
    const sent = (await svc.messages('tellurion', null, 50)).data.items.at(-1)!;
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'completed', queued: 0, queue: [], runId: null, busySince: null });
      svc.setTeamActivity('tellurion', 'claude', { runId: 'run-claude-9', messageId: sent.id, phase: 'running', queued: 0, queue: [], busySince: Date.now() });
      svc.partialTexts.set('run-claude-9', '火箭已经升空。');
    });
    fireEvent.click(await within(claude).findByRole('button', { name: '中断' }));
    expect(await within(within(claude).getByRole('log')).findByText('火箭已经升空。')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe('帮我写一个火箭发射模拟器'));
    await waitFor(() => expect(wasUserStopped(sent.id)).toBe(true));

    // Reopen the app with an empty box: the draft did not survive, only localStorage and the
    // interrupted activity (still naming the message) did — and nothing is offered back.
    cleanup();
    resetDrafts();
    await new Promise((r) => setTimeout(r, 30));
    svc.drafts.delete('d-tellurion-claude');
    localStorage.removeItem('tellurion.draft.ch-d-tellurion-claude');
    ui();
    const again = await waitFor(() => column('Claude'));
    await within(again).findByText('已中断 · 你按了停止');
    expect(within(again).queryByText(HINT)).toBeNull();
    expect((within(again).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps the column notice hidden after the interrupted text is sent again (S188)', async () => {
    const before = await svc.activity('d-tellurion-claude');
    const id = before.ok ? before.data.messageId : null;
    expect(id).toBeTruthy();
    const original = (await svc.messages('d-tellurion-claude', null, 50)).data.items.find((m) => m.id === id)!;
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText(HINT);
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.click(await within(claude).findByRole('button', { name: ACTION }));
    await waitFor(() => expect(box.value).toBe(original.text));
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(box.value).toBe(''));
    const sent = (await svc.messages('tellurion', null, 50)).data.items.at(-1)!;
    expect(sent.id).not.toBe(id);
    expect(sent.text.trim()).toBe(original.text.trim());
    // Even if the lane's activity still names the old interrupted run, the sent-again round is
    // already in history → the old notice never comes back.
    act(() => {
      svc.setTeamActivity('tellurion', 'claude', { phase: 'completed', queued: 0, queue: [] });
      svc.setActivity('d-tellurion-claude', { ...(before.ok ? before.data : {}), runId: 'run-claude-old', messageId: id, phase: 'interrupted', queued: 0, queue: [], busySince: null });
    });
    await within(claude).findByText('已中断 · 原因不明');
    await new Promise((r) => setTimeout(r, 20));
    expect(within(claude).queryByText(HINT)).toBeNull();
  });
});
