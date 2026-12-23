// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DraftBoxRunner } from '@/components/DraftBox';
import { I18nProvider } from '@/i18n';
import { setAttachmentBridge } from '@/lib/attachments';
import { changeHeld, editHeld, holdDraft, moveHeld, removeHeld, resetDraftBox, sendHeldNow, sendWhenIdle, type Held } from '@/lib/draftBox';
import { resetDrafts } from '@/lib/drafts';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { createDemoService } from '@/mock/memoryService';
import { TeamScreen } from '@/screens/TeamScreen';

const words = { intro: (n: number) => `${n} notes`, quote: (a: string, x: string) => `> ${a}: ${x}` };
const draft = (text: string, to = ['codex'], more: Partial<Held> = {}) => ({ text, to, names: [], quote: null, files: [], ...more });
const stored = () => (JSON.parse(localStorage.getItem('tellurion.box.c') ?? '{"items":[]}') as { items: Held[]; out?: { requestId: string } });
const texts = () => stored().items.map((i) => i.text);

beforeEach(() => { localStorage.clear(); resetDraftBox(); });
afterEach(() => { cleanup(); setServiceBridge(undefined); setAttachmentBridge(null); });

function fake(busy: string[] = []) {
  const state = { busy, sent: [] as unknown[][], answer: null as null | object, found: null as null | object };
  const bridge = {
    activities: async () => ({ ok: true, data: state.busy.map((partnerId) => ({ partnerId, phase: 'running', queued: 0 })) }),
    send: vi.fn(async (...args: unknown[]) => { state.sent.push(args); return state.answer ?? { ok: true, data: {} }; }),
    sentMessage: vi.fn(async () => ({ ok: true, data: state.found })),
  } as unknown as ServiceBridge;
  return { state, bridge };
}

describe('draft box (S482)', () => {
  it('waits for every recipient, then sends one merged message', async () => {
    const { state, bridge } = fake(['codex']);
    holdDraft('c', draft('one', ['codex', 'claude'], { quote: { id: 'q', authorName: 'A', text: 'old' } }));
    holdDraft('c', draft('two', ['claude', 'codex']));
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent).toHaveLength(0);
    state.busy = [];
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]![2]).toBe('2 notes\n\n[1/2]\n> A: old\none\n\n[2/2]\ntwo');
    expect(stored().items).toHaveLength(0);
  });

  it('a single draft keeps its text, names and real quote; another group waits its turn', async () => {
    const { state, bridge } = fake(['claude']);
    holdDraft('c', draft('for claude', ['claude']));
    holdDraft('c', draft('hi', ['codex'], { names: ['@Codex'], quote: { id: 'q', authorName: 'A', text: 'old', excerpt: 'ol' } }));
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent[0]!.slice(2)).toEqual(['@Codex hi', null, ['codex'], 'q', null, 'ol']);
    expect(texts()).toEqual(['for claude']);
  });

  it('never sends twice: an unclear answer is looked up by the same request id', async () => {
    const { state, bridge } = fake();
    state.answer = { ok: false, code: 'TIMEOUT' };
    holdDraft('c', draft('once'));
    await sendWhenIdle(bridge, 'c', words);
    const id = stored().out!.requestId;
    removeHeld('c', stored().items[0]!.id); // locked while it may be on its way
    expect(texts()).toEqual(['once']);
    resetDraftBox(); // restart
    state.found = { id: 'e' };
    await sendWhenIdle(bridge, 'c', words);
    expect(bridge.sentMessage).toHaveBeenCalledWith('c', id);
    expect(state.sent).toHaveLength(1);
    expect(texts()).toEqual([]);
  });

  it('a message that did not arrive keeps its request id and waits until the partner is idle (S484)', async () => {
    const { state, bridge } = fake();
    state.answer = { ok: false, code: 'TIMEOUT' };
    holdDraft('c', draft('once'));
    expect(await sendWhenIdle(bridge, 'c', words)).toBe(true);
    const id = stored().out!.requestId;
    resetDraftBox();
    state.answer = null;
    state.busy = ['codex'];
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent).toHaveLength(1);
    removeHeld('c', stored().items[0]!.id);
    holdDraft('c', draft('other', ['claude']));
    await sendHeldNow(bridge, 'c', [stored().items[1]!.id], words); // must not push the waiting one out
    expect(state.sent.map((a) => a[2])).toEqual(['once', 'other']);
    resetDraftBox();
    state.busy = [];
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent[2]!.slice(1, 3)).toEqual([id, 'once']);
    expect(texts()).toEqual([]);
  });

  it('is not sent when its request id cannot be stored (S484)', async () => {
    const { state, bridge } = fake();
    holdDraft('c', draft('keep me'));
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    try {
      await sendWhenIdle(bridge, 'c', words);
      await sendWhenIdle(bridge, 'c', words);
    } finally { full.mockRestore(); }
    expect(state.sent).toHaveLength(0);
    expect(stored().out).toBeUndefined();
    await sendHeldNow(bridge, 'c', [stored().items[0]!.id], words);
    expect(state.sent).toHaveLength(1);
  });

  it('splits by UTF-8 bytes of the text as sent (S484)', async () => {
    const { state, bridge } = fake();
    const bytes = (x: unknown) => new TextEncoder().encode(x as string).length;
    for (const c of ['一', '二']) holdDraft('c', draft(c.repeat(12_000), ['codex'], { names: ['@Codex'] }));
    await sendWhenIdle(bridge, 'c', words);
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent).toHaveLength(2);
    for (const a of state.sent) expect(bytes(a[2])).toBeLessThanOrEqual(65536);
    // Two halves that only pass the limit with the added wording.
    for (const c of ['a', 'b']) holdDraft('c', draft(c.repeat(32_765)));
    await sendWhenIdle(bridge, 'c', words);
    expect(texts()).toHaveLength(1);
  });

  it('looks again by itself while the answer is unclear (S484)', async () => {
    vi.useFakeTimers();
    try {
      const { state, bridge } = fake();
      state.answer = { ok: false, code: 'TIMEOUT' };
      let lookups = 0;
      bridge.sentMessage = (async () => (++lookups < 3 ? { ok: false, code: 'NETWORK' } : { ok: true, data: { id: 'e' } })) as never;
      setServiceBridge(bridge);
      holdDraft('c', draft('once'));
      render(<I18nProvider locale="zh-CN"><DraftBoxRunner /></I18nProvider>);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(lookups).toBe(3);
      expect(state.sent).toHaveLength(1);
      expect(texts()).toEqual([]);
    } finally { cleanup(); vi.useRealTimers(); }
  });

  it('a refused draft waits for the user and does not loop', async () => {
    const { state, bridge } = fake();
    state.answer = { ok: false, code: 'NOT_FOUND' };
    holdDraft('c', draft('gone'));
    await sendWhenIdle(bridge, 'c', words);
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent).toHaveLength(1);
    expect(stored().items[0]!.problem).toBe('changed');
  });

  it('an open draft is not sent; order and text can change; send now ignores who is busy', async () => {
    const { state, bridge } = fake();
    for (const x of ['a', 'b', 'c']) holdDraft('c', draft(x));
    const [a, b] = stored().items;
    editHeld('c', a!.id, true);
    moveHeld('c', b!.id, 2);
    expect(texts()).toEqual(['a', 'c', 'b']);
    await sendWhenIdle(bridge, 'c', words);
    expect(texts()).toEqual(['a']);
    changeHeld('c', a!.id, 'A');
    state.busy = ['codex'];
    await sendHeldNow(bridge, 'c', [a!.id], words);
    expect(state.sent[1]![2]).toBe('A');
  });

  it('files main no longer has stop the send; the next one goes without them', async () => {
    const { state, bridge } = fake();
    setAttachmentBridge({ keep: async () => ({ ok: true, data: { kept: false } }), discard: async () => ({ ok: true, data: { discarded: true } }) } as never);
    holdDraft('c', draft('see file', ['codex'], { files: [{ token: 'x', name: 'a.txt', ext: 'txt', size: 1, kind: 'text' }] }));
    await sendWhenIdle(bridge, 'c', words);
    expect(state.sent).toHaveLength(0);
    expect(stored().items[0]!.problem).toBe('files');
    await sendHeldNow(bridge, 'c', [stored().items[0]!.id], words);
    expect(state.sent[0]![6]).toBeNull();
  });

  it('parallel view: a busy partner\'s column holds the message and shows only its own drafts (S485)', async () => {
    const svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    resetDrafts();
    localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    svc.teamActivities.clear();
    svc.setTeamActivity('tellurion', 'codex', { runId: 'r', messageId: null, phase: 'running', queued: 0, queue: [], busySince: null, thinkingSeconds: 0, steps: [] });
    holdDraft('tellurion', draft('for gemini', ['gemini']));
    const { container } = render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
    const tab = screen.queryByRole('button', { name: /并排/ });
    if (tab && !container.querySelector('.pv')) fireEvent.click(tab);
    const column = await waitFor(() => { const c = container.querySelector<HTMLElement>('.pv-col[aria-label="Codex"]'); expect(c).toBeTruthy(); return c!; });
    fireEvent.change(within(column).getByRole('textbox'), { target: { value: '等下看' } });
    fireEvent.click(await within(column).findByRole('button', { name: '忙完再送' }));
    const held = within(column).getByRole('region', { name: '草稿箱' });
    expect(within(held).getByText('等下看')).toBeTruthy();
    expect(within(held).queryByText('for gemini')).toBeNull();
    const box = JSON.parse(localStorage.getItem('tellurion.box.tellurion')!) as { items: Held[] };
    expect(box.items.at(-1)).toMatchObject({ text: '等下看', to: ['codex'] });
    expect((within(column).getAllByRole('textbox').at(-1) as HTMLTextAreaElement).value).toBe('');
  });

  it('team room: held while busy, sent when the partner is free, or right away on request', async () => {
    const svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    resetDrafts();
    localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
    const set = (phase: 'running' | 'completed') => svc.setTeamActivity('tellurion', 'codex', { runId: phase === 'running' ? 'r' : null, messageId: null, phase, queued: 0, queue: [], busySince: null, thinkingSeconds: 0, steps: [] });
    set('running');
    render(<I18nProvider locale="zh-CN"><TeamScreen /><DraftBoxRunner /></I18nProvider>);
    await screen.findByText(/后端第一版已提交/);
    const box = screen.getByRole('textbox', { name: /对伙伴说点什么/ });
    const last = async () => { const p = await svc.messages('tellurion', null, 1); return p.ok ? p.data.items[0]!.text : ''; };
    fireEvent.change(box, { target: { value: '@Codex 第一件' } });
    fireEvent.click(await screen.findByRole('button', { name: '忙完再送' }));
    const held = await screen.findByRole('region', { name: '草稿箱' });
    expect(within(held).getByText('第一件')).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe('');
    expect(await last()).not.toContain('第一件');
    fireEvent.change(box, { target: { value: '@Codex 急事' } });
    const composer = document.querySelector('.composer-inner') as HTMLElement;
    fireEvent.click(within(composer).getByRole('button', { name: '立刻送出' }));
    await waitFor(async () => expect(await last()).toBe('@Codex 急事'));
    set('completed');
    await waitFor(async () => expect(await last()).toBe('@Codex 第一件'));
    await waitFor(() => expect(screen.queryByRole('region', { name: '草稿箱' })).toBeNull());
  });
});
