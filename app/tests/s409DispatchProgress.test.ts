// @vitest-environment node
// S409: 写进度失败（不是 409）不会马上砍掉伙伴的工作；连续失败满 60 秒才停，而且标 failed 不是 interrupted。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { validateWorkspaceDir } from '../src/main/workspace';

let root = '';
let stopDispatch: (() => void) | null = null;
afterEach(() => {
  stopDispatch?.();
  stopDispatch = null;
  vi.useRealTimers();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const realWait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function setup(outcome: (n: number) => 'ok' | 409 | 400) {
  root = mkdtempSync(join(tmpdir(), 's409-'));
  const ws = join(root, 'ws');
  const profile = join(root, 'profile');
  mkdirSync(ws);
  mkdirSync(profile);
  const script = join(root, 'cli.mjs');
  writeFileSync(
    script,
    `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', () => {});
setInterval(() => {}, 1000);
`,
  );
  let claimed = false;
  const finals: Array<{ phase: string; steps: string[] }> = [];
  let runningReported = 0;
  const request = vi.fn(async (path: string, _method?: string, body?: any) => {
    if (path === '/v1/internal/claim') {
      if (claimed) return null;
      claimed = true;
      return { runId: 'r', requestId: 'q', partnerId: 'claude', channelId: 'c', text: 'hi', history: [], workspaceDir: ws };
    }
    if (path === '/v1/internal/runs/r') {
      if (body?.phase === 'running') {
        runningReported++;
        const how = outcome(runningReported);
        if (how === 'ok') return {};
        throw Object.assign(new Error('HTTP_' + how), { status: how });
      }
      finals.push({ phase: body?.phase, steps: body?.steps ?? [] });
      return {};
    }
    return path === '/v1/partners' ? { items: [] } : {};
  });
  stopDispatch = startDispatch(
    request as any,
    () => ({ readyState: 1, addEventListener: vi.fn(), close: vi.fn() }) as any,
    profile,
    {
      claude: { path: script },
      accountEnv: async () => null,
      workspaceCheck: (dir: string) =>
        validateWorkspaceDir(dir, { platform: 'win32', home: 'Z:\\none' }, realpathSync, (p) => statSync(p).isDirectory()),
      approve: vi.fn(),
      workspaceResolve: vi.fn(),
      fileEdits: { record: vi.fn(), check: vi.fn() },
      prepareRun: vi.fn(async () => null),
    } as any,
    0,
  );
  return {
    finals,
    running: () => runningReported,
    async started() {
      await vi.waitFor(() => expect(runningReported).toBeGreaterThanOrEqual(1), { timeout: 5000 });
      // 等第一次 running 上报处理完、3 秒计时器挂上
      await realWait(40);
      await flush();
    },
    async tick(ms = 3000) {
      await vi.advanceTimersByTimeAsync(ms);
      await flush();
    },
  };
}

it('写进度失败（非 409）：不马上停，连续失败满 60 秒才停，标 failed 不标 interrupted', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const t = setup((n) => (n <= 1 ? 'ok' : 400));
  await t.started();

  // 前 20 个 3 秒 tick 全失败（57 秒）：还在跑
  for (let i = 0; i < 20; i++) await t.tick();
  expect(t.finals).toHaveLength(0);
  expect(t.running()).toBeGreaterThanOrEqual(20);

  // 第 21 个 tick（连续失败满 60 秒）才停
  await t.tick();
  await vi.waitFor(() => expect(t.finals).toHaveLength(1), { timeout: 5000 });
  expect(t.finals[0].phase).toBe('failed');
  expect(t.finals[0].steps).toContain('provider.failed');
  expect(t.finals[0].steps).not.toContain('provider.interrupted');

  // 停了之后不再写进度
  const last = t.running();
  await t.tick();
  await t.tick();
  expect(t.running()).toBe(last);
});

it('写进度收到 409：照旧立刻停（interrupted）', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const t = setup((n) => (n <= 1 ? 'ok' : 409));
  await t.started();

  await t.tick(); // 第一个 3 秒 tick 就 409
  await vi.waitFor(() => expect(t.finals).toHaveLength(1), { timeout: 5000 });
  expect(t.finals[0].phase).toBe('interrupted');
  expect(t.finals[0].steps).toContain('provider.interrupted');
});

it('中间成功一次会把连续失败计时清零（重来 60 秒才算）', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  // n=1 最初的 running 成功；n=2..11 失败；n=12（t=33 秒）成功一次；之后一直失败
  const t = setup((n) => (n === 1 || n === 12 ? 'ok' : 400));
  await t.started();

  for (let i = 0; i < 11; i++) await t.tick(); // t=33 秒，第 11 个 tick 成功、计时清零
  expect(t.finals).toHaveLength(0);
  expect(t.running()).toBe(12);

  // 从 t=36 秒起连续失败 20 次到 t=93 秒（57 秒）：还没到 60 秒
  for (let i = 0; i < 20; i++) await t.tick();
  expect(t.finals).toHaveLength(0);

  // 第 21 次（t=96 秒，连续失败满 60 秒）才停
  await t.tick();
  await vi.waitFor(() => expect(t.finals).toHaveLength(1), { timeout: 5000 });
  expect(t.finals[0].phase).toBe('failed');
  expect(t.finals[0].steps).toContain('provider.failed');
});
