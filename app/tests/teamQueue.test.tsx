// S131 (#15): the team room's 「排队 N 条」 opens the same queue list as parallel columns —
// first row is 「下一个」, the rest offer 「优先发送」 (POST /v1/runs/{id}/prioritize);
// Escape / outside click closes it; old activities without a queue array keep a disabled chip;
// a refused prioritize shows a plain-language reason; the shared QueueBox is used in both places.

import { useLayoutEffect } from 'react';
import { QueueBox } from '@/screens/team/QueueBox';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Channel, DirectActivity, Event } from '../../protocol/index';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { TeamLiveStatus } from '@/screens/team/TeamLiveStatus';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { PARTNERS } from '@/mock/data';

const TEAM_ID = 'tellurion';

const channel: Channel = {
  id: TEAM_ID,
  teamId: TEAM_ID,
  kind: 'team',
  name: 'Tellurion',
  channelSeq: 0,
};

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

const live = () => document.querySelector<HTMLElement>('.team-live');
/**
 * S269: 队列 chip 是一个只含标签文字的 <button>（QueueBox 直接渲染 `{label}`），getByText 找到的就是这个按钮本身。
 * `getByRole('button', { name })` 会给每个候选按钮算无障碍名称与 computed style（jsdom 里整页 TeamScreen 一次约 0.5 秒），
 * 全套并行负载下多查几次就容易撞上 5 秒逾时；换成文本查询后同样的断言只要几毫秒。
 */
const queueChip = (label: string) => within(live()!).getByText(label) as HTMLButtonElement;

afterEach(() => cleanup());

describe('team room queue list (shared QueueBox)', () => {
  let svc: MemoryService;
  let offNav: () => void;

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

  it('opens 「排队 2 条」 in the team room, lists first lines, and moves a later item to the front', async () => {
    const first = svc.writeMessage('tellurion', 'rq-1', '先改标题第一行\n第二行不该出现', 'desktop', { id: 'owner', name: '你' });
    const second = svc.writeMessage('tellurion', 'rq-2', '第二条排队消息', 'desktop', { id: 'owner', name: '你' });
    svc.setTeamActivity(TEAM_ID, 'codex', {
      phase: 'queued',
      queued: 2,
      queue: [
        { runId: 'q-t2', messageId: second.message!.id, channelSeq: second.channelSeq ?? 0 },
        { runId: 'q-t1', messageId: first.message!.id, channelSeq: first.channelSeq ?? 0 },
      ],
    });
    const spy = vi.spyOn(svc, 'prioritizeRun');
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText(/先改标题第一行/);
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Codex 排队 2 条/));
    const chip = queueChip('排队 2 条');
    expect(chip.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog', { name: '排队中的消息' });
    expect(chip.getAttribute('aria-expanded')).toBe('true');
    expect(chip.getAttribute('aria-controls')).toBe(dialog.id);
    const items = () => Array.from(dialog.querySelectorAll('.pv-queue-item')).map((li) => li.textContent ?? '');
    expect(items()).toEqual(['第二条排队消息下一个', '先改标题第一行优先发送']);
    expect(dialog.textContent).not.toContain('第二行不该出现'); // only the first line shows

    fireEvent.click(within(dialog).getByRole('button', { name: '优先发送' }));
    await waitFor(() => expect(items()).toEqual(['先改标题第一行下一个', '第二条排队消息优先发送']));
    expect(spy).toHaveBeenCalledWith('q-t1');
    // after the reorder the old head (now second) offers the button instead
    expect(within(dialog).getByRole('button', { name: '优先发送' })).toBeTruthy();
  });

  it('closes on Escape (focus back on the chip) and on a click outside', async () => {
    const m = svc.writeMessage('tellurion', 'rq-1', '排队消息', 'desktop', { id: 'owner', name: '你' });
    svc.setTeamActivity(TEAM_ID, 'codex', {
      phase: 'queued',
      queued: 2,
      queue: [
        { runId: 'q-a', messageId: m.message!.id, channelSeq: m.channelSeq ?? 0 },
        { runId: 'q-b', messageId: m.message!.id, channelSeq: (m.channelSeq ?? 0) + 1 },
      ],
    });
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Codex 排队 2 条/));
    const chip = queueChip('排队 2 条');
    fireEvent.click(chip);
    await screen.findByRole('dialog', { name: '排队中的消息' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '排队中的消息' })).toBeNull();
    expect(document.activeElement).toBe(chip);

    fireEvent.click(chip);
    await screen.findByRole('dialog', { name: '排队中的消息' });
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('dialog', { name: '排队中的消息' })).toBeNull();
  });
});

describe('TeamLiveStatus queue chip details', () => {
  beforeEach(() => {
    setServiceBridge(undefined);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('does not drop the first click just after the queue chip is mounted', () => {
    // Trigger a click in the first commit, before passive effects get a turn.
    function FirstClick({ lane }: { lane: string }) {
      useLayoutEffect(() => {
        document.querySelector<HTMLButtonElement>('.pv-queue-chip')!.click();
      }, []);
      return <QueueBox queue={[{ runId: 'first', messageId: 'm', channelSeq: 1 }]}
        messages={[]} idPrefix="first" resetKey={lane} label="排队 1 条" />;
    }
    const view = (lane: string) => <I18nProvider locale="zh-CN"><FirstClick lane={lane} /></I18nProvider>;
    const ui = render(view('original'));
    expect(screen.getByRole('dialog', { name: '排队中的消息' })).toBeTruthy();
    ui.rerender(view('other'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps old activities without a queue array readable but disabled, and shows a refused 优先发送 reason', async () => {
    const now = Date.now();
    const calls: string[] = [];
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [
          { ...act0('claude', 4), runId: 'run-1', phase: 'running', queued: 1, busySince: now - 12_000, thinkingSeconds: 12, steps: ['provider.request'] },
          {
            ...act0('codex', 2),
            phase: 'queued',
            queued: 2,
            queue: [
              { runId: 'q1', messageId: 'm1', channelSeq: 1 },
              { runId: 'q2', messageId: 'm2', channelSeq: 2 },
            ],
          },
        ],
      }),
      prioritizeRun: async (runId: string) => {
        calls.push(runId);
        return { ok: false, code: 'NOT_FOUND', status: 404 };
      },
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus
          channel={channel}
          partners={PARTNERS}
          messages={[
            { id: 'm1', channelId: TEAM_ID, channelSeq: 1, authorId: 'owner', authorName: '你', avatar: '', deviceId: 'desktop', text: '排队一', createdAt: 0, requestId: '' },
            { id: 'm2', channelId: TEAM_ID, channelSeq: 2, authorId: 'owner', authorName: '你', avatar: '', deviceId: 'desktop', text: '排队二', createdAt: 0, requestId: '' },
          ]}
        />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Codex 排队 2 条/));
    // old activity: queued count is shown, but there is nothing to list so the chip stays disabled
    const oldChip = queueChip('排队 1 条');
    expect((oldChip as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(oldChip);
    expect(screen.queryByRole('dialog')).toBeNull();

    const chip = queueChip('排队 2 条');
    fireEvent.click(chip);
    const dialog = await screen.findByRole('dialog', { name: '排队中的消息' });
    const items = Array.from(dialog.querySelectorAll('.pv-queue-item')).map((li) => li.textContent ?? '');
    expect(items).toEqual(['排队一下一个', '排队二优先发送']);
    fireEvent.click(within(dialog).getByRole('button', { name: '优先发送' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('已经不在队列里了');
    expect(calls).toEqual(['q2']);
  });

  it('applies the returned activity at once when SSE has not caught up yet', async () => {
    const { bridge } = fakeBridge({
      activities: async () => ({
        ok: true,
        data: [
          {
            ...act0('codex', 2),
            phase: 'queued',
            queued: 2,
            queue: [
              { runId: 'q1', messageId: 'm1', channelSeq: 1 },
              { runId: 'q2', messageId: 'm2', channelSeq: 2 },
            ],
          },
        ],
      }),
      prioritizeRun: async () => ({
        ok: true,
        data: {
          ...act0('codex', 3),
          phase: 'queued',
          queued: 2,
          queue: [
            { runId: 'q2', messageId: 'm2', channelSeq: 2 },
            { runId: 'q1', messageId: 'm1', channelSeq: 1 },
          ],
        },
      }),
    });
    setServiceBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <TeamLiveStatus channel={channel} partners={PARTNERS} />
      </I18nProvider>,
    );
    await waitFor(() => expect(live()?.textContent ?? '').toMatch(/Codex 排队 2 条/));
    fireEvent.click(queueChip('排队 2 条'));
    const dialog = await screen.findByRole('dialog', { name: '排队中的消息' });
    expect(Array.from(dialog.querySelectorAll('.pv-queue-item')).map((li) => li.textContent ?? '')).toEqual([
      '#1下一个',
      '#2优先发送',
    ]);
    fireEvent.click(within(dialog).getByRole('button', { name: '优先发送' }));
    await waitFor(() =>
      expect(Array.from(dialog.querySelectorAll('.pv-queue-item')).map((li) => li.textContent ?? '')).toEqual([
        '#2下一个',
        '#1优先发送',
      ]),
    );
  });

  it('reuses the shared QueueBox in parallel columns as well, and lets the row overflow while open', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/renderer/src/styles/app.css'), 'utf8');
    expect(css).toMatch(/\.team-live-row:has\(\.pv-queue\[data-open\]\) \{ overflow: visible;/);
    const parallel = readFileSync(resolve(process.cwd(), 'src/renderer/src/screens/team/ParallelView.tsx'), 'utf8');
    expect(parallel).toContain("from './QueueBox'");
    expect(parallel).not.toContain('const queueErrorKey');
    const room = readFileSync(resolve(process.cwd(), 'src/renderer/src/screens/team/TeamLiveStatus.tsx'), 'utf8');
    expect(room).toContain("from './QueueBox'");
  });
});
