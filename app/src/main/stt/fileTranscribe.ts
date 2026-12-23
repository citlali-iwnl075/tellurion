// batch 8 / S44: long-form audio/video file transcription helpers.
//
// Uses the `{type: "file"}` request of whisper_worker.py:
//   request  {"id": number, "type": "file", "path": string, "language"?: string}
//   progress {"id": number, "type": "segment", "start": number, "end": number, "text": string,
//             "duration": number}   (one line per decoded segment, flushed immediately)
//   done     {"id": number, "type": "done", "language": string | null, "duration": number}
//   error    {"id": number, "error": string}
//
// The microphone protocol in whisperHost.ts is untouched. Each file job runs its own worker child
// (a segment line also carries `text`, so it must never be fed to whisperHost's final-result
// parser); the child is killed when the job finishes, fails or is cancelled, and the next job
// starts a fresh worker.
import { basename, extname } from 'node:path';
import type { WhisperChild, WhisperSegment, WhisperSpawn } from './whisperHost';

/** Extensions offered by the stt:transcribeFile picker (lower-case, without dot). */
export const STT_FILE_EXTENSIONS = [
  'mp3',
  'm4a',
  'wav',
  'flac',
  'ogg',
  'opus',
  'webm',
  'mp4',
  'mov',
  'mkv',
] as const;

/** Files larger than 2 GiB are rejected before a worker is started. */
export const STT_MAX_TRANSCRIBE_FILE_BYTES = 2 * 1024 * 1024 * 1024;

/** Minimum gap between two `stt:fileProgress` events pushed to the window. */
export const FILE_PROGRESS_INTERVAL_MS = 300;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_LINE_CHARS = 4 * 1024 * 1024;

export interface FileTranscribeProgress {
  /** End (seconds) of the last decoded segment. */
  done: number;
  /** Media duration (seconds) reported by the worker. */
  total: number;
  /** Number of segment lines received so far. */
  segments: number;
}

export interface FileTranscribeResult {
  /** Source file name without its extension (used as the default export name). */
  name: string;
  language: string | null;
  durationSec: number;
  segments: WhisperSegment[];
}

export type TranscriptFormat = 'txt' | 'srt';

export interface FileTranscribeRequest {
  path: string;
  language?: string;
  /** Optional whisper initial_prompt (e.g. Simplified/Traditional script hint). */
  prompt?: string;
  signal?: AbortSignal;
  onProgress?: (progress: FileTranscribeProgress) => void;
}

export type FileTranscribeErrorCode =
  | 'INVALID'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'WORKER_ERROR'
  | 'PROTOCOL'
  | 'PROCESS_EXIT'
  | 'STOPPED'
  | 'BUSY';

export class FileTranscribeError extends Error {
  readonly code: FileTranscribeErrorCode;

  constructor(code: FileTranscribeErrorCode, message: string) {
    super(message);
    this.name = 'FileTranscribeError';
    this.code = code;
  }
}

export interface FileTranscribeHostOptions {
  spawn: WhisperSpawn;
  /** Python interpreter inside Tellurion's own venv. */
  pythonPath: string;
  /** Path to the worker script (`whisper_worker.py`). */
  workerPath: string;
  /** Local faster-whisper model directory (read-only snapshot). */
  modelPath: string;
  /** Optional hard timeout per file. Disabled by default: long audio can take hours. */
  requestTimeoutMs?: number;
}

export interface FileTranscribeHost {
  transcribe(request: FileTranscribeRequest): Promise<FileTranscribeResult>;
  cancel(): void;
  stop(): void;
  snapshot(): { running: boolean; busy: boolean; spawns: number };
}

// Same local-only rule as whisperHost.ts: drive-letter path with no colon or control character
// after the drive prefix. The caller still owns the file-picker grant.
const localPath = (value: unknown): string => {
  if (
    typeof value !== 'string' ||
    !/^[a-z]:[\\/]/i.test(value) ||
    /[:\x00-\x1f]/.test(value.slice(2))
  ) {
    throw new FileTranscribeError('INVALID', 'Expected an absolute local drive path');
  }
  return value;
};

const isAbortSignal = (value: unknown): value is AbortSignal => {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as {
    aborted?: unknown;
    addEventListener?: unknown;
    removeEventListener?: unknown;
  };
  return (
    typeof candidate.aborted === 'boolean' &&
    typeof candidate.addEventListener === 'function' &&
    typeof candidate.removeEventListener === 'function'
  );
};

const sourceName = (filePath: string): string => basename(filePath, extname(filePath)) || basename(filePath);

export const FILE_TRANSCRIBE_MAX_PROMPT_CHARS = 512;

type ParsedSegment =
  | { ok: true; segment: WhisperSegment; duration: number }
  | { ok: false; error: FileTranscribeError };

const parseSegment = (message: Record<string, unknown>): ParsedSegment => {
  if (
    typeof message.start !== 'number' ||
    !Number.isFinite(message.start) ||
    typeof message.end !== 'number' ||
    !Number.isFinite(message.end) ||
    message.start < 0 ||
    message.end < message.start ||
    typeof message.text !== 'string' ||
    typeof message.duration !== 'number' ||
    !Number.isFinite(message.duration) ||
    message.duration < 0
  ) {
    return {
      ok: false,
      error: new FileTranscribeError(
        'PROTOCOL',
        'Whisper file segment needs finite start/end/duration numbers and a text string'
      ),
    };
  }
  return {
    ok: true,
    segment: { start: message.start, end: message.end, text: message.text },
    duration: message.duration,
  };
};

type ParsedDone =
  | { ok: true; language: string | null; duration: number }
  | { ok: false; error: FileTranscribeError };

const parseDone = (message: Record<string, unknown>): ParsedDone => {
  let language: string | null = null;
  if (message.language !== null && message.language !== undefined) {
    if (typeof message.language !== 'string' || !message.language.trim()) {
      return {
        ok: false,
        error: new FileTranscribeError('PROTOCOL', 'Whisper file done language must be a string or null'),
      };
    }
    language = message.language;
  }
  if (
    typeof message.duration !== 'number' ||
    !Number.isFinite(message.duration) ||
    message.duration < 0
  ) {
    return {
      ok: false,
      error: new FileTranscribeError('PROTOCOL', 'Whisper file done needs a finite non-negative duration'),
    };
  }
  return { ok: true, language, duration: message.duration };
};

interface PendingFileJob {
  id: number;
  path: string;
  name: string;
  requestLanguage: string | null;
  requestPrompt: string | null;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
  segments: WhisperSegment[];
  onProgress?: (progress: FileTranscribeProgress) => void;
  done: boolean;
  resolve(result: FileTranscribeResult): void;
  reject(error: FileTranscribeError): void;
}

export const createFileTranscribeHost = (options: FileTranscribeHostOptions): FileTranscribeHost => {
  if (!options || typeof options !== 'object') {
    throw new FileTranscribeError('INVALID', 'options must be an object');
  }
  if (typeof options.spawn !== 'function') {
    throw new FileTranscribeError('INVALID', 'spawn must be a function');
  }
  const pythonPath = localPath(options.pythonPath);
  const workerPath = localPath(options.workerPath);
  const modelPath = localPath(options.modelPath);
  let requestTimeoutMs: number | null = null;
  if (options.requestTimeoutMs !== undefined) {
    if (
      typeof options.requestTimeoutMs !== 'number' ||
      !Number.isFinite(options.requestTimeoutMs) ||
      options.requestTimeoutMs <= 0 ||
      options.requestTimeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new FileTranscribeError('INVALID', 'requestTimeoutMs must be a positive finite number of milliseconds');
    }
    requestTimeoutMs = options.requestTimeoutMs;
  }

  let child: WhisperChild | null = null;
  let lineBuffer = '';
  let active: PendingFileJob | null = null;
  let nextId = 1;
  let spawns = 0;

  function cleanupJob(job: PendingFileJob): void {
    if (job.timer !== null) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener('abort', job.onAbort);
    }
    job.onAbort = null;
    job.signal = null;
  }

  function detachChild(kill: boolean): void {
    const previous = child;
    child = null;
    lineBuffer = '';
    if (previous && kill) {
      try {
        previous.kill();
      } catch {
        // The worker may already be gone; nothing else to do.
      }
    }
  }

  function settleResolve(job: PendingFileJob, result: FileTranscribeResult): void {
    if (job.done) return;
    job.done = true;
    cleanupJob(job);
    if (active === job) active = null;
    detachChild(true);
    job.resolve(result);
  }

  function settleReject(job: PendingFileJob, error: FileTranscribeError): void {
    if (job.done) return;
    job.done = true;
    cleanupJob(job);
    if (active === job) active = null;
    detachChild(true);
    job.reject(error);
  }

  function emitProgress(job: PendingFileJob, progress: FileTranscribeProgress): void {
    if (!job.onProgress) return;
    try {
      job.onProgress({ done: progress.done, total: progress.total, segments: progress.segments });
    } catch {
      // Progress is best-effort; a listener error must not break the protocol handling.
    }
  }

  function handleLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore stray non-JSON output; the worker reserves stdout for protocol lines.
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const message = parsed as Record<string, unknown>;
    const job = active;
    if (!job || message.id !== job.id) return; // Late, stale or unknown response id.

    if ('error' in message) {
      if (typeof message.error !== 'string' || !message.error.trim()) {
        settleReject(job, new FileTranscribeError('PROTOCOL', 'Invalid worker error response'));
        return;
      }
      settleReject(job, new FileTranscribeError('WORKER_ERROR', 'Transcription failed'));
      return;
    }

    if (message.type === 'segment') {
      const segment = parseSegment(message);
      if (!segment.ok) {
        settleReject(job, segment.error);
        return;
      }
      job.segments.push(segment.segment);
      emitProgress(job, {
        done: segment.segment.end,
        total: segment.duration,
        segments: job.segments.length,
      });
      return;
    }

    if (message.type === 'done') {
      const finished = parseDone(message);
      if (!finished.ok) {
        settleReject(job, finished.error);
        return;
      }
      emitProgress(job, {
        done: finished.duration,
        total: finished.duration,
        segments: job.segments.length,
      });
      settleResolve(job, {
        name: job.name,
        language: finished.language,
        durationSec: finished.duration,
        segments: job.segments,
      });
      return;
    }

    settleReject(job, new FileTranscribeError('PROTOCOL', 'Unknown whisper file response'));
  }

  function handleChildGone(source: WhisperChild, message: string): void {
    if (child !== source) return;
    const job = active;
    if (job) {
      settleReject(job, new FileTranscribeError('PROCESS_EXIT', message));
      return;
    }
    detachChild(false);
  }

  function handleStdout(current: WhisperChild, chunk: string): void {
    lineBuffer += chunk;
    let newline = lineBuffer.indexOf('\n');
    while (newline >= 0 && newline <= MAX_LINE_CHARS) {
      const rawLine = lineBuffer.slice(0, newline);
      lineBuffer = lineBuffer.slice(newline + 1);
      handleLine(rawLine);
      if (child !== current) return;
      newline = lineBuffer.indexOf('\n');
    }
    if (lineBuffer.length > MAX_LINE_CHARS) {
      lineBuffer = '';
      const job = active;
      if (job) {
        settleReject(job, new FileTranscribeError('PROTOCOL', 'Whisper worker response line is too long'));
      } else {
        detachChild(true);
      }
    }
  }

  function attachChild(current: WhisperChild): void {
    current.stdout.setEncoding('utf8');
    current.stdout.on('data', (chunk: string) => {
      if (child !== current) return;
      handleStdout(current, chunk);
    });
    const closed = () => handleChildGone(current, 'Whisper worker closed its output');
    const broken = () => handleChildGone(current, 'Whisper worker pipe failed');
    current.stdout.on('end', closed);
    current.stdout.on('close', closed);
    current.stdout.on('error', broken);
    if (current.stderr) {
      current.stderr.setEncoding('utf8');
      current.stderr.on('data', () => {}); // Drain without retaining file paths or audio metadata.
      current.stderr.on('error', broken);
    }
    current.on('error', () => handleChildGone(current, 'Whisper worker failed'));
    current.on('exit', (code: number | null) => {
      handleChildGone(current, `Whisper worker exited (code ${code})`);
    });
    if (typeof current.stdin.on === 'function') {
      current.stdin.on('error', broken);
      current.stdin.on('close', broken);
    }
  }

  function transcribe(request: FileTranscribeRequest): Promise<FileTranscribeResult> {
    let filePath: string;
    let language: string | null = null;
    let prompt: string | null = null;
    let signal: AbortSignal | null = null;
    let onProgress: ((progress: FileTranscribeProgress) => void) | undefined;
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new FileTranscribeError('INVALID', 'request must be an object');
      }
      filePath = localPath(request.path);
      if (request.language !== undefined) {
        if (typeof request.language !== 'string' || !request.language.trim()) {
          throw new FileTranscribeError('INVALID', 'language must be a non-empty string when provided');
        }
        language = request.language.trim();
      }
      if (request.prompt !== undefined) {
        if (typeof request.prompt !== 'string' || !request.prompt.trim()) {
          throw new FileTranscribeError('INVALID', 'prompt must be a non-empty string when provided');
        }
        const trimmedPrompt = request.prompt.trim();
        if (trimmedPrompt.length > FILE_TRANSCRIBE_MAX_PROMPT_CHARS) {
          throw new FileTranscribeError(
            'INVALID',
            `prompt must be at most ${FILE_TRANSCRIBE_MAX_PROMPT_CHARS} characters when provided`
          );
        }
        prompt = trimmedPrompt;
      }
      if (request.signal !== undefined) {
        if (!isAbortSignal(request.signal)) {
          throw new FileTranscribeError('INVALID', 'signal must be an AbortSignal');
        }
        if (request.signal.aborted) {
          throw new FileTranscribeError('CANCELLED', 'transcription cancelled');
        }
        signal = request.signal;
      }
      if (request.onProgress !== undefined) {
        if (typeof request.onProgress !== 'function') {
          throw new FileTranscribeError('INVALID', 'onProgress must be a function when provided');
        }
        onProgress = request.onProgress;
      }
    } catch (error) {
      return Promise.reject(
        error instanceof FileTranscribeError
          ? error
          : new FileTranscribeError('INVALID', 'Invalid file transcription request')
      );
    }
    if (active) {
      return Promise.reject(new FileTranscribeError('BUSY', 'A file transcription is already running'));
    }

    return new Promise<FileTranscribeResult>((resolve, reject) => {
      const job: PendingFileJob = {
        id: nextId,
        path: filePath,
        name: sourceName(filePath),
        requestLanguage: language,
        requestPrompt: prompt,
        signal,
        onAbort: null,
        timer: null,
        segments: [],
        done: false,
        resolve,
        reject,
      };
      if (onProgress) job.onProgress = onProgress;
      nextId += 1;
      active = job;

      if (signal) {
        const abort = () => {
          if (job.done) return;
          settleReject(job, new FileTranscribeError('CANCELLED', 'transcription cancelled'));
        };
        job.onAbort = abort;
        signal.addEventListener('abort', abort, { once: true });
      }

      let current: WhisperChild;
      spawns += 1;
      try {
        current = options.spawn(pythonPath, [workerPath, '--model', modelPath], {
          windowsHide: true,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch {
        settleReject(job, new FileTranscribeError('PROCESS_EXIT', 'Whisper worker failed to start'));
        return;
      }
      child = current;
      lineBuffer = '';
      attachChild(current);

      if (requestTimeoutMs !== null) {
        job.timer = setTimeout(() => {
          job.timer = null;
          if (job.done || active !== job) return;
          settleReject(
            job,
            new FileTranscribeError('TIMEOUT', `file transcription timed out after ${requestTimeoutMs} ms`)
          );
        }, requestTimeoutMs);
      }

      const payload: { id: number; type: 'file'; path: string; language?: string; prompt?: string } = {
        id: job.id,
        type: 'file',
        path: job.path,
      };
      if (job.requestLanguage !== null) payload.language = job.requestLanguage;
      if (job.requestPrompt !== null) payload.prompt = job.requestPrompt;
      const line = `${JSON.stringify(payload)}\n`;
      try {
        current.stdin.write(line, error => {
          if (error && active === job) {
            settleReject(job, new FileTranscribeError('PROCESS_EXIT', 'Whisper worker write failed'));
          }
        });
      } catch {
        if (active === job) {
          settleReject(job, new FileTranscribeError('PROCESS_EXIT', 'Whisper worker write failed'));
        }
      }
    });
  }

  function cancel(): void {
    const job = active;
    if (job) {
      settleReject(job, new FileTranscribeError('CANCELLED', 'transcription cancelled'));
      return;
    }
    detachChild(true);
  }

  function stop(): void {
    const job = active;
    if (job) {
      settleReject(job, new FileTranscribeError('STOPPED', 'Whisper host stopped'));
      return;
    }
    detachChild(true);
  }

  function snapshot(): { running: boolean; busy: boolean; spawns: number } {
    return { running: child !== null, busy: active !== null, spawns };
  }

  return { transcribe, cancel, stop, snapshot };
};

export interface FileProgressThrottle {
  push(progress: FileTranscribeProgress): void;
  flush(): void;
}

/**
 * Leading-edge throttle with a deterministic injected clock (no timers): the first push is
 * emitted immediately, pushes within `intervalMs` are coalesced into `pending`, and the next
 * push that arrives after the interval (or `flush()`) emits the latest value.
 */
export function createFileProgressThrottle(
  emit: (progress: FileTranscribeProgress) => void,
  nowMs: () => number,
  intervalMs: number = FILE_PROGRESS_INTERVAL_MS
): FileProgressThrottle {
  let lastEmitMs = Number.NEGATIVE_INFINITY;
  let pending: FileTranscribeProgress | null = null;
  return {
    push(progress: FileTranscribeProgress): void {
      const t = nowMs();
      if (t - lastEmitMs >= intervalMs) {
        lastEmitMs = t;
        pending = null;
        emit({ done: progress.done, total: progress.total, segments: progress.segments });
      } else {
        pending = { done: progress.done, total: progress.total, segments: progress.segments };
      }
    },
    flush(): void {
      if (pending === null) return;
      const next = pending;
      pending = null;
      lastEmitMs = nowMs();
      emit(next);
    },
  };
}

/** `HH:MM:SS,mmm` for SubRip; rounds to the nearest millisecond so 59.9996 carries into 00:01:00,000. */
export function formatSrtTimestamp(seconds: number): string {
  const totalMs = Math.max(0, Math.round(seconds * 1000));
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  const pad = (value: number, width: number): string => String(value).padStart(width, '0');
  return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms, 3)}`;
}

/** Plain text: one trimmed segment per line, blank segments skipped, trailing newline if non-empty. */
export function formatTranscriptTxt(segments: readonly WhisperSegment[]): string {
  const lines = segments.map((segment) => segment.text.trim()).filter((line) => line !== '');
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/** SubRip: numbered cues separated by a blank line, `HH:MM:SS,mmm --> HH:MM:SS,mmm`. */
export function formatTranscriptSrt(segments: readonly WhisperSegment[]): string {
  if (segments.length === 0) return '';
  const blocks = segments.map((segment, index) => {
    const text = segment.text.trim();
    return `${index + 1}\n${formatSrtTimestamp(segment.start)} --> ${formatSrtTimestamp(segment.end)}\n${text}`;
  });
  return `${blocks.join('\n\n')}\n`;
}

export function formatTranscript(
  transcript: Pick<FileTranscribeResult, 'segments'>,
  format: TranscriptFormat
): string {
  return format === 'srt' ? formatTranscriptSrt(transcript.segments) : formatTranscriptTxt(transcript.segments);
}
