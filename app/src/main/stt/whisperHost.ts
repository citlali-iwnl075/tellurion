// batch 8 / S20: local Whisper transcription host for the Electron main process.
// NOT wired to any production entry — no IPC, no renderer bridge, no tools, no model loading here.
/**
 * On-demand manager for Tellurion's own faster-whisper worker (`whisper_worker.py`, CPU int8).
 *
 * Scheme A: the main process starts the worker only when a transcription is requested,
 * keeps audio on this machine and reads the existing local model snapshot read-only. The Python
 * interpreter, worker script, model directory and both timeouts are supplied by the caller; no
 * machine-specific path is baked into this module.
 *
 * Behaviour:
 *  - One transcription runs at a time; other requests wait in a FIFO queue.
 *  - One JSON object per line on stdin/stdout:
 *      request  {"id": number, "audioPath": string, "language"?: string}
 *      response {"id": number, "text": string, "segments"?: [{start, end, text}]}
 *               {"id": number, "error": string}
 *  - A request timeout or cancellation recycles the worker (the next queued request starts a new
 *    one); a `{id, error}` response does not kill the worker, so the next request reuses it.
 *  - If the worker exits, crashes, closes its output or cannot be started, the active request
 *    fails with PROCESS_EXIT; the next queued or later transcribe request starts a fresh worker.
 *  - When the worker stays idle for `idleTimeoutMs` it is closed and the next request starts it
 *    again.
 *  - Cancelling a queued request only drops it; the active job and worker are left alone.
 */

export interface WhisperWritable {
  write(chunk: string, callback?: (error?: Error | null) => void): unknown;
  on?(event: 'error' | 'close', listener: (...args: unknown[]) => void): unknown;
}

export interface WhisperReadable {
  setEncoding(encoding: 'utf8'): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  on(event: 'end' | 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface WhisperChild {
  stdin: WhisperWritable;
  stdout: WhisperReadable;
  stderr?: WhisperReadable;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
  kill(): unknown;
}

export interface WhisperSpawnOptions {
  windowsHide: true;
  shell: false;
  stdio: ['pipe', 'pipe', 'pipe'];
}

export type WhisperSpawn = (
  program: string,
  args: readonly string[],
  options: WhisperSpawnOptions
) => WhisperChild;

export interface WhisperHostOptions {
  spawn: WhisperSpawn;
  /** Python interpreter inside Tellurion's own venv. */
  pythonPath: string;
  /** Path to the worker script (`whisper_worker.py`). */
  workerPath: string;
  /** Local faster-whisper model directory (read-only snapshot). */
  modelPath: string;
  /** Close the worker after this many idle milliseconds. Default 60_000. */
  idleTimeoutMs?: number;
  /** Reject and recycle the worker when one transcription takes longer. Default 120_000. */
  requestTimeoutMs?: number;
}

export interface WhisperRequest {
  audioPath: string;
  language?: string;
  /** Optional whisper initial_prompt (e.g. Simplified/Traditional script hint). */
  prompt?: string;
  signal?: AbortSignal;
}

export interface WhisperSegment {
  start: number;
  end: number;
  text: string;
}

export interface WhisperResult {
  text: string;
  segments: WhisperSegment[];
}

export type WhisperHostErrorCode =
  | 'INVALID'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'WORKER_ERROR'
  | 'PROTOCOL'
  | 'PROCESS_EXIT'
  | 'STOPPED';

export class WhisperHostError extends Error {
  readonly code: WhisperHostErrorCode;

  constructor(code: WhisperHostErrorCode, message: string) {
    super(message);
    this.name = 'WhisperHostError';
    this.code = code;
  }
}

export interface WhisperHostSnapshot {
  running: boolean;
  busy: boolean;
  queued: number;
  spawns: number;
}

export interface WhisperHost {
  transcribe(request: WhisperRequest): Promise<WhisperResult>;
  stop(): void;
  snapshot(): WhisperHostSnapshot;
}

export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
export const WHISPER_MAX_PROMPT_CHARS = 512;

type JobState = 'queued' | 'active' | 'done';

interface PendingJob {
  id: number;
  audioPath: string;
  language: string | null;
  prompt: string | null;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
  state: JobState;
  timer: ReturnType<typeof setTimeout> | null;
  resolve(result: WhisperResult): void;
  reject(error: WhisperHostError): void;
}

type ParsedResponse = { ok: true; value: WhisperResult } | { ok: false; error: WhisperHostError };

// S20 targets Windows. The caller must also resolve file grants and check
// final paths before passing them here (drive letters alone do not prove locality).
const localPath = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) ||
      /[:\x00-\x1f]/.test(value.slice(2))) {
    throw new WhisperHostError('INVALID', 'Expected an absolute local drive path');
  }
  return value;
};

const requireTimeout = (name: string, value: unknown, fallback: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new WhisperHostError('INVALID', `${name} must be a positive finite number of milliseconds`);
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

const parseResult = (message: Record<string, unknown>): ParsedResponse => {
  if (typeof message.text !== 'string') {
    return {
      ok: false,
      error: new WhisperHostError('PROTOCOL', 'Whisper worker response is missing a text string'),
    };
  }
  const segments: WhisperSegment[] = [];
  if (message.segments !== undefined) {
    if (!Array.isArray(message.segments)) {
      return {
        ok: false,
        error: new WhisperHostError('PROTOCOL', 'Whisper worker segments must be an array'),
      };
    }
    for (const entry of message.segments) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return {
          ok: false,
          error: new WhisperHostError('PROTOCOL', 'Whisper worker segment must be an object'),
        };
      }
      const segment = entry as Record<string, unknown>;
      if (
        typeof segment.start !== 'number' ||
        !Number.isFinite(segment.start) ||
        typeof segment.end !== 'number' ||
        !Number.isFinite(segment.end) ||
        segment.start < 0 || segment.end < segment.start ||
        typeof segment.text !== 'string'
      ) {
        return {
          ok: false,
          error: new WhisperHostError(
            'PROTOCOL',
            'Whisper worker segment needs finite start/end numbers and a text string'
          ),
        };
      }
      segments.push({ start: segment.start, end: segment.end, text: segment.text });
    }
  }
  return { ok: true, value: { text: message.text, segments } };
};

export const createWhisperHost = (options: WhisperHostOptions): WhisperHost => {
  if (!options || typeof options !== 'object') {
    throw new WhisperHostError('INVALID', 'options must be an object');
  }
  if (typeof options.spawn !== 'function') {
    throw new WhisperHostError('INVALID', 'spawn must be a function');
  }
  const pythonPath = localPath(options.pythonPath);
  const workerPath = localPath(options.workerPath);
  const modelPath = localPath(options.modelPath);
  const idleTimeoutMs = requireTimeout('idleTimeoutMs', options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  const requestTimeoutMs = requireTimeout(
    'requestTimeoutMs',
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS
  );

  let child: WhisperChild | null = null;
  let lineBuffer = '';
  let active: PendingJob | null = null;
  const queue: PendingJob[] = [];
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let nextId = 1;
  let spawns = 0;

  function spawnOptions(): WhisperSpawnOptions {
    return { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] };
  }

  function clearIdleTimer(): void {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function cleanupJob(job: PendingJob): void {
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

  function removeFromQueue(job: PendingJob): void {
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
  }

  function rejectJob(job: PendingJob, error: WhisperHostError): void {
    if (job.state === 'done') return;
    job.state = 'done';
    cleanupJob(job);
    removeFromQueue(job);
    if (active === job) active = null;
    job.reject(error);
  }

  function resolveJob(job: PendingJob, result: WhisperResult): void {
    if (job.state === 'done') return;
    job.state = 'done';
    cleanupJob(job);
    removeFromQueue(job);
    if (active === job) active = null;
    job.resolve(result);
  }

  function detachChild(kill: boolean): void {
    const previous = child;
    child = null;
    lineBuffer = '';
    clearIdleTimer();
    if (previous && kill) {
      try {
        previous.kill();
      } catch {
        // The worker may already be gone; nothing else to do.
      }
    }
  }

  function handleChildGone(source: WhisperChild, message: string, exited = false): void {
    if (child !== source) return;
    const error = new WhisperHostError('PROCESS_EXIT', message);
    detachChild(!exited);
    const job = active;
    if (job) rejectJob(job, error);
    pump();
  }

  function afterJobSettled(): void {
    if (active) return;
    if (queue.length > 0) pump();
    else scheduleIdle();
  }

  function scheduleIdle(): void {
    clearIdleTimer();
    if (!child || active || queue.length > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!child || active || queue.length > 0) return;
      detachChild(true);
    }, idleTimeoutMs);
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
      if (typeof message.error !== 'string' || !message.error.trim() || 'text' in message || 'segments' in message) {
        rejectJob(job, new WhisperHostError('PROTOCOL', 'Invalid worker error response'));
        detachChild(true);
        pump();
        return;
      }
      rejectJob(job, new WhisperHostError('WORKER_ERROR', 'Transcription failed'));
      afterJobSettled();
      return;
    }

    const result = parseResult(message);
    if (result.ok) {
      resolveJob(job, result.value);
      afterJobSettled();
      return;
    }
    rejectJob(job, result.error);
    detachChild(true);
    pump();
  }

  function handleStdout(current: WhisperChild, chunk: string): void {
    lineBuffer += chunk;
    let newline = lineBuffer.indexOf('\n');
    while (newline >= 0 && newline <= MAX_LINE_CHARS) {
      const rawLine = lineBuffer.slice(0, newline);
      lineBuffer = lineBuffer.slice(newline + 1);
      const before = active;
      handleLine(rawLine);
      if (child !== current) return;
      if (active !== before) {
        // Nothing else in this chunk could be a reply to a newly issued job.
        lineBuffer = '';
        return;
      }
      newline = lineBuffer.indexOf('\n');
    }
    if (lineBuffer.length > MAX_LINE_CHARS) {
      lineBuffer = '';
      const job = active;
      if (job) rejectJob(job, new WhisperHostError('PROTOCOL', 'Whisper worker response line is too long'));
      detachChild(true);
      pump();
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
      handleChildGone(current, `Whisper worker exited (code ${code})`, true);
    });
    if (typeof current.stdin.on === 'function') {
      current.stdin.on('error', broken);
      current.stdin.on('close', broken);
    }
  }

  function pump(): void {
    if (active || queue.length === 0) return;
    const job = queue.shift() as PendingJob;
    if (job.state !== 'queued') {
      pump();
      return;
    }
    clearIdleTimer();

    let current = child;
    if (!current) {
      spawns += 1;
      try {
        current = options.spawn(pythonPath, [workerPath, '--model', modelPath], spawnOptions());
      } catch {
        rejectJob(
          job,
          new WhisperHostError('PROCESS_EXIT', 'Whisper worker failed to start')
        );
        pump();
        return;
      }
      child = current;
      lineBuffer = '';
      attachChild(current);
    }

    job.state = 'active';
    active = job;
    job.timer = setTimeout(() => {
      job.timer = null;
      if (job.state !== 'active' || active !== job) return;
      rejectJob(job, new WhisperHostError('TIMEOUT', `transcription timed out after ${requestTimeoutMs} ms`));
      detachChild(true);
      pump();
    }, requestTimeoutMs);

    const payload: { id: number; audioPath: string; language?: string; prompt?: string } = {
      id: job.id,
      audioPath: job.audioPath,
    };
    if (job.language !== null) payload.language = job.language;
    if (job.prompt !== null) payload.prompt = job.prompt;
    const line = `${JSON.stringify(payload)}\n`;
    try {
      current.stdin.write(line, error => {
        if (error && active === job) handleChildGone(current, 'Whisper worker write failed');
      });
    } catch {
      handleChildGone(current, 'Whisper worker write failed');
    }
  }

  function transcribe(request: WhisperRequest): Promise<WhisperResult> {
    let audioPath: string;
    let language: string | null = null;
    let prompt: string | null = null;
    let signal: AbortSignal | null = null;
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new WhisperHostError('INVALID', 'request must be an object');
      }
      audioPath = localPath(request.audioPath);
      if (request.language !== undefined) {
        if (typeof request.language !== 'string' || !request.language.trim()) {
          throw new WhisperHostError('INVALID', 'language must be a non-empty string when provided');
        }
        language = request.language.trim();
      }
      if (request.prompt !== undefined) {
        if (typeof request.prompt !== 'string' || !request.prompt.trim()) {
          throw new WhisperHostError('INVALID', 'prompt must be a non-empty string when provided');
        }
        const trimmedPrompt = request.prompt.trim();
        if (trimmedPrompt.length > WHISPER_MAX_PROMPT_CHARS) {
          throw new WhisperHostError(
            'INVALID',
            `prompt must be at most ${WHISPER_MAX_PROMPT_CHARS} characters when provided`
          );
        }
        prompt = trimmedPrompt;
      }
      if (request.signal !== undefined) {
        if (!isAbortSignal(request.signal)) {
          throw new WhisperHostError('INVALID', 'signal must be an AbortSignal');
        }
        if (request.signal.aborted) {
          throw new WhisperHostError('CANCELLED', 'transcription cancelled');
        }
        signal = request.signal;
      }
    } catch (error) {
      return Promise.reject(
        error instanceof WhisperHostError
          ? error
          : new WhisperHostError('INVALID', 'Invalid transcription request')
      );
    }

    return new Promise<WhisperResult>((resolve, reject) => {
      const job: PendingJob = {
        id: nextId,
        audioPath,
        language,
        prompt,
        signal,
        onAbort: null,
        state: 'queued',
        timer: null,
        resolve,
        reject,
      };
      nextId += 1;
      if (signal) {
        const abort = () => {
          if (job.state === 'done') return;
          const wasActive = job.state === 'active';
          rejectJob(job, new WhisperHostError('CANCELLED', 'transcription cancelled'));
          if (wasActive) {
            detachChild(true);
            pump();
          }
        };
        job.onAbort = abort;
        signal.addEventListener('abort', abort, { once: true });
      }
      queue.push(job);
      pump();
    });
  }

  function stop(): void {
    const error = new WhisperHostError('STOPPED', 'Whisper host stopped');
    const waiting = queue.splice(0, queue.length);
    const current = active;
    active = null;
    if (current) rejectJob(current, error);
    for (const job of waiting) rejectJob(job, error);
    detachChild(true);
  }

  function snapshot(): WhisperHostSnapshot {
    return {
      running: child !== null,
      busy: active !== null,
      queued: queue.length,
      spawns,
    };
  }

  return { transcribe, stop, snapshot };
};
