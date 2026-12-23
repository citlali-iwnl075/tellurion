import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { CommandBarRoot } from '@/components/CommandBarRoot';
import { setCommandBarBridge, type CommandBarBridge } from '@/lib/commandBar';
import { setRecorder, setSttBridge, type SttBridge, type SttStatus } from '@/lib/stt';
import { parseBarCommand, spokenBarLine } from '../src/shared/control/commandBar';

const ready: SttStatus = { state: 'ready', modelFound: true, model: 'small', manifest: { packages: 24, totalMB: 89 } };
let opened: () => void;
let submit: ReturnType<typeof vi.fn>;
let hide: ReturnType<typeof vi.fn>;
let discard: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  submit = vi.fn(async () => ({ ok: true, data: { kind: 'stopped' } }));
  hide = vi.fn(async () => ({ ok: true, data: null }));
  discard = vi.fn<() => void>();
  setCommandBarBridge({ submit, hide, onOpened: (cb: () => void) => { opened = cb; return () => undefined; } } as unknown as CommandBarBridge);
  window.history.replaceState({}, '', '/?window=command-bar');
  setRecorder(async () => ({ stop: async () => ({ audio: new Uint8Array(2000), mime: 'audio/webm' }), discard }));
});
afterEach(() => {
  cleanup();
  setCommandBarBridge(null);
  setSttBridge(null);
  setRecorder(null);
  window.history.replaceState({}, '', '/');
});

function open(text: string, status: SttStatus = ready) {
  setSttBridge({
    status: async () => ({ ok: true, data: status }),
    transcribe: async () => ({ ok: true, data: { text } }),
    cancel: async () => ({ ok: true, data: null }),
    onProgress: () => () => undefined,
  } as unknown as SttBridge);
  render(<I18nProvider locale="zh-CN"><CommandBarRoot /></I18nProvider>);
}
const box = () => screen.getByRole('textbox') as HTMLInputElement;
const talk = async () => {
  await waitFor(() => expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.keyDown(box(), { key: 'm', ctrlKey: true });
  await waitFor(() => expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true'));
  await act(async () => undefined);
};

it('writes a spoken sentence into the box and waits for Enter', async () => {
  open('帮我整理会议记录。');
  await talk();
  fireEvent.keyDown(box(), { key: 'm', ctrlKey: true });
  await waitFor(() => expect(box().value).toBe('帮我整理会议记录。'));
  expect(submit).not.toHaveBeenCalled();
});

it('runs a spoken stop at once', async () => {
  open('停止。');
  await talk();
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(submit).toHaveBeenCalledWith('停止', null));
  await screen.findByText('已停止操控电脑');
});

it('Esc drops the recording first and hides the bar second', async () => {
  open('不会用到');
  await talk();
  fireEvent.keyDown(box(), { key: 'Escape' });
  await waitFor(() => expect(discard).toHaveBeenCalledTimes(1));
  expect(hide).not.toHaveBeenCalled();
  fireEvent.keyDown(box(), { key: 'Escape' });
  expect(hide).toHaveBeenCalledTimes(1);
});

it('discards a recording when the bar is opened again', async () => {
  open('不会用到');
  await talk();
  act(() => opened());
  expect(discard).toHaveBeenCalledTimes(1);
  expect(box().value).toBe('');
});

it('explains a missing setup in the bar instead of opening the install dialog', async () => {
  open('', { ...ready, state: 'not-installed' });
  await waitFor(() => expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('status').textContent).toContain('语音还没装好');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('only a whole-line stop is a stop, and only commands lose the spoken full stop', () => {
  for (const line of ['停止', '停下。', 'Stop.', '止めて']) expect(parseBarCommand(line)).toEqual({ kind: 'stop' });
  for (const line of ['停止这个任务', 'stop the music', '不要停']) expect(parseBarCommand(line)?.kind).toBe('send');
  expect(spokenBarLine('打开记事本。')).toBe('打开记事本');
  expect(spokenBarLine('今天做完了吗？')).toBe('今天做完了吗？');
});
