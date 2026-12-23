// S88/S88b: team chat shows each partner's thinking steps — live status above the composer
// (thinking seconds tick locally, queue count, nicknames, idle hidden, activityChanged updates;
// S88b: dim 「·」 separators between segments, a status dot on working partners only, compact
// flex-wrap strip on wide / one per line on phone, long tool names truncate with title)
// and a summary toggle in the top row next to the time (「思考 7 秒 · 2 步」, batched, deduped,
// chunked runSteps lookup with cache; keyboard toggle; old service 404 / missing bridge hides all;
// S88b: left-aligned with zero left padding, card under the body with max-width 560px).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { Channel, DirectActivity, Event, RunSteps } from '../../protocol/index';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { ReplyStepsPanel, ReplyStepsToggle, stepsPanelId } from '@/screens/team/ReplySteps';
import { TeamLiveStatus } from '@/screens/team/TeamLiveStatus';
import { batchReplyIds, useReplySteps } from '@/lib/replySteps';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { PARTNERS, type Partner } from '@/mock/data';

const TEAM_ID = 'tellurion';

afterEach(() => cleanup());

function fakeBridge(over: Partial<ServiceBridge> = {}) {
  const listeners = new Set<(e: Event) => void>();
  const bridge = {
    health: async () => ({ ok: true, data: { seq: 0 } }),
    onEvent: (cb: (e: Event) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onStreamClosed: () => () => {},
    subscribe: async () => ({ ok: true, data: null }),
    ...over,
  } as unknown as ServiceBridge;
  const emit = (e: Partial<Event> & { seq: number; kind: string }) => {
    for (const fn of [...listeners]) fn(e as Event);
  };
  return { bridge, emit };
}

function act0(partnerId: string, seq = 0): DirectActivity {
  return {
    channelId: TEAM_ID,
    partnerId,
    seq,
    runId: null,
    messageId: null,
    phase: 'idle',
    queued: 0,
    busySince: null,
    thinkingSeconds: 0,
    steps: [],
    queue: [],
  };
}

function runOf(replyId: string): RunSteps {
  return {
    runId: `run-${replyId}`,
    replyId,
    messageId: replyId,
    partnerId: 'claude',
    phase: 'completed',
    thinkingSeconds: 5,
    steps: ['provider.request', 'provider.reply'],
    startedAt: 0,
    completedAt: 5000,
  };
}

const channel: Channel = {
  id: TEAM_ID,
  teamId: TEAM_ID,
  kind: 'team',
  name: 'Tellurion',
  channelSeq: 0,
  memberIds: ['claude', 'codex', 'gemini', 'deepseek'],
};

const live = () => document.querySelector('.team-live') as HTMLElement | null;
const partnerOf = (id: string) => PARTNERS.find((p) => p.id === id) as Partner;

describe('batchReplyIds', () => {
  it('trims, drops blanks, dedupes in order and keeps one batch below the limit', () => {
    expect(batchReplyIds(['m1', 'm2', 'm1', ' ', '', null, undefined, ' m3 '])).toEqual([['m1', 'm2', 'm3']]);
    expect(batchReplyIds([])).toEqual([]);
  });

  it('splits more than 100 ids into batches of at most 100 with no duplicate across batches', () => {
    const ids = Array.from({ length: 205 }, (_, i) => `r${i}`);
    const batches = batchReplyIds([...ids, ...ids.slice(0, 10)]);
    expect(batches.map((b) => b.length)).toEqual([100, 100, 5]);
    expect(new Set(batches.flat()).size).toBe(205);
    expect(batchReplyIds(ids, 50).map((b) => b.length)).toEqual([50, 50, 50, 50, 5]);
  });
});

describe('useReplySteps (batched, deduped, cached lookup)', () => {
  afterEach(() => setServiceBridge(undefined));

  it('asks once for all replies in view, deduped, then only for newly visible replies', async () => {
    const calls: string[][] = [];
    const { bridge } = fakeBridge({
      runSteps: async (_ch, ids) => {
        calls.push(ids);
        return { ok: true, data: { items: ids.filter((id) => id.startsWith('r')).map(runOf) } };
      },
    });
    setServiceBridge(bridge);
    const { result, rerender } = renderHook(({ ids }: { ids: string[] }) => useReplySteps(TEAM_ID, ids, 0), {
      initialProps: { ids: ['r1', 'r2', 'r1', ' ', 'x1'] },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual(['r1', 'r2', 'x1']);
    await waitFor(() => expect(result.current.r1?.replyId).toBe('r1'));
    expect(result.current.r2?.replyId).toBe('r2');
    expect(result.current.x1).toBeNull(); // unknown reply → hidden

    rerender({ ids: ['r1', 'r2', 'x1', 'r3'] });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual(['r3']);
    await waitFor(() => expect(result.current.r3?.replyId).toBe('r3'));

    rerender({ ids: ['r1', 'r2', 'x1', 'r3'] });
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toHaveLength(2); // cached: nothing new asked
  });

  it('chunks more than 100 new replies into calls of at most 100', async () => {
    const calls: string[][] = [];
    const { bridge } = fakeBridge({
      runSteps: async (_ch, ids) => {
        calls.push(ids);
        return { ok: true, data: { items: ids.map(runOf) } };
      },
    });
    setServiceBridge(bridge);
    const ids = Array.from({ length: 205 }, (_, i) => `r${i}`);
    const { result } = renderHook(() => useReplySteps(TEAM_ID, ids, 0));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls.map((c) => c.length)).toEqual([100, 100, 5]);
    expect(new Set(calls.flat()).size).toBe(205);
    await waitFor(() => expect(Object.keys(result.current)).toHaveLength(205));
  });

  it('hides replies without errors on 404 (old service) and stops asking', async () => {
    const calls: string[][] = [];
    const { bridge } = fakeBridge({
      runSteps: async (_ch, ids) => {
        calls.push(ids);
        return { ok: false, code: 'NOT_FOUND', status: 404 };
      },
    });
    setServiceBridge(bridge);
    const { result, rerender } = renderHook(({ ids }: { ids: string[] }) => useReplySteps(TEAM_ID, ids, 0), {
      initialProps: { ids: ['r1', 'r2'] },
    });
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(result.current.r1).toBeNull());
    expect(result.current.r2).toBeNull();

    rerender({ ids: ['r1', 'r2', 'r3'] });
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toHaveLength(1); // no hammering an old service
    expect(result.current.r3).toBeUndefined();
  });

  it('stays empty when the bridge has no runSteps at all', async () => {
    const { bridge } = fakeBridge({});
    setServiceBridge(bridge);
    const { result } = renderHook(() => useReplySteps(TEAM_ID, ['r1'], 0));
    await new Promise((r) => setTimeout(r, 30));
    expect(result.current).toEqual({});
  });
});

/** Mirrors the ChatFeed layout: toggle in the top row next to the time, panel under the body. */
function StepsHarness({ run }: { run: RunSteps | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="script-entry">
      <div className="script-body">
        <div className="script-meta">
          <span className="script-speaker">Claude</span>
          <span className="script-time num">10:00</span>
          <ReplyStepsToggle run={run} open={open} onToggle={() => setOpen((v) => !v)} />
        </div>
        <p className="script-text">正文</p>
        <ReplyStepsPanel run={run} open={open} />
      </div>
    </div>
  );
}

describe('ReplySteps toggle + panel (S88b summary button in the top row)', () => {
  const run: RunSteps = {
    runId: 'run-1',
    replyId: 'm1',
    messageId: 'm1',
    partnerId: 'claude',
    phase: 'completed',
    thinkingSeconds: 7,
    steps: ['provider.request', 'provider.reply', 'provider.unknownCode'],
    startedAt: 0,
    completedAt: 7000,
  };
  const view = (r: RunSteps | null, locale: 'zh-CN' | 'en' = 'zh-CN') =>
    render(
      <I18nProvider locale={locale}>
        <StepsHarness run={r} />
      </I18nProvider>,
    );

  it('puts a summary button in the message top row next to the time, collapsed with no panel', () => {
    const { container } = view(run);
    const btn = screen.getByRole('button', { name: '查看步骤：思考 7 秒，3 步' }) as HTMLButtonElement;
    expect(btn.type).toBe('button');
    expect(btn.textContent).toBe('思考 7 秒 · 3 步');
    expect(btn.className).toBe('team-steps-toggle');
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(btn.getAttribute('aria-controls')).toBe(stepsPanelId('m1'));

    // in the top row, right beside the time — not under the body
    const meta = btn.closest('.script-meta') as HTMLElement;
    expect(meta).toBeTruthy();
    expect(meta.querySelector('.script-time')?.textContent).toBe('10:00');
    expect(meta.contains(btn)).toBe(true);
    expect(container.querySelector('.team-steps-panel')).toBeNull();
    // collapsed: the button adds no block under the body
    expect(btn.parentElement?.classList.contains('script-meta')).toBe(true);
  });

  it('expands the step card below the body, keeps the summary text fixed, and collapses again', () => {
    const { container } = view(run);
    const btn = screen.getByRole('button', { name: '查看步骤：思考 7 秒，3 步' });
    expect(screen.queryByText('思考 7 秒')).toBeNull();

    fireEvent.click(btn);
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(btn.textContent).toBe('思考 7 秒 · 3 步'); // data-only text, unchanged by expanding
    const panel = container.querySelector('.team-steps-panel') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.id).toBe(stepsPanelId('m1'));
    // the card sits after the reply body, not in the top row
    const bodyText = container.querySelector('.script-text') as HTMLElement;
    expect(bodyText.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(btn.closest('.script-meta')?.contains(panel)).toBe(false);
    expect(panel.querySelector('.team-steps-thinking')?.textContent).toBe('思考 7 秒');
    expect(screen.getByText('发给伙伴')).toBeTruthy();
    expect(screen.getByText('收到回复')).toBeTruthy();
    expect(screen.getByText('provider.unknownCode')).toBeTruthy(); // unknown codes stay readable

    fireEvent.click(btn);
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.team-steps-panel')).toBeNull();
    expect(btn.textContent).toBe('思考 7 秒 · 3 步');
  });

  it('toggles with the keyboard (Enter and Space) and never changes the button text', () => {
    const { container } = view(run);
    const btn = screen.getByRole('button', { name: '查看步骤：思考 7 秒，3 步' });
    fireEvent.keyDown(btn, { key: 'Enter' });
    expect(btn.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.team-steps-panel')).toBeTruthy();
    expect(btn.textContent).toBe('思考 7 秒 · 3 步');
    fireEvent.keyDown(btn, { key: ' ' });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('.team-steps-panel')).toBeNull();
    expect(btn.textContent).toBe('思考 7 秒 · 3 步');
    // other keys do nothing
    fireEvent.keyDown(btn, { key: 'a' });
    expect(btn.getAttribute('aria-expanded')).toBe('false');
  });

  it('drops the thinking part when there are no thinking seconds, and writes only the step count', () => {
    view({ ...run, thinkingSeconds: 0, steps: ['provider.request', 'provider.reply'] });
    const btn = screen.getByRole('button', { name: '查看步骤：2 步' });
    expect(btn.textContent).toBe('2 步');
    fireEvent.click(btn);
    expect(document.querySelector('.team-steps-thinking')).toBeNull();
    expect(screen.getByText('发给伙伴')).toBeTruthy();
  });

  it('renders nothing when there is no run or the steps are empty (even with thinking seconds)', () => {
    const a = view(null);
    expect(a.container.querySelector('.team-steps-toggle')).toBeNull();
    expect(a.container.querySelector('.team-steps-panel')).toBeNull();
    a.unmount();
    const b = view({ ...run, steps: [], thinkingSeconds: 7 });
    expect(b.container.querySelector('.team-steps-toggle')).toBeNull();
    expect(b.container.querySelector('.team-steps-panel')).toBeNull();
    b.unmount();
    const c = view({ ...run, steps: [], thinkingSeconds: 0 });
    expect(c.container.querySelector('.team-steps-toggle')).toBeNull();
  });

  it('uses the English labels and comma separator in aria-label', () => {
    view({ ...run, thinkingSeconds: 4, steps: ['provider.request', 'provider.reply'] }, 'en');
    const btn = screen.getByRole('button', { name: 'View steps: Thinking 4s, 2 steps' });
    expect(btn.textContent).toBe('Thinking 4s · 2 steps');
  });
});

describe('TeamLiveStatus (live rows above the composer)', () => {
  beforeEach(() => {
    setServiceBridge(undefined);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.useRealTimers();
  });

  it('shows running and queued partners with nicknames; idle and completed stay hidden', async () => {
    const now = Date.now();
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [
          { ...act0('claude', 4), runId: 'run-1', phase: 'running', queued: 1, busySince: now - 12_000, thinkingSeconds: 12, steps: ['provider.request'] },
          { ...act0('codex', 2), phase: 'queued', queued: 2, queue: [{ runId: 'q1', messageId: 'm1', channelSeq: 1 }, { runId: 'q2', messageId: 'm2', channelSeq: 2 }] },
          act0('gemini', 0),
          { ...act0('deepseek', 3), phase: 'completed', thinkingSeconds: 4, steps: ['provider.request', 'provider.reply'] },
        ],
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Claude 正在思考 1[23] 秒/));
    const text = live()!.textContent!;
    expect(text).toContain('正在执行：发给伙伴');
    expect(text).toContain('排队 1 条');
    expect(text).toMatch(/Codex 排队 2 条/);
    expect(text).not.toContain('Gemini');
    expect(text).not.toContain('DeepSeek');
  });

  it('uses the team nickname for the partner name', async () => {
    const nick: Channel = { ...channel, members: [{ partnerId: 'claude', nickname: '老板' }] };
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [{ ...act0('claude', 1), phase: 'running', busySince: Date.now() - 3000, thinkingSeconds: 3, steps: ['provider.reply'] }],
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={nick} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/老板 正在思考 [34] 秒/));
    expect(live()!.textContent).toContain('正在执行：收到回复');
    expect(live()!.textContent).not.toContain('Claude');
  });

  it('updates one partner on activityChanged, ignores stale seq and removes idle ones', async () => {
    const now = Date.now();
    const claude: DirectActivity = { ...act0('claude', 1), phase: 'running', queued: 1, busySince: now - 2000, thinkingSeconds: 2, steps: ['provider.request'] };
    const codex: DirectActivity = { ...act0('codex', 1), phase: 'queued', queued: 2, queue: [] };
    const { bridge, emit } = fakeBridge({ activities: async () => ({ ok: true, data: [claude, codex] }) });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Claude 正在思考/));

    // claude finished → row disappears; codex's queued row stays
    act(() => emit({ seq: 1, kind: 'activityChanged', channelId: TEAM_ID, partnerId: 'claude', activity: { ...claude, seq: 2, phase: 'completed', queued: 0 } }));
    await waitFor(() => expect(live()?.textContent ?? '').not.toContain('Claude'));
    expect(live()!.textContent).toMatch(/Codex 排队 2 条/);

    // gemini starts running → new row with its nickname
    const gemini: DirectActivity = { ...act0('gemini', 8), phase: 'running', busySince: Date.now() - 5000, thinkingSeconds: 5, steps: ['provider.request'] };
    act(() => emit({ seq: 2, kind: 'activityChanged', channelId: TEAM_ID, partnerId: 'gemini', activity: gemini }));
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Gemini 正在思考 [56] 秒/));

    // an out-of-order older snapshot is ignored
    act(() => emit({ seq: 3, kind: 'activityChanged', channelId: TEAM_ID, partnerId: 'gemini', activity: { ...gemini, seq: 7, phase: 'idle' } }));
    expect(live()!.textContent).toMatch(/Gemini 正在思考/);

    // idle (higher seq) → row disappears
    act(() => emit({ seq: 4, kind: 'activityChanged', channelId: TEAM_ID, partnerId: 'gemini', activity: { ...act0('gemini', 9) } }));
    await waitFor(() => expect(live()?.textContent ?? '').not.toContain('Gemini'));

    // an event for another channel is ignored
    act(() => emit({ seq: 5, kind: 'activityChanged', channelId: 'other-team', partnerId: 'claude', activity: { ...claude, channelId: 'other-team', seq: 20 } }));
    expect(live()!.textContent ?? '').not.toContain('Claude');
  });

  it('ticks thinking seconds every second from busySince', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [{ ...act0('claude', 1), phase: 'running', busySince: t0 - 3000, thinkingSeconds: 0, steps: [] }],
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(live()!.textContent).toBe('Claude 正在思考 3 秒');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(live()!.textContent).toBe('Claude 正在思考 4 秒');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(live()!.textContent).toBe('Claude 正在思考 6 秒');
  });

  it('shows a failed partner with the parallel view wording', async () => {
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [{ ...act0('claude', 2), phase: 'failed', thinkingSeconds: 1, steps: ['provider.request', 'provider.notConfigured'] }],
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Claude/));
    expect(live()!.textContent).toContain('还没连接这位伙伴');
  });

  it('renders nothing when activities is missing or refuses', async () => {
    const { bridge: missing } = fakeBridge({});
    setServiceBridge(missing);
    const a = render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(live()).toBeNull();
    a.unmount();

    const { bridge: old } = fakeBridge({ activities: async () => ({ ok: false, code: 'NOT_FOUND', status: 404 }) });
    setServiceBridge(old);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(live()).toBeNull();
  });

  it('puts a dim 「·」 between segments and a status dot on working partners only (queued has none)', async () => {
    const now = Date.now();
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [
          { ...act0('claude', 4), runId: 'run-1', phase: 'running', queued: 1, busySince: now - 17_000, thinkingSeconds: 17, steps: ['provider.request'] },
          { ...act0('codex', 2), phase: 'queued', queued: 1, queue: [{ runId: 'q1', messageId: 'm1', channelSeq: 1 }] },
        ],
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Claude 正在思考 1[78] 秒/));
    const row = live()!.querySelector('.team-live-row[data-phase="running"]') as HTMLElement;
    expect(row.getAttribute('data-partner')).toBe('claude');
    const seps = [...row.querySelectorAll('.team-live-sep')];
    expect(seps.length).toBe(2);
    expect(seps.every((s) => s.textContent === '·' && s.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(row.textContent).toMatch(/Claude 正在思考 1[78] 秒·正在执行：发给伙伴·排队 1 条/);
    // working partner: a status dot before the name; queued partner: no dot, no separators
    expect(row.firstElementChild?.classList.contains('team-live-dot')).toBe(true);
    expect(row.querySelectorAll('.team-live-dot').length).toBe(1);
    // dots sit right before the name (after the dot)
    expect(row.querySelector('.team-live-dot')?.nextElementSibling?.classList.contains('team-live-name')).toBe(true);
    const queued = live()!.querySelector('.team-live-row[data-phase="queued"]') as HTMLElement;
    expect(queued.querySelector('.team-live-sep')).toBeNull();
    expect(queued.querySelector('.team-live-dot')).toBeNull();
    expect(queued.textContent).toMatch(/Codex 排队 1 条/);
  });

  it('truncates a long step/tool name with the ellipsis class and keeps the full text in title', async () => {
    const longStep = 'provider.someVeryLongToolNameThatWouldOtherwiseBlowTheLayoutOnAPhoneWidthScreen';
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [{ ...act0('claude', 3), phase: 'running', busySince: Date.now() - 2000, thinkingSeconds: 2, steps: [longStep] }],
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Claude 正在思考/));
    const step = live()!.querySelector('.team-live-sub.team-live-step') as HTMLElement;
    const full = `正在执行：${longStep}`;
    expect(step.textContent).toBe(full);
    expect(step.getAttribute('title')).toBe(full);
    // the thinking segment does not need a title
    expect(live()!.querySelector('.team-live-think')?.getAttribute('title')).toBeNull();
    // and the step is its own segment separated from thinking
    expect(live()!.querySelectorAll('.team-live-sep').length).toBe(1);
  });

  it('styles: zero left padding, 560px card cap, instant arrow, wrap on wide, one per line + ellipsis on phone', () => {
    const app = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/app.css'), 'utf8');
    const base = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/tellurion.css'), 'utf8');
    // 1: toggle has no left padding (aligns with the body and the expanded card)
    expect(app).toMatch(/\.team-steps-toggle \{[^}]*padding: 2px 8px 2px 0;/);
    expect(app).not.toMatch(/\.team-steps-toggle \{[^}]*padding: 2px 8px;/);
    // 2: the toggle lives in the meta row (flex) and is shorter than the 13.5px speaker line, so
    // collapsing never makes the top row taller
    expect(app).toMatch(/\.team-steps-toggle \{[^}]*display: inline-flex;[^}]*font-size: 12px;[^}]*line-height: 1;/);
    // 5: expanded card capped at 560px; the arrow has no transition so it follows aria-expanded at once
    expect(app).toMatch(/\.team-steps-panel \{[^}]*max-width: 560px;/);
    expect(app).not.toMatch(/\.team-steps-toggle::before \{[^}]*transition/);
    expect(app).toMatch(/\.team-steps-toggle\[aria-expanded="true"\]::before \{ transform: rotate\(90deg\); \}/);
    // 4: live strip flows/wraps on wide, left edge matches the composer padding (16px) at both widths
    expect(app).toMatch(/\.team-live \{[^}]*display: flex;[^}]*flex-wrap: wrap;[^}]*padding: 6px 16px;/);
    expect(app).toMatch(/\[data-device="phone"\] \.team-live \{[^}]*flex-direction: column;[^}]*padding: 6px 12px;/);
    // S185: tellurion.css rules use spacing tokens (10px 16px 12px; phone 8px 12px 10px).
    expect(base).toMatch(/\.team-composer \{\s*padding: var\(--space-10\) var\(--space-16\) var\(--space-12\);/);
    expect(base).toMatch(/\[data-device="phone"\] \.team-composer \{ padding: var\(--space-8\) var\(--space-12\) var\(--space-10\); \}/);
    // 6: long tool/step names truncate with an ellipsis (and the step segment may shrink)
    expect(app).toMatch(/\.team-live-sub \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
    expect(app).toMatch(/\.team-live-step \{ flex: 0 1 auto; \}/);
    expect(app).toMatch(/\.team-live-row \{[^}]*flex-wrap: nowrap;[^}]*overflow: hidden;/);
  });
});

describe('team chat with the demo service', () => {
  let svc: MemoryService;
  let offNav: () => void;
  const team = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);

  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
    localStorage.setItem(CURRENT_TEAM_KEY, TEAM_ID);
    offNav = onNavigateRequest(() => {});
  });

  afterEach(() => {
    cleanup();
    offNav();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('shows a working partner and a queued partner above the composer, updates live and hides when done', async () => {
    team();
    await screen.findByText(/后端第一版已提交/);
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Claude 正在思考 \d+ 秒/));
    const text = live()!.textContent!;
    expect(text).toContain('正在执行：发给伙伴');
    expect(text).toMatch(/Codex 排队 2 条/);
    expect(text).not.toContain('Gemini');
    expect(text).not.toContain('DeepSeek');

    // The live strip sits right above the composer (after the message feed in DOM order).
    const composer = document.querySelector('.team-composer') as HTMLElement;
    expect(live()!.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    act(() => {
      svc.setTeamActivity(TEAM_ID, 'claude', { phase: 'completed', queued: 0, queue: [], busySince: null });
    });
    await waitFor(() => expect(live()?.textContent ?? '').not.toContain('Claude'));
    expect(live()!.textContent).toMatch(/Codex 排队 2 条/);

    act(() => {
      svc.setTeamActivity(TEAM_ID, 'gemini', { phase: 'running', busySince: Date.now() - 6000, thinkingSeconds: 6, steps: ['provider.request'] });
    });
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Gemini 正在思考 \d+ 秒/));
  });

  it('asks once for all replies in view (deduped) and shows a summary toggle in each partner reply top row', async () => {
    const spy = vi.spyOn(svc, 'runSteps');
    team();
    await screen.findByText(/后端第一版已提交/);
    await waitFor(() => expect(document.querySelectorAll('.team-steps-toggle').length).toBeGreaterThan(0));
    const buttons = [...document.querySelectorAll('.team-steps-toggle')] as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(0);
    // Only partner replies get the button — never the owner's own bubbles.
    for (const b of buttons) {
      expect(b.closest('.script-entry')).not.toBeNull();
      expect(b.closest('.script-user')).toBeNull();
      // in the message top row right beside the time; no panel while collapsed
      const meta = b.closest('.script-meta') as HTMLElement;
      expect(meta).toBeTruthy();
      expect(meta.querySelector('.script-time')).toBeTruthy();
      expect(b.previousElementSibling?.classList.contains('script-time')).toBe(true);
      expect(b.getAttribute('aria-expanded')).toBe('false');
      expect(b.getAttribute('aria-label')).toMatch(/^查看步骤：思考 \d+ 秒，2 步$/);
      expect(b.textContent).toMatch(/^思考 \d+ 秒 · 2 步$/);
    }
    expect(document.querySelectorAll('.script-user').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('.team-steps-panel').length).toBe(0);

    // The whole page of replies arrived together → one batched call with unique ids, cached afterwards.
    expect(spy.mock.calls.length).toBe(1);
    const ids = spy.mock.calls[0][1];
    expect(ids.length).toBe(buttons.length);
    expect(new Set(ids).size).toBe(ids.length);

    const first = buttons[0];
    const shell = first.closest('.script-body') as HTMLElement;
    const bodyText = shell.querySelector('.script-text') as HTMLElement;
    expect(screen.queryByText(/^思考 \d+ 秒$/)).toBeNull();
    fireEvent.click(first);
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(first.textContent).toMatch(/^思考 \d+ 秒 · 2 步$/); // text unchanged by expanding
    const panel = shell.querySelector('.team-steps-panel') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(panel.id).toBe(first.getAttribute('aria-controls'));
    // the card sits under the reply body, not in the top row
    expect(bodyText.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/^思考 \d+ 秒$/)).toBeTruthy();
    expect(shell.textContent).toContain('发给伙伴');
    expect(shell.textContent).toContain('收到回复');
    expect(shell.querySelectorAll('.team-steps-panel').length).toBe(1);
    fireEvent.click(first);
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(shell.querySelector('.team-steps-panel')).toBeNull();
  });

  it('hides the steps button when runSteps answers 404 (old service)', async () => {
    svc.runSteps = async () => ({ ok: false, code: 'NOT_FOUND', status: 404 });
    team();
    await screen.findByText(/后端第一版已提交/);
    await new Promise((r) => setTimeout(r, 150));
    expect(document.querySelectorAll('.team-steps-toggle').length).toBe(0);
  });

  it('hides the whole live block when the bridge has no activities/runSteps', async () => {
    const old = svc as unknown as Record<string, unknown>;
    old.activities = undefined;
    old.runSteps = undefined;
    team();
    await screen.findByText(/后端第一版已提交/);
    await new Promise((r) => setTimeout(r, 150));
    expect(live()).toBeNull();
    expect(document.querySelectorAll('.team-steps-toggle').length).toBe(0);
  });

  it('hides the whole live block when activities answers 404 (old service)', async () => {
    svc.activities = async () => ({ ok: false, code: 'NOT_FOUND', status: 404 });
    team();
    await screen.findByText(/后端第一版已提交/);
    await new Promise((r) => setTimeout(r, 150));
    expect(live()).toBeNull();
  });

  it('shows the step words of the parallel view for a completed reply (shared mapping)', async () => {
    // Direct component check against the demo service's synthesized RunSteps shape.
    const run: RunSteps = {
      runId: 'run-x',
      replyId: 'mx',
      messageId: 'mx',
      partnerId: partnerOf('claude').id,
      phase: 'completed',
      thinkingSeconds: 9,
      steps: ['provider.request', 'provider.reply'],
      startedAt: 0,
      completedAt: 9000,
    };
    render(
      <I18nProvider locale="zh-CN">
        <StepsHarness run={run} />
      </I18nProvider>,
    );
    const btn = screen.getByRole('button', { name: '查看步骤：思考 9 秒，2 步' });
    expect(btn.textContent).toBe('思考 9 秒 · 2 步');
    fireEvent.click(btn);
    expect(screen.getByText('思考 9 秒')).toBeTruthy();
    expect(screen.getByText('发给伙伴')).toBeTruthy();
    expect(screen.getByText('收到回复')).toBeTruthy();
  });
});
