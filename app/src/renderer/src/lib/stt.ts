// 第 8 批 · 本机语音输入 (Whisper, research/whisper-install.md). The main process owns everything
// (S24, app/src/main/stt/sttIpc.ts): installing faster-whisper into Tellurion's own venv, only after
// the owner agrees, and turning a recording into text on this computer. The page records, sends the
// bytes, and shows the status. Audio never leaves the machine.

import { useCallback, useEffect, useState } from 'react';
import type { Result } from '@/lib/service';
import { host } from '@/lib/host';

export type SttState = 'not-installed' | 'installing' | 'ready' | 'error';
export type SttStep = 'python' | 'venv' | 'install' | 'verify';
export interface SttStatus {
  state: SttState;
  progress?: { step: number; total: number; name: SttStep };
  /** An error code (PYTHON_VERSION, MODEL_MISSING, STEP_FAILED, …) when state is 'error'. */
  error?: string;
  /** Whether the speech model (faster-whisper small) is on this computer where Tellurion looks. */
  modelFound?: boolean;
  model: string;
  manifest: { packages: number; totalMB: number };
}

/** 模型下载（S270 / #107）的工作状态；和 main/stt/modelDownload.ts 的 MODEL_FILES 对齐。 */
export type SttModelDownloadState = 'idle' | 'downloading' | 'error' | 'done';
export interface SttModelDownloadStatus {
  state: SttModelDownloadState;
  bytes: number;
  totalBytes: number;
  /** 正在下载的档名（只有 downloading 时有）。 */
  file: string | null;
  /** 失败的错误码（NETWORK / HTTP / SIZE_MISMATCH / HASH_MISMATCH / STORAGE / BUSY）。 */
  error: string | null;
  /** 成功后模型所在的 hub 根（App 资料夹内）。 */
  dir: string | null;
}

/** 设定页语音卡显示的模型资讯（与 main/stt/modelDownload.ts 对齐）。 */
export const STT_MODEL_NAME = 'faster-whisper small';
export const STT_MODEL_SOURCE_URL = 'https://huggingface.co/Systran/faster-whisper-small';
export const STT_MODEL_SIZE_MB = 464;

export interface SttBridge {
  status(): Promise<Result<SttStatus>>;
  install(approved: boolean): Promise<Result<SttStatus>>;
  cancelInstall(): Promise<Result<null>>;
  transcribe(
    audio: Uint8Array,
    mime: string,
    language: string | null,
    locale?: string
  ): Promise<Result<{ text: string }>>;
  cancel(): Promise<Result<null>>;
  /** Opens a folder picker; remembers the folder if the model is in it. */
  pickModelDir(): Promise<Result<SttStatus>>;
  onProgress(listener: (status: SttStatus) => void): () => void;
  // 模型下载（S270 / #107）。Optional so older hosts and the plain mic tests still type-check.
  modelStatus?(): Promise<Result<SttModelDownloadStatus>>;
  downloadModel?(): Promise<Result<SttModelDownloadStatus>>;
  cancelDownloadModel?(): Promise<Result<null>>;
  onModelProgress?(listener: (status: SttModelDownloadStatus) => void): () => void;
  // File transcription (S44). Optional so older hosts and the plain mic tests still type-check.
  /** Main opens the file picker; resolves when the whole file is done (or CANCELLED / BUSY / TOO_LARGE …). */
  transcribeFile?(locale?: string): Promise<Result<FileTranscript>>;
  cancelFile?(): Promise<Result<null>>;
  /** Main opens a save dialog next to the source file. */
  saveTranscript?(format: 'txt' | 'srt'): Promise<Result<{ path: string }>>;
  onFileProgress?(listener: (progress: FileProgress) => void): () => void;
}

export interface FileTranscript {
  /** Source file name without its extension. */
  name: string;
  language: string | null;
  durationSec: number;
  segments: { start: number; end: number; text: string }[];
}
export interface FileProgress {
  /** Seconds of audio done so far, out of `total`. */
  done: number;
  total: number;
  segments: number;
}

/** Plain text of a transcript: one trimmed segment per line, blanks skipped. */
export function transcriptText(t: FileTranscript): string {
  return t.segments.map((s) => s.text.trim()).filter(Boolean).join('\n');
}

/** 75.4 -> "1:15", 3723 -> "1:02:03". */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

let override: SttBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setSttBridge(b: SttBridge | null) {
  override = b;
}
export function sttBridge(): SttBridge | null {
  return override ?? (host() as { stt?: SttBridge } | undefined)?.stt ?? null;
}

const failed = (code: string): Result<never> => ({ ok: false, code });
export async function settle<T>(call: () => Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await call();
  } catch {
    return failed('ERROR');
  }
}

/** The current status, kept fresh by the main process's progress pushes. */
export function useSttStatus(bridge: SttBridge | null) {
  const [status, setStatus] = useState<SttStatus | null>(null);
  const reload = useCallback(async () => {
    if (!bridge) return;
    const r = await settle(() => bridge.status());
    if (r.ok) setStatus(r.data);
  }, [bridge]);
  useEffect(() => {
    if (!bridge) return;
    void reload();
    return bridge.onProgress(setStatus);
  }, [bridge, reload]);
  return { status, setStatus, reload };
}

/** 模型下载状态：先读一次，之后由 main 的 stt:modelProgress 推来。 */
export function useSttModelDownload(bridge: SttBridge | null) {
  const [download, setDownload] = useState<SttModelDownloadStatus | null>(null);
  useEffect(() => {
    if (!bridge || !bridge.modelStatus) return;
    let alive = true;
    const off = bridge.onModelProgress?.((next) => setDownload(next));
    void settle(() => bridge.modelStatus!()).then((r) => {
      if (alive && r.ok) setDownload(r.data);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [bridge]);
  return download;
}

const DEMO_TRANSCRIPT: FileTranscript = {
  name: '周会录音',
  language: 'zh',
  durationSec: 754,
  segments: [
    { start: 0, end: 6.2, text: '好，我们开始今天的周会。' },
    { start: 6.2, end: 15.8, text: '先看上周的进度，资料库和语音输入都已经做完了。' },
    { start: 15.8, end: 27.4, text: '这周的重点是打包和手机端，大家有问题吗？' },
  ],
};

/** A pretend main process for the browser preview: installs in a few seconds, then "hears" a line. */
export function createDemoStt(text = '帮我把今天的讨论整理成三点', modelFound = true): SttBridge {
  let status: SttStatus = { state: 'not-installed', modelFound, model: 'small', manifest: { packages: 24, totalMB: 89.15 } };
  const listeners = new Set<(s: SttStatus) => void>();
  const push = (next: SttStatus) => {
    status = next;
    listeners.forEach((l) => l(status));
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let fileCancelled = false;
  const fileListeners = new Set<(p: FileProgress) => void>();
  let download: SttModelDownloadStatus = {
    state: 'idle',
    bytes: 0,
    totalBytes: STT_MODEL_SIZE_MB * 1024 * 1024,
    file: null,
    error: null,
    dir: null,
  };
  const modelListeners = new Set<(s: SttModelDownloadStatus) => void>();
  let downloadTimer: ReturnType<typeof setInterval> | null = null;
  const pushDownload = (next: SttModelDownloadStatus) => {
    download = next;
    modelListeners.forEach((l) => l(download));
  };
  const stopDownload = () => {
    if (downloadTimer) clearInterval(downloadTimer);
    downloadTimer = null;
  };
  const steps: SttStep[] = ['python', 'venv', 'install', 'verify'];
  const run = (i: number) => {
    if (i >= steps.length) return push({ ...status, state: 'ready', progress: undefined });
    push({ ...status, state: 'installing', progress: { step: i + 1, total: steps.length, name: steps[i]! } });
    timer = setTimeout(() => run(i + 1), 900);
  };
  return {
    status: async () => ({ ok: true, data: status }),
    install: async (approved) => {
      if (approved !== true) return failed('NOT_APPROVED');
      if (status.state !== 'installing') run(0);
      return { ok: true, data: status };
    },
    cancelInstall: async () => {
      if (timer) clearTimeout(timer);
      push({ ...status, state: 'not-installed', progress: undefined });
      return { ok: true, data: null };
    },
    transcribe: async () => {
      if (status.state !== 'ready') return failed('NOT_INSTALLED');
      if (status.modelFound === false) return failed('MODEL_MISSING');
      await new Promise((r) => setTimeout(r, 700));
      return { ok: true, data: { text } };
    },
    cancel: async () => ({ ok: true, data: null }),
    pickModelDir: async () => {
      push({ ...status, modelFound: true });
      return { ok: true, data: status };
    },
    onProgress: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    modelStatus: async () => ({ ok: true, data: download }),
    downloadModel: async () => {
      if (download.state === 'downloading') return { ok: true, data: download };
      const step = Math.floor(download.totalBytes / 20);
      pushDownload({ ...download, state: 'downloading', bytes: 0, file: 'model.bin', error: null, dir: null });
      downloadTimer = setInterval(() => {
        const next = Math.min(download.totalBytes, download.bytes + step);
        if (next >= download.totalBytes) {
          stopDownload();
          pushDownload({ ...download, state: 'done', bytes: download.totalBytes, file: null, dir: 'Tellurion\\stt\\models' });
          push({ ...status, modelFound: true });
          return;
        }
        pushDownload({ ...download, bytes: next });
      }, 220);
      return { ok: true, data: download };
    },
    cancelDownloadModel: async () => {
      if (download.state === 'downloading') {
        stopDownload();
        pushDownload({ ...download, state: 'idle', bytes: 0, file: null });
      }
      return { ok: true, data: null };
    },
    onModelProgress: (l) => {
      modelListeners.add(l);
      return () => modelListeners.delete(l);
    },
    transcribeFile: async () => {
      if (status.state !== 'ready') return failed('NOT_INSTALLED');
      if (status.modelFound === false) return failed('MODEL_MISSING');
      fileCancelled = false;
      const total = 754;
      for (let done = 0; done <= total; done += 150) {
        if (fileCancelled) return failed('CANCELLED');
        fileListeners.forEach((l) => l({ done: Math.min(done, total), total, segments: Math.floor(done / 30) }));
        await new Promise((r) => setTimeout(r, 400));
      }
      if (fileCancelled) return failed('CANCELLED');
      return { ok: true, data: DEMO_TRANSCRIPT };
    },
    cancelFile: async () => {
      fileCancelled = true;
      return { ok: true, data: null };
    },
    saveTranscript: async (format) => ({ ok: true, data: { path: `D:\\Tellurion\\Recordings\\${DEMO_TRANSCRIPT.name}.${format}` } }),
    onFileProgress: (l) => {
      fileListeners.add(l);
      return () => fileListeners.delete(l);
    },
  };
}

// ---- Recording ----
// MediaRecorder in the page; the main process converts whatever container Chromium gives (webm/opus)
// through PyAV. Tests and the preview swap the recorder out.

export interface Recording {
  /** Stops and hands back the recorded bytes. */
  stop(): Promise<{ audio: Uint8Array; mime: string }>;
  /** Stops and throws the recording away. */
  discard(): void;
}
export type Recorder = () => Promise<Recording>;

/** Thrown by a recorder when the microphone is refused or missing. */
export class MicError extends Error {}

export const browserRecorder: Recorder = async () => {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    throw new MicError('MIC');
  }
  const release = () => stream.getTracks().forEach((track) => track.stop());
  let media: MediaRecorder;
  try {
    media = new MediaRecorder(stream);
  } catch {
    release();
    throw new MicError('MIC');
  }
  const chunks: Blob[] = [];
  media.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };
  media.start();
  return {
    stop: () =>
      new Promise((resolve, reject) => {
        media.onstop = () => {
          release();
          const blob = new Blob(chunks, { type: media.mimeType || 'audio/webm' });
          blob.arrayBuffer().then((buf) => resolve({ audio: new Uint8Array(buf), mime: blob.type }), reject);
        };
        if (media.state === 'inactive') media.onstop(new Event('stop'));
        else media.stop();
      }),
    discard: () => {
      media.onstop = null;
      if (media.state !== 'inactive') media.stop();
      release();
    },
  };
};

let recorderOverride: Recorder | null = null;
export function setRecorder(r: Recorder | null) {
  recorderOverride = r;
}
export function recorder(): Recorder {
  return recorderOverride ?? browserRecorder;
}

/** A recorder that records nothing, for the preview. */
export const demoRecorder: Recorder = async () => ({
  stop: async () => ({ audio: new Uint8Array([0]), mime: 'audio/webm' }),
  discard: () => {},
});

/** Adds a transcript to what is already typed: a space between Latin words, nothing between CJK. */
export function appendSpoken(draft: string, text: string): string {
  if (!draft) return text;
  if (/\s$/.test(draft)) return draft + text;
  return /[A-Za-z0-9.,!?;:]$/.test(draft) && /^[A-Za-z0-9]/.test(text) ? `${draft} ${text}` : draft + text;
}
