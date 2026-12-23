// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWhisperHost,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  WhisperHostError,
  type WhisperChild,
  type WhisperHostOptions,
  type WhisperRequest,
  type WhisperSpawn,
  type WhisperSpawnOptions,
} from '../../src/main/stt/whisperHost';

const fakePaths = {
  pythonPath: 'C:\\fake\\venv\\Scripts\\python.exe',
  workerPath: 'C:\\fake\\app\\stt\\whisper_worker.py',
  modelPath: 'C:\\fake\\models\\faster-whisper-small',
};

class FakeStdin extends EventEmitter {
  written: string[] = [];

  write(chunk: string, callback?: (error?: Error | null) => void): boolean {
    this.written.push(chunk);
    callback?.(null);
    return true;
  }
}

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
  readonly stdin = new FakeStdin();
  readonly stdout = new FakeOutput();
  readonly stderr = new FakeOutput();
  killCount = 0;

  kill(): void {
    this.killCount += 1;
  }

  crash(code: number | null = 1, signal: string | null = null): void {
    this.emit('exit', code, signal);
  }

  respond(payload: unknown): void {
    this.stdout.send(`${JSON.stringify(payload)}\n`);
  }

  requests(): Array<{ id: number; audioPath: string; language?: string }> {
    return this.stdin.written.map(
      (line) => JSON.parse(line) as { id: number; audioPath: string; language?: string }
    );
  }
}

interface HarnessOverrides {
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  pythonPath?: string;
  workerPath?: string;
  modelPath?: string;
  spawnError?: Error;
}

const setup = (overrides: HarnessOverrides = {}) => {
  const children: FakeChild[] = [];
  const calls: Array<{ program: string; args: readonly string[]; options: WhisperSpawnOptions }> = [];
  const spawn: WhisperSpawn = (program, args, options) => {
    calls.push({ program, args, options });
    if (overrides.spawnError) throw overrides.spawnError;
    const child = new FakeChild();
    children.push(child);
    return child as unknown as WhisperChild;
  };
  const host = createWhisperHost({
    spawn,
    pythonPath: overrides.pythonPath ?? fakePaths.pythonPath,
    workerPath: overrides.workerPath ?? fakePaths.workerPath,
    modelPath: overrides.modelPath ?? fakePaths.modelPath,
    ...(overrides.idleTimeoutMs !== undefined ? { idleTimeoutMs: overrides.idleTimeoutMs } : {}),
    ...(overrides.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: overrides.requestTimeoutMs }
      : {}),
  });
  return { host, children, calls };
};

const rejection = async (promise: Promise<unknown>): Promise<WhisperHostError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WhisperHostError);
    return error as WhisperHostError;
  }
  throw new Error('expected the promise to reject');
};

const thrownSync = (action: () => unknown): WhisperHostError => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(WhisperHostError);
    return error as WhisperHostError;
  }
  throw new Error('expected the call to throw');
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('whisperHost: lazy start and JSON line protocol', () => {
  it('starts the worker only on demand with the caller-supplied paths and windowsHide', async () => {
    const { host, children, calls } = setup();
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 0 });
    expect(calls).toHaveLength(0);

    const pending = host.transcribe({ audioPath: 'C:\\fake\\audio\\memo.wav', language: ' zh ' });
    expect(calls).toHaveLength(1);
    expect(children).toHaveLength(1);
    const child = children[0];
    expect(calls[0].program).toBe(fakePaths.pythonPath);
    expect(calls[0].args).toEqual([fakePaths.workerPath, '--model', fakePaths.modelPath]);
    expect(calls[0].options).toEqual({
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(child.stdin.written).toHaveLength(1);
    expect(child.stdin.written[0].endsWith('\n')).toBe(true);
    expect(child.requests()).toEqual([
      { id: 1, audioPath: 'C:\\fake\\audio\\memo.wav', language: 'zh' },
    ]);
    expect(child.stdout.encoding).toBe('utf8');
    expect(child.stderr.encoding).toBe('utf8');
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 0, spawns: 1 });

    child.respond({
      id: 1,
      text: ' 你好 ',
      segments: [{ start: 0, end: 1.5, text: ' 你好 ' }],
    });
    await expect(pending).resolves.toEqual({
      text: ' 你好 ',
      segments: [{ start: 0, end: 1.5, text: ' 你好 ' }],
    });
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 1 });
  });

  it('omits language when absent and defaults segments to an empty list', async () => {
    const { host, children } = setup();
    const pending = host.transcribe({ audioPath: 'C:\\fake\\audio\\plain.wav' });
    const child = children[0];
    expect(Object.keys(child.requests()[0]).sort()).toEqual(['audioPath', 'id']);
    expect(child.requests()).toEqual([{ id: 1, audioPath: 'C:\\fake\\audio\\plain.wav' }]);
    child.respond({ id: 1, text: 'plain text' });
    await expect(pending).resolves.toEqual({ text: 'plain text', segments: [] });
  });

  it('sends an optional trimmed prompt and rejects blank, non-string or over-long prompts', async () => {
    const { host, children, calls } = setup();
    const pending = host.transcribe({
      audioPath: 'C:\\fake\\audio\\prompt.wav',
      prompt: '  請使用繁體中文。 ',
    });
    const child = children[0];
    expect(child.requests()).toEqual([
      { id: 1, audioPath: 'C:\\fake\\audio\\prompt.wav', prompt: '請使用繁體中文。' },
    ]);
    child.respond({ id: 1, text: '好' });
    await expect(pending).resolves.toEqual({ text: '好', segments: [] });

    for (const bad of ['', '   ', 5, '字'.repeat(513)]) {
      const error = await rejection(
        host.transcribe({ audioPath: 'C:\\fake\\audio\\a.wav', prompt: bad } as WhisperRequest)
      );
      expect(error.code).toBe('INVALID');
    }
    expect(calls).toHaveLength(1);
    expect(host.snapshot().spawns).toBe(1);
  });

  it('buffers partial stdout chunks and ignores stray, stale or non-matching lines', async () => {
    const { host, children } = setup();
    const pending = host.transcribe({ audioPath: 'C:\\fake\\audio\\long.wav' });
    const child = children[0];
    child.stdout.send('starting worker...\n');
    child.stdout.send('{"id":99,"text":"stale"}\n');
    child.stdout.send('{"id":"1","text":"wrong id type"}\n');
    child.stdout.send('{"id":1,"text":"par');
    await Promise.resolve();
    child.stdout.send('tial","segments":[{"start":0,"end":0.25,"text":"partial"}]}\r\n');
    await expect(pending).resolves.toEqual({
      text: 'partial',
      segments: [{ start: 0, end: 0.25, text: 'partial' }],
    });
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 1 });
  });

  it('rejects an invalid response for the active id and recycles the worker', async () => {
    const { host, children } = setup();
    const pending = host.transcribe({ audioPath: 'C:\\fake\\audio\\broken.wav' });
    const child = children[0];
    child.respond({ id: 1, text: 42 });
    const error = await rejection(pending);
    expect(error.code).toBe('PROTOCOL');
    expect(child.killCount).toBe(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });
  });

  it('validates segments and rejects malformed ones as protocol errors', async () => {
    const { host, children } = setup();
    const pending = host.transcribe({ audioPath: 'C:\\fake\\audio\\segments.wav' });
    children[0].respond({ id: 1, text: 'x', segments: [{ start: '0', end: 1, text: 'x' }] });
    const error = await rejection(pending);
    expect(error.code).toBe('PROTOCOL');
    expect(children[0].killCount).toBe(1);
  });

  it('surfaces worker error responses without killing the worker', async () => {
    const { host, children, calls } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\bad.wav' });
    const child = children[0];
    child.respond({ id: 1, error: 'ValueError: bad audio' });
    const error = await rejection(first);
    expect(error.code).toBe('WORKER_ERROR');
    expect(error.message).not.toContain('bad audio');
    expect(child.killCount).toBe(0);
    expect(calls).toHaveLength(1);
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 1 });

    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\good.wav' });
    expect(calls).toHaveLength(1);
    expect(child.requests()[1]).toEqual({ id: 2, audioPath: 'C:\\fake\\audio\\good.wav' });
    child.respond({ id: 2, text: 'second ok' });
    await expect(second).resolves.toEqual({ text: 'second ok', segments: [] });
  });

  it('ignores an abort signal after the request has settled', async () => {
    const { host, children } = setup();
    const controller = new AbortController();
    const pending = host.transcribe({
      audioPath: 'C:\\fake\\audio\\done.wav',
      signal: controller.signal,
    });
    const child = children[0];
    child.respond({ id: 1, text: 'done' });
    await expect(pending).resolves.toEqual({ text: 'done', segments: [] });
    controller.abort();
    expect(child.killCount).toBe(0);
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 1 });
  });
});

describe('whisperHost: timeouts and cancellation', () => {
  it('times out a slow transcription, recycles the worker and continues the queue', async () => {
    const { host, children } = setup({ requestTimeoutMs: 500, idleTimeoutMs: 60_000 });
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\slow.wav' });
    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\next.wav' });
    const child = children[0];
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 1, spawns: 1 });

    const failures: WhisperHostError[] = [];
    const tracked = rejection(first).then((error) => {
      failures.push(error);
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(failures).toHaveLength(0);
    expect(child.killCount).toBe(0);
    expect(children).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await tracked;
    expect(failures[0].code).toBe('TIMEOUT');
    expect(child.killCount).toBe(1);
    expect(children).toHaveLength(2);
    const replacement = children[1];
    expect(replacement.requests()).toEqual([{ id: 2, audioPath: 'C:\\fake\\audio\\next.wav' }]);

    // Late output from the recycled worker must not settle the queued job.
    child.respond({ id: 1, text: 'late' });
    replacement.respond({ id: 2, text: 'second' });
    await expect(second).resolves.toEqual({ text: 'second', segments: [] });
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 2 });
  });

  it('rejects an already-aborted request without starting the worker', async () => {
    const { host, calls } = setup();
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(
      host.transcribe({ audioPath: 'C:\\fake\\audio\\a.wav', signal: controller.signal })
    );
    expect(error.code).toBe('CANCELLED');
    expect(calls).toHaveLength(0);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 0 });
  });

  it('cancels a queued request without touching the active worker', async () => {
    const { host, children, calls } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\first.wav' });
    const controller = new AbortController();
    const second = host.transcribe({
      audioPath: 'C:\\fake\\audio\\second.wav',
      signal: controller.signal,
    });
    const child = children[0];
    expect(host.snapshot().queued).toBe(1);
    const failure = rejection(second);
    controller.abort();
    const error = await failure;
    expect(error.code).toBe('CANCELLED');
    expect(child.killCount).toBe(0);
    expect(calls).toHaveLength(1);
    expect(child.requests()).toEqual([{ id: 1, audioPath: 'C:\\fake\\audio\\first.wav' }]);
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 0, spawns: 1 });
    child.respond({ id: 1, text: 'first' });
    await expect(first).resolves.toEqual({ text: 'first', segments: [] });
  });

  it('cancels the active request by recycling the worker', async () => {
    const { host, children, calls } = setup();
    const controller = new AbortController();
    const first = host.transcribe({
      audioPath: 'C:\\fake\\audio\\active.wav',
      signal: controller.signal,
    });
    const child = children[0];
    const failure = rejection(first);
    controller.abort();
    const error = await failure;
    expect(error.code).toBe('CANCELLED');
    expect(child.killCount).toBe(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });

    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\later.wav' });
    expect(calls).toHaveLength(2);
    expect(children).toHaveLength(2);
    expect(children[1].requests()).toEqual([{ id: 2, audioPath: 'C:\\fake\\audio\\later.wav' }]);
    children[1].respond({ id: 2, text: 'later' });
    await expect(second).resolves.toEqual({ text: 'later', segments: [] });
  });

  it('cancelling the active request starts the next queued request on a fresh worker', async () => {
    const { host, children, calls } = setup();
    const controller = new AbortController();
    const first = host.transcribe({
      audioPath: 'C:\\fake\\audio\\first.wav',
      signal: controller.signal,
    });
    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\second.wav' });
    const child = children[0];
    const failure = rejection(first);
    controller.abort();
    const error = await failure;
    expect(error.code).toBe('CANCELLED');
    expect(child.killCount).toBe(1);
    expect(calls).toHaveLength(2);
    expect(children).toHaveLength(2);
    const replacement = children[1];
    expect(replacement.requests()).toEqual([{ id: 2, audioPath: 'C:\\fake\\audio\\second.wav' }]);
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 0, spawns: 2 });
    replacement.respond({ id: 2, text: 'second' });
    await expect(second).resolves.toEqual({ text: 'second', segments: [] });
  });
});

describe('whisperHost: local inputs and pipe boundaries', () => {
  const audioPath = 'D:\\音频\\课堂 1.wav';
  it('rejects URLs, network paths, model names and relative inputs before spawn', async () => {
    const { host, calls } = setup();
    for (const value of ['https://example.invalid/file', '\\\\host\\share\\a', '//host/a',
      'file:///D:/a', 'small', 'C:relative', 'C:\\a\0b', 'C:\\a\nb']) {
      const invalid = host.transcribe({ audioPath: value });
      if (calls.length) host.stop();
      expect((await rejection(invalid)).code).toBe('INVALID');
      for (const key of ['modelPath','workerPath','pythonPath']) {
        expect(thrownSync(() => setup({[key]:value})).code).toBe('INVALID');
      }
    }
    expect(calls).toHaveLength(0);
  });

  it.each(['stdin','stdout','stderr'] as const)('reaps the worker after %s errors and isolates late events', async pipe => {
    const { host, children } = setup();
    const failure = rejection(host.transcribe({ audioPath }));
    const pending = host.transcribe({ audioPath });
    const old = children[0];
    expect(old.requests()[0].audioPath).toBe(audioPath);
    old[pipe].emit('error', new Error('private'));
    expect(old.killCount).toBe(1);
    expect((await failure).code).toBe('PROCESS_EXIT');
    old.stdout.emit('close');
    old.crash();
    children[1].respond({id:2,text:'结果'});
    expect((await pending).text).toBe('结果');
  });

  it('handles write failure without waiting for process exit or timeout', async () => {
    const { host, children } = setup();
    const pending = host.transcribe({ audioPath });
    const child = children[0];
    child.respond({id:1,text:'ok'});
    await pending;
    child.stdin.write = (_, done) => { void Promise.resolve().then(()=>done?.(Error('private'))); return false; };
    const failure = rejection(host.transcribe({audioPath}));
    await Promise.resolve();
    expect(child.killCount).toBe(1);
    expect((await failure).code).toBe('PROCESS_EXIT');
  });

  it('bounds a complete oversized line even with a newline in the last chunk', async () => {
    const {host, children}=setup();
    const failure = rejection(host.transcribe({audioPath}));
    children[0].stdout.send('{"id":1,"text":"');
    children[0].stdout.send('x'.repeat(4*1024*1024)+'"}\n');
    expect((await failure).code).toBe('PROTOCOL');
    expect(children[0].killCount).toBe(1);
  });

  it('ignores a premature reply for the next request in the same chunk', async () => {
    const {host, children}=setup();
    const first = host.transcribe({audioPath});
    const second = host.transcribe({audioPath});
    children[0].stdout.send('{"id":1,"text":"one"}\n{"id":2,"text":"premature"}\n');
    expect((await first).text).toBe('one');
    children[0].respond({id:2,text:'two'});
    expect((await second).text).toBe('two');
  });

  it.each([{text:'a',error:'b'}, {error:123}, {text:'a',segments:[{start:3,end:2,text:'a'}]}])(
    'rejects inconsistent responses',async body=>{
      const {host,children}=setup();
      const failure=rejection(host.transcribe({audioPath}));
      children[0].respond({id:1,...body});
      expect((await failure).code).toBe('PROTOCOL');
    });
});

describe('whisperHost: worker crashes and restarts', () => {
  it('fails the active request when the worker exits and restarts on the next request', async () => {
    const { host, children, calls } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\crash.wav' });
    const child = children[0];
    const failure = rejection(first);
    child.stderr.send('ModuleNotFoundError: No module named faster_whisper\n');
    child.crash(1, null);
    const error = await failure;
    expect(error.code).toBe('PROCESS_EXIT');
    expect(error.message).toContain('code 1');
    expect(error.message).not.toContain('ModuleNotFoundError');
    expect(child.killCount).toBe(0);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });

    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\after.wav' });
    expect(calls).toHaveLength(2);
    expect(children).toHaveLength(2);
    const replacement = children[1];
    expect(replacement.requests()).toEqual([{ id: 2, audioPath: 'C:\\fake\\audio\\after.wav' }]);
    replacement.respond({ id: 2, text: 'recovered' });
    await expect(second).resolves.toEqual({ text: 'recovered', segments: [] });
  });

  it('fails the active request on a worker error event and resumes queued work on a fresh worker', async () => {
    const { host, children } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\first.wav' });
    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\second.wav' });
    const child = children[0];
    const failure = rejection(first);
    child.emit('error', new Error('spawn ENOENT'));
    const error = await failure;
    expect(error.code).toBe('PROCESS_EXIT');
    expect(error.message).not.toContain('spawn ENOENT');
    expect(children).toHaveLength(2);
    const replacement = children[1];
    expect(replacement.requests()).toEqual([{ id: 2, audioPath: 'C:\\fake\\audio\\second.wav' }]);
    replacement.respond({ id: 2, text: 'queued ok' });
    await expect(second).resolves.toEqual({ text: 'queued ok', segments: [] });
  });

  it('rejects when spawn throws and retries the spawn on the next request', async () => {
    const { host, calls } = setup({ spawnError: new Error('ENOENT python') });
    const first = await rejection(host.transcribe({ audioPath: 'C:\\fake\\audio\\a.wav' }));
    expect(first.code).toBe('PROCESS_EXIT');
    expect(first.message).not.toContain('ENOENT python');
    expect(calls).toHaveLength(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });

    const second = await rejection(host.transcribe({ audioPath: 'C:\\fake\\audio\\b.wav' }));
    expect(second.code).toBe('PROCESS_EXIT');
    expect(calls).toHaveLength(2);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 2 });
  });

  it('fails the active request when the worker closes its output', async () => {
    const { host, children } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\end.wav' });
    const child = children[0];
    const failure = rejection(first);
    child.stdout.emit('end');
    const error = await failure;
    expect(error.code).toBe('PROCESS_EXIT');
    expect(error.message).toContain('closed its output');
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });

    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\next.wav' });
    expect(children).toHaveLength(2);
    expect(children[1].requests()).toEqual([{ id: 2, audioPath: 'C:\\fake\\audio\\next.wav' }]);
    children[1].respond({ id: 2, text: 'restarted' });
    await expect(second).resolves.toEqual({ text: 'restarted', segments: [] });
  });
});

describe('whisperHost: queueing, idle shutdown and stop', () => {
  it('runs one transcription at a time in FIFO order', async () => {
    const { host, children, calls } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\1.wav' });
    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\2.wav' });
    const third = host.transcribe({ audioPath: 'C:\\fake\\audio\\3.wav' });
    expect(calls).toHaveLength(1);
    const child = children[0];
    expect(child.requests()).toEqual([{ id: 1, audioPath: 'C:\\fake\\audio\\1.wav' }]);
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 2, spawns: 1 });

    child.respond({ id: 1, text: 'one' });
    await expect(first).resolves.toEqual({ text: 'one', segments: [] });
    expect(child.requests().map((request) => request.id)).toEqual([1, 2]);
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 1, spawns: 1 });

    child.respond({ id: 2, text: 'two' });
    await expect(second).resolves.toEqual({ text: 'two', segments: [] });
    expect(child.requests().map((request) => request.id)).toEqual([1, 2, 3]);
    expect(host.snapshot()).toEqual({ running: true, busy: true, queued: 0, spawns: 1 });

    child.respond({ id: 3, text: 'three' });
    await expect(third).resolves.toEqual({ text: 'three', segments: [] });
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 1 });
  });

  it('closes the worker after the idle timeout and restarts it on the next request', async () => {
    const { host, children, calls } = setup({ idleTimeoutMs: 1000, requestTimeoutMs: 5000 });
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\idle.wav' });
    const child = children[0];
    child.respond({ id: 1, text: 'idle' });
    await expect(first).resolves.toEqual({ text: 'idle', segments: [] });
    expect(host.snapshot()).toEqual({ running: true, busy: false, queued: 0, spawns: 1 });

    await vi.advanceTimersByTimeAsync(999);
    expect(child.killCount).toBe(0);
    expect(host.snapshot().running).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(child.killCount).toBe(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });
    expect(calls).toHaveLength(1);

    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\after-idle.wav' });
    expect(calls).toHaveLength(2);
    expect(children).toHaveLength(2);
    expect(children[1].requests()).toEqual([
      { id: 2, audioPath: 'C:\\fake\\audio\\after-idle.wav' },
    ]);
    children[1].respond({ id: 2, text: 'fresh' });
    await expect(second).resolves.toEqual({ text: 'fresh', segments: [] });
  });

  it('resets the idle timer when a new request arrives before it fires', async () => {
    const { host, children, calls } = setup({ idleTimeoutMs: 1000, requestTimeoutMs: 5000 });
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\1.wav' });
    const child = children[0];
    child.respond({ id: 1, text: 'one' });
    await expect(first).resolves.toEqual({ text: 'one', segments: [] });

    await vi.advanceTimersByTimeAsync(600);
    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\2.wav' });
    expect(calls).toHaveLength(1);
    expect(
      child.requests().map((request) => ({ id: request.id, audioPath: request.audioPath }))
    ).toEqual([
      { id: 1, audioPath: 'C:\\fake\\audio\\1.wav' },
      { id: 2, audioPath: 'C:\\fake\\audio\\2.wav' },
    ]);
    child.respond({ id: 2, text: 'two' });
    await expect(second).resolves.toEqual({ text: 'two', segments: [] });

    await vi.advanceTimersByTimeAsync(999);
    expect(child.killCount).toBe(0);
    expect(host.snapshot().running).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(child.killCount).toBe(1);
    expect(host.snapshot().running).toBe(false);
  });

  it('uses the documented default timeouts', async () => {
    expect(DEFAULT_IDLE_TIMEOUT_MS).toBe(60_000);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(120_000);
    const { host, children } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\default.wav' });
    children[0].respond({ id: 1, text: 'default' });
    await expect(first).resolves.toEqual({ text: 'default', segments: [] });
    await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS - 1);
    expect(children[0].killCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(children[0].killCount).toBe(1);

    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\slow.wav' });
    const failures: WhisperHostError[] = [];
    const tracked = rejection(second).then((error) => {
      failures.push(error);
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1);
    expect(failures).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    await tracked;
    expect(failures[0].code).toBe('TIMEOUT');
    expect(children[1].killCount).toBe(1);
  });

  it('stop rejects active and queued work, kills the worker and is idempotent', async () => {
    const { host, children, calls } = setup();
    const first = host.transcribe({ audioPath: 'C:\\fake\\audio\\1.wav' });
    const second = host.transcribe({ audioPath: 'C:\\fake\\audio\\2.wav' });
    const third = host.transcribe({ audioPath: 'C:\\fake\\audio\\3.wav' });
    const child = children[0];

    const failures = Promise.all([rejection(first), rejection(second), rejection(third)]);
    host.stop();
    const errors = await failures;
    expect(errors.map((error) => error.code)).toEqual(['STOPPED', 'STOPPED', 'STOPPED']);
    expect(child.killCount).toBe(1);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 1 });

    host.stop();
    expect(child.killCount).toBe(1);
    await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS + 1);
    expect(child.killCount).toBe(1);

    const fourth = host.transcribe({ audioPath: 'C:\\fake\\audio\\4.wav' });
    expect(calls).toHaveLength(2);
    expect(children).toHaveLength(2);
    expect(children[1].requests()).toEqual([{ id: 4, audioPath: 'C:\\fake\\audio\\4.wav' }]);
    children[1].respond({ id: 4, text: 'again' });
    await expect(fourth).resolves.toEqual({ text: 'again', segments: [] });
  });
});

describe('whisperHost: option and request validation', () => {
  it('validates host options', () => {
    const spawn: WhisperSpawn = () => {
      throw new Error('not used');
    };
    const base: WhisperHostOptions = { spawn, ...fakePaths };

    expect(thrownSync(() => createWhisperHost({ ...base, pythonPath: '   ' })).code).toBe('INVALID');
    expect(thrownSync(() => createWhisperHost({ ...base, workerPath: '' })).code).toBe('INVALID');
    expect(thrownSync(() => createWhisperHost({ ...base, modelPath: '  ' })).code).toBe('INVALID');
    expect(thrownSync(() => createWhisperHost({ ...base, idleTimeoutMs: 0 })).code).toBe('INVALID');
    expect(thrownSync(() => createWhisperHost({ ...base, requestTimeoutMs: -1 })).code).toBe(
      'INVALID'
    );
    expect(
      thrownSync(() =>
        createWhisperHost({ ...base, requestTimeoutMs: Number.POSITIVE_INFINITY })
      ).code
    ).toBe('INVALID');
    expect(
      thrownSync(() => createWhisperHost({ ...base, requestTimeoutMs: 2_147_483_648 })).code
    ).toBe('INVALID');
    expect(
      thrownSync(() => createWhisperHost({ ...base, spawn: null as unknown as WhisperSpawn })).code
    ).toBe('INVALID');
    expect(() => createWhisperHost(base)).not.toThrow();
  });

  it('rejects invalid requests without starting the worker', async () => {
    const { host, calls } = setup();
    const cases: unknown[] = [
      null,
      'audio.wav',
      {},
      { audioPath: '   ' },
      { audioPath: 7 },
      { audioPath: 'C:\\fake\\audio\\a.wav', language: '' },
      { audioPath: 'C:\\fake\\audio\\a.wav', language: 5 },
      { audioPath: 'C:\\fake\\audio\\a.wav', signal: { aborted: false } },
    ];
    for (const request of cases) {
      const error = await rejection(host.transcribe(request as WhisperRequest));
      expect(error.code).toBe('INVALID');
    }
    expect(calls).toHaveLength(0);
    expect(host.snapshot()).toEqual({ running: false, busy: false, queued: 0, spawns: 0 });
  });
});
