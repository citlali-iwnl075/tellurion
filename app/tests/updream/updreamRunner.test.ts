// @vitest-environment node
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findUpdreamCliHere,
  runUpdream,
  UPDREAM_OUTPUT_LIMIT_BYTES,
  type SpawnLike,
  type UpdreamRunOptions,
} from '../../src/main/updream/updreamRunner';

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = { resume: vi.fn() };
  kill = vi.fn();
}

type SpawnCall = { command: string; args: string[]; options: Record<string, any> };

function fakeSpawn(onSpawn?: (child: FakeChild, call: SpawnCall) => void) {
  const calls: SpawnCall[] = [];
  const children: FakeChild[] = [];
  const spawn = ((command: string, args: string[], options: Record<string, any>) => {
    const child = new FakeChild();
    const call = { command, args: [...args], options };
    calls.push(call);
    children.push(child);
    // runUpdream attaches its listeners right after spawn() returns.
    if (onSpawn) queueMicrotask(() => onSpawn(child, call));
    return child;
  }) as unknown as SpawnLike;
  return { spawn, calls, children };
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tellurion-updream-runner-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const API_KEY = 'sk-test1234567890abcdef';

function optionsFor(dir: string, spawn: SpawnLike, extra: Partial<UpdreamRunOptions> = {}): UpdreamRunOptions {
  const home = join(dir, 'updream-home');
  return {
    cli: 'C:\\tools\\updream.exe',
    apiKey: API_KEY,
    home,
    cwd: home,
    args: ['auth', 'status'],
    spawn,
    env: { PATH: 'C:\\bin', SECRET_TOKEN: 'leak-me', UPDREAM_FROM_PARENT: 'no' } as NodeJS.ProcessEnv,
    ...extra,
  };
}

function succeedWith(envelope: unknown, code = 0) {
  return (child: FakeChild) => {
    child.stdout.emit('data', Buffer.from(JSON.stringify(envelope), 'utf8'));
    child.emit('close', code);
  };
}

describe('runUpdream', () => {
  it('parses a successful envelope and passes only the whitelisted environment', async () => {
    const dir = tempDir();
    const envelope = { schema: 1, ok: true, data: { nickname: '小明', credits: { balance_credits: 120 } } };
    const f = fakeSpawn(succeedWith(envelope));

    const result = await runUpdream(optionsFor(dir, f.spawn));

    expect(result).toEqual({ ok: true, data: envelope.data });
    expect(f.calls).toHaveLength(1);
    const call = f.calls[0];
    expect(call.command).toBe('C:\\tools\\updream.exe');
    expect(call.args).toEqual(['auth', 'status']);
    expect(call.options.windowsHide).toBe(true);
    expect(call.options.shell).toBe(false);
    expect(call.options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    expect(call.options.cwd).toBe(join(dir, 'updream-home'));
    expect(call.options.env.UPDREAM_API_KEY).toBe(API_KEY);
    expect(call.options.env.PATH).toBe('C:\\bin');
    expect(call.options.env.SECRET_TOKEN).toBeUndefined();
    expect(call.options.env.UPDREAM_FROM_PARENT).toBeUndefined();
    expect(call.options.env.HOME).toBe(join(dir, 'updream-home'));
    expect(call.options.env.USERPROFILE).toBe(join(dir, 'updream-home'));
    // The private home folder is created before the CLI starts.
    expect(existsSync(join(dir, 'updream-home'))).toBe(true);
  });

  it('joins stdout chunks and reads the envelope even when a banner comes first', async () => {
    const dir = tempDir();
    const f = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.from('updream cli 1.2.3\n'));
      child.stdout.emit('data', Buffer.from('{"schema":1,"ok":true,'));
      child.stdout.emit('data', Buffer.from('"data":{"email":"a@b.c"}}'));
      child.emit('close', 0);
    });

    const result = await runUpdream(optionsFor(dir, f.spawn));
    expect(result).toEqual({ ok: true, data: { email: 'a@b.c' } });
  });

  it('keeps the CLI error code and redacts the key from the message', async () => {
    const dir = tempDir();
    const envelope = {
      schema: 1,
      ok: false,
      error: { code: 'UNAUTHORIZED', message: `key ${API_KEY} was rejected` },
    };
    const f = fakeSpawn(succeedWith(envelope, 1));

    const result = await runUpdream(optionsFor(dir, f.spawn));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('UNAUTHORIZED');
    expect(result.message).toContain('rejected');
    expect(result.message).not.toContain(API_KEY);
  });

  it('reports CLI_OUTPUT when stdout is not JSON', async () => {
    const dir = tempDir();
    const f = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.from('oops, not json'));
      child.emit('close', 2);
    });

    const result = await runUpdream(optionsFor(dir, f.spawn));

    expect(result).toMatchObject({ ok: false, code: 'CLI_OUTPUT' });
  });

  it('drops output beyond the size limit', async () => {
    const dir = tempDir();
    const f = fakeSpawn((child) => {
      // Larger than the cap in one chunk: it is not buffered at all, so there is no JSON to parse.
      child.stdout.emit('data', Buffer.alloc(UPDREAM_OUTPUT_LIMIT_BYTES + 1, 0x20));
      child.emit('close', 0);
    });

    const result = await runUpdream(optionsFor(dir, f.spawn));
    expect(result).toMatchObject({ ok: false, code: 'CLI_OUTPUT' });
  });

  it('returns CLI_NOT_STARTED when spawn throws synchronously, with the key redacted', async () => {
    const dir = tempDir();
    const spawn = (() => {
      throw new Error(`ENOENT while starting with ${API_KEY}`);
    }) as unknown as SpawnLike;

    const result = await runUpdream(optionsFor(dir, spawn));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('CLI_NOT_STARTED');
    expect(result.message).not.toContain(API_KEY);
  });

  it('returns CLI_NOT_STARTED on an error event', async () => {
    const dir = tempDir();
    const f = fakeSpawn((child) => {
      child.emit('error', new Error('spawn EACCES'));
    });

    const result = await runUpdream(optionsFor(dir, f.spawn));
    expect(result).toMatchObject({ ok: false, code: 'CLI_NOT_STARTED' });
  });

  it('kills the child and reports CLI_TIMEOUT after the deadline', async () => {
    vi.useFakeTimers();
    try {
      const dir = tempDir();
      const f = fakeSpawn();
      const pending = runUpdream(optionsFor(dir, f.spawn, { timeoutMs: 50 }));

      await vi.advanceTimersByTimeAsync(50);
      const result = await pending;

      expect(result).toMatchObject({ ok: false, code: 'CLI_TIMEOUT' });
      expect(f.children[0].kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a late close after the timeout was reported', async () => {
    vi.useFakeTimers();
    try {
      const dir = tempDir();
      const f = fakeSpawn();
      const pending = runUpdream(optionsFor(dir, f.spawn, { timeoutMs: 50 }));
      await vi.advanceTimersByTimeAsync(50);
      const result = await pending;
      f.children[0].stdout.emit('data', Buffer.from('{"ok":true,"data":{}}'));
      f.children[0].emit('close', 0);
      expect(result).toMatchObject({ ok: false, code: 'CLI_TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('findUpdreamCliHere', () => {
  const exeDir = () => {
    const dir = tempDir();
    mkdirSync(join(dir, 'bin'), { recursive: true });
    const file = join(dir, 'bin', 'updream.exe');
    writeFileSync(file, '');
    return { dir, file };
  };

  it('prefers a configured absolute path that exists', () => {
    const { file } = exeDir();
    expect(findUpdreamCliHere(file, { PATH: '' }, 'win32')).toBe(file);
  });

  it('rejects a configured relative path even if it exists', () => {
    expect(findUpdreamCliHere('tools/updream.exe', { PATH: '' }, 'win32')).toBeUndefined();
  });

  it('finds updream.exe on PATH and in %USERPROFILE%\\bin', () => {
    const onPath = exeDir();
    expect(findUpdreamCliHere(undefined, { PATH: join(onPath.dir, 'bin') }, 'win32')).toBe(onPath.file);

    const inProfile = exeDir();
    expect(findUpdreamCliHere(undefined, { PATH: '', USERPROFILE: inProfile.dir }, 'win32')).toBe(inProfile.file);
  });

  it('returns undefined when nothing exists', () => {
    expect(findUpdreamCliHere(undefined, { PATH: 'C:\\nowhere\\bin', USERPROFILE: 'C:\\nowhere' }, 'win32')).toBeUndefined();
  });
});
