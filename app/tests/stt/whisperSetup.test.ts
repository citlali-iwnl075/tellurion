// @vitest-environment node
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWhisperSetup,
  DEFAULT_STEP_TIMEOUT_MS,
  KILL_GRACE_MS,
  WHISPER_IMPORT_CHECK,
  WHISPER_REQUIRED_PYTHON,
  WHISPER_SETUP_STEPS,
  WHISPER_SETUP_TOTAL_STEPS,
  WhisperSetupError,
  whisperVenvDir,
  whisperVenvPython,
  type WhisperSetupChild,
  type WhisperSetupOptions,
  type WhisperSetupProgress,
  type WhisperSetupSpawn,
  type WhisperSetupSpawnOptions,
} from '../../src/main/stt/whisperSetup';

const paths = {
  userDataPath: 'C:\\fake\\userData',
  basePythonPath: 'C:\\Users\\fake\\AppData\\Local\\Programs\\Python\\Python312\\python.exe',
  requirementsPath: 'C:\\fake\\app\\src\\main\\stt\\requirements.lock.txt',
};
const VENV_DIR = whisperVenvDir(paths.userDataPath);
const VENV_PYTHON = whisperVenvPython(VENV_DIR);
const SPAWN_OPTIONS: WhisperSetupSpawnOptions = {
  windowsHide: true,
  shell: false,
  stdio: ['ignore', 'pipe', 'pipe'],
};

class FakeOutput extends EventEmitter {
  encoding: string | null = null;

  setEncoding(encoding: string): this {
    this.encoding = encoding;
    return this;
  }

  send(chunk: string): void {
    this.emit('data', chunk);
  }
}

class FakeChild extends EventEmitter {
  readonly stdout = new FakeOutput();
  readonly stderr = new FakeOutput();
  killCount = 0;
  silentKill = false;
  closed = false;

  send(chunk: string, stream: 'stdout' | 'stderr' = 'stdout'): void {
    this[stream].send(chunk);
  }

  kill(): void {
    this.killCount += 1;
    if (this.silentKill || this.closed) return;
    this.closed = true;
    // A real child exits asynchronously after kill(); report close on a later microtask.
    Promise.resolve().then(() => {
      this.emit('close', null, 'SIGTERM');
    });
  }

  finish(code: number | null = 0, signal: string | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, signal);
  }

  fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('error', error);
  }
}

interface HarnessOverrides {
  approved?: unknown;
  omitApproved?: boolean;
  stepTimeoutMs?: number;
  signal?: AbortSignal;
  removeDir?: (dir: string) => Promise<void>;
  onProgress?: (progress: WhisperSetupProgress) => void;
  userDataPath?: string;
  basePythonPath?: string;
  requirementsPath?: string;
  /** 0-based spawn call index that throws instead of returning a child. */
  throwsAt?: number;
  spawnError?: Error;
  silentKill?: boolean;
}

const setup = (overrides: HarnessOverrides = {}) => {
  const children: FakeChild[] = [];
  const calls: Array<{
    program: string;
    args: readonly string[];
    options: WhisperSetupSpawnOptions;
  }> = [];
  const removed: string[] = [];
  const progress: WhisperSetupProgress[] = [];
  const spawn: WhisperSetupSpawn = (program, args, options) => {
    const index = calls.length;
    calls.push({ program, args, options });
    if (overrides.throwsAt === index) {
      throw overrides.spawnError ?? new Error('spawn failed');
    }
    const child = new FakeChild();
    child.silentKill = overrides.silentKill === true;
    children.push(child);
    return child as unknown as WhisperSetupChild;
  };
  const removeDir = async (dir: string): Promise<void> => {
    removed.push(dir);
    if (overrides.removeDir) await overrides.removeDir(dir);
  };
  const options: WhisperSetupOptions = {
    spawn,
    approved: (overrides.approved === undefined ? true : overrides.approved) as boolean,
    userDataPath: overrides.userDataPath ?? paths.userDataPath,
    basePythonPath: overrides.basePythonPath ?? paths.basePythonPath,
    requirementsPath: overrides.requirementsPath ?? paths.requirementsPath,
    ...(overrides.stepTimeoutMs !== undefined ? { stepTimeoutMs: overrides.stepTimeoutMs } : {}),
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
    onProgress: (entry) => {
      progress.push(entry);
      overrides.onProgress?.(entry);
    },
    removeDir,
  };
  if (overrides.omitApproved) delete (options as { approved?: boolean }).approved;
  const installer = createWhisperSetup(options);
  return { installer, children, calls, removed, progress };
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const rejection = async (promise: Promise<unknown>): Promise<WhisperSetupError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WhisperSetupError);
    return error as WhisperSetupError;
  }
  throw new Error('expected the promise to reject');
};

const thrownSync = (action: () => unknown): WhisperSetupError => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(WhisperSetupError);
    return error as WhisperSetupError;
  }
  throw new Error('expected the call to throw');
};

/** Finish the python step successfully and wait until the venv step is spawned. */
const passPython = async (h: ReturnType<typeof setup>, output = 'Python 3.12.10\r\n'): Promise<void> => {
  h.children[0].send(output);
  h.children[0].finish(0);
  await flush();
};

/** Finish the python and venv steps and wait until the install step is spawned. */
const passVenv = async (h: ReturnType<typeof setup>): Promise<void> => {
  await passPython(h);
  h.children[1].finish(0);
  await flush();
};

/** Finish python, venv and install and wait until the verify step is spawned. */
const passInstall = async (h: ReturnType<typeof setup>): Promise<void> => {
  await passVenv(h);
  h.children[2].send('Successfully installed faster-whisper-1.2.1\r\n');
  h.children[2].finish(0);
  await flush();
};

afterEach(() => {
  vi.useRealTimers();
});

describe('whisperSetup constants', () => {
  it('exposes the four-step plan and the venv layout', () => {
    expect(WHISPER_SETUP_STEPS).toEqual(['python', 'venv', 'install', 'verify']);
    expect(WHISPER_SETUP_TOTAL_STEPS).toBe(4);
    expect(WHISPER_REQUIRED_PYTHON).toBe('3.12');
    expect(DEFAULT_STEP_TIMEOUT_MS).toBe(600_000);
    expect(KILL_GRACE_MS).toBe(1_000);
    expect(WHISPER_IMPORT_CHECK).toBe(
      'import faster_whisper, ctranslate2, tokenizers, huggingface_hub, av, onnxruntime, tqdm'
    );
    expect(VENV_DIR).toBe(join(paths.userDataPath, 'stt', 'venv'));
    expect(VENV_PYTHON).toBe(join(VENV_DIR, 'Scripts', 'python.exe'));
  });
});

describe('whisperSetup happy path', () => {
  it('runs python -> venv -> install -> verify and reports 1/4..4/4', async () => {
    const h = setup();
    expect(h.installer.snapshot()).toEqual({
      running: false,
      step: null,
      stepNumber: 0,
      total: 4,
      spawns: 0,
    });

    const promise = h.installer.start();

    // 1/4 — base Python version check.
    expect(h.installer.snapshot()).toEqual({
      running: true,
      step: 'python',
      stepNumber: 1,
      total: 4,
      spawns: 1,
    });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toEqual({
      program: paths.basePythonPath,
      args: ['--version'],
      options: SPAWN_OPTIONS,
    });
    h.children[0].send('Python 3.12.10\r\n');
    h.children[0].finish(0);
    await flush();

    // 2/4 — create <userData>/stt/venv.
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]).toEqual({
      program: paths.basePythonPath,
      args: ['-m', 'venv', VENV_DIR],
      options: SPAWN_OPTIONS,
    });
    expect(h.installer.snapshot()).toEqual({
      running: true,
      step: 'venv',
      stepNumber: 2,
      total: 4,
      spawns: 2,
    });
    h.children[1].finish(0);
    await flush();

    // 3/4 — hash-checked wheel-only pip install from the lock file.
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]).toEqual({
      program: VENV_PYTHON,
      args: [
        '-m',
        'pip',
        'install',
        '--only-binary=:all:',
        '--no-cache-dir',
        '--require-hashes',
        '-r',
        paths.requirementsPath,
      ],
      options: SPAWN_OPTIONS,
    });
    expect(h.installer.snapshot()).toEqual({
      running: true,
      step: 'install',
      stepNumber: 3,
      total: 4,
      spawns: 3,
    });
    h.children[2].send('Successfully installed faster-whisper-1.2.1\r\n');
    h.children[2].finish(0);
    await flush();

    // 4/4 — import check with the venv interpreter.
    expect(h.calls).toHaveLength(4);
    expect(h.calls[3]).toEqual({
      program: VENV_PYTHON,
      args: ['-c', WHISPER_IMPORT_CHECK],
      options: SPAWN_OPTIONS,
    });
    h.children[3].finish(0);

    await expect(promise).resolves.toEqual({
      venvDir: VENV_DIR,
      pythonPath: VENV_PYTHON,
      basePythonVersion: '3.12.10',
      steps: 4,
    });
    expect(h.progress).toEqual([
      { step: 1, total: 4, name: 'python' },
      { step: 2, total: 4, name: 'venv' },
      { step: 3, total: 4, name: 'install' },
      { step: 4, total: 4, name: 'verify' },
    ]);
    expect(h.removed).toEqual([]);
    expect(h.installer.snapshot()).toEqual({
      running: false,
      step: 'verify',
      stepNumber: 4,
      total: 4,
      spawns: 4,
    });
    for (const call of h.calls) {
      expect(call.options).toEqual(SPAWN_OPTIONS);
      expect(Object.keys(call.options).sort()).toEqual(['shell', 'stdio', 'windowsHide']);
    }
  });

  it('accepts the version line on stderr and a two-part version', async () => {
    const h = setup();
    const promise = h.installer.start();
    h.children[0].stderr.send('Python 3.12\r\n');
    h.children[0].finish(0);
    await flush();
    h.children[1].finish(0);
    await flush();
    h.children[2].finish(0);
    await flush();
    h.children[3].finish(0);
    await expect(promise).resolves.toMatchObject({ basePythonVersion: '3.12', steps: 4 });
    expect(h.removed).toEqual([]);
  });

  it('returns the same promise when start() is called twice', async () => {
    const h = setup();
    const first = h.installer.start();
    const second = h.installer.start();
    expect(second).toBe(first);
    expect(h.calls).toHaveLength(1);
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    h.children[2].finish(0);
    await flush();
    h.children[3].finish(0);
    const result = await first;
    expect(await h.installer.start()).toBe(result);
    expect(h.calls).toHaveLength(4);
    expect(h.children).toHaveLength(4);
  });

  it('ignores cancel() once the install has finished', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    h.children[2].finish(0);
    await flush();
    h.children[3].finish(0);
    await promise;
    h.installer.cancel();
    await flush();
    expect(h.removed).toEqual([]);
    expect(h.children[3].killCount).toBe(0);
    expect(h.installer.snapshot().running).toBe(false);
  });

  it('keeps going when the progress callback throws', async () => {
    const h = setup({
      onProgress: () => {
        throw new Error('ui broke');
      },
    });
    const promise = h.installer.start();
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    h.children[2].finish(0);
    await flush();
    h.children[3].finish(0);
    await expect(promise).resolves.toMatchObject({ steps: 4 });
    expect(h.progress).toHaveLength(4);
    expect(h.removed).toEqual([]);
  });
});

describe('whisperSetup approval and validation', () => {
  it('refuses to start without approved: true and never spawns or deletes', async () => {
    for (const approved of [undefined, false, 'true', 1, null]) {
      const h = setup({ approved, omitApproved: approved === undefined });
      const first = h.installer.start();
      const second = h.installer.start();
      expect(second).toBe(first);
      const error = await rejection(first);
      expect(error.code).toBe('NOT_APPROVED');
      expect(error.step).toBeNull();
      expect(h.calls).toEqual([]);
      expect(h.children).toEqual([]);
      expect(h.removed).toEqual([]);
      expect(h.progress).toEqual([]);
      expect(h.installer.snapshot()).toEqual({
        running: false,
        step: null,
        stepNumber: 0,
        total: 4,
        spawns: 0,
      });
    }
  });

  it('rejects invalid options synchronously with INVALID', () => {
    const spawn: WhisperSetupSpawn = () => {
      throw new Error('must not be called');
    };
    const valid = {
      spawn,
      approved: true,
      userDataPath: paths.userDataPath,
      basePythonPath: paths.basePythonPath,
      requirementsPath: paths.requirementsPath,
      removeDir: async () => {},
    } as WhisperSetupOptions;

    const cases: Array<() => unknown> = [
      () => createWhisperSetup(null as unknown as WhisperSetupOptions),
      () => createWhisperSetup({ ...valid, spawn: null as unknown as WhisperSetupSpawn }),
      () => createWhisperSetup({ ...valid, userDataPath: 'relative\\userData' }),
      () => createWhisperSetup({ ...valid, userDataPath: '\\\\server\\share\\userData' }),
      () => createWhisperSetup({ ...valid, basePythonPath: 'C:python.exe' }),
      () => createWhisperSetup({ ...valid, requirementsPath: 'C:\\fake\\bad:name.txt' }),
      () => createWhisperSetup({ ...valid, stepTimeoutMs: 0 }),
      () => createWhisperSetup({ ...valid, stepTimeoutMs: -5 }),
      () => createWhisperSetup({ ...valid, stepTimeoutMs: Number.NaN }),
      () => createWhisperSetup({ ...valid, stepTimeoutMs: Number.POSITIVE_INFINITY }),
      () => createWhisperSetup({ ...valid, stepTimeoutMs: 2_147_483_648 }),
      () => createWhisperSetup({ ...valid, stepTimeoutMs: '5000' as unknown as number }),
      () => createWhisperSetup({ ...valid, onProgress: 'x' as unknown as () => void }),
      () => createWhisperSetup({ ...valid, signal: {} as unknown as AbortSignal }),
      () => createWhisperSetup({ ...valid, removeDir: 'x' as unknown as (dir: string) => Promise<void> }),
    ];
    for (const action of cases) {
      const error = thrownSync(action);
      expect(error.code).toBe('INVALID');
      expect(error.name).toBe('WhisperSetupError');
    }
    // A valid setup does not spawn anything until start() is called.
    const installer = createWhisperSetup(valid);
    expect(installer.snapshot().spawns).toBe(0);
  });
});

describe('whisperSetup base Python version check', () => {
  it.each(['Python 3.11.9\r\n', 'Python 3.13.0\r\n', 'Python 2.7.18\r\n'])(
    'stops at step 1 for %j without touching the venv',
    async (output) => {
      const h = setup();
      const promise = h.installer.start();
      h.children[0].send(output);
      h.children[0].finish(0);
      const error = await rejection(promise);
      expect(error.code).toBe('PYTHON_VERSION');
      expect(error.step).toBe('python');
      expect(error.message).toContain('3.12');
      expect(h.calls).toHaveLength(1);
      expect(h.removed).toEqual([]);
      expect(h.progress).toEqual([{ step: 1, total: 4, name: 'python' }]);
      expect(h.installer.snapshot()).toEqual({
        running: false,
        step: 'python',
        stepNumber: 1,
        total: 4,
        spawns: 1,
      });
    }
  );

  it('stops when the version cannot be parsed', async () => {
    const h = setup();
    const promise = h.installer.start();
    h.children[0].send('usage: python [option] ...\r\n');
    h.children[0].finish(0);
    const error = await rejection(promise);
    expect(error.code).toBe('PYTHON_VERSION');
    expect(error.step).toBe('python');
    expect(error.message).toContain('did not report');
    expect(h.calls).toHaveLength(1);
    expect(h.removed).toEqual([]);
  });

  it('reports STEP_FAILED when python --version exits non-zero', async () => {
    const h = setup();
    const promise = h.installer.start();
    h.children[0].send('Python 3.12.10\r\n');
    h.children[0].finish(9009);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('python');
    expect(error.message).toContain('exit 9009');
    expect(h.calls).toHaveLength(1);
    expect(h.removed).toEqual([]);
    expect(h.progress).toHaveLength(1);
  });
});

describe('whisperSetup failure cleanup', () => {
  it('removes the half-built venv when the venv step fails', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passPython(h);
    expect(h.calls).toHaveLength(2);
    h.children[1].stderr.send('Error: Unable to create venv\r\n');
    h.children[1].finish(1);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('venv');
    expect(error.message).toContain('exit 1');
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(2);
    expect(h.progress.map((entry) => entry.name)).toEqual(['python', 'venv']);
    expect(h.installer.snapshot().running).toBe(false);
  });

  it('removes the half-built venv when the install step fails', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passVenv(h);
    expect(h.calls).toHaveLength(3);
    h.children[2].stderr.send('ERROR: No matching distribution found\r\n');
    h.children[2].finish(1);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('install');
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
    expect(h.progress.map((entry) => entry.name)).toEqual(['python', 'venv', 'install']);
  });

  it('removes the half-built venv when the verify (import) step fails', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passInstall(h);
    expect(h.calls).toHaveLength(4);
    h.children[3].stderr.send("ModuleNotFoundError: No module named 'ctranslate2'\r\n");
    h.children[3].finish(1);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('verify');
    expect(error.message).toContain('exit 1');
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.progress.map((entry) => entry.name)).toEqual(['python', 'venv', 'install', 'verify']);
    expect(h.installer.snapshot()).toEqual({
      running: false,
      step: 'verify',
      stepNumber: 4,
      total: 4,
      spawns: 4,
    });
  });

  it('removes the venv when the child emits an error event', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passVenv(h);
    h.children[2].fail(new Error('spawn ENOENT'));
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('install');
    expect(error.message).toContain('failed to start');
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
  });

  it('removes the venv when stdout emits an error (kills the child first)', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passVenv(h);
    h.children[2].stdout.emit('error', new Error('EPIPE'));
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('install');
    expect(error.message).toContain('output failed');
    expect(h.children[2].killCount).toBe(1);
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
  });

  it('handles a synchronous spawn throw on the venv step and still cleans up', async () => {
    const h = setup({ throwsAt: 1, spawnError: new Error('EACCES') });
    const promise = h.installer.start();
    await passPython(h);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('venv');
    expect(error.message).toContain('could not be started');
    expect(h.calls).toHaveLength(2);
    expect(h.children).toHaveLength(1);
    expect(h.removed).toEqual([VENV_DIR]);
  });

  it('handles a synchronous spawn throw on the python step without cleanup', async () => {
    const h = setup({ throwsAt: 0 });
    const error = await rejection(h.installer.start());
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('python');
    expect(h.calls).toHaveLength(1);
    expect(h.children).toHaveLength(0);
    expect(h.removed).toEqual([]);
  });

  it('keeps the original step error even if removing the venv fails', async () => {
    const h = setup({
      removeDir: async () => {
        throw new Error('file locked');
      },
    });
    const promise = h.installer.start();
    await passVenv(h);
    h.children[2].finish(2);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(error.step).toBe('install');
    expect(error.message).toContain('exit 2');
    expect(h.removed).toEqual([VENV_DIR]);
  });

  it('ignores a late close event after the step already settled', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passVenv(h);
    h.children[2].finish(1);
    const error = await rejection(promise);
    expect(error.code).toBe('STEP_FAILED');
    expect(h.removed).toEqual([VENV_DIR]);
    h.children[2].emit('close', 0, null);
    await flush();
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
  });
});

describe('whisperSetup cancellation', () => {
  it('cancels during the python step without touching the venv', async () => {
    const h = setup();
    const promise = h.installer.start();
    expect(h.calls).toHaveLength(1);
    h.installer.cancel();
    h.installer.cancel();
    const error = await rejection(promise);
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBe('python');
    expect(h.children[0].killCount).toBe(1);
    expect(h.removed).toEqual([]);
    expect(h.calls).toHaveLength(1);
    expect(h.progress).toEqual([{ step: 1, total: 4, name: 'python' }]);
    expect(h.installer.snapshot()).toEqual({
      running: false,
      step: 'python',
      stepNumber: 1,
      total: 4,
      spawns: 1,
    });
  });

  it('cancels during the install step, kills pip and removes the half-built venv', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passVenv(h);
    expect(h.calls).toHaveLength(3);
    h.installer.cancel();
    h.installer.cancel();
    const error = await rejection(promise);
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBe('install');
    expect(h.children[2].killCount).toBe(1);
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
    expect(h.progress.map((entry) => entry.name)).toEqual(['python', 'venv', 'install']);
    expect(h.installer.snapshot().running).toBe(false);
  });

  it('cancels during the verify step and removes the venv', async () => {
    const h = setup();
    const promise = h.installer.start();
    await passInstall(h);
    h.installer.cancel();
    const error = await rejection(promise);
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBe('verify');
    expect(h.children[3].killCount).toBe(1);
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(4);
  });

  it('rejects immediately when the AbortSignal is already aborted (no spawn, no cleanup)', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = setup({ signal: controller.signal });
    const error = await rejection(h.installer.start());
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBeNull();
    expect(h.calls).toEqual([]);
    expect(h.children).toEqual([]);
    expect(h.removed).toEqual([]);
    expect(h.progress).toEqual([]);
    expect(h.installer.snapshot().spawns).toBe(0);
  });

  it('aborts through AbortSignal during the venv step and removes the half-built venv', async () => {
    const controller = new AbortController();
    const h = setup({ signal: controller.signal });
    const promise = h.installer.start();
    await passPython(h);
    expect(h.calls).toHaveLength(2);
    controller.abort();
    const error = await rejection(promise);
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBe('venv');
    expect(h.children[1].killCount).toBe(1);
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(2);
  });

  it('is a no-op when cancel() is called before start()', async () => {
    const h = setup();
    h.installer.cancel();
    const promise = h.installer.start();
    expect(h.calls).toHaveLength(1);
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    h.children[2].finish(0);
    await flush();
    h.children[3].finish(0);
    await expect(promise).resolves.toMatchObject({ steps: 4 });
    expect(h.removed).toEqual([]);
  });

  it('handles cancel() called re-entrantly from the spawn callback', async () => {
    const children: FakeChild[] = [];
    let installer: ReturnType<typeof createWhisperSetup> | null = null;
    const spawn: WhisperSetupSpawn = () => {
      const child = new FakeChild();
      children.push(child);
      if (children.length === 2) installer?.cancel();
      return child as unknown as WhisperSetupChild;
    };
    installer = createWhisperSetup({
      spawn,
      approved: true,
      userDataPath: paths.userDataPath,
      basePythonPath: paths.basePythonPath,
      requirementsPath: paths.requirementsPath,
      removeDir: async () => {},
    });
    const promise = installer.start();
    children[0].send('Python 3.12.10\r\n');
    children[0].finish(0);
    const error = await rejection(promise);
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBe('venv');
    expect(children[1].killCount).toBe(1);
  });
});

describe('whisperSetup timeouts', () => {
  it('times out the python step without spawning anything else', async () => {
    vi.useFakeTimers();
    const h = setup({ stepTimeoutMs: 250 });
    const promise = h.installer.start();
    const expected = rejection(promise);
    expect(h.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(h.children[0].killCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const error = await expected;
    expect(error.code).toBe('TIMEOUT');
    expect(error.step).toBe('python');
    expect(error.message).toContain('250');
    expect(h.children[0].killCount).toBe(1);
    expect(h.removed).toEqual([]);
    expect(h.calls).toHaveLength(1);
  });

  it('times out the install step, kills pip and removes the half-built venv', async () => {
    vi.useFakeTimers();
    const h = setup({ stepTimeoutMs: 5_000 });
    const promise = h.installer.start();
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    expect(h.calls).toHaveLength(3);
    const expected = rejection(promise);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(h.children[2].killCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const error = await expected;
    expect(error.code).toBe('TIMEOUT');
    expect(error.step).toBe('install');
    expect(error.message).toContain('5000');
    expect(h.children[2].killCount).toBe(1);
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
    expect(h.progress.map((entry) => entry.name)).toEqual(['python', 'venv', 'install']);
    // A late close after the timeout must not re-run cleanup or advance.
    expect(() => h.children[2].emit('close', 0, null)).not.toThrow();
    await flush();
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
  });

  it('times out the verify step and removes the venv', async () => {
    vi.useFakeTimers();
    const h = setup({ stepTimeoutMs: 1_000 });
    const promise = h.installer.start();
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    h.children[2].finish(0);
    await flush();
    expect(h.calls).toHaveLength(4);
    const expected = rejection(promise);
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await expected;
    expect(error.code).toBe('TIMEOUT');
    expect(error.step).toBe('verify');
    expect(h.children[3].killCount).toBe(1);
    expect(h.removed).toEqual([VENV_DIR]);
  });

  it('settles CANCELLED after the kill grace period when a killed child never closes', async () => {
    vi.useFakeTimers();
    const h = setup({ stepTimeoutMs: 60_000, silentKill: true });
    const promise = h.installer.start();
    await passPython(h);
    h.children[1].finish(0);
    await flush();
    expect(h.calls).toHaveLength(3);
    let settled = false;
    promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    h.installer.cancel();
    expect(h.children[2].killCount).toBe(1);
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS - 1);
    await flush();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await rejection(promise);
    expect(error.code).toBe('CANCELLED');
    expect(error.step).toBe('install');
    expect(h.removed).toEqual([VENV_DIR]);
    expect(h.calls).toHaveLength(3);
  });
});
