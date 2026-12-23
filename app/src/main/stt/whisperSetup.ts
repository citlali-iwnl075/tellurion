// batch 8 / S23: Whisper first-run installer state machine for the Electron main process.
// NOT wired to any production entry — no IPC, no renderer bridge, no UI. Nothing here creates a
// venv, runs pip/python or downloads a wheel unless a caller injects a real spawn and calls
// start() with `approved: true` (explicit user consent).
/**
 * Prepares Tellurion's own faster-whisper venv in four steps:
 *
 *   1. python  — `<base python> --version` must report CPython 3.12.x (no side effects yet)
 *   2. venv    — `<base python> -m venv <userData>/stt/venv`
 *   3. install — `<venv python> -m pip install --only-binary=:all: --no-cache-dir
 *                 --require-hashes -r requirements.lock.txt`
 *   4. verify  — `<venv python> -c "import faster_whisper, ctranslate2, ..."`
 *
 * Every step's spawn is supplied by the caller (always `windowsHide: true`, `shell: false`,
 * `stdio: ['ignore', 'pipe', 'pipe']`), as are the base Python path, the locked requirements file
 * and the progress callback. Without `approved: true` start() rejects with NOT_APPROVED before
 * spawning anything.
 *
 * Each step has its own timeout and can be cancelled through `signal` or `cancel()`: the active
 * child is killed and given a short grace period to exit. Once the venv step has spawned, any
 * failure, timeout or cancellation removes the half-built `<userData>/stt/venv` directory
 * (`removeDir` is injectable for tests; production uses fs.rm recursive+force).
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

export const WHISPER_SETUP_STEPS = ['python', 'venv', 'install', 'verify'] as const;
export type WhisperSetupStep = (typeof WHISPER_SETUP_STEPS)[number];
export const WHISPER_SETUP_TOTAL_STEPS = WHISPER_SETUP_STEPS.length;
/** The lock file was resolved for CPython 3.12 / win_amd64; other base versions are refused. */
export const WHISPER_REQUIRED_PYTHON = '3.12';
/** Default per-step timeout (10 minutes) — pip may download ~89 MB of wheels. */
export const DEFAULT_STEP_TIMEOUT_MS = 600_000;
/** How long a killed child gets to emit `close` before we settle anyway. */
export const KILL_GRACE_MS = 1_000;
/** Import check run with the venv interpreter after pip install. */
export const WHISPER_IMPORT_CHECK =
  'import faster_whisper, ctranslate2, tokenizers, huggingface_hub, av, onnxruntime, tqdm';

const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_OUTPUT_CHARS = 64 * 1024;

export interface WhisperSetupReadable {
  setEncoding(encoding: 'utf8'): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  on(event: 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface WhisperSetupChild {
  stdout: WhisperSetupReadable;
  stderr?: WhisperSetupReadable;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal?: string | null) => void): unknown;
  kill(): unknown;
}

export interface WhisperSetupSpawnOptions {
  windowsHide: true;
  shell: false;
  stdio: ['ignore', 'pipe', 'pipe'];
}

export type WhisperSetupSpawn = (
  program: string,
  args: readonly string[],
  options: WhisperSetupSpawnOptions
) => WhisperSetupChild;

export interface WhisperSetupOptions {
  /** Injected spawn (child_process.spawn in production, a fake in tests). */
  spawn: WhisperSetupSpawn;
  /** Must be exactly true (user consent flag); otherwise start() rejects with NOT_APPROVED. */
  approved?: boolean;
  /** Electron userData directory; the venv is created at `<userData>/stt/venv`. */
  userDataPath: string;
  /** 64-bit CPython 3.12 interpreter used only to create the venv and report its version. */
  basePythonPath: string;
  /** Locked requirements file (`app/src/main/stt/requirements.lock.txt`). */
  requirementsPath: string;
  /** Per-step timeout in milliseconds. Default DEFAULT_STEP_TIMEOUT_MS (600_000). */
  stepTimeoutMs?: number;
  /** Called synchronously when a step starts, with the 1-based step number and total. */
  onProgress?: (progress: WhisperSetupProgress) => void;
  /** Optional cancellation signal; aborting kills the active step and removes a partial venv. */
  signal?: AbortSignal;
  /** Test seam: remove the partial venv directory. Defaults to fs.rm recursive+force. */
  removeDir?: (dir: string) => Promise<void>;
}

export interface WhisperSetupProgress {
  /** 1-based step number (1..total). */
  step: number;
  /** Always WHISPER_SETUP_TOTAL_STEPS (4). */
  total: number;
  name: WhisperSetupStep;
}

export interface WhisperSetupResult {
  /** `<userData>/stt/venv`. */
  venvDir: string;
  /** `<venv>/Scripts/python.exe`. */
  pythonPath: string;
  /** Version reported by the base interpreter, e.g. "3.12.10". */
  basePythonVersion: string;
  /** Number of completed steps (4). */
  steps: number;
}

export interface WhisperSetupSnapshot {
  running: boolean;
  step: WhisperSetupStep | null;
  stepNumber: number;
  total: number;
  spawns: number;
}

export interface WhisperSetup {
  /** Starts the install (idempotent: later calls return the same promise). */
  start(): Promise<WhisperSetupResult>;
  /** Kills the active step and rejects with CANCELLED; a no-op once finished. */
  cancel(): void;
  snapshot(): WhisperSetupSnapshot;
}

export type WhisperSetupErrorCode =
  | 'INVALID'
  | 'NOT_APPROVED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'PYTHON_VERSION'
  | 'STEP_FAILED';

export class WhisperSetupError extends Error {
  readonly code: WhisperSetupErrorCode;
  readonly step: WhisperSetupStep | null;

  constructor(code: WhisperSetupErrorCode, message: string, step: WhisperSetupStep | null = null) {
    super(message);
    this.name = 'WhisperSetupError';
    this.code = code;
    this.step = step;
  }
}

/** Tellurion's own venv location for the local Whisper install. */
export const whisperVenvDir = (userDataPath: string): string => join(userDataPath, 'stt', 'venv');

/** Interpreter created by `python -m venv` on Windows. */
export const whisperVenvPython = (venvDir: string): string => join(venvDir, 'Scripts', 'python.exe');

interface StepOutcome {
  code: number | null;
  signal: string | null;
  output: string;
}

interface ParsedPythonVersion {
  major: number;
  minor: number;
  raw: string;
}

const localPath = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-z]:[\\/]/i.test(value) ||
      /[:\x00-\x1f]/.test(value.slice(2))) {
    throw new WhisperSetupError('INVALID', 'Expected an absolute local drive path');
  }
  return value;
};

const requireTimeout = (name: string, value: unknown, fallback: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new WhisperSetupError('INVALID', `${name} must be a positive finite number of milliseconds`);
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

const parsePythonVersion = (output: string): ParsedPythonVersion | null => {
  const match = output.match(/\bPython\s+(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] === undefined ? null : Number(match[3]);
  return { major, minor, raw: patch === null ? `${major}.${minor}` : `${major}.${minor}.${patch}` };
};

const formatCode = (code: number | null): string => (code === null ? 'null' : String(code));

export const createWhisperSetup = (options: WhisperSetupOptions): WhisperSetup => {
  if (!options || typeof options !== 'object') {
    throw new WhisperSetupError('INVALID', 'options must be an object');
  }
  if (typeof options.spawn !== 'function') {
    throw new WhisperSetupError('INVALID', 'spawn must be a function');
  }
  const userDataPath = localPath(options.userDataPath);
  const basePythonPath = localPath(options.basePythonPath);
  const requirementsPath = localPath(options.requirementsPath);
  const stepTimeoutMs = requireTimeout('stepTimeoutMs', options.stepTimeoutMs, DEFAULT_STEP_TIMEOUT_MS);
  const onProgress = options.onProgress;
  if (onProgress !== undefined && typeof onProgress !== 'function') {
    throw new WhisperSetupError('INVALID', 'onProgress must be a function');
  }
  const signal = options.signal;
  if (signal !== undefined && !isAbortSignal(signal)) {
    throw new WhisperSetupError('INVALID', 'signal must be an AbortSignal');
  }
  if (options.removeDir !== undefined && typeof options.removeDir !== 'function') {
    throw new WhisperSetupError('INVALID', 'removeDir must be a function');
  }
  const removeDir =
    options.removeDir ??
    ((dir: string): Promise<void> => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

  const venvDir = whisperVenvDir(userDataPath);
  const venvPython = whisperVenvPython(venvDir);

  let state: 'idle' | 'running' | 'done' | 'failed' | 'cancelled' = 'idle';
  let started: Promise<WhisperSetupResult> | null = null;
  let cancelled = false;
  let venvStarted = false;
  let currentStep: WhisperSetupStep | null = null;
  let currentStepNumber = 0;
  let spawns = 0;
  let activeCancel: (() => void) | null = null;

  function emitProgress(name: WhisperSetupStep, stepNumber: number): void {
    currentStep = name;
    currentStepNumber = stepNumber;
    if (!onProgress) return;
    try {
      onProgress({ step: stepNumber, total: WHISPER_SETUP_TOTAL_STEPS, name });
    } catch {
      // A throwing progress callback must not abort the install.
    }
  }

  function runStep(step: WhisperSetupStep, program: string, args: readonly string[]): Promise<StepOutcome> {
    return new Promise<StepOutcome>((resolve, reject) => {
      if (cancelled) {
        reject(new WhisperSetupError('CANCELLED', 'Whisper setup cancelled', step));
        return;
      }
      let settled = false;
      let child: WhisperSetupChild | null = null;
      let output = '';
      let stopping: WhisperSetupError | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let grace: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (grace !== null) {
          clearTimeout(grace);
          grace = null;
        }
        activeCancel = null;
      };
      const finish = (error: WhisperSetupError | null, outcome?: StepOutcome): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(outcome as StepOutcome);
      };
      const append = (chunk: unknown): void => {
        if (output.length >= MAX_OUTPUT_CHARS) return;
        if (typeof chunk !== 'string' || chunk.length === 0) return;
        output += chunk.slice(0, MAX_OUTPUT_CHARS - output.length);
      };
      const requestStop = (error: WhisperSetupError): void => {
        if (settled || stopping) return;
        stopping = error;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        try {
          child?.kill();
        } catch {
          // The child may already be gone; the grace timer settles the step either way.
        }
        if (settled) return;
        grace = setTimeout(() => finish(stopping as WhisperSetupError), KILL_GRACE_MS);
      };

      activeCancel = () => requestStop(new WhisperSetupError('CANCELLED', 'Whisper setup cancelled', step));

      timer = setTimeout(() => {
        timer = null;
        requestStop(new WhisperSetupError('TIMEOUT', `${step} step timed out after ${stepTimeoutMs} ms`, step));
      }, stepTimeoutMs);

      spawns += 1;
      let spawned: WhisperSetupChild;
      try {
        if (step === 'venv') venvStarted = true;
        spawned = options.spawn(program, args, {
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        finish(new WhisperSetupError('STEP_FAILED', `${step} step could not be started`, step));
        return;
      }
      child = spawned;

      try {
        spawned.stdout.setEncoding('utf8');
        spawned.stdout.on('data', (chunk: string) => append(chunk));
        spawned.stdout.on('error', () => {
          requestStop(new WhisperSetupError('STEP_FAILED', `${step} step output failed`, step));
        });
        if (spawned.stderr) {
          spawned.stderr.setEncoding('utf8');
          spawned.stderr.on('data', (chunk: string) => append(chunk));
          spawned.stderr.on('error', () => {
            // stderr pipe trouble is not fatal: the child's 'close' still settles the step.
          });
        }
        spawned.on('error', () => {
          if (settled) return;
          finish(new WhisperSetupError('STEP_FAILED', `${step} step failed to start`, step));
        });
        spawned.on('close', (code: number | null, closeSignal?: string | null) => {
          if (settled) return;
          if (stopping) {
            finish(stopping);
            return;
          }
          finish(null, { code, signal: closeSignal ?? null, output });
        });
      } catch {
        try {
          spawned.kill();
        } catch {
          // Already gone.
        }
        finish(new WhisperSetupError('STEP_FAILED', `${step} step failed`, step));
      }

      // cancel() may have been called re-entrantly from the spawn callback, before we had the
      // child handle to kill; kill it now (the grace timer still bounds the wait).
      if (stopping && !settled) {
        try {
          spawned.kill();
        } catch {
          // Already gone.
        }
      }
    });
  }

  async function run(): Promise<WhisperSetupResult> {
    if (options.approved !== true) {
      state = 'failed';
      throw new WhisperSetupError('NOT_APPROVED', 'Whisper setup requires approved: true');
    }
    state = 'running';
    venvStarted = false;
    const onAbort = (): void => {
      cancelled = true;
      const stop = activeCancel;
      if (stop) stop();
    };
    if (signal !== undefined) {
      if (signal.aborted) cancelled = true;
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const ensureRunning = (): void => {
      if (cancelled) throw new WhisperSetupError('CANCELLED', 'Whisper setup cancelled', currentStep);
    };

    try {
      // 1/4 — base Python must report CPython 3.12.x; nothing has been created yet.
      ensureRunning();
      emitProgress('python', 1);
      const versionOutcome = await runStep('python', basePythonPath, ['--version']);
      if (versionOutcome.code !== 0) {
        throw new WhisperSetupError(
          'STEP_FAILED',
          `python step failed (exit ${formatCode(versionOutcome.code)})`,
          'python'
        );
      }
      const version = parsePythonVersion(versionOutcome.output);
      if (!version) {
        throw new WhisperSetupError('PYTHON_VERSION', 'Base Python did not report a version', 'python');
      }
      if (`${version.major}.${version.minor}` !== WHISPER_REQUIRED_PYTHON) {
        throw new WhisperSetupError(
          'PYTHON_VERSION',
          `Base Python must be ${WHISPER_REQUIRED_PYTHON}, got ${version.raw}`,
          'python'
        );
      }

      // 2/4 — create <userData>/stt/venv. From here on failures remove the half-built venv.
      ensureRunning();
      emitProgress('venv', 2);
      const venvOutcome = await runStep('venv', basePythonPath, ['-m', 'venv', venvDir]);
      if (venvOutcome.code !== 0) {
        throw new WhisperSetupError(
          'STEP_FAILED',
          `venv step failed (exit ${formatCode(venvOutcome.code)})`,
          'venv'
        );
      }

      // 3/4 — install the locked wheels (hash-checked, wheel-only, no pip cache).
      ensureRunning();
      emitProgress('install', 3);
      const installOutcome = await runStep('install', venvPython, [
        '-m',
        'pip',
        'install',
        '--only-binary=:all:',
        '--no-cache-dir',
        '--require-hashes',
        '-r',
        requirementsPath,
      ]);
      if (installOutcome.code !== 0) {
        throw new WhisperSetupError(
          'STEP_FAILED',
          `install step failed (exit ${formatCode(installOutcome.code)})`,
          'install'
        );
      }

      // 4/4 — import check with the venv interpreter.
      ensureRunning();
      emitProgress('verify', 4);
      const verifyOutcome = await runStep('verify', venvPython, ['-c', WHISPER_IMPORT_CHECK]);
      if (verifyOutcome.code !== 0) {
        throw new WhisperSetupError(
          'STEP_FAILED',
          `verify step failed (exit ${formatCode(verifyOutcome.code)})`,
          'verify'
        );
      }

      state = 'done';
      return {
        venvDir,
        pythonPath: venvPython,
        basePythonVersion: version.raw,
        steps: WHISPER_SETUP_TOTAL_STEPS,
      };
    } catch (error) {
      const failure =
        error instanceof WhisperSetupError
          ? error
          : new WhisperSetupError('STEP_FAILED', 'Whisper setup failed', currentStep);
      state = failure.code === 'CANCELLED' ? 'cancelled' : 'failed';
      if (venvStarted) {
        try {
          await removeDir(venvDir);
        } catch {
          // Best effort: the original step failure is what the caller needs to see.
        }
      }
      throw failure;
    } finally {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort);
    }
  }

  function start(): Promise<WhisperSetupResult> {
    if (!started) started = run();
    return started;
  }

  function cancel(): void {
    if (state !== 'running') return;
    cancelled = true;
    const stop = activeCancel;
    if (stop) stop();
  }

  function snapshot(): WhisperSetupSnapshot {
    return {
      running: state === 'running',
      step: currentStep,
      stepNumber: currentStepNumber,
      total: WHISPER_SETUP_TOTAL_STEPS,
      spawns,
    };
  }

  return { start, cancel, snapshot };
};
