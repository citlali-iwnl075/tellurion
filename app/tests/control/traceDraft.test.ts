// S214 B3: draftSkillFromTrace tries the model callers in order, times each one out and parses replies.
import { describe, expect, it, vi } from 'vitest';
import { draftSkillFromTrace, type DemoSkillDraftCaller } from '../../src/main/control/traceDraft';
import type { DesktopTraceReviewInput } from '../../src/shared/control/desktopTrace';

const TRACE = { userText: '把记事本打开', targetProgram: 'notepad.exe' };
const REVIEW: DesktopTraceReviewInput = {
  steps: [
    { tool: 'desktop_windows', ok: true, summary: '查看可用窗口', detail: '可用窗口：记事本' },
    { tool: 'desktop_focus', ok: true, summary: '把目标窗口切到前台' },
  ],
};
const GOOD = JSON.stringify({ name: 'open-notepad', description: '打开记事本窗口', content: '# 步骤\n1. 先看窗口（`desktop_windows`）' });

function caller(provider: string, impl: DemoSkillDraftCaller['call']): DemoSkillDraftCaller {
  return { provider, call: impl };
}

describe('draftSkillFromTrace (S214 B3)', () => {
  it('returns the first parsed draft and sends the same system/user message to the caller', async () => {
    const seen: Array<[string, string]> = [];
    const out = await draftSkillFromTrace(TRACE, REVIEW, [
      caller('deepseek', async (system, user) => {
        seen.push([system, user]);
        return { text: GOOD, provider: 'deepseek' };
      }),
      caller('backup', async () => {
        throw new Error('should not be called');
      }),
    ]);
    expect(out).toEqual({
      ok: true,
      draft: { name: 'open-notepad', description: '打开记事本窗口', content: '# 步骤\n1. 先看窗口（`desktop_windows`）', provider: 'deepseek', valid: true },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toContain('只输出一个 JSON 对象');
    expect(seen[0][1]).toContain('<trace>');
    expect(seen[0][1]).toContain('查看可用窗口');
  });

  it('falls back to the next caller when one throws or replies with unparsable text', async () => {
    const calls: string[] = [];
    const out = await draftSkillFromTrace(TRACE, REVIEW, [
      caller('task-partner', async () => {
        calls.push('task-partner');
        throw new Error('OFFLINE');
      }),
      caller('bad-json', async () => {
        calls.push('bad-json');
        return { text: 'sorry, I cannot do that', provider: 'bad-json' };
      }),
      caller('team-responder', async () => {
        calls.push('team-responder');
        return { text: GOOD, provider: 'team-responder' };
      }),
    ]);
    expect(calls).toEqual(['task-partner', 'bad-json', 'team-responder']);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.draft.provider).toBe('team-responder');
  });

  it('reports NO_PROVIDER with no callers, UNPARSED when every reply was bad, FAILED when every call threw', async () => {
    await expect(draftSkillFromTrace(TRACE, REVIEW, [])).resolves.toEqual({ ok: false, code: 'NO_PROVIDER' });
    await expect(
      draftSkillFromTrace(TRACE, REVIEW, [caller('a', async () => ({ text: 'nope' })), caller('b', async () => ({ text: '' }))])
    ).resolves.toEqual({ ok: false, code: 'UNPARSED' });
    await expect(
      draftSkillFromTrace(TRACE, REVIEW, [
        caller('a', async () => {
          throw new Error('X');
        }),
        caller('b', async () => {
          throw new Error('Y');
        }),
      ])
    ).resolves.toEqual({ ok: false, code: 'FAILED' });
  });

  it('aborts a slow caller after its timeout and moves on to the next caller', async () => {
    vi.useFakeTimers();
    try {
      let firstSignal: AbortSignal | undefined;
      const out = draftSkillFromTrace(
        TRACE,
        REVIEW,
        [
          caller('slow', (_system, _user, signal) => {
            firstSignal = signal;
            return new Promise((_, reject) => {
              signal.addEventListener('abort', () => reject(new Error('ABORTED')));
            });
          }),
          caller('fast', async () => ({ text: GOOD, provider: 'fast' })),
        ],
        { timeoutMs: 250 }
      );
      await vi.advanceTimersByTimeAsync(250);
      await expect(out).resolves.toMatchObject({ ok: true, draft: { provider: 'fast' } });
      expect(firstSignal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops trying callers when the outer signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const call = vi.fn(async () => ({ text: GOOD }));
    const out = await draftSkillFromTrace(TRACE, REVIEW, [caller('deepseek', call)], { signal: controller.signal });
    expect(out).toEqual({ ok: false, code: 'FAILED' });
    expect(call).not.toHaveBeenCalled();
  });

  it('does not treat an empty reply text as a draft', async () => {
    const out = await draftSkillFromTrace(TRACE, REVIEW, [caller('deepseek', async () => ({ text: '   ', provider: 'deepseek' }))]);
    expect(out).toEqual({ ok: false, code: 'UNPARSED' });
  });
});
