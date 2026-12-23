// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: {
    invoke: fake.invoke,
    on: fake.on,
    removeListener: fake.removeListener,
  },
}));

import '../../src/preload/index';

interface SttBridge {
  transcribe: (...args: unknown[]) => Promise<unknown>;
  transcribeFile: (...args: unknown[]) => Promise<unknown>;
  cancelFile: (...args: unknown[]) => Promise<unknown>;
  saveTranscript: (...args: unknown[]) => Promise<unknown>;
  lastTranscript: (...args: unknown[]) => Promise<unknown>;
  onFileProgress: (cb: (progress: { done: number; total: number; segments: number }) => void) => () => void;
  onProgress: (cb: (status: unknown) => void) => () => void;
  modelStatus: (...args: unknown[]) => Promise<unknown>;
  downloadModel: (...args: unknown[]) => Promise<unknown>;
  cancelDownloadModel: (...args: unknown[]) => Promise<unknown>;
  onModelProgress: (cb: (status: unknown) => void) => () => void;
}

const stt = (): SttBridge => {
  const tellurion = fake.exposed as { stt?: SttBridge } | null;
  expect(tellurion, 'contextBridge payload').not.toBeNull();
  expect(tellurion!.stt, 'stt bridge').toBeDefined();
  return tellurion!.stt!;
};

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
  fake.on.mockReset();
  fake.removeListener.mockReset();
});

describe('preload window.tellurion.stt (file transcription additions)', () => {
  it('exposes the file-transcription methods alongside the existing stt bridge', () => {
    expect(typeof stt().transcribeFile).toBe('function');
    expect(typeof stt().cancelFile).toBe('function');
    expect(typeof stt().saveTranscript).toBe('function');
    expect(typeof stt().lastTranscript).toBe('function');
    expect(typeof stt().onFileProgress).toBe('function');
    expect(typeof stt().onProgress).toBe('function');
  });

  it('forwards transcribeFile with one locale argument, cancelFile/lastTranscript with zero and saveTranscript with one', async () => {
    await stt().transcribeFile('zh-CN');
    expect(fake.invoke).toHaveBeenCalledWith('stt:transcribeFile', 'zh-CN');
    fake.invoke.mockClear();
    await stt().cancelFile();
    expect(fake.invoke).toHaveBeenCalledWith('stt:cancelFile');
    fake.invoke.mockClear();
    await stt().saveTranscript('srt');
    expect(fake.invoke).toHaveBeenCalledWith('stt:saveTranscript', 'srt');
    fake.invoke.mockClear();
    await stt().lastTranscript();
    expect(fake.invoke).toHaveBeenCalledWith('stt:lastTranscript');
  });

  it('forwards transcribe with four arguments (audio, mime, language, locale)', async () => {
    await stt().transcribe('audio', 'audio/webm', 'zh', 'zh-TW');
    expect(fake.invoke).toHaveBeenCalledWith('stt:transcribe', 'audio', 'audio/webm', 'zh', 'zh-TW');
  });

  it('answers INVALID without IPC when the argument count is wrong', async () => {
    await expect(stt().transcribe('audio', 'audio/webm', 'zh')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().transcribe('a', 'b', 'c', 'd', 'e')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().transcribeFile()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().transcribeFile('zh-CN', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().cancelFile('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().lastTranscript('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().saveTranscript()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().saveTranscript('txt', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('onFileProgress subscribes to stt:fileProgress and unsubscribes with the same handler', () => {
    const events: unknown[] = [];
    const unsubscribe = stt().onFileProgress((progress) => events.push(progress));
    expect(fake.on).toHaveBeenCalledTimes(1);
    const [channel, handler] = fake.on.mock.calls[0] as [
      string,
      (_event: unknown, payload: unknown) => void,
    ];
    expect(channel).toBe('stt:fileProgress');
    handler({}, { done: 3, total: 10, segments: 2 });
    expect(events).toEqual([{ done: 3, total: 10, segments: 2 }]);

    unsubscribe();
    expect(fake.removeListener).toHaveBeenCalledWith('stt:fileProgress', handler);
  });
});

describe('preload window.tellurion.stt (S270 model download)', () => {
  it('exposes modelStatus/downloadModel/cancelDownloadModel/onModelProgress', () => {
    expect(typeof stt().modelStatus).toBe('function');
    expect(typeof stt().downloadModel).toBe('function');
    expect(typeof stt().cancelDownloadModel).toBe('function');
    expect(typeof stt().onModelProgress).toBe('function');
  });

  it('forwards the three model channels with zero arguments and rejects extra ones', async () => {
    await stt().modelStatus();
    expect(fake.invoke).toHaveBeenCalledWith('stt:modelStatus');
    fake.invoke.mockClear();
    await stt().downloadModel();
    expect(fake.invoke).toHaveBeenCalledWith('stt:downloadModel');
    fake.invoke.mockClear();
    await stt().cancelDownloadModel();
    expect(fake.invoke).toHaveBeenCalledWith('stt:cancelDownloadModel');
    fake.invoke.mockClear();
    await expect(stt().modelStatus('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().downloadModel('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(stt().cancelDownloadModel('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('onModelProgress subscribes to stt:modelProgress and unsubscribes with the same handler', () => {
    const events: unknown[] = [];
    const unsubscribe = stt().onModelProgress((status) => events.push(status));
    expect(fake.on).toHaveBeenCalledTimes(1);
    const [channel, handler] = fake.on.mock.calls[0] as [string, (_event: unknown, payload: unknown) => void];
    expect(channel).toBe('stt:modelProgress');
    const payload = { state: 'downloading', bytes: 10, totalBytes: 20, file: 'model.bin', error: null, dir: null };
    handler({}, payload);
    expect(events).toEqual([payload]);
    unsubscribe();
    expect(fake.removeListener).toHaveBeenCalledWith('stt:modelProgress', handler);
  });
});
