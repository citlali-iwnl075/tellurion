// S230 (D4b): chain status bar in a team channel — one row 「派工中 · 第 n/max 轮」 + 「停止」 per
// dispatch chain running (at most 3), above the 「正在思考」 rows. A 404 / failure just hides it.
// Refetched on new messages / run-state changes (no polling); stop disables the button, removes the
// row on success, and shows 「没停下来，再试一次」 on failure.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;

const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const chainRow = (id: string) => document.querySelector<HTMLElement>(`[data-chain="${id}"]`);
const chainRows = () => [...document.querySelectorAll<HTMLElement>('[data-chain]')];
const stopBtn = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('button')!;
const chain = (chainId: string, rounds: number, maxRounds: number) => ({
  chainId,
  rounds,
  maxRounds,
  startedAt: Date.now() - 5000,
});
const writeMsg = (clientId: string, text: string) =>
  svc.writeMessage('tellurion', clientId, text, 'desktop', { id: 'codex', name: 'codex' });

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
});

afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

describe('S230 chain status bar in a team channel', () => {
  it('404 (route not landed) or a failed read hides the bar quietly', async () => {
    svc.channelChainsFails = { ok: false, code: 'NOT_FOUND', status: 404 };
    ui();
    await waitFor(() => expect(svc.channelChainsCalls.length).toBeGreaterThan(0));
    expect(chainRows()).toHaveLength(0);
    expect(document.querySelector('.team-live [data-chain]')).toBeNull();
    expect(screen.queryByText(/派工中/)).toBeNull();
  });

  it('one row per chain above the thinking row, text 派工中 · 第 n/max 轮, at most 3 rows', async () => {
    svc.activeChains.set('tellurion', [
      chain('chain-1', 1, 3),
      chain('chain-2', 2, 5),
      chain('chain-3', 0, 2),
      chain('chain-4', 1, 4),
    ]);
    svc.setTeamActivity('tellurion', 'claude', {
      phase: 'running',
      busySince: Date.now() - 3000,
      thinkingSeconds: 3,
    });
    ui();
    await waitFor(() => expect(chainRows()).toHaveLength(3));
    expect(chainRows().map((r) => r.dataset.chain)).toEqual(['chain-1', 'chain-2', 'chain-3']);
    expect(chainRow('chain-1')!.textContent).toContain('派工中 · 第 1/3 轮');
    expect(chainRow('chain-2')!.textContent).toContain('派工中 · 第 2/5 轮');
    expect(chainRow('chain-1')!.textContent).toContain('停止');
    // The chain rows sit in the same bottom status strip as the 「正在思考」 row, above it.
    const strip = document.querySelector('.team-live')!;
    const rows = [...strip.querySelectorAll('.team-live-row')];
    const chainAt = rows.indexOf(chainRow('chain-1')!);
    const thinkAt = rows.findIndex((r) => (r.textContent ?? '').includes('正在思考'));
    expect(chainAt).toBeGreaterThanOrEqual(0);
    expect(thinkAt).toBeGreaterThan(chainAt);
    // S233: wide-screen layout groups the chain rows in their own block above partner status.
    const box = strip.querySelector('.team-live-chains');
    expect(box).not.toBeNull();
    expect(box!.classList.contains('has-peers')).toBe(true);
    expect(box!.querySelector('[data-chain="chain-1"]')).not.toBeNull();
    expect(box!.textContent).not.toContain('正在思考');
  });


  it('refetches on a new message (and shows the new rounds), not on a timer', async () => {
    ui();
    await waitFor(() => expect(svc.channelChainsCalls.length).toBeGreaterThan(0));
    const before = svc.channelChainsCalls.length;
    expect(chainRows()).toHaveLength(0);
    // Nothing happens for a while → no extra reads (no polling timer).
    await new Promise((r) => setTimeout(r, 150));
    expect(svc.channelChainsCalls.length).toBe(before);

    svc.activeChains.set('tellurion', [chain('chain-1', 1, 3)]);
    act(() => {
      writeMsg('chain-refresh-1', '新消息触发重抓');
    });
    await waitFor(() => expect(chainRow('chain-1')).not.toBeNull());
    expect(chainRow('chain-1')!.textContent).toContain('派工中 · 第 1/3 轮');

    svc.activeChains.set('tellurion', [chain('chain-1', 2, 3)]);
    act(() => {
      writeMsg('chain-refresh-2', '第二轮消息');
    });
    await waitFor(() => expect(chainRow('chain-1')!.textContent).toContain('派工中 · 第 2/3 轮'));
    expect(svc.channelChainsCalls.length).toBeGreaterThan(before + 1);

    // A run-state change (activityChanged) refetches too.
    const afterMsg = svc.channelChainsCalls.length;
    svc.activeChains.set('tellurion', [chain('chain-1', 3, 3)]);
    act(() => {
      svc.setTeamActivity('tellurion', 'gemini', {
        phase: 'running',
        busySince: Date.now() - 2000,
        thinkingSeconds: 2,
      });
    });
    await waitFor(() => expect(chainRow('chain-1')!.textContent).toContain('派工中 · 第 3/3 轮'));
    expect(svc.channelChainsCalls.length).toBeGreaterThan(afterMsg);
  });

  it('stop: button disables first, success removes that row and leaves other chains alone', async () => {
    svc.activeChains.set('tellurion', [chain('chain-1', 1, 3), chain('chain-2', 2, 4)]);
    ui();
    await waitFor(() => expect(chainRows()).toHaveLength(2));
    const row = chainRow('chain-1')!;
    const btn = stopBtn(row);
    fireEvent.click(btn);
    expect(btn.disabled).toBe(true);
    await waitFor(() => expect(chainRow('chain-1')).toBeNull());
    expect(svc.stopChainCalls).toEqual([{ channelId: 'tellurion', chainId: 'chain-1' }]);
    expect(chainRow('chain-2')).not.toBeNull();
    expect(chainRow('chain-2')!.textContent).toContain('派工中 · 第 2/4 轮');
  });

  it('stop failure: button re-enables and the row shows 没停下来，再试一次', async () => {
    svc.activeChains.set('tellurion', [chain('chain-1', 1, 3)]);
    svc.stopChainFails = { ok: false, code: 'FAILED', status: 500 };
    ui();
    await waitFor(() => expect(chainRow('chain-1')).not.toBeNull());
    const row = chainRow('chain-1')!;
    const btn = stopBtn(row);
    fireEvent.click(btn);
    await waitFor(() => expect(row.textContent).toContain('没停下来，再试一次'));
    expect(chainRow('chain-1')).not.toBeNull();
    expect(stopBtn(chainRow('chain-1')!).disabled).toBe(false);
    expect(svc.stopChainCalls).toHaveLength(1);
  });
});
