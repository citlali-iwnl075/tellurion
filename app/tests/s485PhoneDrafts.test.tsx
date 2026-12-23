// @vitest-environment jsdom
// S485: the phone holds messages in the computer's draft box and changes them there.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { boxState, editHeld, holdDraft, resetDraftBox, sendWhenIdle } from '@/lib/draftBox';
import { linkPhoneDrafts } from '@/lib/phoneDrafts';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { PhoneCompose, type PhonePost, type Progress } from '@/mobile/PhoneCompose';
import { parseDrafts, validDrafts, type DraftAct, type DraftAsk, type DraftsPublished, type PhoneDraft } from '../src/shared/phone/drafts';

const words = { intro: (n: number) => `${n} notes`, quote: (a: string, x: string) => `> ${a}: ${x}` };
const V = 'a'.repeat(64);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
beforeEach(() => { localStorage.clear(); resetDraftBox(); });
afterEach(() => { cleanup(); setServiceBridge(undefined); });

it('accepts only the known requests', () => {
  const room = 'b'.repeat(24);
  const hold: DraftAct = { act: 'hold', id: id(1), text: 'hi', to: ['codex'], version: V };
  expect(parseDrafts({ direction: 'drafts', room, act: hold }).act).toEqual(hold);
  for (const act of [{ ...hold, text: ' ' }, { ...hold, text: '字'.repeat(300) }, { ...hold, to: [] }, { ...hold, to: ['a', 'a'] }, { ...hold, extra: 1 },
    { act: 'send', id: 'x' }, { act: 'move', id: id(1), index: -1 }, { act: 'constructor', id: id(1) }, null]) {
    expect(() => parseDrafts({ direction: 'drafts', room, act })).toThrow();
  }
  expect(() => parseDrafts({ direction: 'drafts', room: '../x', act: hold })).toThrow();
  expect(validDrafts([{ id: id(1), text: 'a', to: ['codex'] }, { id: id(1), text: 'b', to: ['codex'] }])).toBe(false);
});

function linked() {
  let shown: DraftsPublished = {};
  let ask!: (a: DraftAsk) => void;
  const answers: boolean[] = [];
  const stop = linkPhoneDrafts({ publish: (all) => { shown = all; }, onAsk: (cb) => { ask = cb; return () => undefined; }, answer: (_n, ok) => answers.push(ok) }, words);
  let n = 0;
  return { stop, shown: () => shown['c'] ?? [], run: (a: DraftAct, names: string[] = [], channelId = 'c') => { ask({ n: ++n, channelId, act: a, names }); return answers.at(-1); } };
}

it('holds a phone message once, shows it, and sends it like any other draft', async () => {
  const phone = linked();
  const hold: DraftAct = { act: 'hold', id: id(11), text: ' from phone ', to: ['codex'], version: V };
  expect(phone.run(hold, ['@Codex'])).toBe(true);
  expect(phone.run(hold, ['@Codex'])).toBe(true); // the answer got lost, same request again
  expect(phone.shown()).toEqual([{ id: id(11), text: 'from phone', to: ['codex'] }]);
  const send = vi.fn(async (..._: unknown[]) => ({ ok: true, data: {} }));
  await sendWhenIdle({ activities: async () => ({ ok: true, data: [] }), send } as unknown as ServiceBridge, 'c', words);
  expect(send.mock.calls[0]![2]).toBe('@Codex from phone');
  expect(phone.shown()).toEqual([]);
  expect(phone.run(hold, ['@Codex'])).toBe(true); // already sent: never held again
  expect(boxState('c').items).toHaveLength(0);
  phone.stop();
});

it('knows a repeated request after a restart, sent or not, and refuses its id for anything else (S487)', async () => {
  let phone = linked();
  const restart = () => { phone.stop(); resetDraftBox(); phone = linked(); };
  const hold: DraftAct = { act: 'hold', id: id(41), text: 'once', to: ['codex'], version: V };
  expect(phone.run(hold)).toBe(true);
  restart();
  expect(phone.run(hold)).toBe(true);
  expect(phone.shown()).toHaveLength(1);
  expect(phone.run({ ...hold, text: 'other' })).toBe(false);
  expect(phone.run(hold, [], 'd')).toBe(false); // another team
  expect(boxState('d').items).toHaveLength(0);
  expect(phone.run({ act: 'remove', id: id(41) })).toBe(true);
  restart();
  expect(phone.run(hold)).toBe(true);
  expect(phone.shown()).toEqual([]);
  // A box from before receipts, with the same draft twice.
  const old = { id: id(42), text: 'old', to: ['codex'], names: [], quote: null, files: [] };
  localStorage.setItem('tellurion.box.c', JSON.stringify({ items: [old, old] }));
  restart();
  expect(phone.run({ ...hold, id: id(42), text: 'old' })).toBe(true);
  expect(phone.shown()).toHaveLength(1);
  phone.stop();
});

it('confirms only what is stored; a retry after space is back adds it once (S487)', () => {
  const phone = linked();
  const hold: DraftAct = { act: 'hold', id: id(51), text: 'keep', to: ['codex'], version: V };
  const full = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
  let spy = full();
  expect(phone.run(hold)).toBe(false);
  expect(phone.run(hold)).toBe(false);
  expect(phone.shown()).toEqual([]);
  spy.mockRestore();
  expect(phone.run(hold)).toBe(true);
  spy = full();
  expect(phone.run({ act: 'edit', id: id(51), text: 'new' })).toBe(false);
  spy.mockRestore();
  expect(phone.shown().map((d) => d.text)).toEqual(['keep']);
  phone.stop();
});

it('edits, moves, deletes and sends; leaves drafts alone that are open or on their way', async () => {
  const phone = linked();
  for (const n of [21, 22]) phone.run({ act: 'hold', id: id(n), text: 't' + n, to: ['codex'], version: V });
  expect(phone.run({ act: 'move', id: id(22), index: 0 })).toBe(true);
  expect(phone.run({ act: 'edit', id: id(21), text: 'new' })).toBe(true);
  expect(phone.shown().map((d) => d.text)).toEqual(['t22', 'new']);
  editHeld('c', id(21), true); // open on the computer
  for (const a of [{ act: 'edit', text: 'x' }, { act: 'remove' }, { act: 'send' }]) expect(phone.run({ ...a, id: id(21) } as DraftAct)).toBe(false);
  editHeld('c', id(21), false);
  expect(phone.run({ act: 'remove', id: id(22) })).toBe(true);
  expect(phone.run({ act: 'remove', id: id(22) })).toBe(false);
  let answer!: (r: object) => void;
  setServiceBridge({ send: () => new Promise((r) => { answer = r; }) } as unknown as ServiceBridge);
  expect(phone.run({ act: 'send', id: id(21) })).toBe(true);
  await waitFor(() => expect(phone.shown()[0]!.state).toBe('sending'));
  expect(phone.run({ act: 'remove', id: id(21) })).toBe(false);
  await waitFor(() => expect(answer).toBeTruthy());
  answer({ ok: true, data: {} });
  await waitFor(() => expect(phone.shown()).toEqual([]));
  holdDraft('c', { text: '长'.repeat(700), to: ['codex'], names: [], quote: null, files: [] });
  expect(phone.shown()[0]).toMatchObject({ clipped: true });
  expect(validDrafts(phone.shown())).toBe(true);
  phone.stop();
});

const data = (busy: boolean, drafts?: PhoneDraft[]): Progress => ({
  truncated: false, partners: [], compose: { createVersion: V, dispatchEnabled: true },
  teams: [{ name: '甲队', tasks: [], chat: { channelId: 'c', version: V, members: [{ id: 'm1', name: '甲' }, { id: 'm2', name: '乙' }] },
    room: { ref: 'b'.repeat(24), shared: true, ...(drafts ? { drafts } : {}), members: [{ id: 'm1', name: '甲', state: busy ? 'running' : 'idle' }, { id: 'm2', name: '乙', state: 'idle' }] } }],
});
const view = (d: Progress, submit: (p: PhonePost) => Promise<boolean>, change: (a: DraftAct) => Promise<boolean>) =>
  <PhoneCompose data={d} team={d.teams[0]} locale="zh-CN" disabled={false} submit={submit} drafts={change} />;
const type = (who: string, text: string) => {
  fireEvent.click(screen.getByRole('button', { name: who }));
  fireEvent.change(document.querySelector('.phone-compose-bar textarea')!, { target: { value: text } });
};

it('phone: holds for a busy partner, sends directly to a free one or on request', async () => {
  const submit = vi.fn(async (_: PhonePost) => true);
  const change = vi.fn(async (_: DraftAct) => false);
  const { rerender } = render(view(data(true, []), submit, change));
  type('甲', '等一下');
  fireEvent.click(screen.getByRole('button', { name: '忙完再送' }));
  await waitFor(() => expect(change).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((screen.getByRole('button', { name: '忙完再送' }) as HTMLButtonElement).disabled).toBe(false));
  change.mockResolvedValue(true);
  fireEvent.click(screen.getByRole('button', { name: '忙完再送' })); // no answer the first time: same id again
  await waitFor(() => expect((document.querySelector('.phone-compose-bar textarea') as HTMLTextAreaElement).value).toBe(''));
  const [a, b] = change.mock.calls.map((x) => x[0]);
  expect(b).toEqual(a);
  expect(a).toMatchObject({ act: 'hold', text: '等一下', to: ['m1'], version: V });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(document.querySelector('.phone-compose-bar textarea')!, { target: { value: '急事' } });
  fireEvent.click(screen.getByRole('button', { name: '立刻送出' }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  rerender(view(data(false, []), submit, change));
  expect(screen.queryByRole('button', { name: '忙完再送' })).toBeNull();
  rerender(view(data(true), submit, change)); // an older computer has no draft box
  expect(screen.queryByRole('button', { name: '忙完再送' })).toBeNull();
});

it('phone: lists the drafts and changes them; a refused edit keeps the text', async () => {
  const change = vi.fn(async (_: DraftAct) => false);
  const list: PhoneDraft[] = [{ id: id(1), text: '第一条', to: ['m1'] }, { id: id(2), text: '第二条', to: ['m1', 'm2'], state: 'waits', group: 2 }];
  render(view(data(true, list), async () => true, change));
  fireEvent.click(screen.getByRole('button', { name: /草稿箱/ }));
  const rows = [...document.querySelectorAll<HTMLElement>('.pt-draft-list li')];
  expect(rows[1]!.textContent).toContain('全体');
  expect((within(rows[1]!).getByText('编辑') as HTMLButtonElement).disabled).toBe(true);
  expect((within(rows[1]!).getByText('2 条一起送出') as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(within(rows[0]!).getByLabelText('往后移'));
  expect(change).toHaveBeenLastCalledWith({ act: 'move', id: id(1), index: 1 });
  fireEvent.click(within(rows[0]!).getByText('编辑'));
  fireEvent.change(screen.getByLabelText('编辑'), { target: { value: '改过' } });
  await act(async () => { fireEvent.click(screen.getByText('保存')); });
  expect(change).toHaveBeenLastCalledWith({ act: 'edit', id: id(1), text: '改过' });
  expect(document.querySelector('.pt-sheet [role=alert]')!.textContent).toContain('没改成');
  expect((screen.getByLabelText('编辑') as HTMLTextAreaElement).value).toBe('改过');
});
