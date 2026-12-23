// S232: browser-preview demo mode `?peerDemo=1` (createDemoService(now, { peerDemo: true })) seeds
// four partner messages carrying a peer dispatch record (→ Codex / → 全体 / 回报给 Claude / → Codex、Gemini)
// and two running chains (round 3/12 and 11/12). Only when the option is on; normal demo stays clean.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;

const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const chainRows = () => [...document.querySelectorAll<HTMLElement>('[data-chain]')];

function boot(peerDemo: boolean): void {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime(), { peerDemo });
  setServiceBridge(svc);
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
}

beforeEach(() => {
  boot(true);
});

afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
});

describe('S232 peerDemo=1 browser-preview demo', () => {
  it('on: four peer labels (single / all / reportTo / several) and two running chain rows appear', async () => {
    ui();
    await screen.findByText('→ Codex');
    expect(screen.getByText('→ 全体')).not.toBeNull();
    expect(screen.getByText('回报给 Claude')).not.toBeNull();
    expect(screen.getByText('→ Codex、Gemini')).not.toBeNull();
    expect(screen.getByText('Codex，这一轮的链式回顾资料先交给你：请把 docs/dispatch.md 里的状态条规格再核对一遍。')).not.toBeNull();
    await waitFor(() => expect(chainRows()).toHaveLength(2));
    const texts = chainRows().map((r) => r.textContent ?? '');
    expect(texts[0]).toContain('派工中 · 第 3/12 轮');
    expect(texts[0]).toContain('停止');
    expect(texts[1]).toContain('派工中 · 第 11/12 轮');
    expect(texts[1]).toContain('停止');
    expect(chainRows().map((r) => r.dataset.chain)).toEqual(['demo-chain-1', 'demo-chain-2']);
  });

  it('off: no peer labels and no chain rows (the read still happens and comes back empty)', async () => {
    cleanup();
    boot(false);
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-meta').length).toBeGreaterThan(0));
    expect(screen.queryByText('Codex，这一轮的链式回顾资料先交给你：请把 docs/dispatch.md 里的状态条规格再核对一遍。')).toBeNull();
    expect(screen.queryByText('→ Codex')).toBeNull();
    expect(screen.queryByText('→ 全体')).toBeNull();
    expect(screen.queryByText('回报给 Claude')).toBeNull();
    expect(screen.queryByText('→ Codex、Gemini')).toBeNull();
    await waitFor(() => expect(svc.channelChainsCalls.length).toBeGreaterThan(0));
    expect(chainRows()).toHaveLength(0);
    expect(screen.queryByText(/派工中/)).toBeNull();
  });
});
