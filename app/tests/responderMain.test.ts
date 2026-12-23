// @vitest-environment node
// S159: main-process responder — timeout + fallback chain (injected call, no network).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  answerProgress,
  answerSummary,
  MAX_REPLY_CHARS,
  MAX_SUMMARY_CHARS,
  progressRateLimited,
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  resetResponderState,
  SUMMARY_SYSTEM_PROMPT,
  type AnswerProgressInput,
  type AnswerSummaryInput,
  type ResponderCallRequest,
} from '../src/main/responder';
import {
  fallbackStepsText,
  RESPONDER_SYSTEM_PROMPT,
  type ResponderActivity,
  type ResponderProviderView,
} from '../src/shared/responder';

const NOW = 1_000_000;

const ALL_VIEWS: ResponderProviderView[] = [
  { id: 'deepseek', kind: 'api', path: null, hasKey: true, billing: 'api' },
  { id: 'claude', kind: 'cli', path: 'C:/bin/claude', hasKey: false, billing: 'subscription' },
  { id: 'codex', kind: 'cli', path: 'C:/bin/codex', hasKey: false, billing: 'subscription' },
  { id: 'gemini', kind: 'cli', path: 'C:/bin/gemini', hasKey: false, billing: 'subscription' },
];
const CATALOG = { models: [{ id: 'gpt-6' }, { id: 'gpt-6-mini' }] };
const NAMES = { claude: '小克', codex: '小娜', gemini: '哈基米' };

const ACTIVITIES: ResponderActivity[] = [
  { partnerId: 'claude', phase: 'running', queued: 0, busySince: NOW - 85_000, steps: ['provider.request'] },
  { partnerId: 'codex', phase: 'queued', queued: 0, busySince: null, steps: [] },
];

let calls: ResponderCallRequest[];

beforeEach(() => {
  resetResponderState();
  calls = [];
});
afterEach(() => {
  resetResponderState();
});

function makeInput(over: Partial<AnswerProgressInput> = {}): AnswerProgressInput {
  return {
    channelId: 'ch-1',
    question: '进度怎么样了？',
    activities: ACTIVITIES,
    responder: 'auto',
    views: ALL_VIEWS,
    codexCatalog: CATALOG,
    names: NAMES,
    now: () => NOW,
    call: async (req) => {
      calls.push(req);
      return '正在做，快好了';
    },
    ...over,
  };
}

const tick = (ms = 0) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('answerProgress', () => {
  it('calls the first candidate (deepseek) with only system + user messages and no tools', async () => {
    const result = await answerProgress(makeInput());
    expect(result).toEqual({ model: 'deepseek', text: '正在做，快好了' });
    expect(calls).toHaveLength(1);
    const req = calls[0];
    expect(Object.keys(req).sort()).toEqual(['effort', 'messages', 'model', 'provider', 'signal', 'timeoutMs']);
    expect(req.provider).toBe('deepseek');
    expect(req.model).toBe('deepseek-flash');
    expect(req.effort).toBe('low');
    expect(req.timeoutMs).toBe(8000);
    expect(req.signal).toBeInstanceOf(AbortSignal);
    expect(req.signal.aborted).toBe(false);
    expect(req.messages).toHaveLength(2);
    expect(req.messages[0]).toEqual({ role: 'system', content: RESPONDER_SYSTEM_PROMPT });
    expect(req.messages[1].role).toBe('user');
    expect(req.messages[1].content).toContain('进度怎么样了？');
    expect(req.messages[1].content).toContain('- 小克：正在处理（已 1 分 25 秒），最近步骤：发给伙伴');
    expect(req.messages[1].content).toContain('- 小娜：排队中');
    expect((req as unknown as Record<string, unknown>).tools).toBeUndefined();
  });

  it('falls through to the next candidate on error and returns who actually answered', async () => {
    const result = await answerProgress(
      makeInput({
        call: async (req) => {
          calls.push(req);
          if (req.provider === 'deepseek') throw new Error('boom');
          return 'claude 回你';
        },
      }),
    );
    expect(result).toEqual({ model: 'claude', text: 'claude 回你' });
    expect(calls.map((c) => c.provider)).toEqual(['deepseek', 'claude']);
    expect(calls[1].model).toBe('haiku');
    expect(calls[1].timeoutMs).toBe(20000);
  });

  it('times out a hanging call (even if it ignores the abort signal) and moves on', async () => {
    const started = Date.now();
    const result = await answerProgress(
      makeInput({
        timeouts: { api: 25, cli: 60 },
        call: async (req) => {
          calls.push(req);
          if (req.provider === 'deepseek') return new Promise<string>(() => {}); // never settles
          return 'claude 接手';
        },
      }),
    );
    expect(result).toEqual({ model: 'claude', text: 'claude 接手' });
    expect(calls.map((c) => c.provider)).toEqual(['deepseek', 'claude']);
    expect(calls[0].timeoutMs).toBe(25);
    expect(calls[1].timeoutMs).toBe(60);
    expect(calls[0].signal.aborted).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it('treats an empty reply as a failure and moves to the next candidate', async () => {
    const result = await answerProgress(
      makeInput({
        call: async (req) => {
          calls.push(req);
          return req.provider === 'deepseek' ? '   ' : '好了';
        },
      }),
    );
    expect(result).toEqual({ model: 'claude', text: '好了' });
    expect(calls.map((c) => c.provider)).toEqual(['deepseek', 'claude']);
  });

  it('falls back to the deterministic steps text when the whole chain fails', async () => {
    const failing: AnswerProgressInput['call'] = async (req) => {
      calls.push(req);
      throw new Error('down');
    };
    const result = await answerProgress(makeInput({ call: failing }));
    expect(calls.map((c) => c.provider)).toEqual(['deepseek', 'claude', 'codex']);
    expect(result).toEqual({
      model: 'steps',
      text: fallbackStepsText(ACTIVITIES, { now: NOW, names: NAMES }),
    });
    expect(result!.text).toBe('小克 正在做：发给伙伴（已 1 分 25 秒）\n小娜 排队中');
  });

  it('skips candidates whose quota is known to be spent without calling them', async () => {
    const views = ALL_VIEWS.map((v) => (v.id === 'deepseek' ? { ...v, hasKey: false } : v));
    const result = await answerProgress(
      makeInput({
        views,
        quota: [
          { partnerId: 'claude', limitId: 'claude', windowMinutes: 300, usedPercent: 100, resetsAt: NOW + 60_000, observedAt: NOW - 1_000 },
          { partnerId: 'codex', limitId: 'codex', windowMinutes: 300, usedPercent: 50, resetsAt: NOW + 60_000, observedAt: NOW - 1_000 },
        ],
        call: async (req) => {
          calls.push(req);
          return 'codex 回';
        },
      }),
    );
    expect(result).toEqual({ model: 'codex', text: 'codex 回' });
    expect(calls.map((c) => c.provider)).toEqual(['codex']);
    expect(calls[0].model).toBe('gpt-6-mini');
  });

  it('manual gemini passes the default model and falls back to the auto chain on failure', async () => {
    const ok = await answerProgress(makeInput({ responder: 'gemini', geminiModel: 'gemini-3-flash' }));
    expect(ok).toEqual({ model: 'gemini', text: '正在做，快好了' });
    expect(calls.map((c) => [c.provider, c.model])).toEqual([['gemini', 'gemini-3-flash']]);

    resetResponderState();
    calls = [];
    const failGemini = await answerProgress(
      makeInput({
        responder: 'gemini',
        geminiModel: 'gemini-3-flash',
        call: async (req) => {
          calls.push(req);
          if (req.provider === 'gemini') throw new Error('gemini down');
          return 'deepseek 接手';
        },
      }),
    );
    expect(failGemini).toEqual({ model: 'deepseek', text: 'deepseek 接手' });
    expect(calls.map((c) => c.provider)).toEqual(['gemini', 'deepseek']);
  });

  it("responder 'off' never calls a model", async () => {
    const result = await answerProgress(makeInput({ responder: 'off' }));
    expect(result).toEqual({ model: 'off', text: '' });
    expect(calls).toHaveLength(0);
  });

  it('nobody busy -> returns the empty steps text without calling a model or using the rate limit', async () => {
    const idle: ResponderActivity[] = [{ partnerId: 'claude', phase: 'idle', queued: 0, busySince: null, steps: [] }];
    const result = await answerProgress(makeInput({ activities: idle }));
    expect(result).toEqual({ model: 'steps', text: '' });
    expect(calls).toHaveLength(0);

    // Still allowed to answer 3 busy questions in the window afterwards.
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const r = await answerProgress(makeInput({ channelId: `ch-free-${i}` }));
      expect(r).not.toBeNull();
    }
  });

  it('clips an overlong reply to 200 chars', async () => {
    const result = await answerProgress(makeInput({ call: async () => 'a'.repeat(500) }));
    expect(result!.text).toHaveLength(MAX_REPLY_CHARS);
  });

  it('same channel while in flight shares one run; clears afterwards', async () => {
    let release!: (v: string) => void;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });
    const input = makeInput({
      call: async (req) => {
        calls.push(req);
        return gate;
      },
    });
    const p1 = answerProgress(input);
    const p2 = answerProgress({ ...input, question: '还在忙吗？' });
    expect(p2).toBe(p1);
    await tick();
    expect(calls).toHaveLength(1);
    release('好了');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ model: 'deepseek', text: '好了' });
    expect(r2).toBe(r1);

    // In-flight slot is cleared: a later question runs again.
    const r3 = await answerProgress(makeInput());
    expect(r3).toEqual({ model: 'deepseek', text: '正在做，快好了' });
    expect(calls).toHaveLength(2);
  });

  it('different channels run in parallel', async () => {
    const releases: Array<(v: string) => void> = [];
    const input = makeInput({
      call: async (req) => {
        calls.push(req);
        return new Promise<string>((resolve) => {
          releases.push(resolve);
        });
      },
    });
    const pa = answerProgress({ ...input, channelId: 'a' });
    const pb = answerProgress({ ...input, channelId: 'b' });
    await tick();
    expect(calls.map((c) => c.signal.aborted)).toEqual([false, false]);
    expect(calls).toHaveLength(2);
    releases[0]('A 好');
    releases[1]('B 好');
    await expect(pa).resolves.toEqual({ model: 'deepseek', text: 'A 好' });
    await expect(pb).resolves.toEqual({ model: 'deepseek', text: 'B 好' });
  });

  it('rate limits one channel after 3 answers in 10 seconds; other channels and later windows stay open', async () => {
    let clock = NOW;
    const input = () => makeInput({ channelId: 'ch-rate', now: () => clock });

    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      const r = await answerProgress(input());
      expect(r).not.toBeNull();
    }
    expect(calls).toHaveLength(RATE_LIMIT_MAX);

    // 4th within 10 seconds -> null and no model call.
    expect(await answerProgress(input())).toBeNull();
    expect(calls).toHaveLength(RATE_LIMIT_MAX);

    // Another channel is unaffected.
    const other = await answerProgress(makeInput({ channelId: 'ch-other', now: () => clock }));
    expect(other).not.toBeNull();
    expect(calls).toHaveLength(RATE_LIMIT_MAX + 1);

    // Just before the window expires: still limited.
    clock += RATE_LIMIT_WINDOW_MS - 1;
    expect(await answerProgress(input())).toBeNull();

    // Window passed: allowed again.
    clock += 1;
    const later = await answerProgress(input());
    expect(later).not.toBeNull();
    expect(calls).toHaveLength(RATE_LIMIT_MAX + 2);
  });
});

describe('progressRateLimited (S159: svc:send pre-check)', () => {
  it('turns true right when the next answer would be rate limited, without consuming a slot', async () => {
    const input = () => makeInput({ channelId: 'ch-pre', now: () => NOW });
    expect(progressRateLimited('ch-pre', NOW)).toBe(false);
    for (let i = 0; i < RATE_LIMIT_MAX; i++) {
      expect(progressRateLimited('ch-pre', NOW)).toBe(false);
      expect(await answerProgress(input())).not.toBeNull();
    }
    // Pre-check does not consume anything: repeated checks stay true and the next answer is null.
    expect(progressRateLimited('ch-pre', NOW)).toBe(true);
    expect(progressRateLimited('ch-pre', NOW)).toBe(true);
    expect(await answerProgress(input())).toBeNull();
    expect(calls).toHaveLength(RATE_LIMIT_MAX);
    // Other channels stay open.
    expect(progressRateLimited('ch-other', NOW)).toBe(false);
    expect(await answerProgress(makeInput({ channelId: 'ch-other', now: () => NOW }))).not.toBeNull();
    // Same window boundary as answerProgress: one ms before the window ends still limited, after it open.
    expect(progressRateLimited('ch-pre', NOW + RATE_LIMIT_WINDOW_MS - 1)).toBe(true);
    expect(progressRateLimited('ch-pre', NOW + RATE_LIMIT_WINDOW_MS)).toBe(false);
  });
});

describe('answerSummary (S159)', () => {
  const summaryInput = (over: Partial<AnswerSummaryInput> = {}): AnswerSummaryInput => ({
    channelId: 'ch-sum',
    prompt: '请总结下面的讨论……',
    responder: 'auto',
    views: ALL_VIEWS,
    codexCatalog: CATALOG,
    now: () => NOW,
    call: async (req) => {
      calls.push(req);
      return '总结正文';
    },
    ...over,
  });

  it('asks the auto chain (deepseek first) with the summary system prompt + user prompt and returns who wrote it', async () => {
    const result = await answerSummary(summaryInput());
    expect(result).toEqual({ provider: 'deepseek', text: '总结正文' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.provider).toBe('deepseek');
    expect(calls[0]!.messages).toEqual([
      { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
      { role: 'user', content: '请总结下面的讨论……' },
    ]);
  });

  it('does not clip a long summary to the progress limit (16000 instead of 200)', async () => {
    const long = '长'.repeat(MAX_SUMMARY_CHARS + 500);
    const result = await answerSummary(
      summaryInput({
        call: async (req) => {
          calls.push(req);
          return long;
        },
      }),
    );
    expect(result.text.length).toBe(MAX_SUMMARY_CHARS);
    expect(result.provider).toBe('deepseek');
  });

  it('keeps a summary between 200 and 16000 chars intact (progress path would have clipped it)', async () => {
    const body = '中'.repeat(1200);
    const result = await answerSummary(
      summaryInput({
        call: async (req) => {
          calls.push(req);
          return body;
        },
      }),
    );
    expect(result.text).toBe(body);
  });

  it('falls through to the next candidate and reports the actual provider', async () => {
    const result = await answerSummary(
      summaryInput({
        call: async (req) => {
          calls.push(req);
          if (req.provider === 'deepseek') throw new Error('rate limited');
          return '备用模型的总结';
        },
      }),
    );
    expect(result).toEqual({ provider: 'claude', text: '备用模型的总结' });
  });

  it('all candidates failing -> { provider: steps, text: "" } (caller shows RESPONDER_FAILED)', async () => {
    const result = await answerSummary(
      summaryInput({
        call: async (req) => {
          calls.push(req);
          throw new Error('down');
        },
      }),
    );
    expect(result).toEqual({ provider: 'steps', text: '' });
    expect(calls.length).toBeGreaterThan(0);
  });

  it("responder 'off' -> steps/empty without calling any model", async () => {
    const result = await answerSummary(summaryInput({ responder: 'off' }));
    expect(result).toEqual({ provider: 'steps', text: '' });
    expect(calls).toHaveLength(0);
  });

  it('does not use the progress rate limit (summaries are not capped at 3 per 10 s)', async () => {
    for (let i = 0; i < RATE_LIMIT_MAX + 2; i++) {
      const r = await answerSummary(summaryInput({ channelId: 'ch-sum-rate' }));
      expect(r.provider).toBe('deepseek');
      expect(r.text).toBe('总结正文');
    }
    expect(calls).toHaveLength(RATE_LIMIT_MAX + 2);
  });

  it('same channel while in flight shares one run; clears afterwards and works again', async () => {
    let release: (v: string) => void = () => {};
    let n = 0;
    const input = () =>
      summaryInput({
        channelId: 'ch-sum-share',
        call: () => {
          n += 1;
          return new Promise<string>((resolve) => {
            release = resolve;
          });
        },
      });
    const a = answerSummary(input());
    const b = answerSummary(input());
    expect(n).toBe(1);
    release('同一份总结');
    expect(await a).toEqual({ provider: 'deepseek', text: '同一份总结' });
    expect(await b).toEqual({ provider: 'deepseek', text: '同一份总结' });
    n = 0;
    const c = answerSummary(
      summaryInput({ channelId: 'ch-sum-share', call: async () => '第二份' }),
    );
    expect(await c).toEqual({ provider: 'deepseek', text: '第二份' });
  });

  it('different channels are independent', async () => {
    const result = await Promise.all([
      answerSummary(summaryInput({ channelId: 'ch-a', call: async () => 'A' })),
      answerSummary(summaryInput({ channelId: 'ch-b', call: async () => 'B' })),
    ]);
    expect(result.map((r) => r.text)).toEqual(['A', 'B']);
  });
});
