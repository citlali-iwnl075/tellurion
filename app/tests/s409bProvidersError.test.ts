// @vitest-environment node
// S409b 第 4 点：Windows 上 abort 后只收到 error、没有 close 的情况，要标成中断（ABORTED），
// 不是 CLI_FAILED，也不能一直挂着不结束。
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CLI_PATH = join('C:\\', 'fake', 's409b-cli.exe');

type FakeChild = EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  kill: ReturnType<typeof vi.fn>;
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
};

const h = vi.hoisted(() => ({
  children: [] as FakeChild2[],
  taskkills: 0,
  onCliSpawn: null as null | (() => void),
}));
type FakeChild2 = FakeChild;

function makeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 43210;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  child.stdin = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (file: string, args: string[]) => {
      if (file === CLI_PATH) {
        const child = makeChild();
        h.children.push(child);
        h.onCliSpawn?.();
        return child;
      }
      // taskkill（或其它辅助进程）：马上结束
      h.taskkills++;
      void args;
      const killer = new EventEmitter() as EventEmitter & { kill: () => void };
      killer.kill = () => {};
      process.nextTick(() => killer.emit('close', 0));
      return killer;
    },
  };
});

const { runClaudeWorkspace } = await import('../../protocol/providers.mjs');

function start(signal: AbortSignal): Promise<unknown> {
  return runClaudeWorkspace(
    { runId: 'r-err', partnerId: 'claude', history: [], text: '你好' },
    { path: CLI_PATH },
    process.cwd(),
    [],
    '你好',
    'test-model',
    signal,
    undefined,
    undefined,
  );
}

const originalPlatform = process.platform;

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
});

afterEach(() => {
  h.children.length = 0;
  h.taskkills = 0;
  h.onCliSpawn = null;
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

describe('S409b providers：Windows 上 abort 后只有 error 没有 close', () => {
  it('abort 之后只来 error、没有 close：以 ABORTED 结束，不是 CLI_FAILED，也不悬挂', async () => {
    const ac = new AbortController();
    const p = start(ac.signal);
    const child = h.children[0];
    expect(child).toBeTruthy();

    ac.abort();
    // 等一下让 killTree 的 taskkill 假进程结束（不代表 CLI 子进程有 close）
    await new Promise((r) => setTimeout(r, 20));
    expect(h.taskkills).toBeGreaterThanOrEqual(1);

    // 只有 error，没有 close
    child.emit('error', new Error('spawn kill error'));

    const outcome = await Promise.race([
      p.then(
        () => ({ kind: 'resolved' as const }),
        (e: Error) => ({ kind: 'rejected' as const, message: e.message }),
      ),
      new Promise<{ kind: 'hung' }>((r) => setTimeout(() => r({ kind: 'hung' }), 200)),
    ]);
    expect(outcome).toEqual({ kind: 'rejected', message: 'ABORTED' });
  });

  it('spawn 当下就 abort（监听器还没挂上）后只来 error、没有 close：同样以 ABORTED 结束', async () => {
    const ac = new AbortController();
    // 模拟 AbortSignal 先杀掉子进程、Node 在 abort 监听器运行前就报 error 的时序
    h.onCliSpawn = () => ac.abort();
    const p = start(ac.signal);
    const child = h.children[0];
    expect(ac.signal.aborted).toBe(true);

    child.emit('error', new Error('aborted before listener'));
    const outcome = await Promise.race([
      p.then(
        () => ({ kind: 'resolved' as const }),
        (e: Error) => ({ kind: 'rejected' as const, message: e.message }),
      ),
      new Promise<{ kind: 'hung' }>((r) => setTimeout(() => r({ kind: 'hung' }), 200)),
    ]);
    expect(outcome).toEqual({ kind: 'rejected', message: 'ABORTED' });
  });

  it('没有 abort、spawn 失败只有 error 没有 close：以 CLI_FAILED 结束，不悬挂', async () => {
    const ac = new AbortController();
    const p = start(ac.signal);
    const child = h.children[0];
    child.emit('error', new Error('ENOENT'));
    const outcome = await Promise.race([
      p.then(
        () => ({ kind: 'resolved' as const }),
        (e: Error) => ({ kind: 'rejected' as const, message: e.message }),
      ),
      new Promise<{ kind: 'hung' }>((r) => setTimeout(() => r({ kind: 'hung' }), 200)),
    ]);
    expect(outcome).toEqual({ kind: 'rejected', message: 'CLI_FAILED' });
  });
});
