import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { app, dialog, ipcMain } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { senderIs as guardSenderIs } from '../ipcGuard';
import {
  createWhisperSetup,
  whisperVenvDir,
  whisperVenvPython,
  type WhisperSetup,
  type WhisperSetupChild,
  type WhisperSetupOptions,
  type WhisperSetupSpawn,
  type WhisperSetupStep,
} from './whisperSetup';
import {
  createWhisperHost,
  type WhisperChild,
  type WhisperHost,
  type WhisperHostOptions,
  type WhisperSegment,
  type WhisperSpawn,
} from './whisperHost';
import {
  createFileProgressThrottle,
  createFileTranscribeHost,
  FILE_PROGRESS_INTERVAL_MS,
  formatTranscript,
  STT_FILE_EXTENSIONS,
  STT_MAX_TRANSCRIBE_FILE_BYTES,
  type FileTranscribeHost,
  type FileTranscribeHostOptions,
  type FileTranscribeProgress,
  type FileTranscribeResult,
  type TranscriptFormat,
} from './fileTranscribe';
import { isSttPromptLocale, transcribePromptForLocale } from './transcribePrompt';
import {
  createModelDownloader,
  MODEL_DOWNLOAD_ERROR_CODES,
  MODEL_TOTAL_BYTES,
  type ModelDownloader,
  type ModelDownloaderOptions,
  type ModelDownloadResult,
} from './modelDownload';

export {
  STT_FILE_EXTENSIONS,
  STT_MAX_TRANSCRIBE_FILE_BYTES,
  type FileTranscribeProgress,
  type FileTranscribeResult,
  type TranscriptFormat,
} from './fileTranscribe';

/** Model name reported to the renderer and used for the HF cache repo lookup. */
export const STT_MODEL = 'small';
/** Manifest shown in the consent dialog (mirrors S23's resolved requirements tree). */
export const STT_MANIFEST = { packages: 24, totalMB: 88.09 } as const;
export const STT_MODEL_REPO = 'models--Systran--faster-whisper-small';
export const STT_MODEL_FILE = 'model.bin';
export const STT_MIN_AUDIO_BYTES = 1024;
export const STT_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const STT_PROGRESS_CHANNEL = 'stt:progress';
export const STT_FILE_PROGRESS_CHANNEL = 'stt:fileProgress';
export const STT_MODEL_PROGRESS_CHANNEL = 'stt:modelProgress';

export const STT_CHANNELS = {
  status: 'stt:status',
  install: 'stt:install',
  cancelInstall: 'stt:cancelInstall',
  transcribe: 'stt:transcribe',
  cancel: 'stt:cancel',
  pickModelDir: 'stt:pickModelDir',
  transcribeFile: 'stt:transcribeFile',
  cancelFile: 'stt:cancelFile',
  saveTranscript: 'stt:saveTranscript',
  lastTranscript: 'stt:lastTranscript',
  modelStatus: 'stt:modelStatus',
  downloadModel: 'stt:downloadModel',
  cancelDownloadModel: 'stt:cancelDownloadModel',
} as const;

/** Accepted base MIME types → temp-file extension. Parameters (`;codecs=opus`) are ignored. */
export const STT_MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/mp4': 'mp4', // S406: recordings from an iPhone or iPad
};

export type SttState = 'not-installed' | 'installing' | 'ready' | 'error';
export type SttStep = WhisperSetupStep;

export interface SttProgress {
  step: number;
  total: number;
  name: SttStep;
}

export interface SttStatus {
  state: SttState;
  progress?: SttProgress;
  error?: string;
  /** Whether a local faster-whisper-small `model.bin` snapshot is currently resolvable (read-only). */
  modelFound: boolean;
  model: typeof STT_MODEL;
  manifest: { packages: number; totalMB: number };
}

/** 模型下载（#107）：只描述下载工作本身，不放进 SttStatus，既有形状不变。 */
export type SttModelDownloadState = 'idle' | 'downloading' | 'error' | 'done';

export interface SttModelDownloadStatus {
  state: SttModelDownloadState;
  bytes: number;
  totalBytes: number;
  file: string | null;
  error: string | null;
  dir: string | null;
}

const MODEL_DOWNLOAD_ERROR_SET: ReadonlySet<string> = new Set(MODEL_DOWNLOAD_ERROR_CODES);

/** Minimal synchronous fs surface used by the STT IPC layer (injectable for tests). */
export interface SttFileSystem {
  existsSync(path: string): boolean;
  readFileSync(path: string): string;
  writeFileSync(path: string, data: string): void;
  writeBytesSync(path: string, data: Uint8Array): void;
  mkdirSync(path: string): void;
  readdirSync(path: string): string[];
  unlinkSync(path: string): void;
  statSizeSync(path: string): number;
}

const nodeSttFs: SttFileSystem = {
  existsSync: (path) => existsSync(path),
  readFileSync: (path) => readFileSync(path, 'utf8'),
  writeFileSync: (path, data) => writeFileSync(path, data, 'utf8'),
  writeBytesSync: (path, data) => writeFileSync(path, data),
  mkdirSync: (path) => {
    mkdirSync(path, { recursive: true });
  },
  readdirSync: (path) => readdirSync(path) as string[],
  unlinkSync: (path) => unlinkSync(path),
  statSizeSync: (path) => statSync(path).size,
};

export interface SttModelLookup {
  fs?: Pick<SttFileSystem, 'existsSync' | 'readdirSync'>;
  env?: NodeJS.ProcessEnv;
  /** Overrides `%USERPROFILE%` for the HF cache default (tests). */
  homeDir?: string;
  /** 设定项 modelDir：覆盖 HF 快取根目录（例如 D:\huggingface\hub）。 */
  modelDir?: string | undefined;
}

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/**
 * Finds the local faster-whisper-small snapshot directory.
 *
 * Root precedence: modelDir setting → HF_HUB_CACHE → HF_HOME/hub →
 * %USERPROFILE%\.cache\huggingface\hub. Inside the root, the first
 * `models--Systran--faster-whisper-small/snapshots/<rev>/` that contains
 * `model.bin` wins. Read-only: nothing is created or downloaded.
 */
export function resolveWhisperModelDir(lookup: SttModelLookup = {}): string | null {
  const fileSystem = lookup.fs ?? nodeSttFs;
  const env = lookup.env ?? process.env;
  let cacheRoot = nonEmpty(lookup.modelDir);
  if (!cacheRoot) {
    const hubCache = nonEmpty(env.HF_HUB_CACHE);
    const hfHome = nonEmpty(env.HF_HOME);
    if (hubCache) {
      cacheRoot = hubCache;
    } else if (hfHome) {
      cacheRoot = join(hfHome, 'hub');
    } else {
      const profile = nonEmpty(lookup.homeDir) ?? nonEmpty(env.USERPROFILE) ?? homedir();
      cacheRoot = join(profile, '.cache', 'huggingface', 'hub');
    }
  }
  const snapshotsDir = join(cacheRoot, STT_MODEL_REPO, 'snapshots');
  let entries: string[];
  try {
    entries = fileSystem.readdirSync(snapshotsDir);
  } catch {
    return null;
  }
  for (const entry of [...entries].sort()) {
    const snapshot = join(snapshotsDir, entry);
    if (fileSystem.existsSync(join(snapshot, STT_MODEL_FILE))) return snapshot;
  }
  return null;
}

const MIME_BASE_PATTERN = /^[a-z]+\/[a-z0-9.+-]+$/;
const LANGUAGE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

function parseAudioMime(value: unknown): { ext: string } | null {
  if (typeof value !== 'string') return null;
  const semi = value.indexOf(';');
  const base = (semi === -1 ? value : value.slice(0, semi)).trim().toLowerCase();
  if (!MIME_BASE_PATTERN.test(base)) return null;
  const ext = STT_MIME_EXTENSIONS[base];
  return ext ? { ext } : null;
}

function parseLanguage(value: unknown): { language: string | null } | null {
  if (value === null) return { language: null };
  if (typeof value !== 'string' || !LANGUAGE_PATTERN.test(value)) return null;
  return { language: value };
}

interface InstalledRecord {
  lockSha256: string;
  verifiedAt: string;
}

function parseInstalledRecord(text: string): InstalledRecord | null {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object') return null;
    const record = value as { lockSha256?: unknown; verifiedAt?: unknown };
    if (typeof record.lockSha256 !== 'string' || typeof record.verifiedAt !== 'string') return null;
    return { lockSha256: record.lockSha256, verifiedAt: record.verifiedAt };
  } catch {
    return null;
  }
}

const SETUP_ERROR_CODES: ReadonlySet<string> = new Set([
  'INVALID',
  'NOT_APPROVED',
  'CANCELLED',
  'TIMEOUT',
  'PYTHON_VERSION',
  'STEP_FAILED',
]);
const HOST_ERROR_CODES: ReadonlySet<string> = new Set([
  'INVALID',
  'CANCELLED',
  'TIMEOUT',
  'WORKER_ERROR',
  'PROTOCOL',
  'PROCESS_EXIT',
  'STOPPED',
]);
const FILE_HOST_ERROR_CODES: ReadonlySet<string> = new Set([
  ...HOST_ERROR_CODES,
  'BUSY',
]);

function errorCode(error: unknown, allowed: ReadonlySet<string>, fallback: string): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && allowed.has(code)) return code;
  }
  return fallback;
}

function defaultBasePythonPath(env: NodeJS.ProcessEnv): string {
  const configured = nonEmpty(env.TELLURION_STT_PYTHON);
  if (configured) return configured;
  const profile = nonEmpty(env.USERPROFILE) ?? homedir();
  const local = nonEmpty(env.LOCALAPPDATA) ?? join(profile, 'AppData', 'Local');
  return join(local, 'Programs', 'Python', 'Python312', 'python.exe');
}

const defaultSetupSpawn: WhisperSetupSpawn = (program, args, options) =>
  nodeSpawn(program, [...args], {
    windowsHide: options.windowsHide,
    shell: options.shell,
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as unknown as WhisperSetupChild;

const defaultHostSpawn: WhisperSpawn = (program, args, options) =>
  nodeSpawn(program, [...args], {
    windowsHide: options.windowsHide,
    shell: options.shell,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as unknown as WhisperChild;

export interface SttOpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

export interface SttDialogFileFilter {
  name: string;
  extensions: string[];
}

export interface SttOpenDialogOptions {
  properties: string[];
  filters?: SttDialogFileFilter[];
}

export interface SttSaveDialogOptions {
  defaultPath?: string;
  filters?: SttDialogFileFilter[];
}

export interface SttSaveDialogResult {
  canceled: boolean;
  filePath?: string;
}

/** Native open/save picker seam (default electron `dialog`). */
export interface SttDialog {
  showOpenDialog(
    win: BrowserWindow,
    options: SttOpenDialogOptions
  ): Promise<SttOpenDialogResult>;
  showSaveDialog?(
    win: BrowserWindow,
    options: SttSaveDialogOptions
  ): Promise<SttSaveDialogResult>;
}

export interface SttIpcRegistrar {
  handle(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  ): void;
}

/**
 * Folder holding the two STT runtime assets (`requirements.lock.txt`, `whisper_worker.py`).
 *
 * - Dev: `<appPath>/src/main/stt` (the files live in the repo).
 * - Packaged: `<resourcesPath>/src/main/stt` (shipped outside app.asar via
 *   electron-builder extraResources, because `appPath` is then `app.asar` and the
 *   external python.exe cannot read inside asar).
 */
export function sttAssetDir(location: { isPackaged: boolean; appPath: string; resourcesPath: string }): string {
  return location.isPackaged
    ? join(location.resourcesPath, 'src', 'main', 'stt')
    : join(location.appPath, 'src', 'main', 'stt');
}

export interface SttIpcOptions {
  /** Electron userData path (default `app.getPath('userData')`). */
  userDataPath?: string;
  /** App root used for the default lock/worker paths (default `app.getAppPath()`). */
  appPath?: string;
  /** Whether the app runs from a packaged build (default `app.isPackaged`). */
  isPackaged?: boolean;
  /** Resources folder of the packaged app (default `process.resourcesPath`). */
  resourcesPath?: string;
  /** Locked requirements file (default `sttAssetDir(...)/requirements.lock.txt`). */
  requirementsPath?: string;
  /** Worker script (default `sttAssetDir(...)/whisper_worker.py`). */
  workerPath?: string;
  /** Base CPython 3.12 interpreter for whisperSetup. */
  basePythonPath?: string;
  /** Environment used for the HF cache lookup (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Overrides `%USERPROFILE%` for the HF cache default (default env.USERPROFILE || os.homedir()). */
  homeDir?: string;
  /** 设定项 modelDir：覆盖模型快取根目录；传入 getter 可即时生效。优先于 settings.json。 */
  modelDir?: string | (() => string | undefined);
  fs?: SttFileSystem;
  senderIs?: (event: IpcMainInvokeEvent, win: BrowserWindow | null) => boolean;
  /** S403: the floating command bar may read the status, transcribe and cancel. Nothing else. */
  getSpeechWindow?: () => BrowserWindow | null;
  ipcMain?: SttIpcRegistrar;
  /** Folder/file picker seam for stt:pickModelDir / stt:transcribeFile / stt:saveTranscript (default electron dialog). */
  dialog?: SttDialog;
  createSetup?: (options: WhisperSetupOptions) => WhisperSetup;
  createHost?: (options: WhisperHostOptions) => WhisperHost;
  /** File transcription worker seam (default createFileTranscribeHost). */
  createFileHost?: (options: FileTranscribeHostOptions) => FileTranscribeHost;
  /** 模型下载器工厂（测试注入假下载器，不联网；默认 createModelDownloader）。 */
  createModelDownloader?: (options: ModelDownloaderOptions) => ModelDownloader;
  setupSpawn?: WhisperSetupSpawn;
  hostSpawn?: WhisperSpawn;
  now?: () => Date;
  randomName?: () => string;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface SttIpcController {
  /** S406: for the phone link in the main process. The same single job as the desktop microphone. */
  ready(): boolean;
  transcribe(audio: Uint8Array, mime: string, language: string, locale: string, signal: AbortSignal): Promise<
    { ok: true; data: { text: string } } | { ok: false; code: string }>;
  /** Cancels a running install/transcription and stops the Whisper child process. */
  shutdown(): void;
}

type IpcResult<T> = { ok: true; data: T } | { ok: false; code: string };

type Phase =
  | { kind: 'idle' }
  | { kind: 'installing'; progress: SttProgress | null }
  | { kind: 'error'; code: string };

interface ActiveJob {
  controller: AbortController;
  tmpPath: string | null;
}

interface ActiveFileJob {
  controller: AbortController;
  host: FileTranscribeHost;
  sourcePath: string;
}

interface LastTranscript {
  sourcePath: string;
  result: FileTranscribeResult;
}

const normalizeTranscriptResult = (value: unknown): FileTranscribeResult | null => {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as {
    name?: unknown;
    language?: unknown;
    durationSec?: unknown;
    segments?: unknown;
  };
  if (typeof candidate.name !== 'string' || candidate.name.trim() === '') return null;
  if (
    candidate.language !== null &&
    candidate.language !== undefined &&
    typeof candidate.language !== 'string'
  ) {
    return null;
  }
  if (
    typeof candidate.durationSec !== 'number' ||
    !Number.isFinite(candidate.durationSec) ||
    candidate.durationSec < 0
  ) {
    return null;
  }
  if (!Array.isArray(candidate.segments)) return null;
  const segments: WhisperSegment[] = [];
  for (const entry of candidate.segments) {
    if (!entry || typeof entry !== 'object') return null;
    const segment = entry as { start?: unknown; end?: unknown; text?: unknown };
    if (
      typeof segment.start !== 'number' ||
      !Number.isFinite(segment.start) ||
      segment.start < 0 ||
      typeof segment.end !== 'number' ||
      !Number.isFinite(segment.end) ||
      segment.end < segment.start ||
      typeof segment.text !== 'string'
    ) {
      return null;
    }
    segments.push({ start: segment.start, end: segment.end, text: segment.text });
  }
  return {
    name: candidate.name,
    language: typeof candidate.language === 'string' ? candidate.language : null,
    durationSec: candidate.durationSec,
    segments,
  };
};

let activeController: SttIpcController | null = null;

/**
 * Registers the STT IPC channels (status / install / cancelInstall / transcribe / cancel).
 *
 * All handlers check `senderIs(event, getMainWindow())` (status / transcribe / cancel also
 * accept `getSpeechWindow()`) and validate their arguments
 * strictly. Every result follows the renderer's `Result<T>` contract:
 * `{ ok: true, data }` or `{ ok: false, code }`.
 */
export function registerSttIpc(
  getMainWindow: () => BrowserWindow | null,
  options: SttIpcOptions = {}
): SttIpcController {
  const env = options.env ?? process.env;
  const fileSystem = options.fs ?? nodeSttFs;
  const senderIs = options.senderIs ?? guardSenderIs;
  const maySpeak = (event: IpcMainInvokeEvent): boolean => {
    const speech = options.getSpeechWindow?.() ?? null;
    return senderIs(event, getMainWindow()) || (speech !== null && senderIs(event, speech));
  };
  const registrar: SttIpcRegistrar = options.ipcMain ?? (ipcMain as unknown as SttIpcRegistrar);
  const createSetup = options.createSetup ?? createWhisperSetup;
  const createHost = options.createHost ?? createWhisperHost;
  const createFileHost = options.createFileHost ?? createFileTranscribeHost;
  const createDownloader = options.createModelDownloader ?? createModelDownloader;
  const now = options.now ?? (() => new Date());
  const makeRandomName = options.randomName ?? (() => randomBytes(12).toString('hex'));
  const setupSpawn = options.setupSpawn ?? defaultSetupSpawn;
  const hostSpawn = options.hostSpawn ?? defaultHostSpawn;
  const dialogApi: SttDialog = options.dialog ?? (dialog as unknown as SttDialog);

  const userDataPath = options.userDataPath ?? app.getPath('userData');
  const assetDir = sttAssetDir({
    isPackaged: options.isPackaged ?? app.isPackaged === true,
    appPath: options.appPath ?? app.getAppPath(),
    resourcesPath: options.resourcesPath ?? process.resourcesPath ?? '',
  });
  const requirementsPath = options.requirementsPath ?? join(assetDir, 'requirements.lock.txt');
  const workerPath = options.workerPath ?? join(assetDir, 'whisper_worker.py');
  const basePythonPath = options.basePythonPath ?? defaultBasePythonPath(env);

  const sttDir = join(userDataPath, 'stt');
  const venvDir = whisperVenvDir(userDataPath);
  const venvPythonPath = whisperVenvPython(venvDir);
  const installedPath = join(sttDir, 'installed.json');
  const settingsPath = join(sttDir, 'settings.json');
  const tmpDir = join(sttDir, 'tmp');

  let phase: Phase = { kind: 'idle' };
  let activeSetup: WhisperSetup | null = null;
  let installToken = 0;
  let activeJob: ActiveJob | null = null;
  let host: WhisperHost | null = null;
  let hostKey: string | null = null;
  let fileJob: ActiveFileJob | null = null;
  let filePickBusy = false;
  let lastTranscript: LastTranscript | null = null;
  let closed = false;
  const idleModelDownload = (): SttModelDownloadStatus => ({
    state: 'idle',
    bytes: 0,
    totalBytes: MODEL_TOTAL_BYTES,
    file: null,
    error: null,
    dir: null,
  });
  let modelDownloadStatus: SttModelDownloadStatus = idleModelDownload();
  let modelDownloader: ModelDownloader | null = null;
  let modelDownloadToken = 0;

  const lockSha256 = (): string | null => {
    try {
      return createHash('sha256').update(fileSystem.readFileSync(requirementsPath), 'utf8').digest('hex');
    } catch {
      return null;
    }
  };

  const isInstalled = (): boolean => {
    if (!fileSystem.existsSync(venvPythonPath)) return false;
    let record: InstalledRecord | null = null;
    try {
      record = parseInstalledRecord(fileSystem.readFileSync(installedPath));
    } catch {
      return false;
    }
    if (!record) return false;
    const digest = lockSha256();
    return digest !== null && record.lockSha256 === digest;
  };

  const currentStatus = (): SttStatus => {
    const manifest = { packages: STT_MANIFEST.packages, totalMB: STT_MANIFEST.totalMB };
    const modelFound = resolveWhisperModelDir(modelLookup()) !== null;
    if (phase.kind === 'installing') {
      if (phase.progress) {
        return {
          state: 'installing',
          progress: { ...phase.progress },
          modelFound,
          model: STT_MODEL,
          manifest,
        };
      }
      return { state: 'installing', modelFound, model: STT_MODEL, manifest };
    }
    if (isInstalled()) return { state: 'ready', modelFound, model: STT_MODEL, manifest };
    if (phase.kind === 'error') {
      return { state: 'error', error: phase.code, modelFound, model: STT_MODEL, manifest };
    }
    return { state: 'not-installed', modelFound, model: STT_MODEL, manifest };
  };

  const pushStatus = (): void => {
    const win = getMainWindow();
    if (!win) return;
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send(STT_PROGRESS_CHANNEL, currentStatus());
    } catch {
      // The window went away between the checks and send(); nothing to push to.
    }
  };

  const pushFileProgress = (progress: FileTranscribeProgress): void => {
    const win = getMainWindow();
    if (!win) return;
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send(STT_FILE_PROGRESS_CHANNEL, {
        done: progress.done,
        total: progress.total,
        segments: progress.segments,
      });
    } catch {
      // The window went away between the checks and send(); drop this progress tick.
    }
  };

  const pushModelStatus = (): void => {
    const win = getMainWindow();
    if (!win) return;
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      win.webContents.send(STT_MODEL_PROGRESS_CHANNEL, { ...modelDownloadStatus });
    } catch {
      // The window went away between the checks and send(); drop this tick.
    }
  };

  const writeInstalled = (): boolean => {
    const digest = lockSha256();
    if (!digest) return false;
    try {
      fileSystem.mkdirSync(sttDir);
      const record: InstalledRecord = { lockSha256: digest, verifiedAt: now().toISOString() };
      fileSystem.writeFileSync(installedPath, `${JSON.stringify(record, null, 2)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const readSettingsModelDir = (): string | undefined => {
    try {
      const parsed: unknown = JSON.parse(fileSystem.readFileSync(settingsPath));
      if (!parsed || typeof parsed !== 'object') return undefined;
      const value = (parsed as { modelDir?: unknown }).modelDir;
      return typeof value === 'string' && value.trim() !== '' ? value : undefined;
    } catch {
      // Missing or broken settings.json counts as "not set".
      return undefined;
    }
  };

  /**
   * Precedence: options.modelDir (tests) → <userData>/stt/settings.json → HF env rules
   * (resolveWhisperModelDir falls back to HF_HUB_CACHE → HF_HOME/hub → ~/.cache/huggingface/hub).
   */
  const modelDirSetting = (): string | undefined => {
    const raw = options.modelDir;
    try {
      const value = typeof raw === 'function' ? raw() : raw;
      if (typeof value === 'string' && value.trim() !== '') return value;
    } catch {
      // Fall through to settings.json.
    }
    return readSettingsModelDir();
  };

  const normalizePickedModelDir = (selected: string): string | null => {
    const trimmed = selected.trim();
    if (!trimmed) return null;
    const cleaned = trimmed.length > 3 ? trimmed.replace(/[\\/]+$/, '') : trimmed;
    if (basename(cleaned).toLowerCase() === STT_MODEL_REPO.toLowerCase()) {
      return dirname(cleaned);
    }
    if (fileSystem.existsSync(join(cleaned, STT_MODEL_REPO))) return cleaned;
    if (fileSystem.existsSync(join(cleaned, 'hub', STT_MODEL_REPO))) return join(cleaned, 'hub');
    return null;
  };

  const writeSettingsModelDir = (modelDir: string): boolean => {
    try {
      fileSystem.mkdirSync(sttDir);
      fileSystem.writeFileSync(settingsPath, `${JSON.stringify({ modelDir }, null, 2)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const modelErrorStatus = (code: string): SttModelDownloadStatus => ({
    state: 'error',
    bytes: 0,
    totalBytes: MODEL_TOTAL_BYTES,
    file: null,
    error: MODEL_DOWNLOAD_ERROR_SET.has(code) ? code : 'STORAGE',
    dir: null,
  });

  const ensureModelDownloader = (): ModelDownloader => {
    if (modelDownloader) return modelDownloader;
    modelDownloader = createDownloader({
      userDataPath,
      onProgress: (progress) => {
        if (closed || modelDownloadStatus.state !== 'downloading') return;
        modelDownloadStatus = {
          state: 'downloading',
          bytes: progress.bytes,
          totalBytes: progress.totalBytes,
          file: progress.file,
          error: null,
          dir: null,
        };
        pushModelStatus();
      },
    });
    return modelDownloader;
  };

  const finishModelDownload = (token: number, result: ModelDownloadResult): void => {
    if (closed || token !== modelDownloadToken) return;
    if (result.ok) {
      if (!writeSettingsModelDir(result.data.modelDir)) {
        modelDownloadStatus = modelErrorStatus('STORAGE');
        pushModelStatus();
        return;
      }
      modelDownloadStatus = {
        state: 'done',
        bytes: result.data.bytes,
        totalBytes: MODEL_TOTAL_BYTES,
        file: null,
        error: null,
        dir: result.data.modelDir,
      };
      pushModelStatus();
      pushStatus();
      return;
    }
    if (result.code === 'CANCELLED') {
      modelDownloadStatus = idleModelDownload();
      pushModelStatus();
      return;
    }
    modelDownloadStatus = modelErrorStatus(result.code);
    pushModelStatus();
  };

  const startModelDownload = (): IpcResult<SttModelDownloadStatus> => {
    if (closed) return { ok: false, code: 'CANCELLED' };
    if (modelDownloadStatus.state === 'downloading') return { ok: true, data: { ...modelDownloadStatus } };
    let downloader: ModelDownloader;
    try {
      downloader = ensureModelDownloader();
    } catch {
      modelDownloadStatus = modelErrorStatus('STORAGE');
      pushModelStatus();
      return { ok: false, code: 'STORAGE' };
    }
    const token = ++modelDownloadToken;
    modelDownloadStatus = {
      state: 'downloading',
      bytes: 0,
      totalBytes: MODEL_TOTAL_BYTES,
      file: null,
      error: null,
      dir: null,
    };
    pushModelStatus();
    let running: Promise<ModelDownloadResult>;
    try {
      running = downloader.start();
    } catch {
      finishModelDownload(token, { ok: false, code: 'STORAGE' });
      return { ok: false, code: 'STORAGE' };
    }
    void running.then(
      (result) => finishModelDownload(token, result),
      () => finishModelDownload(token, { ok: false, code: 'STORAGE' })
    );
    return { ok: true, data: { ...modelDownloadStatus } };
  };

  const cancelModelDownload = (): void => {
    if (!modelDownloader || modelDownloadStatus.state !== 'downloading') return;
    try {
      modelDownloader.cancel();
    } catch {
      // Already settled; finishModelDownload will put the status back to idle.
    }
  };

  const modelLookup = (): SttModelLookup => {
    const lookup: SttModelLookup = {
      fs: fileSystem,
      env,
      modelDir: modelDirSetting(),
    };
    if (options.homeDir !== undefined) lookup.homeDir = options.homeDir;
    return lookup;
  };

  const getHost = (modelPath: string): WhisperHost => {
    const key = `${venvPythonPath}\u0000${workerPath}\u0000${modelPath}`;
    if (host && hostKey === key) return host;
    if (host) {
      const previous = host;
      host = null;
      hostKey = null;
      try {
        previous.stop();
      } catch {
        // Already stopped.
      }
    }
    const hostOptions: WhisperHostOptions = {
      spawn: hostSpawn,
      pythonPath: venvPythonPath,
      workerPath,
      modelPath,
    };
    if (options.idleTimeoutMs !== undefined) hostOptions.idleTimeoutMs = options.idleTimeoutMs;
    if (options.requestTimeoutMs !== undefined) hostOptions.requestTimeoutMs = options.requestTimeoutMs;
    const created = createHost(hostOptions);
    host = created;
    hostKey = key;
    return created;
  };

  const finishInstall = (token: number, outcome: { ok: true } | { ok: false; code: string }): void => {
    if (token !== installToken) return;
    activeSetup = null;
    if (outcome.ok) {
      phase = fileSystem.existsSync(venvPythonPath) && writeInstalled()
        ? { kind: 'idle' }
        : { kind: 'error', code: 'STEP_FAILED' };
    } else if (outcome.code === 'CANCELLED') {
      phase = { kind: 'idle' };
    } else {
      phase = { kind: 'error', code: outcome.code };
    }
    pushStatus();
  };

  const startInstall = (): IpcResult<SttStatus> => {
    const token = ++installToken;
    phase = { kind: 'installing', progress: null };
    let setup: WhisperSetup;
    try {
      setup = createSetup({
        spawn: setupSpawn,
        approved: true,
        userDataPath,
        basePythonPath,
        requirementsPath,
        onProgress: (progress) => {
          if (token !== installToken || phase.kind !== 'installing') return;
          phase = {
            kind: 'installing',
            progress: { step: progress.step, total: progress.total, name: progress.name },
          };
          pushStatus();
        },
      });
    } catch (error) {
      const code = errorCode(error, SETUP_ERROR_CODES, 'STEP_FAILED');
      phase = { kind: 'error', code };
      pushStatus();
      return { ok: false, code };
    }
    activeSetup = setup;
    let running: Promise<unknown>;
    try {
      running = setup.start();
    } catch (error) {
      const code = errorCode(error, SETUP_ERROR_CODES, 'STEP_FAILED');
      finishInstall(token, { ok: false, code });
      return { ok: false, code };
    }
    void running.then(
      () => finishInstall(token, { ok: true }),
      (error: unknown) => {
        finishInstall(token, {
          ok: false,
          code: errorCode(error, SETUP_ERROR_CODES, 'STEP_FAILED'),
        });
      }
    );
    return { ok: true, data: currentStatus() };
  };

  const cancelInstall = (): void => {
    const setup = activeSetup;
    if (!setup) return;
    activeSetup = null;
    installToken += 1;
    if (phase.kind === 'installing') phase = { kind: 'idle' };
    try {
      setup.cancel();
    } catch {
      // Setup already finished; cancel() is a no-op then.
    }
    pushStatus();
  };

  const transcribe = async (args: unknown[], signal?: AbortSignal): Promise<IpcResult<{ text: string }>> => {
    if (args.length !== 3 && args.length !== 4) return { ok: false, code: 'INVALID' };
    const [audioArg, mimeArg, languageArg, localeArg] = args;
    if (!(audioArg instanceof Uint8Array)) return { ok: false, code: 'INVALID' };
    const mime = parseAudioMime(mimeArg);
    if (!mime) return { ok: false, code: 'INVALID' };
    const parsedLanguage = parseLanguage(languageArg);
    if (!parsedLanguage) return { ok: false, code: 'INVALID' };
    if (args.length === 4 && !isSttPromptLocale(localeArg)) return { ok: false, code: 'INVALID' };
    const prompt = transcribePromptForLocale(localeArg);
    if (
      audioArg.byteLength < STT_MIN_AUDIO_BYTES ||
      audioArg.byteLength > STT_MAX_AUDIO_BYTES
    ) {
      return { ok: false, code: 'INVALID' };
    }
    if (activeJob || fileJob || filePickBusy) return { ok: false, code: 'BUSY' };
    if (!isInstalled()) return { ok: false, code: 'NOT_INSTALLED' };
    const modelPath = resolveWhisperModelDir(modelLookup());
    if (!modelPath) return { ok: false, code: 'MODEL_MISSING' };

    if (signal?.aborted) return { ok: false, code: 'CANCELLED' };
    const job: ActiveJob = { controller: new AbortController(), tmpPath: null };
    const abort = () => job.controller.abort();
    signal?.addEventListener('abort', abort);
    activeJob = job;
    try {
      fileSystem.mkdirSync(tmpDir);
      const tmpPath = join(tmpDir, `${makeRandomName()}.${mime.ext}`);
      job.tmpPath = tmpPath;
      fileSystem.writeBytesSync(tmpPath, audioArg);
      const request = {
        audioPath: tmpPath,
        signal: job.controller.signal,
        ...(parsedLanguage.language !== null ? { language: parsedLanguage.language } : {}),
        ...(prompt !== null ? { prompt } : {}),
      };
      const result = await getHost(modelPath).transcribe(request);
      const text = result && typeof result.text === 'string' ? result.text : null;
      if (text === null) return { ok: false, code: 'WORKER_ERROR' };
      return { ok: true, data: { text } };
    } catch (error) {
      return { ok: false, code: errorCode(error, HOST_ERROR_CODES, 'WORKER_ERROR') };
    } finally {
      signal?.removeEventListener('abort', abort);
      if (job.tmpPath !== null) {
        try {
          fileSystem.unlinkSync(job.tmpPath);
        } catch {
          // Already gone (or still held open by the OS); nothing else to clean up here.
        }
      }
      if (activeJob === job) activeJob = null;
    }
  };

  const isAllowedFileExtension = (filePath: string): boolean => {
    const ext = extname(filePath).toLowerCase().replace(/^\./, '');
    return (STT_FILE_EXTENSIONS as readonly string[]).includes(ext);
  };

  const transcribeFile = async (event: IpcMainInvokeEvent, args: unknown[]): Promise<unknown> => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length > 1) return { ok: false, code: 'INVALID' };
    if (args.length === 1 && !isSttPromptLocale(args[0])) return { ok: false, code: 'INVALID' };
    const prompt = transcribePromptForLocale(args[0]);
    if (activeJob || fileJob || filePickBusy) return { ok: false, code: 'BUSY' };
    if (!isInstalled()) return { ok: false, code: 'NOT_INSTALLED' };
    const modelPath = resolveWhisperModelDir(modelLookup());
    if (!modelPath) return { ok: false, code: 'MODEL_MISSING' };
    const win = getMainWindow();
    if (!win) return { ok: false, code: 'FORBIDDEN' };
    if (closed) return { ok: false, code: 'CANCELLED' };

    let picked: SttOpenDialogResult;
    filePickBusy = true;
    try {
      picked = await dialogApi.showOpenDialog(win, {
        properties: ['openFile'],
        filters: [{ name: 'Audio / Video', extensions: [...STT_FILE_EXTENSIONS] }],
      });
    } catch {
      return { ok: false, code: 'CANCELLED' };
    } finally {
      filePickBusy = false;
    }
    if (
      !picked ||
      picked.canceled ||
      !Array.isArray(picked.filePaths) ||
      picked.filePaths.length === 0
    ) {
      return { ok: false, code: 'CANCELLED' };
    }
    const selected = picked.filePaths[0];
    if (typeof selected !== 'string' || selected.trim() === '') {
      return { ok: false, code: 'CANCELLED' };
    }
    const sourcePath = selected;
    if (!isAllowedFileExtension(sourcePath)) return { ok: false, code: 'INVALID' };
    let size: number;
    try {
      size = fileSystem.statSizeSync(sourcePath);
    } catch {
      return { ok: false, code: 'INVALID' };
    }
    if (!Number.isFinite(size) || size < 0) return { ok: false, code: 'INVALID' };
    if (size > STT_MAX_TRANSCRIBE_FILE_BYTES) return { ok: false, code: 'TOO_LARGE' };
    if (closed) return { ok: false, code: 'CANCELLED' };
    if (activeJob || fileJob) return { ok: false, code: 'BUSY' };

    let fileHost: FileTranscribeHost;
    try {
      fileHost = createFileHost({
        spawn: hostSpawn,
        pythonPath: venvPythonPath,
        workerPath,
        modelPath,
      });
    } catch (error) {
      return { ok: false, code: errorCode(error, FILE_HOST_ERROR_CODES, 'WORKER_ERROR') };
    }
    const job: ActiveFileJob = { controller: new AbortController(), host: fileHost, sourcePath };
    fileJob = job;
    try {
      const throttle = createFileProgressThrottle(
        (progress) => pushFileProgress(progress),
        () => now().getTime(),
        FILE_PROGRESS_INTERVAL_MS
      );
      const result = await fileHost.transcribe({
        path: sourcePath,
        signal: job.controller.signal,
        onProgress: (progress) => throttle.push(progress),
        ...(prompt !== null ? { prompt } : {}),
      });
      throttle.flush();
      const transcript = normalizeTranscriptResult(result);
      if (!transcript) return { ok: false, code: 'WORKER_ERROR' };
      lastTranscript = { sourcePath, result: transcript };
      return { ok: true, data: transcript };
    } catch (error) {
      return { ok: false, code: errorCode(error, FILE_HOST_ERROR_CODES, 'WORKER_ERROR') };
    } finally {
      if (fileJob === job) fileJob = null;
    }
  };

  const saveTranscript = async (event: IpcMainInvokeEvent, args: unknown[]): Promise<unknown> => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 1) return { ok: false, code: 'INVALID' };
    const format = args[0];
    if (format !== 'txt' && format !== 'srt') return { ok: false, code: 'INVALID' };
    const last = lastTranscript;
    if (!last) return { ok: false, code: 'NOTHING' };
    const win = getMainWindow();
    if (!win) return { ok: false, code: 'FORBIDDEN' };
    if (typeof dialogApi.showSaveDialog !== 'function') return { ok: false, code: 'STEP_FAILED' };
    const defaultPath = join(dirname(last.sourcePath), `${last.result.name}.${format}`);
    let saved: SttSaveDialogResult;
    try {
      saved = await dialogApi.showSaveDialog(win, {
        defaultPath,
        filters: [
          {
            name: format === 'srt' ? 'SubRip subtitle' : 'Plain text',
            extensions: [format],
          },
        ],
      });
    } catch {
      return { ok: false, code: 'CANCELLED' };
    }
    if (
      !saved ||
      saved.canceled ||
      typeof saved.filePath !== 'string' ||
      saved.filePath.trim() === ''
    ) {
      return { ok: false, code: 'CANCELLED' };
    }
    const targetPath = saved.filePath;
    try {
      fileSystem.writeFileSync(
        targetPath,
        formatTranscript(last.result, format as TranscriptFormat)
      );
    } catch {
      return { ok: false, code: 'WRITE_FAILED' };
    }
    return { ok: true, data: { path: targetPath } };
  };

  registrar.handle(STT_CHANNELS.status, (event, ...args) => {
    if (!maySpeak(event)) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    return { ok: true, data: currentStatus() };
  });

  registrar.handle(STT_CHANNELS.install, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 1 || typeof args[0] !== 'boolean') return { ok: false, code: 'INVALID' };
    // The user's consent flag: only the literal true may touch whisperSetup.
    if (args[0] !== true) return { ok: false, code: 'NOT_APPROVED' };
    if (phase.kind === 'installing') return { ok: true, data: currentStatus() };
    if (isInstalled()) return { ok: true, data: currentStatus() };
    return startInstall();
  });

  registrar.handle(STT_CHANNELS.cancelInstall, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    cancelInstall();
    return { ok: true, data: null };
  });

  registrar.handle(STT_CHANNELS.transcribe, (event, ...args) =>
    maySpeak(event) ? transcribe(args) : { ok: false, code: 'FORBIDDEN' });

  registrar.handle(STT_CHANNELS.cancel, (event, ...args) => {
    if (!maySpeak(event)) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    if (activeJob) activeJob.controller.abort();
    return { ok: true, data: null };
  });

  registrar.handle(STT_CHANNELS.transcribeFile, (event, ...args) => transcribeFile(event, args));

  registrar.handle(STT_CHANNELS.cancelFile, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    const job = fileJob;
    if (job) {
      fileJob = null;
      try {
        job.controller.abort();
      } catch {
        // Already settled.
      }
      try {
        job.host.cancel();
      } catch {
        // Already settled.
      }
    }
    return { ok: true, data: null };
  });

  registrar.handle(STT_CHANNELS.saveTranscript, (event, ...args) => saveTranscript(event, args));

  registrar.handle(STT_CHANNELS.lastTranscript, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    return { ok: true, data: lastTranscript ? lastTranscript.result : null };
  });

  registrar.handle(STT_CHANNELS.pickModelDir, async (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    const win = getMainWindow();
    if (!win) return { ok: false, code: 'FORBIDDEN' };
    let picked: SttOpenDialogResult;
    try {
      picked = await dialogApi.showOpenDialog(win, { properties: ['openDirectory'] });
    } catch {
      return { ok: false, code: 'CANCELLED' };
    }
    if (
      !picked ||
      picked.canceled ||
      !Array.isArray(picked.filePaths) ||
      picked.filePaths.length === 0
    ) {
      return { ok: false, code: 'CANCELLED' };
    }
    const selected = picked.filePaths[0];
    if (typeof selected !== 'string' || selected.trim() === '') {
      return { ok: false, code: 'CANCELLED' };
    }
    // The user may pick the hub root, its parent (containing hub/), or the repo dir itself.
    const hubRoot = normalizePickedModelDir(selected);
    const snapshot = hubRoot
      ? resolveWhisperModelDir({ fs: fileSystem, modelDir: hubRoot })
      : null;
    if (!hubRoot || !snapshot) return { ok: false, code: 'MODEL_MISSING' };
    if (!writeSettingsModelDir(hubRoot)) return { ok: false, code: 'STEP_FAILED' };
    pushStatus();
    return { ok: true, data: currentStatus() };
  });

  registrar.handle(STT_CHANNELS.modelStatus, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    return { ok: true, data: { ...modelDownloadStatus } };
  });

  registrar.handle(STT_CHANNELS.downloadModel, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    return startModelDownload();
  });

  registrar.handle(STT_CHANNELS.cancelDownloadModel, (event, ...args) => {
    if (!senderIs(event, getMainWindow())) return { ok: false, code: 'FORBIDDEN' };
    if (args.length !== 0) return { ok: false, code: 'INVALID' };
    cancelModelDownload();
    return { ok: true, data: null };
  });

  const shutdown = (): void => {
    closed = true;
    installToken += 1;
    const wasDownloading = modelDownloadStatus.state === 'downloading';
    modelDownloadToken += 1;
    modelDownloadStatus = idleModelDownload();
    if (wasDownloading && modelDownloader) {
      try {
        modelDownloader.cancel();
      } catch {
        // Already finished.
      }
    }
    const setup = activeSetup;
    activeSetup = null;
    if (phase.kind === 'installing') phase = { kind: 'idle' };
    if (setup) {
      try {
        setup.cancel();
      } catch {
        // Already finished.
      }
    }
    if (activeJob) {
      try {
        activeJob.controller.abort();
      } catch {
        // Already settled.
      }
    }
    const runningFileJob = fileJob;
    fileJob = null;
    if (runningFileJob) {
      try {
        runningFileJob.controller.abort();
      } catch {
        // Already settled.
      }
      try {
        runningFileJob.host.cancel();
      } catch {
        // Already settled.
      }
    }
    const runningHost = host;
    host = null;
    hostKey = null;
    if (runningHost) {
      try {
        runningHost.stop();
      } catch {
        // Already stopped.
      }
    }
  };

  const controller: SttIpcController = {
    shutdown,
    ready: () => isInstalled() && resolveWhisperModelDir(modelLookup()) !== null,
    transcribe: (audio, mime, language, locale, signal) => transcribe([audio, mime, language, locale], signal),
  };
  activeController = controller;
  return controller;
}

/** S406: the running recogniser for the phone link; not ready before the window registered it. */
export const speech: Pick<SttIpcController, 'ready' | 'transcribe'> = {
  ready: () => activeController?.ready() ?? false,
  transcribe: async (...args) => activeController?.transcribe(...args) ?? { ok: false, code: 'NOT_INSTALLED' },
};

/** Mirrors the remote* modules' destroy hooks: cancels STT work when the main window closes. */
export function destroySttIpc(): void {
  activeController?.shutdown();
}
