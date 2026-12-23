import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { exhausted, WorkContents } from '@/screens/team/TeamWork';
import type { Channel, GoalView, QuotaRow, TeamTaskRow } from '../../../protocol/index';
import type { TeamActivity } from '../../src/shared/teamWork';

afterEach(cleanup);
const now = Date.now();
const channel: Channel = { id: 'here', teamId: 't', kind: 'team', name: 'test', channelSeq: 0,
  members: PARTNERS.slice(0, 2).map(p => ({ partnerId: p.id, nickname: '同名' })) };
const row: TeamTaskRow = { id: '019a634c-01', title: '旧版', status: 'in_progress',
  ownerId: 'codex', previousOwnerId: 'claude', assignRunId: 'next', blockedBy: [], updatedAt: now };
const act: TeamActivity = { channelId: 'here', partnerId: 'codex', runId: 'work', phase: 'running',
  seq: 0, queued: 1, steps: [], thinkingSeconds: 65, messageId: null, busySince: now,
  queue: [{ runId: 'next', channelSeq: 1, messageId: 'm' }],
  work: [{ type: 'command', label: 'cargo test', at: now }, { type: 'file', label: '过去.ts', at: now, ended: now }] };
const quota: QuotaRow = { partnerId: 'codex', limitId: 'codex', usedPercent: 100, observedAt: now, resetsAt: null, windowMinutes: 300 };
function mount(view: GoalView, activities: TeamActivity[]) {
  render(<I18nProvider locale="zh-CN"><WorkContents channel={channel} partners={PARTNERS} view={view}
    activities={activities} quota={[quota]} /></I18nProvider>);
  return screen.getAllByRole('article').map(el => within(el));
}
it('uses run ids for simultaneous work, retains transfer notes, expands real logs and checklist, deduplicates queue', () => {
  const [left, right] = mount({ autopilot: true, tasks: [row,
    { ...row, previousOwnerId: null, assignRunId: 'work', id: '019a634c-02', title: '真正的工作', checklist: [{ title: '步骤甲', done: true }] },
    { ...row, previousOwnerId: null, id: '019a634c-03', title: '审查的工作', reviewState: 'reviewing', reviewerId: 'claude', reviewRunId: 'rev' },
  ] }, [act, { ...act, runId: 'rev', partnerId: 'claude', queued: 0, queue: [], work: [] }]);
  expect(left.getByText('审查')).toBeTruthy();
  expect(left.getByText(/审查的工作/)).toBeTruthy();
  expect(left.queryByText(/cargo/)).toBeNull();
  expect(right.getByText('执行')).toBeTruthy();
  expect(right.getByText(/真正的工作/)).toBeTruthy();
  expect(right.getByText(/cargo test/)).toBeTruthy();
  expect(right.getByText(/00:01:05/)).toBeTruthy();
  expect(right.getByText(/已暂停派活/)).toBeTruthy();
  expect(screen.getAllByText(/已由同名接手/)).toHaveLength(2);
  const next = within(screen.getByRole('complementary'));
  expect(next.getByText(/旧版/)).toBeTruthy();
  expect(next.queryByText(/排队 1/)).toBeNull();
  fireEvent.click(right.getByText('看实时记录'));
  expect(right.getByText(/过去.ts.*已结束/)).toBeTruthy();
  fireEvent.click(right.getByText('看任务进程'));
  expect(right.getByText(/✓ 步骤甲/)).toBeTruthy();
  expect(right.queryByText(/过去.ts/)).toBeNull();
});
it('keeps unrelated runs separate from tasks and excludes other channels even with matching names', () => {
  const cards = mount({ autopilot: false, tasks: [row] }, [
    { ...act, channelId: 'else', partnerId: 'claude', queued: 88 },
    { ...act, runId: 'chat', queue: [], queued: 0 }]);
  expect(cards[1].getByText('对话')).toBeTruthy();
  expect(cards[1].queryByText(/旧版/)).toBeNull();
  expect(screen.queryByText(/88|cargo.*cargo/)).toBeNull();
  expect(cards[0].getByText('等待状态更新')).toBeTruthy();
});
it('only reports a real current 100% subscription window', () => {
  const q = (over: Partial<QuotaRow>) => exhausted(PARTNERS[1], [{ ...quota, ...over }], now);
  expect(q({})).toBe(300);
  expect(q({ windowMinutes: 10080 })).toBe(10080);
  for (const changed of [{ usedPercent: 99.6 }, { resetsAt: now }, { observedAt: now - 3_600_000 },
    { observedAt: now + 90_000 }, { limitId: 'other' }, { windowMinutes: 0 }]) expect(q(changed)).toBeNull();
  expect(exhausted(PARTNERS[1], [quota, { ...quota, usedPercent: 5, observedAt: now + 1 }], now)).toBeNull();
  expect(exhausted(PARTNERS[3], [{ ...quota, limitId: 'deepseek', partnerId: 'deepseek' }], now)).toBeNull();
});
