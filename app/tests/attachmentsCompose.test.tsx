import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import {
  attachmentKindOf,
  fileNameExt,
  setAttachmentBridge,
  type AttachmentBridge,
  type AttachmentRef,
} from '@/lib/attachments';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const ref = (token: string, name: string, size = 1024): AttachmentRef => ({
  token,
  name,
  ext: fileNameExt(name),
  size,
  kind: attachmentKindOf(name),
});

/** Fake attachment bridge: picks from a queue, addFile makes a token from the file name, discard is recorded. */
function fakeBridge(picks: AttachmentRef[][] = []) {
  const queue = [...picks];
  const discarded: string[] = [];
  const bridge: AttachmentBridge = {
    pick: vi.fn(async () => {
      const data = queue.shift();
      return data ? { ok: true as const, data } : { ok: false as const, code: 'CANCELLED' };
    }),
    addFile: vi.fn(async (file: File) => ({
      ok: true as const,
      data: ref(`tok-${file.name}`, file.name, file.size),
    })),
    discard: vi.fn(async (token: string) => {
      discarded.push(token);
      return { ok: true as const, data: { discarded: true } };
    }),
  };
  return { bridge, discarded };
}

const teamUi = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const homeUi = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
const box = () => document.querySelector('.team-composer textarea') as HTMLTextAreaElement;
// Chips inside the composers only (messages in the feed also show read-only chips since S68).
const COMPOSER_CHIPS = '.team-composer .att-chip .att-chip-name, .pv-foot .att-chip .att-chip-name, .spotlight-box .att-chip .att-chip-name';
const chipNames = (scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLElement>(COMPOSER_CHIPS)).map((el) => el.textContent);

let svc: MemoryService;

describe('Attachments in the composers (S65)', () => {
  beforeEach(() => {
    // S96: attachment lists now live in a per-scope module store — drop them between tests (like a fresh page).
    resetAttachmentDrafts();
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('TeamScreen: picking files shows the chip list; × removes one and calls discard', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge, discarded } = fakeBridge([[ref('tok-1', '设计稿.docx', 3_400), ref('tok-2', '报价.xlsx', 12_000)]]);
    setAttachmentBridge(bridge);
    teamUi();

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['设计稿.docx', '报价.xlsx']));
    expect(document.querySelector('.team-composer .att-chips')!.getAttribute('aria-label')).toBe('附件列表');

    fireEvent.click(screen.getByRole('button', { name: '移除 设计稿.docx' }));
    expect(chipNames()).toEqual(['报价.xlsx']);
    expect(discarded).toEqual(['tok-1']);
  });

  it('TeamScreen: sending with only attachments passes the tokens and clears the list without calling discard', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge, discarded } = fakeBridge([[ref('tok-1', '设计稿.docx')]]);
    setAttachmentBridge(bridge);
    const calls: unknown[][] = [];
    const orig = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      calls.push(args);
      return orig(...args);
    });
    teamUi();

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['设计稿.docx']));
    const send = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);

    fireEvent.click(send);
    await waitFor(() => expect(calls).toHaveLength(1));
    // channelId, requestId, text, draftRevision, recipientIds, replyToId, attachmentTokens
    expect(calls[0]![2]).toBe('');
    expect(calls[0]![6]).toEqual(['tok-1']);
    expect(svc.sentAttachments.get(calls[0]![1] as string)).toEqual(['tok-1']);

    await waitFor(() => expect(chipNames()).toEqual([]));
    expect(document.querySelector('.team-composer .att-chips')).toBeNull();
    expect(discarded).toEqual([]);
    expect(box().value).toBe('');
  });

  it('TeamScreen: text plus attachments keeps the text and still carries the tokens', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge } = fakeBridge([[ref('tok-1', '设计稿.docx')]]);
    setAttachmentBridge(bridge);
    teamUi();

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['设计稿.docx']));
    fireEvent.change(box(), { target: { value: '请看这份设计稿' } });
    fireEvent.keyDown(box(), { key: 'Enter' });

    await waitFor(() => expect(svc.store.get('tellurion')!.at(-1)!.text).toBe('请看这份设计稿'));
    await waitFor(() => expect(chipNames()).toEqual([]));
    // The mock service recorded the tokens against the request that carried the text.
    expect(Array.from(svc.sentAttachments.values()).filter((t) => t !== null)).toEqual([['tok-1']]);
  });

  it('TeamScreen: a failed send keeps the attachments, and retrying reuses the same tokens and requestId', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge, discarded } = fakeBridge([[ref('tok-1', '设计稿.docx')]]);
    setAttachmentBridge(bridge);
    const calls: Array<{ requestId: string; tokens: string[] | null | undefined }> = [];
    const orig = svc.send.bind(svc);
    let failOnce = true;
    vi.spyOn(svc, 'send').mockImplementation((ch, requestId, text, rev, recips, replyToId, tokens) => {
      calls.push({ requestId, tokens: tokens ?? null });
      if (failOnce) {
        failOnce = false;
        return Promise.resolve({ ok: false as const, code: 'INTERNAL' } as never);
      }
      return orig(ch, requestId, text, rev, recips, replyToId, tokens);
    });
    teamUi();

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['设计稿.docx']));
    fireEvent.change(box(), { target: { value: '带附件会失败' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    expect(await screen.findByText('没发出去，字还在，可以再发一次')).toBeTruthy();
    expect(chipNames()).toEqual(['设计稿.docx']);
    expect(discarded).toEqual([]);
    expect(box().value).toBe('带附件会失败');

    fireEvent.click(await screen.findByRole('button', { name: '重新发送' }));
    await waitFor(() => expect(svc.store.get('tellurion')!.at(-1)!.text).toBe('带附件会失败'));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.requestId).toBe(calls[0]!.requestId);
    expect(calls[0]!.tokens).toEqual(['tok-1']);
    expect(calls[1]!.tokens).toEqual(['tok-1']);
    await waitFor(() => expect(chipNames()).toEqual([]));
    expect(discarded).toEqual([]);
  });

  it('TeamScreen: dropping files and pasting files both add attachments', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge } = fakeBridge();
    setAttachmentBridge(bridge);
    teamUi();
    await screen.findByRole('button', { name: '附件' });

    const composer = document.querySelector('.team-composer') as HTMLElement;
    const dropped = new File(['hello'], '拖进来的.txt', { type: 'text/plain' });
    fireEvent.dragEnter(composer, { dataTransfer: { types: ['Files'], files: [] } });
    expect(composer.classList.contains('att-drop-over')).toBe(true);
    fireEvent.dragLeave(composer, { dataTransfer: { types: ['Files'], files: [dropped] } });
    expect(composer.classList.contains('att-drop-over')).toBe(false);

    fireEvent.drop(composer, { dataTransfer: { types: ['Files'], files: [dropped] } });
    await waitFor(() => expect(chipNames()).toEqual(['拖进来的.txt']));

    const pasted = new File(['world'], '贴上的.md', { type: 'text/markdown' });
    fireEvent.paste(box(), { clipboardData: { files: [pasted] } });
    await waitFor(() => expect(chipNames()).toEqual(['拖进来的.txt', '贴上的.md']));
    expect(bridge.addFile).toHaveBeenCalledTimes(2);
  });

  it('parallel view: each column keeps its own attachment list across maximize / restore and sends its own tokens', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    const { bridge, discarded } = fakeBridge([[ref('tok-codex', '给龙娘的.pdf')], [ref('tok-claude', '给小克.png')]]);
    setAttachmentBridge(bridge);
    const calls: unknown[][] = [];
    const orig = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      calls.push(args);
      return orig(...args);
    });
    teamUi();

    const claude = await waitFor(() => screen.getByRole('region', { name: 'Claude' }));
    const codex = await waitFor(() => screen.getByRole('region', { name: 'Codex' }));
    const codexMsg = '检查完了：其他窗口的请求会被拦，尺寸限制有效。建议关闭改成隐藏，展开时整块留在屏幕内。';
    await within(codex).findByText(codexMsg, { selector: '.pv-text p' });

    // Attach only in Codex's column.
    fireEvent.click(within(codex).getByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames(codex)).toEqual(['给龙娘的.pdf']));
    expect(chipNames(claude)).toEqual([]);

    // Maximize Claude (Codex unmounts) and come back: Codex's attachments are still there.
    fireEvent.click(within(claude).getByRole('button', { name: '放大这一栏' }));
    fireEvent.click(within(claude).getByRole('button', { name: '回到并排' }));
    const codex2 = await waitFor(() => screen.getByRole('region', { name: 'Codex' }));
    await within(codex2).findByText(codexMsg, { selector: '.pv-text p' });
    expect(chipNames(codex2)).toEqual(['给龙娘的.pdf']);

    // Claude's column gets its own attachment.
    const claude2 = await waitFor(() => screen.getByRole('region', { name: 'Claude' }));
    fireEvent.click(within(claude2).getByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames(claude2)).toEqual(['给小克.png']));
    expect(chipNames(codex2)).toEqual(['给龙娘的.pdf']);

    // Attachment-only send from Codex's column goes to Codex's direct channel with that column's token.
    const codexSend = within(codex2).getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(codexSend.disabled).toBe(false);
    fireEvent.click(codexSend);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]![0]).toBe('tellurion');
    expect(calls[0]![4]).toEqual(['codex']);
    expect(calls[0]![2]).toBe('');
    expect(calls[0]![6]).toEqual(['tok-codex']);
    await waitFor(() => expect(chipNames(codex2)).toEqual([]));

    // Claude's column kept its own attachment.
    expect(chipNames(await waitFor(() => screen.getByRole('region', { name: 'Claude' })))).toEqual(['给小克.png']);
    expect(discarded).toEqual([]);
  });

  it('HomeScreen: the attach button is the real AttachButton — hidden without a bridge, picks and sends with tokens when there is one', async () => {
    // No bridge yet: no attach button at all.
    const first = homeUi();
    await screen.findByRole('button', { name: /开始协作/ });
    expect(screen.queryByRole('button', { name: '附件' })).toBeNull();
    first.unmount();

    const { bridge, discarded } = fakeBridge([[ref('tok-home', '首页附件.docx')]]);
    setAttachmentBridge(bridge);
    const calls: unknown[][] = [];
    const orig = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      calls.push(args);
      return orig(...args);
    });
    homeUi();

    const select = document.querySelector('.dest-pick select') as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    const teamId = select.options[1]!.value;
    fireEvent.change(select, { target: { value: teamId } });

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['首页附件.docx']));
    const send = screen.getByRole('button', { name: /开始协作/ }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]![0]).toBe(teamId);
    expect(calls[0]![2]).toBe('');
    expect(calls[0]![6]).toEqual(['tok-home']);
    await waitFor(() => expect(chipNames()).toEqual([]));
    expect((document.querySelector('.spotlight-box textarea') as HTMLTextAreaElement).value).toBe('');
    expect(discarded).toEqual([]);
  });

  it('S394 sends attachments to the typed recipient in the newly created team', async () => {
    const { bridge } = fakeBridge([[ref('tok-home', '首页附件.docx')]]);
    setAttachmentBridge(bridge);
    const sent = vi.spyOn(svc, 'send');
    homeUi();
    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['首页附件.docx']));
    fireEvent.change(document.querySelector('.spotlight-box textarea')!, { target: { value: '@Claude 检查' } });
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
    const req = svc.createTeamRequests[0]!;
    expect(req.memberIds).toHaveLength(4);
    const call = sent.mock.calls[0]!;
    expect(call[0]).toBe(svc.channelList.find(c => c.kind === 'team' && c.id.startsWith('t-'))?.id);
    expect(call[4]).toEqual(['claude']);
    expect(call[6]).toEqual(['tok-home']);
  });

  it('HomeScreen: with attachments a new team (no destination picked) creates the team, then sends the first message with tokens', async () => {
    const { bridge, discarded } = fakeBridge([[ref('tok-home', '首页附件.docx')]]);
    setAttachmentBridge(bridge);
    const createCalls: unknown[][] = [];
    const origCreate = svc.createTeam.bind(svc);
    vi.spyOn(svc, 'createTeam').mockImplementation((...args) => {
      createCalls.push(args);
      return origCreate(...args);
    });
    const sendCalls: unknown[][] = [];
    const origSend = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      sendCalls.push(args);
      return origSend(...args);
    });
    homeUi();

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(chipNames()).toEqual(['首页附件.docx']));
    // S96: attachments no longer block a new team — the button stays enabled and the flow is two steps.
    const send = screen.getByRole('button', { name: /开始协作/ }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.change(document.querySelector('.spotlight-box textarea')!, { target: { value: '新团队第一则' } });
    fireEvent.click(send);

    await waitFor(() => expect(sendCalls).toHaveLength(1));
    expect(createCalls).toHaveLength(1);
    // Step 1: createTeam({..., firstMessage: null}) — no text rides on createTeam this time.
    const created = createCalls[0]![0] as { requestId: string; firstMessage: unknown };
    expect(created.firstMessage).toBeNull();
    // Step 2: the normal svc:send uses the SAME requestId and carries the tokens.
    expect(sendCalls[0]![1]).toBe(created.requestId);
    expect(sendCalls[0]![2]).toBe('新团队第一则');
    expect(sendCalls[0]![6]).toEqual(['tok-home']);
    expect(svc.sentAttachments.get(sendCalls[0]![1] as string)).toEqual(['tok-home']);
    await waitFor(() => expect(chipNames()).toEqual([]));
    expect((document.querySelector('.spotlight-box textarea') as HTMLTextAreaElement).value).toBe('');
    expect(discarded).toEqual([]);
  });

  it('HomeScreen: dropping and pasting files add attachments', async () => {
    const { bridge } = fakeBridge();
    setAttachmentBridge(bridge);
    homeUi();
    await screen.findByRole('button', { name: '附件' });
    const boxEl = document.querySelector('.spotlight-box') as HTMLElement;
    fireEvent.drop(boxEl, {
      dataTransfer: { types: ['Files'], files: [new File(['a'], '首页拖放.txt', { type: 'text/plain' })] },
    });
    await waitFor(() => expect(chipNames()).toEqual(['首页拖放.txt']));
    fireEvent.paste(document.querySelector('.spotlight-box textarea')!, {
      clipboardData: { files: [new File(['b'], '首页粘贴.md', { type: 'text/markdown' })] },
    });
    await waitFor(() => expect(chipNames()).toEqual(['首页拖放.txt', '首页粘贴.md']));
  });

  it('mock service send: attachments alone are allowed, nothing at all and more than 5 stay INVALID', async () => {
    const empty = await svc.send('tellurion', 'att-1', '', null, null, null, null);
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe('INVALID');
    const emptyList = await svc.send('tellurion', 'att-2', '   ', null, null, null, []);
    expect(emptyList.ok).toBe(false);

    const onlyAttachments = await svc.send('tellurion', 'att-3', '', null, null, null, ['tok-1']);
    expect(onlyAttachments.ok).toBe(true);
    expect(svc.sentAttachments.get('att-3')).toEqual(['tok-1']);
    expect(svc.store.get('tellurion')!.at(-1)!.text).toBe('');

    const withText = await svc.send('tellurion', 'att-4', '有字有附件', null, null, null, ['tok-1', 'tok-2']);
    expect(withText.ok).toBe(true);
    expect(svc.sentAttachments.get('att-4')).toEqual(['tok-1', 'tok-2']);

    const tooMany = await svc.send('tellurion', 'att-5', '太多附件', null, null, null, ['1', '2', '3', '4', '5', '6']);
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.code).toBe('INVALID');

    const badToken = await svc.send('tellurion', 'att-6', '空白 token', null, null, null, ['  ']);
    expect(badToken.ok).toBe(false);
  });
});
