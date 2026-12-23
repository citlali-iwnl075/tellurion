import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { VoiceModelCard } from '@/components/VoiceModelCard';
import {
  setSttBridge,
  type SttBridge,
  type SttModelDownloadStatus,
  type SttStatus,
} from '@/lib/stt';

configure({ asyncUtilTimeout: 3000 });

const TOTAL = 486212372;

const baseStatus: SttStatus = {
  state: 'ready',
  modelFound: false,
  model: 'small',
  manifest: { packages: 24, totalMB: 88.09 },
};

const idleDownload: SttModelDownloadStatus = {
  state: 'idle',
  bytes: 0,
  totalBytes: TOTAL,
  file: null,
  error: null,
  dir: null,
};

function fakeBridge(initial: { status?: Partial<SttStatus>; download?: Partial<SttModelDownloadStatus> } = {}) {
  let status: SttStatus = { ...baseStatus, ...initial.status };
  let download: SttModelDownloadStatus = { ...idleDownload, ...initial.download };
  const statusListeners = new Set<(s: SttStatus) => void>();
  const modelListeners = new Set<(s: SttModelDownloadStatus) => void>();
  const bridge = {
    status: vi.fn(async () => ({ ok: true as const, data: status })),
    install: vi.fn(async () => ({ ok: true as const, data: status })),
    cancelInstall: vi.fn(async () => ({ ok: true as const, data: null })),
    transcribe: vi.fn(async () => ({ ok: true as const, data: { text: '' } })),
    cancel: vi.fn(async () => ({ ok: true as const, data: null })),
    pickModelDir: vi.fn(async () => ({ ok: true as const, data: status })),
    onProgress: (l: (s: SttStatus) => void) => {
      statusListeners.add(l);
      return () => void statusListeners.delete(l);
    },
    modelStatus: vi.fn(async () => ({ ok: true as const, data: download })),
    downloadModel: vi.fn(async () => ({ ok: true as const, data: download })),
    cancelDownloadModel: vi.fn(async () => ({ ok: true as const, data: null })),
    onModelProgress: (l: (s: SttModelDownloadStatus) => void) => {
      modelListeners.add(l);
      return () => void modelListeners.delete(l);
    },
  };
  setSttBridge(bridge as unknown as SttBridge);
  const pushDownload = (next: Partial<SttModelDownloadStatus>) => {
    download = { ...download, ...next };
    act(() => modelListeners.forEach((l) => l(download)));
  };
  const pushStatus = (next: Partial<SttStatus>) => {
    status = { ...status, ...next };
    act(() => statusListeners.forEach((l) => l(status)));
  };
  return { bridge, pushDownload, pushStatus };
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <VoiceModelCard />
    </I18nProvider>,
  );
}

describe('设定页语音模型卡 (S270 / #107)', () => {
  afterEach(() => {
    cleanup();
    setSttBridge(null);
  });

  it('没有模型时显示模型名称、大小、来源网址与「下载模型」按钮', async () => {
    fakeBridge();
    mount();
    expect(await screen.findByText('这台电脑还没找到语音模型')).toBeTruthy();
    const card = screen.getByTestId('voice-model-card');
    expect(card.textContent).toContain('faster-whisper small');
    expect(card.textContent).toContain('约 464 MB');
    const link = screen.getByRole('link', { name: 'https://huggingface.co/Systran/faster-whisper-small' });
    expect(link.getAttribute('href')).toBe('https://huggingface.co/Systran/faster-whisper-small');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.getByRole('button', { name: '下载模型' })).toBeTruthy();
  });

  it('按下下载先弹确认（写明大小）；取消不开始下载', async () => {
    const { bridge } = fakeBridge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '下载模型' }));
    const dialog = await screen.findByRole('dialog', { name: '下载语音模型？' });
    expect(dialog.textContent).toContain('约 464 MB');
    expect(dialog.textContent).toContain('Tellurion 自己的文件夹');
    expect(bridge.downloadModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bridge.downloadModel).not.toHaveBeenCalled();
  });

  it('确认后调用 downloadModel，下载中显示进度与「取消下载」', async () => {
    const { bridge, pushDownload } = fakeBridge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '下载模型' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始下载' }));
    await waitFor(() => expect(bridge.downloadModel).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();

    pushDownload({ state: 'downloading', bytes: Math.floor(TOTAL / 2), file: 'model.bin' });
    expect(await screen.findByText('正在下载模型 50%')).toBeTruthy();
    expect(screen.getByText('model.bin')).toBeTruthy();
    const progress = document.querySelector('progress');
    expect(progress?.getAttribute('value')).toBe('50');
    expect(screen.queryByRole('button', { name: '下载模型' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
    await waitFor(() => expect(bridge.cancelDownloadModel).toHaveBeenCalledTimes(1));

    // Downloader acknowledges cancel → status back to idle → download button returns.
    pushDownload({ state: 'idle', bytes: 0, file: null });
    expect(await screen.findByRole('button', { name: '下载模型' })).toBeTruthy();
  });

  it('下载失败显示原因与「重试」，重试会再次调用 downloadModel', async () => {
    const { bridge, pushDownload } = fakeBridge();
    mount();
    await screen.findByRole('button', { name: '下载模型' });
    pushDownload({ state: 'error', error: 'NETWORK' });
    expect(await screen.findByText('网络中断了，模型没下载完')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => expect(bridge.downloadModel).toHaveBeenCalledTimes(1));

    pushDownload({ state: 'error', error: 'SOME_NEW_CODE' });
    expect(await screen.findByText('模型没下载成功')).toBeTruthy();
  });

  it('下载完成后收到 modelFound: true → 显示已有模型，不再有下载按钮', async () => {
    const { pushDownload, pushStatus } = fakeBridge();
    mount();
    await screen.findByRole('button', { name: '下载模型' });
    pushDownload({ state: 'done', bytes: TOTAL, file: null, dir: 'C:\\Users\\fake\\AppData\\Roaming\\tellurion\\stt\\models' });
    pushStatus({ modelFound: true });
    expect(await screen.findByText('本机已有模型，可以直接使用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '下载模型' })).toBeNull();
    // Never leaks the absolute folder path into the card.
    expect(screen.getByTestId('voice-model-card').textContent).not.toContain('AppData');
  });

  it('一开始就已有模型 → 直接显示可用，不显示下载按钮', async () => {
    fakeBridge({ status: { modelFound: true } });
    mount();
    expect(await screen.findByText('本机已有模型，可以直接使用')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '下载模型' })).toBeNull();
  });

  it('主画面正在下载（重新进入设定页）时，读回 modelStatus 显示进度', async () => {
    const { bridge } = fakeBridge({
      download: { state: 'downloading', bytes: Math.floor(TOTAL / 4), file: 'tokenizer.json' },
    });
    mount();
    expect(await screen.findByText('正在下载模型 25%')).toBeTruthy();
    expect(screen.getByText('tokenizer.json')).toBeTruthy();
    expect(bridge.modelStatus).toHaveBeenCalledTimes(1);
    expect(bridge.downloadModel).not.toHaveBeenCalled();
  });
});
