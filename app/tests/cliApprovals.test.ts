import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  APPROVAL_TTL_MS,
  MAX_APPROVAL_SUMMARY_BYTES,
  approvalResourceVersion,
  createCliApprovals,
  type CliApprovalQuestion,
  type CliApprovalsOptions,
} from '../src/main/cliApprovals';

const NOW = 1_800_000_000_000;
const RUN = '11111111-1111-4111-8111-111111111111';
const CALL = '22222222-2222-4222-8222-222222222222';
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

function manualTimers() {
  let next = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers,
    setTimer(fn: () => void, ms: number) {
      const id = next++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(handle: unknown) {
      timers.delete(handle as number);
    },
    fire(handle: unknown) {
      const id = handle as number;
      const t = timers.get(id);
      timers.delete(id);
      t?.fn();
    },
  };
}

type Call = { path: string; method: string; body: Record<string, unknown> };

function harness(overrides: Partial<CliApprovalsOptions> = {}) {
  const calls: Call[] = [];
  const t = manualTimers();
  const send = vi.fn(async (path: string, method: 'POST', body: unknown) => {
    calls.push({ path, method, body: body as Record<string, unknown> });
    return {};
  });
  const approvals = createCliApprovals({
    send,
    now: () => NOW,
    randomId: () => CALL,
    setTimer: t.setTimer,
    clearTimer: t.clearTimer,
    ...overrides,
  });
  const proposes = () => calls.filter((c) => c.path === '/v1/internal/approvals/propose');
  const cancels = () => calls.filter((c) => c.path.endsWith('/cancel'));
  return { approvals, calls, send, timers: t, proposes, cancels };
}

function question(over: Partial<CliApprovalQuestion> = {}): CliApprovalQuestion {
  return {
    runId: RUN,
    callId: CALL,
    operation: 'file_edit',
    summary: '修改 src/app.ts（+12 -3）',
    ...over,
  };
}

describe('approvalResourceVersion', () => {
  it('is sha256(`${runId}:${callId}`) as 64 lowercase hex characters', () => {
    const expected = createHash('sha256').update(`${RUN}:${CALL}`).digest('hex');
    const v = approvalResourceVersion(RUN, CALL);
    expect(v).toBe(expected);
    expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(approvalResourceVersion(RUN, CALL)).not.toBe(approvalResourceVersion(CALL, RUN));
  });
});

describe('ask validation', () => {
  it.each([
    ['empty runId', { runId: '' }],
    ['missing runId', { runId: undefined as unknown as string }],
    ['empty callId', { callId: '' }],
    ['non-string callId', { callId: 7 as unknown as string }],
    ['desktop operation', { operation: 'desktop_click' }],
    ['uppercase operation', { operation: 'FILE_EDIT' }],
    ['shell operation', { operation: 'shell' }],
    ['empty summary', { summary: '' }],
    ['whitespace summary', { summary: '  \n\t ' }],
    ['control character', { summary: 'ok\u0007bad' }],
    ['over 4 KiB', { summary: 'a'.repeat(MAX_APPROVAL_SUMMARY_BYTES + 1) }],
    ['1366 CJK chars (4098 bytes)', { summary: '中'.repeat(1366) }],
  ])('rejects %s with INVALID_APPROVAL and sends nothing', async (_name, over) => {
    const h = harness();
    await expect(h.approvals.ask(question(over))).rejects.toThrow('INVALID_APPROVAL');
    expect(h.send).not.toHaveBeenCalled();
    expect(h.approvals.size()).toBe(0);
    expect(h.timers.timers.size).toBe(0);
  });

  it('accepts exactly 4 KiB, CJK 4095 bytes, and newline/tab in summary', async () => {
    const h = harness();
    const a = h.approvals.ask(question({ callId: CALL + 'a', summary: 'x'.repeat(MAX_APPROVAL_SUMMARY_BYTES) }));
    const b = h.approvals.ask(question({ callId: CALL + 'b', operation: 'command', summary: '行'.repeat(1365) }));
    const c = h.approvals.ask(question({ callId: CALL + 'c', operation: 'other', summary: 'a\tb\nc' }));
    expect(h.approvals.size()).toBe(3);
    h.approvals.dispose();
    await expect(a).resolves.toBe('cancelled');
    await expect(b).resolves.toBe('cancelled');
    await expect(c).resolves.toBe('cancelled');
  });

  it.each([
    ['file_edit', 'file_edit'],
    ['command', 'command'],
    ['other', 'other'],
  ])('accepts operation %s', async (op) => {
    const h = harness();
    const p = h.approvals.ask(question({ operation: op }));
    h.approvals.decided(CALL, true);
    await expect(p).resolves.toBe('allowed');
    expect(h.proposes()[0].body.operation).toBe(op);
  });

  it('rejects a duplicate callId while the first is still pending', async () => {
    const h = harness();
    const first = h.approvals.ask(question());
    await expect(h.approvals.ask(question())).rejects.toThrow('DUPLICATE_APPROVAL');
    expect(h.proposes()).toHaveLength(1);
    h.approvals.decided(CALL, true);
    await expect(first).resolves.toBe('allowed');
    // Once settled the same callId can be used again.
    const again = h.approvals.ask(question());
    h.approvals.decided(CALL, false);
    await expect(again).resolves.toBe('denied');
  });
});

describe('ask propose request', () => {
  it('defaults callId from randomId and posts the exact propose body', async () => {
    const h = harness({ randomId: () => 'random-id-1' });
    const p = h.approvals.ask(question({ callId: undefined }));
    expect(h.proposes()).toEqual([
      {
        path: '/v1/internal/approvals/propose',
        method: 'POST',
        body: {
          runId: RUN,
          callId: 'random-id-1',
          operation: 'file_edit',
          summary: '修改 src/app.ts（+12 -3）',
          resourceVersion: approvalResourceVersion(RUN, 'random-id-1'),
          expiresAt: NOW + APPROVAL_TTL_MS,
        },
      },
    ]);
    expect(h.approvals.size()).toBe(1);
    h.approvals.decided('random-id-1', true);
    await expect(p).resolves.toBe('allowed');
  });

  it('clamps ttlMs to at least 1s and leaves a clock margin under the 10-minute service cap', async () => {
    const h = harness();
    const cases: Array<[number | undefined, number]> = [
      [undefined, 599_900],
      [1, 1000],
      [-5, 1000],
      [500, 1000],
      [5_000, 5_000],
      [599_899, 599_899],
      [600_000, 599_900],
      [3_600_000, 599_900],
    ];
    for (const [i, [ttlMs, expected]] of cases.entries()) {
      const callId = `${CALL}-${i}`;
      const p = h.approvals.ask(question({ callId, ttlMs }));
      const body = h.proposes().at(-1)!.body;
      expect(body.expiresAt).toBe(NOW + expected);
      expect([...h.timers.timers.values()].at(-1)!.ms).toBe(expected);
      h.approvals.decided(callId, true);
      await expect(p).resolves.toBe('allowed');
    }
  });
});

describe('decided', () => {
  it('resolves allowed/denied without sending a cancel, and clears the timer', async () => {
    const h = harness();
    const p = h.approvals.ask(question());
    expect(h.timers.timers.size).toBe(1);
    expect(h.approvals.decided(CALL, true)).toBe(true);
    await expect(p).resolves.toBe('allowed');
    await flush();
    expect(h.cancels()).toHaveLength(0);
    expect(h.approvals.size()).toBe(0);
    expect(h.timers.timers.size).toBe(0);

    const q = h.approvals.ask(question());
    expect(h.approvals.decided(CALL, false)).toBe(true);
    await expect(q).resolves.toBe('denied');
    await flush();
    expect(h.cancels()).toHaveLength(0);
  });

  it('returns false for unknown ids and ignores a second decision', async () => {
    const h = harness();
    expect(h.approvals.decided('nope', true)).toBe(false);
    const p = h.approvals.ask(question());
    expect(h.approvals.decided(CALL, true)).toBe(true);
    expect(h.approvals.decided(CALL, false)).toBe(false);
    await expect(p).resolves.toBe('allowed');
    await flush();
    expect(h.cancels()).toHaveLength(0);
  });
});

describe('timeout, cancelRun, dispose, abort', () => {
  it('timer expiry resolves timeout and sends one cancel with runId + resourceVersion', async () => {
    const h = harness();
    const p = h.approvals.ask(question({ ttlMs: 5_000 }));
    h.timers.fire(1);
    await expect(p).resolves.toBe('timeout');
    await flush();
    expect(h.cancels()).toEqual([
      {
        path: `/v1/internal/approvals/${CALL}/cancel`,
        method: 'POST',
        body: { runId: RUN, resourceVersion: approvalResourceVersion(RUN, CALL) },
      },
    ]);
    expect(h.approvals.size()).toBe(0);
    expect(h.approvals.decided(CALL, true)).toBe(false);
  });

  it('cancelRun settles only the matching run (and optional callId) as cancelled', async () => {
    const h = harness();
    const a1 = h.approvals.ask(question({ callId: 'a1' }));
    const a2 = h.approvals.ask(question({ callId: 'a2' }));
    const b1 = h.approvals.ask(question({ callId: 'b1', runId: 'other-run' }));
    h.approvals.cancelRun(RUN, 'a1');
    await expect(a1).resolves.toBe('cancelled');
    expect(h.approvals.size()).toBe(2);
    h.approvals.cancelRun(RUN);
    await expect(a2).resolves.toBe('cancelled');
    await flush();
    const paths = h.cancels().map((c) => c.path);
    expect(paths).toEqual([
      '/v1/internal/approvals/a1/cancel',
      '/v1/internal/approvals/a2/cancel',
    ]);
    expect(h.cancels().every((c) => c.body.runId === RUN)).toBe(true);
    // other run untouched
    expect(h.approvals.size()).toBe(1);
    h.approvals.decided('b1', true);
    await expect(b1).resolves.toBe('allowed');
  });

  it('dispose cancels every pending question once and is idempotent', async () => {
    const h = harness();
    const a = h.approvals.ask(question({ callId: 'a' }));
    const b = h.approvals.ask(question({ callId: 'b', runId: 'run-2' }));
    h.approvals.dispose();
    await expect(a).resolves.toBe('cancelled');
    await expect(b).resolves.toBe('cancelled');
    h.approvals.dispose();
    await flush();
    expect(h.cancels()).toHaveLength(2);
    expect(h.approvals.size()).toBe(0);
    expect(h.timers.timers.size).toBe(0);
  });

  it('an already-aborted signal resolves cancelled without proposing', async () => {
    const h = harness();
    const ac = new AbortController();
    ac.abort();
    const outcome = await h.approvals.ask(question({ signal: ac.signal }));
    expect(outcome).toBe('cancelled');
    expect(h.send).not.toHaveBeenCalled();
    expect(h.approvals.size()).toBe(0);
  });

  it('aborting after propose resolves cancelled and sends one cancel', async () => {
    const h = harness();
    const ac = new AbortController();
    const p = h.approvals.ask(question({ signal: ac.signal }));
    ac.abort();
    await expect(p).resolves.toBe('cancelled');
    await flush();
    expect(h.cancels()).toHaveLength(1);
    expect(h.cancels()[0].path).toBe(`/v1/internal/approvals/${CALL}/cancel`);
    expect(h.approvals.size()).toBe(0);
    expect(h.timers.timers.size).toBe(0);
    // a later decision or abort is a no-op
    ac.abort();
    expect(h.approvals.decided(CALL, true)).toBe(false);
    await flush();
    expect(h.cancels()).toHaveLength(1);
  });
});

describe('propose failures and cancel failures', () => {
  it('a failed propose rejects ask(), clears the entry and its timer', async () => {
    const err = new Error('HTTP 409 REVISION_CONFLICT');
    const send = vi.fn(async () => {
      throw err;
    });
    const t = manualTimers();
    const approvals = createCliApprovals({
      send,
      now: () => NOW,
      randomId: () => CALL,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    await expect(approvals.ask(question())).rejects.toBe(err);
    expect(approvals.size()).toBe(0);
    expect(t.timers.size).toBe(0);
    expect(approvals.decided(CALL, true)).toBe(false);
  });

  it('a late propose failure after a decision does not override the outcome', async () => {
    let rejectSend!: (err: unknown) => void;
    const send = vi.fn(
      () =>
        new Promise<unknown>((_resolve, reject) => {
          rejectSend = reject;
        })
    );
    const t = manualTimers();
    const approvals = createCliApprovals({
      send,
      now: () => NOW,
      randomId: () => CALL,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    const p = approvals.ask(question());
    expect(approvals.decided(CALL, true)).toBe(true);
    rejectSend(new Error('late failure'));
    await flush();
    await expect(p).resolves.toBe('allowed');
    expect(approvals.size()).toBe(0);
  });

  it('a failing cancel request is swallowed (outcome is still cancelled/timeout)', async () => {
    const send = vi.fn(async (path: string) => {
      if (path.endsWith('/cancel')) throw new Error('HTTP 409');
      return {};
    });
    const t = manualTimers();
    const approvals = createCliApprovals({
      send,
      now: () => NOW,
      randomId: () => CALL,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    const p = approvals.ask(question());
    approvals.cancelRun(RUN);
    await expect(p).resolves.toBe('cancelled');
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('phone decisions',()=>{
  const card = {
    id:CALL,operation:'file_edit' as const,hint:'edit' as const,
    resourceVersion:approvalResourceVersion(RUN,CALL),
    summaryHash:createHash('sha256').update(JSON.stringify(['file_edit',question().summary])).digest('hex'),
    expiresAt:NOW+APPROVAL_TTL_MS,
  };
  it.each([true,false])('binds all approval fields to the exact waiter and settles once (%s)', async allowed=>{
    const {approvals}=harness();
    const pending=approvals.ask(question());
    expect(approvals.forPhone('other',card)).toBeUndefined();
    for(const patch of [{id:RUN},{operation:'command' as const},{resourceVersion:'f'.repeat(64)},
      {summaryHash:'a'.repeat(64)},{expiresAt:card.expiresAt+1}]){
      expect(approvals.forPhone(RUN,{...card,...patch})).toBeUndefined();
    }
    const reply=approvals.forPhone(RUN,card)!;
    expect(reply(allowed)).toBe(true);
    expect(reply(!allowed)).toBe(false);
    expect(await pending).toBe(allowed?'allowed':'denied');
  });
  it('cannot wake a replacement after cancellation, or grant after expiry or disconnect',async()=>{
    let now=NOW;
    const {approvals}=harness({now:()=>now});
    const ctrl=new AbortController();
    const first=approvals.ask(question({signal:ctrl.signal}));
    const stale=approvals.forPhone(RUN,card)!;
    ctrl.abort();
    expect(await first).toBe('cancelled');
    const second=approvals.ask(question());
    expect(stale(true)).toBe(false);
    expect(approvals.forPhone(RUN,card)!(null)).toBe(false);
    expect(await second).toBe('cancelled');
    const third=approvals.ask(question());
    const late=approvals.forPhone(RUN,card)!;
    now=card.expiresAt;
    expect(late(true)).toBe(false);
    expect(await third).toBe('cancelled');
  });
});
