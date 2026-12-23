import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { VoiceButton } from '@/components/VoiceButton';
import {
  MicError,
  appendSpoken,
  setRecorder,
  setSttBridge,
  type Recording,
  type SttBridge,
  type SttModelDownloadStatus,
  type SttStatus,
} from '@/lib/stt';

// The full suite runs many files at once; a one-second wait can run out on a busy machine.
configure({ asyncUtilTimeout: 3000 });

const base: SttStatus = { state: 'not-installed', model: 'small', manifest: { packages: 24, totalMB: 89.15 } };

const MODEL_TOTAL = 486212372;

const baseDownload: SttModelDownloadStatus = {
  state: 'idle',
  bytes: 0,
  totalBytes: MODEL_TOTAL,
  file: null,
  error: null,
  dir: null,
};

function fakeBridge(
  initial: Partial<SttStatus> = {},
  options: { noDownload?: boolean; download?: Partial<SttModelDownloadStatus> } = {},
) {
  let status: SttStatus = { ...base, ...initial };
  let download: SttModelDownloadStatus = { ...baseDownload, ...options.download };
  const listeners = new Set<(s: SttStatus) => void>();
  const modelListeners = new Set<(s: SttModelDownloadStatus) => void>();
  const downloadApi = options.noDownload
    ? null
    : {
        modelStatus: vi.fn(async () => ({ ok: true as const, data: download })),
        downloadModel: vi.fn(async () => ({ ok: true as const, data: download })),
        cancelDownloadModel: vi.fn(async () => ({ ok: true as const, data: null })),
        onModelProgress: (l: (s: SttModelDownloadStatus) => void) => {
          modelListeners.add(l);
          return () => void modelListeners.delete(l);
        },
      };
  const bridge = {
    status: vi.fn(async () => ({ ok: true as const, data: status })),
    install: vi.fn(async (_approved: boolean) => ({ ok: true as const, data: (status = { ...status, state: 'installing', progress: { step: 1, total: 4, name: 'python' } }) })),
    cancelInstall: vi.fn(async () => ({ ok: true as const, data: null })),
    transcribe: vi.fn(async (_a: Uint8Array, _m: string, _l: string | null, _loc?: string) => ({ ok: true as const, data: { text: '你好' } }) as Awaited<ReturnType<SttBridge['transcribe']>>),
    cancel: vi.fn(async () => ({ ok: true as const, data: null })),
    pickModelDir: vi.fn(async () => ({ ok: true as const, data: (status = { ...status, modelFound: true }) }) as Awaited<ReturnType<SttBridge['pickModelDir']>>),
    onProgress: (l: (s: SttStatus) => void) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    ...(downloadApi ?? {}),
  };
  const push = (next: Partial<SttStatus>) => {
    status = { ...status, ...next };
    act(() => listeners.forEach((l) => l(status)));
  };
  const pushDownload = (next: Partial<SttModelDownloadStatus>) => {
    download = { ...download, ...next };
    act(() => modelListeners.forEach((l) => l(download)));
  };
  setSttBridge(bridge as unknown as SttBridge);
  return { bridge, push, pushDownload, downloadApi };
}

function fakeRecorder() {
  const rec = {
    stop: vi.fn(async () => ({ audio: new Uint8Array([1, 2, 3]), mime: 'audio/webm;codecs=opus' })),
    discard: vi.fn(() => {}),
  } satisfies Recording;
  setRecorder(async () => rec);
  return rec;
}

function mount(onText = vi.fn()) {
  const view = render(
    <I18nProvider locale="zh-CN">
      <VoiceButton onText={onText} />
    </I18nProvider>,
  );
  return { onText, ...view };
}
// The button renders disabled until the first status read lands; on a busy run a click before
// that is silently ignored, so wait for it to be enabled.
const mic = async () => {
  const button = await screen.findByRole('button', { name: '语音输入' });
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  return button;
};

describe('语音输入按钮 (第 8 批)', () => {
  afterEach(() => {
    cleanup();
    setSttBridge(null);
    setRecorder(null);
  });

  it('is absent without a voice bridge', () => {
    mount();
    expect(screen.queryByRole('button', { name: '语音输入' })).toBeNull();
  });

  it('asks before downloading; 取消 closes without installing', async () => {
    const { bridge } = fakeBridge();
    mount();
    fireEvent.click(await mic());
    const dialog = await screen.findByRole('dialog', { name: '开启语音转文字？' });
    expect(dialog.textContent).toContain('约 89 MB，共 24 个软件包');
    expect(dialog.textContent).toContain('录音不会传出去');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bridge.install).not.toHaveBeenCalled();
  });

  it('installs only after 下载并开启, shows each step, and closes when ready', async () => {
    const { bridge, push } = fakeBridge();
    mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '下载并开启' }));
    await waitFor(() => expect(bridge.install).toHaveBeenCalledWith(true));
    expect(await screen.findByText('第 1 步，共 4 步：检查 Python')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: '正在安装语音输入' })).toBeTruthy();
    push({ progress: { step: 3, total: 4, name: 'install' } });
    expect(screen.getByText('第 3 步，共 4 步：下载软件包')).toBeTruthy();
    push({ state: 'ready', progress: undefined });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('取消安装 stops the install', async () => {
    const { bridge } = fakeBridge({ state: 'installing', progress: { step: 2, total: 4, name: 'venv' } });
    mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '取消安装' }));
    await waitFor(() => expect(bridge.cancelInstall).toHaveBeenCalledTimes(1));
  });

  it('shows why an install failed and offers 重试', async () => {
    fakeBridge({ state: 'error', error: 'PYTHON_VERSION' });
    mount();
    fireEvent.click(await mic());
    expect(await screen.findByText(/需要 Python 3\.12.*python\.org\/downloads/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('records, then turns the recording into text on the second click', async () => {
    const { bridge } = fakeBridge({ state: 'ready' });
    const rec = fakeRecorder();
    const { onText } = mount();
    fireEvent.click(await mic());
    const stop = await screen.findByRole('button', { name: '停止录音' });
    expect(stop.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(stop);
    await waitFor(() => expect(onText).toHaveBeenCalledWith('你好'));
    expect(rec.stop).toHaveBeenCalledTimes(1);
    expect(bridge.transcribe).toHaveBeenCalledWith(new Uint8Array([1, 2, 3]), 'audio/webm;codecs=opus', 'zh', 'zh-CN');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Esc throws the recording away without transcribing', async () => {
    const { bridge } = fakeBridge({ state: 'ready' });
    const rec = fakeRecorder();
    const { onText } = mount();
    fireEvent.click(await mic());
    await screen.findByRole('button', { name: '停止录音' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await mic()).toBeTruthy();
    expect(rec.discard).toHaveBeenCalledTimes(1);
    expect(bridge.transcribe).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
  });

  it('says so when the microphone is refused or nothing was heard', async () => {
    const { bridge } = fakeBridge({ state: 'ready' });
    setRecorder(async () => {
      throw new MicError('MIC');
    });
    mount();
    fireEvent.click(await mic());
    expect(await screen.findByText('没有麦克风权限')).toBeTruthy();

    fakeRecorder();
    bridge.transcribe.mockResolvedValueOnce({ ok: true, data: { text: '  ' } });
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));
    expect(await screen.findByText('没听到说话')).toBeTruthy();
  });

  it('shows the service error code and never calls onText', async () => {
    const { bridge } = fakeBridge({ state: 'ready' });
    fakeRecorder();
    bridge.transcribe.mockResolvedValueOnce({ ok: false, code: 'BUSY' });
    const { onText } = mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));
    expect(await screen.findByText('上一段还在转写')).toBeTruthy();
    expect(onText).not.toHaveBeenCalled();
  });

  it('leaving mid-recording discards it; leaving mid-transcription cancels it', async () => {
    const { bridge } = fakeBridge({ state: 'ready' });
    const rec = fakeRecorder();
    const first = mount();
    fireEvent.click(await mic());
    await screen.findByRole('button', { name: '停止录音' });
    first.unmount();
    expect(rec.discard).toHaveBeenCalledTimes(1);

    let finish: (v: { ok: true; data: { text: string } }) => void = () => {};
    bridge.transcribe.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    const second = mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));
    // S81: the button label stays 「语音输入」 while transcribing; state shows next to it and the button is disabled.
    const transcribingBtn = await screen.findByRole('button', { name: '语音输入' });
    await waitFor(() => expect(transcribingBtn).toHaveProperty('disabled', true));
    expect(screen.getByText('转写中')).toBeTruthy();
    second.unmount();
    expect(bridge.cancel).toHaveBeenCalledTimes(1);
    finish({ ok: true, data: { text: '晚到' } });
    expect(second.onText).not.toHaveBeenCalled();
  });
});

describe('appendSpoken', () => {
  it('joins Latin words with a space and CJK directly', () => {
    expect(appendSpoken('', '你好')).toBe('你好');
    expect(appendSpoken('帮我', '整理')).toBe('帮我整理');
    expect(appendSpoken('open the', 'file')).toBe('open the file');
    expect(appendSpoken('line\n', 'next')).toBe('line\nnext');
    expect(appendSpoken('Hello', '你好')).toBe('Hello你好');
  });
});

describe('语音输入按钮 · late microphone', () => {
  afterEach(() => {
    cleanup();
    setSttBridge(null);
    setRecorder(null);
  });

  it('a microphone that opens after Esc is closed again', async () => {
    fakeBridge({ state: 'ready' });
    const rec: Recording = { stop: vi.fn(), discard: vi.fn() };
    let open: (r: Recording) => void = () => {};
    setRecorder(() => new Promise((r) => (open = r)));
    mount();
    fireEvent.click(await mic());
    await screen.findByRole('button', { name: '停止录音' });
    fireEvent.keyDown(window, { key: 'Escape' });
    await mic();
    await act(async () => open(rec));
    expect(rec.discard).toHaveBeenCalledTimes(1);
  });
});

describe('语音输入按钮 · 找不到模型', () => {
  afterEach(() => {
    cleanup();
    setSttBridge(null);
    setRecorder(null);
  });

  it('asks for the model folder before recording, then records once it is found', async () => {
    const { bridge } = fakeBridge({ state: 'ready', modelFound: false });
    const rec = fakeRecorder();
    mount();
    fireEvent.click(await mic());
    expect(await screen.findByRole('dialog', { name: '找不到语音模型' })).toBeTruthy();
    expect(rec.stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '选择模型文件夹' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bridge.pickModelDir).toHaveBeenCalledTimes(1);
    expect(bridge.install).not.toHaveBeenCalled();
    fireEvent.click(await mic());
    expect(await screen.findByRole('button', { name: '停止录音' })).toBeTruthy();
  });

  it('a wrong folder says so; cancelling the picker says nothing and keeps the dialog', async () => {
    const { bridge } = fakeBridge({ state: 'ready', modelFound: false });
    bridge.pickModelDir.mockResolvedValueOnce({ ok: false, code: 'MODEL_MISSING' }).mockResolvedValueOnce({ ok: false, code: 'CANCELLED' });
    mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '选择模型文件夹' }));
    expect(await screen.findByText('这个文件夹里没有 small 模型')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '选择模型文件夹' }));
    await waitFor(() => expect(bridge.pickModelDir).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('dialog', { name: '找不到语音模型' })).toBeTruthy();
  });

  it('a transcription that reports MODEL_MISSING opens the folder step', async () => {
    const { bridge } = fakeBridge({ state: 'ready', modelFound: true });
    fakeRecorder();
    bridge.transcribe.mockResolvedValueOnce({ ok: false, code: 'MODEL_MISSING' });
    mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '停止录音' }));
    expect(await screen.findByRole('dialog', { name: '找不到语音模型' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('the install consent warns when no model is on this computer yet', async () => {
    fakeBridge({ state: 'not-installed', modelFound: false });
    mount();
    fireEvent.click(await mic());
    const dialog = await screen.findByRole('dialog', { name: '开启语音转文字？' });
    expect(dialog.textContent).toContain('装好后要再选一次模型所在的文件夹');
  });

  // S275 (#107 收尾): 缺模型弹窗里也能直接下载模型（同一套 useSttModelDownload 流程）。
  it('缺模型弹窗的主按钮是「下载模型」，按下先出约 464 MB 的确认，取消不下载', async () => {
    const { downloadApi } = fakeBridge({ state: 'ready', modelFound: false });
    mount();
    fireEvent.click(await mic());
    const dialog = await screen.findByRole('dialog', { name: '找不到语音模型' });
    expect(dialog.textContent).toContain('约 464 MB');
    expect(screen.getByRole('button', { name: '选择模型文件夹' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下载模型' }));
    const confirm = await screen.findByRole('dialog', { name: '下载语音模型？' });
    expect(confirm.textContent).toContain('约 464 MB');
    expect(confirm.textContent).toContain('Tellurion 自己的文件夹');
    expect(downloadApi!.downloadModel).not.toHaveBeenCalled();
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '下载语音模型？' })).toBeNull();
    expect(downloadApi!.downloadModel).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '找不到语音模型' })).toBeTruthy();
  });

  it('确认下载后弹窗里显示进度与「取消下载」，可取消', async () => {
    const { downloadApi, pushDownload } = fakeBridge({ state: 'ready', modelFound: false });
    mount();
    fireEvent.click(await mic());
    fireEvent.click(await screen.findByRole('button', { name: '下载模型' }));
    const confirm = await screen.findByRole('dialog', { name: '下载语音模型？' });
    fireEvent.click(within(confirm).getByRole('button', { name: '开始下载' }));
    await waitFor(() => expect(downloadApi!.downloadModel).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: '下载语音模型？' })).toBeNull();

    pushDownload({ state: 'downloading', bytes: Math.floor(MODEL_TOTAL / 2), file: 'model.bin' });
    expect(await screen.findByText('正在下载模型 50%')).toBeTruthy();
    expect(screen.getByText('model.bin')).toBeTruthy();
    expect(document.querySelector('progress')?.getAttribute('value')).toBe('50');
    expect(screen.queryByRole('button', { name: '下载模型' })).toBeNull();
    expect(screen.queryByRole('button', { name: '选择模型文件夹' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
    await waitFor(() => expect(downloadApi!.cancelDownloadModel).toHaveBeenCalledTimes(1));
    pushDownload({ state: 'idle', bytes: 0, file: null });
    expect(await screen.findByRole('button', { name: '下载模型' })).toBeTruthy();
  });

  it('下载失败显示原因与「重试」，重试会再调用 downloadModel', async () => {
    const { downloadApi, pushDownload } = fakeBridge({ state: 'ready', modelFound: false });
    mount();
    fireEvent.click(await mic());
    await screen.findByRole('dialog', { name: '找不到语音模型' });
    pushDownload({ state: 'error', error: 'NETWORK' });
    expect(await screen.findByText('网络中断了，模型没下载完')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(downloadApi!.downloadModel).toHaveBeenCalledTimes(1));

    pushDownload({ state: 'error', error: 'HTTP' });
    expect(await screen.findByText('下载服务器没有正常回应')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
  });

  it('下载完成、modelFound 变 true 后弹窗自动关掉，马上可以录音', async () => {
    const { push, pushDownload } = fakeBridge({ state: 'ready', modelFound: false });
    fakeRecorder();
    mount();
    fireEvent.click(await mic());
    await screen.findByRole('dialog', { name: '找不到语音模型' });
    pushDownload({ state: 'done', bytes: MODEL_TOTAL, file: null, dir: 'models' });
    push({ modelFound: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(await mic());
    expect(await screen.findByRole('button', { name: '停止录音' })).toBeTruthy();
  });

  it('打开弹窗时主程序已经在下（例如刚在设定页按下）→ 直接显示进度', async () => {
    const { downloadApi } = fakeBridge(
      { state: 'ready', modelFound: false },
      { download: { state: 'downloading', bytes: Math.floor(MODEL_TOTAL / 4), file: 'tokenizer.json' } },
    );
    mount();
    fireEvent.click(await mic());
    expect(await screen.findByText('正在下载模型 25%')).toBeTruthy();
    expect(screen.getByText('tokenizer.json')).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消下载' })).toBeTruthy();
    expect(downloadApi!.modelStatus).toHaveBeenCalled();
    expect(downloadApi!.downloadModel).not.toHaveBeenCalled();
  });

  it('旧的主程序没有下载功能时，下载按钮禁用，仍可用「选择模型文件夹」', async () => {
    fakeBridge({ state: 'ready', modelFound: false }, { noDownload: true });
    mount();
    fireEvent.click(await mic());
    expect(await screen.findByRole('dialog', { name: '找不到语音模型' })).toBeTruthy();
    expect((screen.getByRole('button', { name: '下载模型' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '选择模型文件夹' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
