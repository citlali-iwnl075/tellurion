// @vitest-environment node
// S409b: 最终状态（completed / failed / interrupted）写失败要重试（1、2、5、10 秒，最多 60 秒）；
// provide 正常返回后 completed 写失败绝不改写成 failed；409（服务端已落库，重复写 completed 会回
// 409 REVISION_CONFLICT 且不会多出一则回复）当作成功，停止重试。
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { startDispatch } from '../../protocol/dispatch.mjs';
import { validateWorkspaceDir } from '../src/main/workspace';

const realSetTimeout = globalThis.setTimeout;
const realWait = (ms: number) => new Promise((r) => realSetTimeout(r, ms));
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

let root = '';
let stopDispatch: (() => void) | null = null;
afterEach(() => {
  stopDispatch?.();
  stopDispatch = null;
  vi.useRealTimers();
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

type How = 'ok' | 409 | 400 | 503;

function setup(opts: { cli: 'reply' | 'fail' | 'stay'; finalOutcome?: (phase: string, n: number) => How }) {
  root = mkdtempSync(join(tmpdir(), 's409b-'));
  const ws = join(root, 'ws');
  const profile = join(root, 'profile');
  mkdirSync(ws);
  mkdirSync(profile);
  const script = join(root, 'cli.mjs');
  const src =
    opts.cli === 'stay'
      ? `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', () => {});
setInterval(() => {}, 1000);
`
      : opts.cli === 'fail'
        ? `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || msg.type !== 'user') return;
  process.exitCode = 1;
  rl.close();
  process.stdin.destroy();
});
`
        : `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg || msg.type !== 'user') return;
  process.stdout.write(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: '已完成',
    usage: { input_tokens: 10, output_tokens: 2 }, modelUsage: {},
  }) + '\\n');
});
`;
  writeFileSync(script, src);
  let claimed = false;
  let runningReported = 0;
  const attempts: Array<{ phase: string; at: number; body: any }> = [];
  const okFinal: Array<{ phase: string; body: any }> = [];
  const counts: Record<string, number> = {};
  const request = vi.fn(async (path: string, _method?: string, body?: any) => {
    if (path === '/v1/internal/claim') {
      if (claimed) return null;
      claimed = true;
      return {
        runId: 'r',
        requestId: 'q',
        partnerId: 'claude',
        channelId: 'c',
        text: 'hi',
        history: [],
        workspaceDir: ws,
      };
    }
    if (path === '/v1/internal/runs/r') {
      if (body?.phase === 'running') {
        runningReported++;
        return {};
      }
      const phase = String(body?.phase ?? '');
      const n = (counts[phase] = (counts[phase] ?? 0) + 1);
      const copy = JSON.parse(JSON.stringify(body));
      attempts.push({ phase, at: Date.now(), body: copy });
      const how = opts.finalOutcome ? opts.finalOutcome(phase, n) : 'ok';
      if (how === 'ok') {
        okFinal.push({ phase, body: copy });
        return {};
      }
      throw Object.assign(new Error('HTTP_' + how), { status: how });
    }
    return path === '/v1/partners' ? { items: [] } : {};
  });
  let onEvent: ((e: any) => void) | null = null;
  const subscribe = vi.fn((_seq: number, fn: (e: any) => void) => {
    onEvent = fn;
    return { readyState: 1, addEventListener: vi.fn(), close: vi.fn() };
  });
  stopDispatch = startDispatch(
    request as any,
    subscribe as any,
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
  const waitFor = async (cond: () => boolean, label = 'condition') => {
    for (let i = 0; i < 500; i++) {
      if (cond()) return;
      await realWait(20);
    }
    throw new Error('timed out waiting for ' + label);
  };
  return {
    attempts,
    okFinal,
    running: () => runningReported,
    async started() {
      await waitFor(() => runningReported >= 1, 'first running report');
      await flush();
    },
    waitFor,
    emit: (a: any) => onEvent?.({ activity: a }),
    async advance(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      await flush();
    },
  };
}

const fakeClock = () => vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });

it('completed 写失败（503）隔 1 秒用同一份内容重试，成功就停，不改写 failed', async () => {
  fakeClock();
  const t = setup({ cli: 'reply', finalOutcome: (phase, n) => (phase === 'completed' && n === 1 ? 503 : 'ok') });
  await t.started();
  await t.waitFor(() => t.attempts.length >= 1, 'first completed attempt');
  expect(t.attempts).toHaveLength(1);
  expect(t.attempts[0].phase).toBe('completed');
  expect(t.attempts[0].body.text).toBe('已完成');
  expect(t.attempts[0].body.steps).toContain('provider.reply');

  await t.advance(999);
  expect(t.attempts).toHaveLength(1);
  await t.advance(1);
  expect(t.attempts).toHaveLength(2);
  expect(t.attempts[1].phase).toBe('completed');
  expect(t.attempts[1].body).toEqual(t.attempts[0].body);
  expect(t.okFinal.map((x) => x.phase)).toEqual(['completed']);

  await t.advance(120000);
  expect(t.attempts).toHaveLength(2);
  expect(t.attempts.every((a) => a.phase === 'completed')).toBe(true);
});

it('completed 收到 409：服务端已落库，当作成功，不再重试也不写 failed', async () => {
  fakeClock();
  const t = setup({ cli: 'reply', finalOutcome: (phase) => (phase === 'completed' ? 409 : 'ok') });
  await t.started();
  await t.waitFor(() => t.attempts.length >= 1, 'first completed attempt');
  expect(t.attempts).toHaveLength(1);
  expect(t.attempts[0].phase).toBe('completed');
  await t.advance(120000);
  expect(t.attempts).toHaveLength(1);
  expect(t.okFinal).toHaveLength(0);
});

it('completed 连续失败：按 1、2、5、10 秒重试，到 60 秒那次还失败才标 failed', async () => {
  fakeClock();
  const t = setup({ cli: 'reply', finalOutcome: (phase) => (phase === 'completed' ? 503 : 'ok') });
  await t.started();
  await t.waitFor(() => t.attempts.length >= 1, 'first completed attempt');

  // t=1、3、8、18、28、38、48、58 秒各再试一次（共 9 次）
  for (const ms of [1000, 2000, 5000, 10000, 10000, 10000, 10000, 10000]) await t.advance(ms);
  const before60 = t.attempts.filter((a) => a.phase === 'completed');
  expect(before60).toHaveLength(9);
  expect(t.attempts.some((a) => a.phase === 'failed')).toBe(false);
  expect(t.okFinal).toHaveLength(0);

  // 58 秒失败后只剩 2 秒：到 60 秒再试一次，仍失败才写 failed
  await t.advance(2000);
  const completed = t.attempts.filter((a) => a.phase === 'completed');
  expect(completed).toHaveLength(10);
  expect(completed.every((a) => JSON.stringify(a.body) === JSON.stringify(completed[0].body))).toBe(true);
  const failed = t.attempts.filter((a) => a.phase === 'failed');
  expect(failed).toHaveLength(1);
  expect(failed[0].body.steps).toContain('provider.failed');
  expect(t.okFinal.map((x) => x.phase)).toEqual(['failed']);

  await t.advance(120000);
  expect(t.attempts).toHaveLength(11);
});

it('failed 最终状态写失败也重试（1、2 秒后成功），不会一直停在进行中', async () => {
  fakeClock();
  const t = setup({ cli: 'fail', finalOutcome: (phase, n) => (phase === 'failed' && n <= 2 ? 503 : 'ok') });
  await t.started();
  await t.waitFor(() => t.attempts.length >= 1, 'first failed attempt');
  expect(t.attempts[0].phase).toBe('failed');
  expect(t.attempts[0].body.steps).toContain('provider.failed');

  await t.advance(999);
  expect(t.attempts).toHaveLength(1);
  await t.advance(1);
  expect(t.attempts).toHaveLength(2);
  await t.advance(1999);
  expect(t.attempts).toHaveLength(2);
  await t.advance(1);
  expect(t.attempts).toHaveLength(3);
  expect(t.attempts[2].body).toEqual(t.attempts[0].body);
  expect(t.okFinal.map((x) => x.phase)).toEqual(['failed']);

  await t.advance(120000);
  expect(t.attempts).toHaveLength(3);
});

it('interrupted 最终状态写失败也重试', async () => {
  fakeClock();
  const t = setup({ cli: 'stay', finalOutcome: (phase, n) => (phase === 'interrupted' && n === 1 ? 503 : 'ok') });
  await t.started();
  // 桌面控制被收回/有人按停：流事件写 interrupted → dispatch 停掉正在跑的 run
  t.emit({ phase: 'interrupted', runId: 'r', channelId: 'c', partnerId: 'claude' });
  await t.waitFor(() => t.attempts.length >= 1, 'first interrupted attempt');
  expect(t.attempts[0].phase).toBe('interrupted');
  expect(t.attempts[0].body.steps).toContain('provider.interrupted');

  await t.advance(999);
  expect(t.attempts).toHaveLength(1);
  await t.advance(1);
  expect(t.attempts).toHaveLength(2);
  expect(t.attempts[1].body).toEqual(t.attempts[0].body);
  expect(t.okFinal.map((x) => x.phase)).toEqual(['interrupted']);

  await t.advance(120000);
  expect(t.attempts).toHaveLength(2);
});

it('关闭派工后停止重试最终状态，不再写 failed', async () => {
  fakeClock();
  const t = setup({ cli: 'reply', finalOutcome: (phase) => (phase === 'completed' ? 503 : 'ok') });
  await t.started();
  await t.waitFor(() => t.attempts.length >= 1, 'first completed attempt');
  stopDispatch?.();
  stopDispatch = null;
  await t.advance(120000);
  expect(t.attempts).toHaveLength(1);
  expect(t.okFinal).toHaveLength(0);
});

it('服务明确拒绝内容（400）：不空等，马上标 failed', async () => {
  fakeClock();
  const t = setup({ cli: 'reply', finalOutcome: (phase) => (phase === 'completed' ? 400 : 'ok') });
  await t.started();
  await t.waitFor(() => t.okFinal.length >= 1, 'failed status');
  expect(t.attempts.map((a) => a.phase)).toEqual(['completed', 'failed']);
});
