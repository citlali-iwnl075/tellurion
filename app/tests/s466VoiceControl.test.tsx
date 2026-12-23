import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { CommandBarRoot } from '@/components/CommandBarRoot';
import { VoiceApprovalHost } from '@/components/VoiceApproval';
import { setCommandBarBridge, type CommandBarBridge } from '@/lib/commandBar';
import { setDesktopTaskBridge } from '@/lib/desktopTask';
import { setRecorder, type Recording } from '@/lib/stt';
import { setVoiceControlBridge } from '@/lib/voiceTalk';
import type { VoiceApproval, VoiceOutcome, VoiceState } from '../src/shared/control/voiceControl';

vi.mock('@/lib/localDictation', async original => ({
  ...await original<typeof import('@/lib/localDictation')>(),
  decodeMono: async () => new Float32Array(1600),
}));

const say = { state: (_: VoiceState) => {}, approval: (_: VoiceApproval | null) => {}, outcome: (_: VoiceOutcome) => {} };
const audio = vi.fn(async (_id: string, _wav: ArrayBuffer) => true);
const heard = vi.fn(async (_id: string) => true);
const cancel = vi.fn(async (_id: string) => true);
const decide = vi.fn(async (_id: string, _version: string, _allow: boolean) => true);
const submit = vi.fn(async () => ({ ok: true, data: { kind: 'sent' } }));
const hide = vi.fn(async () => ({ ok: true, data: null }));
const discard = vi.fn();
const stop = vi.fn(async () => ({ audio: new Uint8Array(2000), mime: 'audio/webm' }));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setVoiceControlBridge({
    onState: cb => { say.state = cb; return () => {}; },
    onApproval: cb => { say.approval = cb; return () => {}; },
    onOutcome: cb => { say.outcome = cb; return () => {}; },
    audio, heard, cancel, decide,
  });
  setCommandBarBridge({ submit, hide, onOpened: () => () => {} } as unknown as CommandBarBridge);
  setRecorder(async () => ({ stop, discard }));
  window.history.replaceState({}, '', '/?window=command-bar');
});
afterEach(() => {
  cleanup();
  setVoiceControlBridge(null);
  setCommandBarBridge(null);
  setDesktopTaskBridge(undefined);
  setRecorder(null);
  window.history.replaceState({}, '', '/');
});

const push = (s: VoiceState) => act(async () => { say.state(s); });
const bar = () => render(<I18nProvider locale="zh-CN"><CommandBarRoot /></I18nProvider>);
const box = () => screen.getByRole('textbox') as HTMLInputElement;
const note = () => screen.getByRole('status').textContent;

it('records while held and hands one 16 kHz clip to main', async () => {
  bar();
  await push({ id: 'a', phase: 'recording' });
  expect(note()).toContain('正在听');
  expect(box().readOnly).toBe(true);
  await push({ id: 'a', phase: 'released' });
  expect(stop).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(audio).toHaveBeenCalledTimes(1));
  expect(audio.mock.calls[0]![0]).toBe('a');
  expect(audio.mock.calls[0]![1].byteLength).toBe(44 + 3200);
});

it('still sends the clip when the keys come up before the microphone is open', async () => {
  let open: (r: Recording) => void = () => {};
  setRecorder(() => new Promise(r => { open = r; }));
  bar();
  await push({ id: 'a', phase: 'recording' });
  await push({ id: 'a', phase: 'released' });
  expect(audio).not.toHaveBeenCalled();
  await act(async () => open({ stop, discard }));
  await waitFor(() => expect(audio).toHaveBeenCalledTimes(1));
});

it('drops a microphone that opens after the sentence was cancelled', async () => {
  let open: (r: Recording) => void = () => {};
  setRecorder(() => new Promise(r => { open = r; }));
  bar();
  await push({ id: 'a', phase: 'recording' });
  fireEvent.keyDown(box(), { key: 'Escape' });
  expect(cancel).toHaveBeenCalledExactlyOnceWith('a');
  expect(hide).not.toHaveBeenCalled();
  await act(async () => open({ stop, discard }));
  expect(discard).toHaveBeenCalledTimes(1);
  expect(audio).not.toHaveBeenCalled();
});

it('shows the words before telling main to go on', async () => {
  bar();
  await push({ id: 'a', phase: 'recording' });
  await push({ id: 'a', phase: 'released' });
  let shown = '';
  heard.mockImplementationOnce(async () => { shown = box().value; return true; });
  await push({ id: 'a', phase: 'heard', text: '点一下保存' });
  await waitFor(() => expect(heard).toHaveBeenCalledExactlyOnceWith('a'));
  expect(shown).toBe('点一下保存');
});

it('never sends a draft by itself', async () => {
  bar();
  await push({ id: 'a', phase: 'recording' });
  await push({ id: 'a', phase: 'draft', text: '让小克检查报告' });
  expect(box().value).toBe('让小克检查报告');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.keyDown(box(), { key: 'Enter' });
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
});

it('cannot submit while main is still deciding or has taken over', async () => {
  bar();
  await push({ id: 'a', phase: 'recording' });
  for (const phase of ['thinking', 'handoff'] as const) {
    await push({ id: 'a', phase, text: '点一下保存' });
    fireEvent.keyDown(box(), { key: 'Enter' });
  }
  expect(submit).not.toHaveBeenCalled();
});

it('ignores a late answer about an earlier sentence', async () => {
  bar();
  await push({ id: 'a', phase: 'recording' });
  await push({ id: 'b', phase: 'recording' });
  expect(discard).toHaveBeenCalledTimes(1);
  await push({ id: 'a', phase: 'draft', text: '旧的' });
  expect(box().value).toBe('');
  expect(note()).toContain('正在听');
});

it('stops recording when the bar hides', async () => {
  bar();
  await push({ id: 'a', phase: 'recording' });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  hidden.mockRestore();
  expect(discard).toHaveBeenCalledTimes(1);
  expect(cancel).toHaveBeenCalledExactlyOnceWith('a');
});

it('ends the sentence when the microphone is refused or main rejects the clip', async () => {
  setRecorder(async () => { throw new Error('denied'); });
  bar();
  await push({ id: 'a', phase: 'recording' });
  expect(note()).toContain('现在听不了');
  expect(cancel).toHaveBeenCalledWith('a');
  setRecorder(async () => ({ stop, discard }));
  audio.mockResolvedValueOnce(false);
  await push({ id: 'b', phase: 'recording' });
  await push({ id: 'b', phase: 'released' });
  await waitFor(() => expect(cancel).toHaveBeenCalledWith('b'));
  expect(submit).not.toHaveBeenCalled();
});

const approval = (over: Partial<VoiceApproval> = {}): VoiceApproval => ({
  id: 'v1', resourceVersion: '7', operation: 'desktop_click', summary: '在「记事本」点击「保存」', expiresAt: Date.now() + 60_000, ...over,
});
const main = () => render(<I18nProvider locale="zh-CN"><VoiceApprovalHost /></I18nProvider>);
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

it('asks once per action and starts on refuse', async () => {
  main();
  await act(async () => say.approval(approval()));
  expect(screen.getByText('在「记事本」点击「保存」')).toBeTruthy();
  expect(document.activeElement).toBe(button('拒绝'));
  const allow = button('允许一次');
  await act(async () => { fireEvent.click(allow); fireEvent.click(allow); });
  expect(decide).toHaveBeenCalledExactlyOnceWith('v1', '7', true);
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

it('refuses on Esc', async () => {
  main();
  await act(async () => say.approval(approval()));
  await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
  expect(decide).toHaveBeenCalledExactlyOnceWith('v1', '7', false);
});

it('typing can only be allowed with the exact text on screen', async () => {
  const card = approval({ operation: 'desktop_type', summary: '输入文字' });
  let reply: { text: string; expiresAt: number } | null = null;
  setDesktopTaskBridge({ send: vi.fn(), stop: vi.fn(), pendingInput: async () => reply });
  main();
  await act(async () => say.approval(card));
  expect(button('允许一次').disabled).toBe(true);
  reply = { text: '明天三点开会', expiresAt: card.expiresAt };
  await act(async () => say.approval({ ...card, resourceVersion: '8' }));
  await waitFor(() => expect(button('允许一次').disabled).toBe(false));
  expect(screen.getByText('明天三点开会')).toBeTruthy();
});

it('takes the card away when it expires or main withdraws it', async () => {
  main();
  await act(async () => say.approval(approval({ expiresAt: Date.now() - 1 })));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await act(async () => say.approval(approval({ expiresAt: Date.now() + 80 })));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  await act(async () => say.approval(approval()));
  await act(async () => say.approval(null));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(decide).not.toHaveBeenCalled();
});

it('keeps an uncertain result on screen until it is closed', async () => {
  main();
  await act(async () => say.outcome('unknown'));
  expect(screen.getByRole('alert').textContent).toContain('不确定有没有成功');
  await act(async () => { fireEvent.click(button('关闭')); });
  expect(screen.queryByRole('alert')).toBeNull();
});
