import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TranscribeFileButton } from '@/components/TranscribeFileButton';
import { clock, setSttBridge, transcriptText, type FileProgress, type FileTranscript, type SttBridge, type SttStatus } from '@/lib/stt';
import type { Result } from '@/lib/service';

configure({ asyncUtilTimeout: 3000 });

const ready: SttStatus = { state: 'ready', modelFound: true, model: 'small', manifest: { packages: 24, totalMB: 89.15 } };
const result: FileTranscript = {
  name: '周会录音',
  language: 'zh',
  durationSec: 754,
  segments: [
    { start: 0, end: 6, text: ' 好，开始。 ' },
    { start: 6, end: 12, text: '   ' },
    { start: 12, end: 20, text: '先看进度。' },
  ],
};

function fakeBridge(initial: Partial<SttStatus> = {}, withFile = true) {
  const status: SttStatus = { ...ready, ...initial };
  const progress = new Set<(p: FileProgress) => void>();
  let finish: (r: Result<FileTranscript>) => void = () => {};
  const bridge: SttBridge = {
    status: vi.fn(async () => ({ ok: true as const, data: status })),
    install: vi.fn(async () => ({ ok: true as const, data: status })),
    cancelInstall: vi.fn(async () => ({ ok: true as const, data: null })),
    transcribe: vi.fn(async () => ({ ok: true as const, data: { text: '' } })),
    cancel: vi.fn(async () => ({ ok: true as const, data: null })),
    pickModelDir: vi.fn(async () => ({ ok: true as const, data: status })),
    onProgress: () => () => {},
    ...(withFile
      ? {
          transcribeFile: vi.fn(() => new Promise<Result<FileTranscript>>((resolve) => (finish = resolve))),
          cancelFile: vi.fn(async () => {
            finish({ ok: false, code: 'CANCELLED' });
            return { ok: true as const, data: null };
          }),
          saveTranscript: vi.fn(async (format: 'txt' | 'srt') => ({ ok: true as const, data: { path: `D:\\Rec\\周会录音.${format}` } }) as Result<{ path: string }>),
          onFileProgress: (l: (p: FileProgress) => void) => {
            progress.add(l);
            return () => void progress.delete(l);
          },
        }
      : {}),
  };
  setSttBridge(bridge);
  return {
    bridge,
    finish: (r: Result<FileTranscript>) => act(() => finish(r)),
    push: (p: FileProgress) => act(() => progress.forEach((l) => l(p))),
  };
}

function mount(onInsert = vi.fn(), locale: 'zh-CN' | 'zh-TW' = 'zh-CN') {
  const view = render(
    <I18nProvider locale={locale}>
      <TranscribeFileButton onInsert={onInsert} />
    </I18nProvider>,
  );
  return { onInsert, ...view };
}
const open = async () => {
  const button = await screen.findByRole('button', { name: '转写音频文件' });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
};

afterEach(() => {
  cleanup();
  setSttBridge(null);
});

describe('转写音档 (S44 画面)', () => {
  it('clock and transcriptText', () => {
    expect(clock(75.4)).toBe('1:15');
    expect(clock(3723)).toBe('1:02:03');
    expect(clock(-3)).toBe('0:00');
    expect(transcriptText(result)).toBe('好，开始。\n先看进度。');
  });

  it('renders nothing when the host has no file transcription', () => {
    fakeBridge({}, false);
    const { container } = mount();
    expect(container.innerHTML).toBe('');
  });

  it('asks to install first when voice input is not set up', async () => {
    const { bridge } = fakeBridge({ state: 'not-installed', modelFound: undefined });
    mount();
    await open();
    expect(await screen.findByText('开启语音转文字？')).toBeTruthy();
    expect(bridge.transcribeFile).not.toHaveBeenCalled();
  });

  it('shows progress, and stopping closes quietly', async () => {
    const { bridge, push } = fakeBridge();
    mount();
    await open();
    expect(await screen.findByText('正在转写')).toBeTruthy();
    expect(screen.getByText('正在读取文件')).toBeTruthy();
    expect((screen.getByRole('button', { name: '转写音频文件' }) as HTMLButtonElement).disabled).toBe(true);
    push({ done: 150, total: 754, segments: 12 });
    expect(screen.getByText('已转写 2:30 / 12:34')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(bridge.cancelFile).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the result and inserts the text', async () => {
    const { finish, bridge } = fakeBridge();
    const { onInsert } = mount();
    await open();
    expect(bridge.transcribeFile).toHaveBeenCalledWith('zh-CN');
    await screen.findByText('正在转写');
    await finish({ ok: true, data: result });
    expect(screen.getByRole('heading', { name: '周会录音' })).toBeTruthy();
    expect(screen.getByText('12:34，共 3 段')).toBeTruthy();
    expect(screen.getByText('先看进度。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '插入到输入框' }));
    expect(onInsert).toHaveBeenCalledWith('好，开始。\n先看进度。');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('S86: result actions are grouped so narrow screens can wrap into two rows (save left / close + insert right)', async () => {
    const { finish } = fakeBridge();
    mount();
    await open();
    await screen.findByText('正在转写');
    await finish({ ok: true, data: result });
    const actions = document.querySelector('.modal-actions.tf-actions') as HTMLElement;
    expect(actions).toBeTruthy();
    const groups = Array.from(actions.querySelectorAll(':scope > .tf-group'));
    expect(groups.length).toBe(2);
    const labels = (el: Element) => Array.from(el.querySelectorAll('button')).map((b) => b.textContent);
    expect(groups[0].classList.contains('tf-group-save')).toBe(true);
    expect(labels(groups[0])).toEqual(['存成 TXT', '存成 SRT 字幕']);
    expect(groups[1].classList.contains('tf-group-close')).toBe(true);
    expect(labels(groups[1])).toEqual(['关闭', '插入到输入框']);
    expect(actions.children[0]).toBe(groups[0]);
    expect(actions.children[1].classList.contains('tf-spacer')).toBe(true);
    expect(actions.children[2]).toBe(groups[1]);
  });

  it('saves as txt or srt and reports where; a failed save says so', async () => {
    const { bridge, finish } = fakeBridge();
    mount();
    await open();
    await screen.findByText('正在转写');
    await finish({ ok: true, data: result });
    fireEvent.click(screen.getByRole('button', { name: '存成 SRT 字幕' }));
    expect(await screen.findByText('已存到 D:\\Rec\\周会录音.srt')).toBeTruthy();
    expect(bridge.saveTranscript).toHaveBeenCalledWith('srt');
    vi.mocked(bridge.saveTranscript!).mockResolvedValueOnce({ ok: false, code: 'WRITE_FAILED' });
    fireEvent.click(screen.getByRole('button', { name: '存成 TXT' }));
    expect(await screen.findByText('没存成功')).toBeTruthy();
    expect(screen.queryByText(/已存到/)).toBeNull();
    // A cancelled save dialog is the user's choice: no words.
    vi.mocked(bridge.saveTranscript!).mockResolvedValueOnce({ ok: false, code: 'CANCELLED' });
    fireEvent.click(screen.getByRole('button', { name: '存成 TXT' }));
    await waitFor(() => expect(screen.queryByText('没存成功')).toBeNull());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('an empty result disables the actions', async () => {
    const { finish } = fakeBridge();
    mount();
    await open();
    await screen.findByText('正在转写');
    await finish({ ok: true, data: { ...result, segments: [] } });
    expect(screen.getByText('没听到说话')).toBeTruthy();
    expect((screen.getByRole('button', { name: '插入到输入框' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '存成 TXT' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('S210: passes the current UI locale (zh-TW) to transcribeFile', async () => {
    const { bridge } = fakeBridge();
    mount(vi.fn(), 'zh-TW');
    const button = await screen.findByRole('button', { name: '轉寫音檔' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await screen.findByText('正在轉寫');
    expect(bridge.transcribeFile).toHaveBeenCalledWith('zh-TW');
  });

  it('explains a file that is too large', async () => {
    const { finish } = fakeBridge();
    mount();
    await open();
    await screen.findByText('正在转写');
    await finish({ ok: false, code: 'TOO_LARGE' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('文件超过 2 GB');
  });

  it('a missing model found only at run time opens the model step', async () => {
    const { finish } = fakeBridge();
    mount();
    await open();
    await screen.findByText('正在转写');
    await finish({ ok: false, code: 'MODEL_MISSING' });
    expect(await screen.findByText('找不到语音模型')).toBeTruthy();
  });
});
