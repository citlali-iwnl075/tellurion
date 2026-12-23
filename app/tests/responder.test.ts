// @vitest-environment node
// S159: pure logic of the team progress responder (no Electron / service needed).
import { describe, expect, it } from 'vitest';
import {
  buildResponderPrompt,
  fallbackStepsText,
  formatElapsed,
  isBusy,
  isProgressQuestion,
  MAX_PROMPT_CHARS,
  MAX_PROMPT_QUESTION_CHARS,
  MAX_STEP_LABEL_CHARS,
  pickCodexSmallest,
  pickResponder,
  pickResponderCurrent,
  QUOTA_STALE_AFTER_MS,
  RESPONDER_SYSTEM_PROMPT,
  RESPONDER_TIMEOUTS,
  stepLabel,
  subscriptionRemaining,
  type QuotaRowLike,
  type ResponderActivity,
  type ResponderProviderView,
} from '../src/shared/responder';

const NOW = 1_000_000;

function act(over: Partial<ResponderActivity> & { partnerId: string }): ResponderActivity {
  return { phase: 'idle', queued: 0, busySince: null, steps: [], ...over };
}

const ALL_VIEWS: ResponderProviderView[] = [
  { id: 'deepseek', kind: 'api', path: null, hasKey: true, billing: 'api' },
  { id: 'claude', kind: 'cli', path: 'C:/bin/claude', hasKey: false, billing: 'subscription' },
  { id: 'codex', kind: 'cli', path: 'C:/bin/codex', hasKey: false, billing: 'subscription' },
  { id: 'gemini', kind: 'cli', path: 'C:/bin/gemini', hasKey: false, billing: 'subscription' },
];

const CATALOG = { models: [{ id: 'gpt-6' }, { id: 'gpt-6-mini' }, { id: 'gpt-6-luna' }] };

function views(patch: Partial<Record<string, Partial<ResponderProviderView>>>): ResponderProviderView[] {
  return ALL_VIEWS.map((v) => ({ ...v, ...(patch[v.id] ?? {}) }));
}

function quotaRow(
  partnerId: string,
  windowMinutes: number,
  usedPercent: number,
  observedAt = NOW - 60_000,
  resetsAt: number | null = NOW + 60_000,
): QuotaRowLike {
  return { partnerId, limitId: partnerId, windowMinutes, usedPercent, resetsAt, observedAt };
}

describe('isProgressQuestion', () => {
  it('accepts short progress questions in Chinese and English', () => {
    expect(isProgressQuestion('进度怎么样了？')).toBe(true);
    expect(isProgressQuestion('怎么样了')).toBe(true);
    expect(isProgressQuestion('怎么样了？')).toBe(true);
    expect(isProgressQuestion('做到哪了')).toBe(true);
    expect(isProgressQuestion('还要多久')).toBe(true);
    expect(isProgressQuestion('小克现在在做什么？')).toBe(true);
    expect(isProgressQuestion('进度')).toBe(true);
    expect(isProgressQuestion('好了吗？')).toBe(true);
    expect(isProgressQuestion("How's it going?")).toBe(true);
    expect(isProgressQuestion('done yet?')).toBe(true);
  });

  it('rejects new work, statements, mentions and attachments', () => {
    expect(isProgressQuestion('帮我修一下进度条的 bug')).toBe(false);
    expect(isProgressQuestion('把测试跑一下')).toBe(false);
    expect(isProgressQuestion('请帮我看下进度？')).toBe(false);
    expect(isProgressQuestion('继续')).toBe(false);
    expect(isProgressQuestion('进度很慢')).toBe(false);
    expect(isProgressQuestion('做个进度表')).toBe(false);
    expect(isProgressQuestion('@小克 进度怎么样？')).toBe(false);
    expect(isProgressQuestion('＠小克 进度？')).toBe(false);
    expect(isProgressQuestion('进度怎么样了？', { hasAttachments: true })).toBe(false);
    expect(isProgressQuestion('')).toBe(false);
    expect(isProgressQuestion('   ')).toBe(false);
  });

  it('rejects long messages even when they mention 进度', () => {
    const long = `进度${'啊'.repeat(60)}？`;
    expect(isProgressQuestion(long)).toBe(false);
    // exactly 60 chars after stripping whitespace is still fine
    const sixty = `进度${'啊'.repeat(57)}？`; // 2 + 57 + 1 = 60
    expect(isProgressQuestion(sixty)).toBe(true);
  });
});

describe('formatting helpers', () => {
  it('formatElapsed shows 秒 / 分 / 小时', () => {
    expect(formatElapsed(0)).toBe('0 秒');
    expect(formatElapsed(59_999)).toBe('59 秒');
    expect(formatElapsed(60_000)).toBe('1 分');
    expect(formatElapsed(85_000)).toBe('1 分 25 秒');
    expect(formatElapsed(3_600_000)).toBe('1 小时');
    expect(formatElapsed(3_900_000)).toBe('1 小时 5 分');
  });

  it('isBusy covers running, queued and queued > 0', () => {
    expect(isBusy(act({ partnerId: 'a', phase: 'running' }))).toBe(true);
    expect(isBusy(act({ partnerId: 'a', phase: 'queued' }))).toBe(true);
    expect(isBusy(act({ partnerId: 'a', phase: 'idle', queued: 2 }))).toBe(true);
    expect(isBusy(act({ partnerId: 'a', phase: 'idle' }))).toBe(false);
    expect(isBusy(act({ partnerId: 'a', phase: 'failed' }))).toBe(false);
  });

  it('stepLabel maps known steps and keeps unknown text as-is', () => {
    expect(stepLabel('provider.request')).toBe('发给伙伴');
    expect(stepLabel('provider.workspaceTimeout')).toBe('等待超时');
    expect(stepLabel('revision.saved')).toBe('已保留修改前的 Office 文件版本');
    expect(stepLabel('revision.partial')).toBe('命令执行前，部分已登记的 Office 文件未能留存版本');
    expect(stepLabel('revision.blocked')).toBe('无法确认工作目录或留存原文件，已阻止本次操作');
    expect(stepLabel('something.else')).toBe('something.else');
  });
});

describe('buildResponderPrompt', () => {
  const activities: ResponderActivity[] = [
    act({ partnerId: 'claude', phase: 'running', queued: 1, busySince: NOW - 85_000, steps: ['provider.request', 'provider.reply'] }),
    act({ partnerId: 'codex', phase: 'queued' }),
    act({ partnerId: 'gemini', phase: 'idle' }),
  ];

  it('lists only busy partners with mapped steps, elapsed time and queue count', () => {
    const p = buildResponderPrompt(activities, '进度怎么样了？', {
      now: NOW,
      names: { claude: '小克', codex: '小娜' },
    });
    expect(p).not.toBeNull();
    expect(p!.system).toBe(RESPONDER_SYSTEM_PROMPT);
    expect(p!.user).toContain('用户在问进度：「进度怎么样了？」');
    expect(p!.user).toContain('- 小克：正在处理（已 1 分 25 秒），最近步骤：发给伙伴 → 收到回复，排队中还有 1 条');
    expect(p!.user).toContain('- 小娜：排队中');
    expect(p!.user).not.toContain('gemini');
  });

  it('returns null when nobody is busy', () => {
    expect(buildResponderPrompt([act({ partnerId: 'gemini', phase: 'idle' })], '进度？', { now: NOW })).toBeNull();
    expect(buildResponderPrompt([], '进度？', { now: NOW })).toBeNull();
  });

  it('falls back to the raw partner id when no name is given', () => {
    const p = buildResponderPrompt([act({ partnerId: 'claude', phase: 'running', busySince: NOW - 10_000 })], '进度？', { now: NOW });
    expect(p!.user).toContain('- claude：正在处理（已 10 秒）');
  });

  it('keeps at most 3 busy partners and only the last 3 steps each', () => {
    const four = ['a', 'b', 'c', 'd'].map((id) => act({ partnerId: id, phase: 'running', busySince: NOW - 5_000 }));
    const p4 = buildResponderPrompt(four, '进度怎么样？', { now: NOW })!;
    expect((p4.user.match(/^- /gm) ?? []).length).toBe(3);
    expect(p4.user).toContain('- a：');
    expect(p4.user).not.toContain('- d：');

    const manySteps = act({
      partnerId: 'claude',
      phase: 'running',
      busySince: NOW - 5_000,
      steps: ['provider.request', 'provider.reply', 'provider.failed', 'provider.interrupted'],
    });
    const ps = buildResponderPrompt([manySteps], '进度？', { now: NOW })!;
    expect(ps.user).toContain('最近步骤：收到回复 → 失败 → 已中断');
    expect(ps.user).not.toContain('发给伙伴');
  });

  it('clips each step label to 80 chars and the question to 300 chars', () => {
    const longStep = 'x'.repeat(100);
    const p = buildResponderPrompt(
      [act({ partnerId: 'claude', phase: 'running', busySince: NOW - 5_000, steps: [longStep] })],
      '问'.repeat(350),
      { now: NOW },
    )!;
    expect(p.user).toContain('x'.repeat(MAX_STEP_LABEL_CHARS));
    expect(p.user).not.toContain('x'.repeat(MAX_STEP_LABEL_CHARS + 1));
    expect(p.user).toContain('问'.repeat(MAX_PROMPT_QUESTION_CHARS));
    expect(p.user).not.toContain('问'.repeat(MAX_PROMPT_QUESTION_CHARS + 1));
  });

  it('keeps the whole prompt within 1200 chars by dropping the oldest partner lines first', () => {
    const big = 'y'.repeat(80);
    const busy = [
      act({ partnerId: 'newest', phase: 'running', busySince: NOW - 2_000, steps: [big, big, big] }),
      act({ partnerId: 'oldest', phase: 'running', busySince: NOW - 900_000, steps: [big, big, big] }),
      act({ partnerId: 'middle', phase: 'running', busySince: NOW - 60_000, steps: [big, big, big] }),
    ];
    const p = buildResponderPrompt(busy, '进'.repeat(350), { now: NOW })!;
    expect(p.system.length + 1 + p.user.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    // The oldest partner was dropped; the newest ones stay.
    expect(p.user).not.toContain('- oldest：');
    expect(p.user).toContain('- newest：');
  });
});

describe('fallbackStepsText', () => {
  const activities: ResponderActivity[] = [
    act({ partnerId: 'claude', phase: 'running', queued: 1, busySince: NOW - 85_000, steps: ['provider.request', 'provider.reply'] }),
    act({ partnerId: 'codex', phase: 'queued' }),
    act({ partnerId: 'gemini', phase: 'idle' }),
  ];

  it('writes one line per busy partner', () => {
    expect(fallbackStepsText(activities, { now: NOW, names: { claude: '小克', codex: '小娜' } })).toBe(
      '小克 正在做：发给伙伴 → 收到回复（已 1 分 25 秒），排队中还有 1 条\n小娜 排队中',
    );
  });

  it('returns an empty string when nobody is busy', () => {
    expect(fallbackStepsText([act({ partnerId: 'gemini', phase: 'idle' })], { now: NOW })).toBe('');
    expect(fallbackStepsText([], { now: NOW })).toBe('');
  });

  it('handles missing steps and thinkingSeconds', () => {
    const running = act({ partnerId: 'claude', phase: 'running', busySince: NOW - 10_000 });
    expect(fallbackStepsText([running], { now: NOW })).toBe('claude 正在做：正在处理（已 10 秒）');
    const hinted = act({ partnerId: 'claude', phase: 'running', busySince: null, thinkingSeconds: 12 });
    expect(fallbackStepsText([hinted], { now: NOW })).toBe('claude 正在做：正在处理（已 12 秒）');
  });
});

describe('subscriptionRemaining', () => {
  it('prefers the 5-hour window over the 7-day window', () => {
    expect(subscriptionRemaining('claude', [quotaRow('claude', 10080, 50), quotaRow('claude', 300, 80)], NOW)).toBe(20);
  });

  it('falls back to the 7-day window when there is no 5-hour row', () => {
    expect(subscriptionRemaining('claude', [quotaRow('claude', 10080, 37.5)], NOW)).toBe(62.5);
  });

  it('returns null when there is no usable row', () => {
    expect(subscriptionRemaining('claude', [], NOW)).toBeNull();
    expect(subscriptionRemaining('claude', null, NOW)).toBeNull();
    // reset already passed
    expect(subscriptionRemaining('claude', [quotaRow('claude', 300, 10, NOW - 60_000, NOW - 1)], NOW)).toBeNull();
    // another partner / another limitId
    expect(subscriptionRemaining('claude', [quotaRow('codex', 300, 10), { ...quotaRow('claude', 300, 10), limitId: 'other' }], NOW)).toBeNull();
  });

  it('treats stale rows (older than 15 minutes) as unknown', () => {
    const stale = quotaRow('claude', 300, 10, NOW - QUOTA_STALE_AFTER_MS - 1);
    expect(subscriptionRemaining('claude', [stale], NOW)).toBeNull();
    // a stale 5h row does not silently fall through to the 7d row
    expect(subscriptionRemaining('claude', [stale, quotaRow('claude', 10080, 10)], NOW)).toBeNull();
    const fresh = quotaRow('claude', 300, 10, NOW - QUOTA_STALE_AFTER_MS);
    expect(subscriptionRemaining('claude', [fresh], NOW)).toBe(90);
  });

  it('clamps usedPercent to 0..100 without rounding', () => {
    expect(subscriptionRemaining('claude', [quotaRow('claude', 300, 150)], NOW)).toBe(0);
    expect(subscriptionRemaining('claude', [quotaRow('claude', 300, -20)], NOW)).toBe(100);
    expect(subscriptionRemaining('claude', [quotaRow('claude', 300, 87.5)], NOW)).toBe(12.5);
  });
});

describe('pickCodexSmallest', () => {
  it('returns null when nothing matches', () => {
    expect(pickCodexSmallest(null)).toBeNull();
    expect(pickCodexSmallest(undefined)).toBeNull();
    expect(pickCodexSmallest({ models: [] })).toBeNull();
    expect(pickCodexSmallest({ models: [{ id: 'gpt-6' }, { id: 'o4-high' }] })).toBeNull();
  });

  it('matches luna / mini / nano case-insensitively', () => {
    expect(pickCodexSmallest({ models: [{ id: 'gpt-5.1-codex-mini' }] })).toBe('gpt-5.1-codex-mini');
    expect(pickCodexSmallest({ models: [{ id: 'GPT-6-LUNA' }] })).toBe('GPT-6-LUNA');
    expect(pickCodexSmallest({ models: [{ id: 'x-nano' }] })).toBe('x-nano');
  });

  it('picks the largest priority number when several match, else the last entry', () => {
    expect(
      pickCodexSmallest({
        models: [
          { id: 'a-mini', priority: 5 },
          { id: 'b-luna', priority: 10 },
          { id: 'c-nano', priority: 1 },
        ],
      }),
    ).toBe('b-luna');
    // Catalog order is low priority -> high; without numbers the last match wins.
    expect(pickCodexSmallest({ models: [{ id: 'a-mini' }, { id: 'big' }, { id: 'b-luna' }] })).toBe('b-luna');
  });
});

describe('pickResponder', () => {
  const base = { views: ALL_VIEWS, codexCatalog: CATALOG, now: NOW };

  it('auto order is deepseek -> claude -> codex, never gemini', () => {
    const plan = pickResponder({ responder: 'auto', ...base });
    expect(plan.mode).toBe('chain');
    expect(plan.candidates.map((c) => c.provider)).toEqual(['deepseek', 'claude', 'codex']);
    const [ds, cl, cx] = plan.candidates;
    expect(ds).toMatchObject({ model: 'deepseek-flash', effort: 'low', timeoutMs: RESPONDER_TIMEOUTS.api, remaining: null });
    expect(cl).toMatchObject({ model: 'haiku', effort: 'low', timeoutMs: RESPONDER_TIMEOUTS.cli });
    expect(cx).toMatchObject({ model: 'gpt-6-luna', effort: 'low', timeoutMs: RESPONDER_TIMEOUTS.cli });
    expect(plan.candidates.some((c) => c.provider === 'gemini')).toBe(false);
    expect(pickResponderCurrent(plan)).toBe('deepseek');
  });

  it('skips providers that are not connected / lack a key / lack a small codex model', () => {
    const noKey = pickResponder({ responder: 'auto', ...base, views: views({ deepseek: { hasKey: false } }) });
    expect(noKey.candidates.map((c) => c.provider)).toEqual(['claude', 'codex']);
    expect(pickResponderCurrent(noKey)).toBe('claude');

    const noClaude = pickResponder({ responder: 'auto', ...base, views: views({ claude: { path: null } }) });
    expect(noClaude.candidates.map((c) => c.provider)).toEqual(['deepseek', 'codex']);

    const noSmall = pickResponder({ responder: 'auto', ...base, codexCatalog: { models: [{ id: 'gpt-6' }] } });
    expect(noSmall.candidates.map((c) => c.provider)).toEqual(['deepseek', 'claude']);

    const nothing = pickResponder({
      responder: 'auto',
      views: views({ deepseek: { hasKey: false }, claude: { path: null }, codex: { path: null } }),
      codexCatalog: CATALOG,
      now: NOW,
    });
    expect(nothing.candidates).toEqual([]);
    expect(pickResponderCurrent(nothing)).toBe('steps');
  });

  it('orders claude/codex by remaining quota; zero remaining stays in the chain at the end', () => {
    const plan = pickResponder({
      responder: 'auto',
      ...base,
      views: views({ deepseek: { hasKey: false } }),
      quota: [quotaRow('claude', 300, 100), quotaRow('codex', 300, 40)],
    });
    expect(plan.candidates.map((c) => c.provider)).toEqual(['codex', 'claude']);
    expect(plan.candidates.find((c) => c.provider === 'claude')!.remaining).toBe(0);
    expect(plan.candidates.find((c) => c.provider === 'codex')!.remaining).toBe(60);
    // The provider selector would actually reply with codex (claude quota is spent and skipped).
    expect(pickResponderCurrent(plan)).toBe('codex');

    const bothKnown = pickResponder({
      responder: 'auto',
      ...base,
      quota: [quotaRow('claude', 300, 20), quotaRow('codex', 300, 70)],
    });
    expect(bothKnown.candidates.map((c) => c.provider)).toEqual(['deepseek', 'claude', 'codex']);

    const codexMore = pickResponder({
      responder: 'auto',
      ...base,
      quota: [quotaRow('claude', 300, 80), quotaRow('codex', 300, 10)],
    });
    expect(codexMore.candidates.map((c) => c.provider)).toEqual(['deepseek', 'codex', 'claude']);

    // Unknown quota sorts after known positive quota, before zero.
    const unknownVsKnown = pickResponder({
      responder: 'auto',
      ...base,
      quota: [quotaRow('codex', 300, 60)],
    });
    expect(unknownVsKnown.candidates.map((c) => c.provider)).toEqual(['deepseek', 'codex', 'claude']);
    expect(unknownVsKnown.candidates.find((c) => c.provider === 'claude')!.remaining).toBeNull();
  });

  it('respects a custom timeout override', () => {
    const plan = pickResponder({ responder: 'auto', ...base, timeouts: { api: 1234, cli: 5678 } });
    expect(plan.candidates.map((c) => c.timeoutMs)).toEqual([1234, 5678, 5678]);
  });

  it("'off' selects no model at all", () => {
    const plan = pickResponder({ responder: 'off', ...base });
    expect(plan).toEqual({ mode: 'off', candidates: [] });
    expect(pickResponderCurrent(plan)).toBe('off');
  });

  it('manual gemini comes first and uses the default model', () => {
    const plan = pickResponder({ responder: 'gemini', ...base, geminiModel: 'gemini-3-flash' });
    expect(plan.candidates.map((c) => c.provider)).toEqual(['gemini', 'deepseek', 'claude', 'codex']);
    expect(plan.candidates[0]).toMatchObject({ model: 'gemini-3-flash', effort: 'low', timeoutMs: RESPONDER_TIMEOUTS.cli });
    expect(pickResponderCurrent(plan)).toBe('gemini');

    const noModel = pickResponder({ responder: 'gemini', ...base });
    expect(noModel.candidates[0].model).toBeNull();
  });

  it('manual provider unavailable falls back to the auto chain', () => {
    const geminiOff = pickResponder({ responder: 'gemini', ...base, views: views({ gemini: { path: null } }) });
    expect(geminiOff.candidates.map((c) => c.provider)).toEqual(['deepseek', 'claude', 'codex']);
    expect(pickResponderCurrent(geminiOff)).toBe('deepseek');

    const claudeOff = pickResponder({ responder: 'claude', ...base, views: views({ claude: { path: null } }) });
    expect(claudeOff.candidates.map((c) => c.provider)).toEqual(['deepseek', 'codex']);
    expect(pickResponderCurrent(claudeOff)).toBe('deepseek');

    const noKeyDs = pickResponder({ responder: 'deepseek', ...base, views: views({ deepseek: { hasKey: false } }) });
    expect(noKeyDs.candidates.map((c) => c.provider)).toEqual(['claude', 'codex']);
    expect(pickResponderCurrent(noKeyDs)).toBe('claude');

    const noSmallCodex = pickResponder({ responder: 'codex', ...base, codexCatalog: null });
    expect(noSmallCodex.candidates.map((c) => c.provider)).toEqual(['deepseek', 'claude']);
  });

  it('manual provider available is tried first and then the auto chain without duplicates', () => {
    const claude = pickResponder({ responder: 'claude', ...base });
    expect(claude.candidates.map((c) => c.provider)).toEqual(['claude', 'deepseek', 'codex']);
    const codex = pickResponder({ responder: 'codex', ...base });
    expect(codex.candidates.map((c) => c.provider)).toEqual(['codex', 'deepseek', 'claude']);
    const ds = pickResponder({ responder: 'deepseek', ...base });
    expect(ds.candidates.map((c) => c.provider)).toEqual(['deepseek', 'claude', 'codex']);
  });

  it('manual provider with spent quota still falls back to the auto chain when it is skipped', () => {
    const plan = pickResponder({
      responder: 'claude',
      ...base,
      quota: [quotaRow('claude', 300, 100), quotaRow('codex', 300, 50)],
    });
    expect(plan.candidates.map((c) => c.provider)).toEqual(['claude', 'deepseek', 'codex']);
    expect(pickResponderCurrent(plan)).toBe('deepseek');
  });
});
