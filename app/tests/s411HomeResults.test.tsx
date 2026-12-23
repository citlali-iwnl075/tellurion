import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { latestResults } from '@/lib/collaboration';
import { setServiceBridge } from '@/lib/service';
import { onOpenTeam } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import type { SubmissionRow } from '../../protocol/index';

const row = (id: string, name: string, createdAt: number, more: Partial<SubmissionRow> = {}): SubmissionRow => ({
  id, name, createdAt, version: 1, partnerId: 'claude', ...more,
});
const shown = () => [...document.querySelectorAll('[data-result]')].map((e) => e.getAttribute('data-result'));

describe('S411 latestResults', () => {
  it('keeps the newest version of a title per team, newest first', () => {
    const out = latestResults([
      { channelId: 'a', item: row('1', '报告', 10) },
      { channelId: 'a', item: row('2', '报告 ', 30, { version: 2 }) },
      { channelId: 'b', item: row('3', '报告', 20) },
      { channelId: 'a', item: row('4', '海报', 40) },
    ]);
    expect(out.map((r) => r.item.id)).toEqual(['4', '2', '3']);
  });
  it('uses the version when two were stored at the same moment', () => {
    const items = [row('v2', 'x', 5, { version: 2 }), row('v1', 'x', 5)];
    expect(latestResults(items.map((item) => ({ channelId: 'a', item })))[0]!.item.id).toBe('v2');
  });
});

describe('S411 Home recent results', () => {
  let svc: MemoryService;
  let given: SubmissionRow[];
  beforeEach(() => {
    localStorage.clear();
    svc = createDemoService(Date.now());
    given = [];
    const read = svc.collaboration!.bind(svc);
    svc.collaboration = async (id, before) => {
      const r = await read(id, before);
      return r.ok ? { ...r, data: { ...r.data, submissions: id === 'physics' ? given : [] } } : r;
    };
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });
  const ui = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);

  it('is absent when nothing was handed in', async () => {
    ui();
    await screen.findByText(/后端第一版已提交/);
    expect(screen.queryByText('最近成果')).toBeNull();
  });

  it('shows four, expands to the rest, and opens the submissions tab of that team', async () => {
    const now = Date.now();
    given = [1, 2, 3, 4, 5, 6].map((n) => row(`s${n}`, `成果 ${n}`, now - n * 1000, { state: n === 2 ? 'returned' : 'submitted' }));
    ui();
    await waitFor(() => expect(shown()).toEqual(['s1', 's2', 's3', 's4']));
    expect(document.querySelector('[data-result="s2"]')!.textContent).toContain('已退回');
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(shown()).toHaveLength(6);
    const opened: unknown[] = [];
    const off = onOpenTeam((r) => opened.push(r));
    act(() => { fireEvent.click(document.querySelector('[data-result="s5"]')!); });
    off();
    expect(opened).toEqual([{ channelId: 'physics', tab: 'files' }]);
  });
});
