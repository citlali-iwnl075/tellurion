// S406: hold, tap and slide-away on the phone's talk button. The text is never sent by itself.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PhoneCompose, type Progress } from '@/mobile/PhoneCompose';
import { PhoneVoice } from '@/mobile/PhoneVoice';
import { VoiceError } from '@/mobile/speechLink';
import { MicError, setRecorder } from '@/lib/stt';

const clip = { audio: new Uint8Array(2000), mime: 'audio/webm' };
const stop = vi.fn(async () => clip);
const discard = vi.fn();
const listen = vi.fn(async () => '帮我看一下');
const onText = vi.fn();
let clock = 1_000_000;
beforeEach(() => {
  clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  setRecorder(async () => ({ stop, discard }));
  for (const f of [stop, discard, onText]) f.mockClear();
  listen.mockReset().mockResolvedValue('帮我看一下');
});
afterEach(() => { cleanup(); setRecorder(null); vi.restoreAllMocks(); });

const show = () => { render(<PhoneVoice locale="zh-CN" disabled={false} listen={listen} onText={onText} />); return screen.getByRole('button'); };
const press = async (b: HTMLElement) => { await act(async () => { fireEvent.pointerDown(b, { button: 0, isPrimary: true, clientY: 300 }); }); };
const later = (ms: number) => { clock += ms; };

it('hold and release turns the recording into text', async () => {
  const b = show();
  await press(b);
  expect(b.textContent).toContain('松开转成文字');
  later(2000);
  await act(async () => { fireEvent.pointerUp(b); });
  expect(listen).toHaveBeenCalledExactlyOnceWith(clip);
  expect(onText).toHaveBeenCalledExactlyOnceWith('帮我看一下');
  expect(b.textContent).toBe('按住说话');
});

it('sliding up before releasing throws the recording away', async () => {
  const b = show();
  await press(b);
  later(2000);
  fireEvent.pointerMove(b, { clientY: 200 });
  expect(b.textContent).toContain('松开取消');
  await act(async () => { fireEvent.pointerUp(b); });
  expect(discard).toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
});

it('a short tap keeps recording until the next tap', async () => {
  const b = show();
  await press(b);
  later(100);
  await act(async () => { fireEvent.pointerUp(b); });
  expect(b.textContent).toContain('点一下结束');
  expect(listen).not.toHaveBeenCalled();
  await press(b);
  await waitFor(() => expect(onText).toHaveBeenCalled());
});

it('does not start recording when the permission prompt outlived the press', async () => {
  let allow!: () => void;
  setRecorder(() => new Promise((r) => { allow = () => r({ stop, discard }); }));
  const b = show();
  await press(b);
  await act(async () => { fireEvent.pointerCancel(b); });
  later(5000);
  await act(async () => allow());
  expect(discard).toHaveBeenCalled();
  expect((await screen.findByRole('alert')).textContent).toBe('可以用麦克风了，请再按一次。');
});

it('going to the background discards the recording', async () => {
  const b = show();
  await press(b);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(discard).toHaveBeenCalled();
  expect(b.textContent).toBe('按住说话');
});

it.each([['short', '没听到内容，请再说一次。'], ['busy', '电脑正在处理另一段录音，请稍后再试。'], ['other', '没转成文字，请再说一次。']] as const)('explains %s', async (reason, text) => {
  listen.mockRejectedValue(new VoiceError(reason));
  const b = show();
  await press(b);
  later(2000);
  await act(async () => { fireEvent.pointerUp(b); });
  expect(screen.getByRole('alert').textContent).toBe(text);
  expect(onText).not.toHaveBeenCalled();
});

it('explains a refused microphone', async () => {
  setRecorder(async () => { throw new MicError('MIC'); });
  await press(show());
  expect(screen.getByRole('alert').textContent).toContain('用不了麦克风');
});

it('appends to the draft and leaves sending to the user; hidden without a ready computer', async () => {
  const data = (voice?: true): Progress => ({ truncated: false, teams: [], compose: { createVersion: 'v', dispatchEnabled: true, ...(voice ? { voice } : {}) },
    partners: [{ id: 'a', name: '甲', windows: [] }] });
  const submit = vi.fn(async () => true);
  const view = render(<PhoneCompose data={data(true)} locale="zh-CN" disabled={false} submit={submit} listen={listen} />);
  expect(screen.getByRole('region', { name: '新会话' })).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '你好' } });
  const b = screen.getByRole('button', { name: '按住说话' });
  await press(b);
  later(2000);
  await act(async () => { fireEvent.pointerUp(b); });
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('你好 帮我看一下');
  expect(submit).not.toHaveBeenCalled();
  view.rerender(<PhoneCompose data={data()} locale="zh-CN" disabled={false} submit={submit} listen={listen} />);
  expect(screen.queryByRole('button', { name: '按住说话' })).toBeNull();
});
