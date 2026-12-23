// S153 — Token page merges local CLI usage (useLocalUsage) with the service usage.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { UsageScreen } from '@/screens/UsageScreen';
import { dayKey } from '@/lib/usage';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setLocalUsageBridge } from '@/lib/localUsage';
import type { LocalUsageData, LocalUsagePartner, LocalUsageResult, LocalUsageRow } from '../src/shared/usageLocal/types';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><UsageScreen /></I18nProvider>);
const today = dayKey(new Date());
const serviceRow = (partnerId: string, model: string | null, input: number, cacheRead: number, output: number) => ({
  partnerId,
  teamId: null as string | null,
  channelId: '',
  channelKind: 'team' as const,
  day: today,
  model,
  billing: 'subscription',
  input,
  output,
  cacheRead,
  runs: 1,
});

const localRow = (
  partner: LocalUsagePartner,
  model: string,
  input: number,
  output: number,
  cacheRead = 0,
  cacheWrite = 0,
): LocalUsageRow => ({ partner, day: today, model, input, output, cacheRead, cacheWrite, requests: 1 });

const localData = (rows: LocalUsageRow[], over: Partial<LocalUsageData> = {}): LocalUsageData => ({
  scanning: false,
  partial: false,
  updatedAt: 1_000,
  rows,
  totals: {
    input: rows.reduce((s, r) => s + r.input, 0),
    output: rows.reduce((s, r) => s + r.output, 0),
    cacheRead: rows.reduce((s, r) => s + r.cacheRead, 0),
    cacheWrite: rows.reduce((s, r) => s + r.cacheWrite, 0),
    requests: rows.reduce((s, r) => s + r.requests, 0),
  },
  skipped: { tooLarge: 0, unreadable: 0, pending: 0 },
  ...over,
});

const ok = (data: LocalUsageData): LocalUsageResult => ({ ok: true, data });
const cardOf = async (nick: string) =>
  (await screen.findAllByText(nick)).map((n) => n.closest('.v-card')).find(Boolean) as HTMLElement;
const sourceRadio = (name: string) => within(screen.getByRole('radiogroup', { name: '来源' })).getByRole('radio', { name });

describe('Token page merged with local CLI usage', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    setLocalUsageBridge(undefined);
  });

  it('adds the service and local numbers by default and the source switch splits them', async () => {
    svc.usageRows = [serviceRow('claude', 'claude-opus-5-5', 1_000_000, 0, 0)];
    setLocalUsageBridge({
      usageLocal: async () =>
        ok(
          localData([
            localRow('claude', 'claude-opus-5-5', 1_000_000, 0),
            localRow('codex', 'gpt-6-luna', 2_000_000, 0),
          ]),
        ),
    });
    ui();

    // All (default): 1.0M service + 1.0M local claude + 2.0M local codex = 4.0M.
    expect(await screen.findByText('4.0M')).toBeTruthy();
    const claudeCard = await cardOf('Claude');
    expect(within(claudeCard).getByText(/^2\.0M Token/)).toBeTruthy();
    const codexCard = await cardOf('Codex');
    expect(within(codexCard).getByText(/^2\.0M Token/)).toBeTruthy();

    // Only Tellurion: back to the service numbers.
    fireEvent.click(sourceRadio('在 Tellurion 里'));
    expect(await screen.findByText('1.0M')).toBeTruthy();
    expect(within(await cardOf('Claude')).getByText(/^1\.0M Token/)).toBeTruthy();
    expect(within(await cardOf('Codex')).getByText(/^0 Token/)).toBeTruthy();

    // Only CLI: the two local rows.
    fireEvent.click(sourceRadio('在 CLI 里'));
    expect(await screen.findByText('3.0M')).toBeTruthy();
    expect(within(await cardOf('Claude')).getByText(/^1\.0M Token/)).toBeTruthy();
    expect(within(await cardOf('Codex')).getByText(/^2\.0M Token/)).toBeTruthy();

    // The daily table adds both sides too (all = 4.0M input today + total row).
    fireEvent.click(sourceRadio('全部'));
    fireEvent.click(screen.getByRole('tab', { name: /明细/ }));
    expect((await screen.findAllByText('4.0M')).length).toBeGreaterThanOrEqual(2);
    fireEvent.click(sourceRadio('在 CLI 里'));
    await waitFor(() => expect(screen.queryAllByText('4.0M')).toHaveLength(0));
    expect(screen.getAllByText('3.0M').length).toBeGreaterThanOrEqual(2);

    // The calendar adds both sides per day too: today is 4.0M, split Claude 2.0M / Codex 2.0M.
    fireEvent.click(sourceRadio('全部'));
    fireEvent.click(screen.getByRole('tab', { name: /日历/ }));
    const todayCell = await screen.findByRole('button', { name: /4\.0M Token$/ });
    expect(todayCell.getAttribute('aria-pressed')).toBe('true');
    const detail = document.querySelector('.cal-detail') as HTMLElement;
    expect(within(detail).getByText(/4\.0M Token/)).toBeTruthy();
    expect(within(detail).getAllByText('2.0M')).toHaveLength(2);
  });

  it('shows one scanning line while local records are being read, and nothing extra for partial', async () => {
    setLocalUsageBridge({
      usageLocal: async () => ok(localData([localRow('claude', 'claude-opus-5-5', 1_000, 0)], { scanning: true, partial: true })),
    });
    ui();
    const status = await screen.findByRole('status');
    expect(status.textContent).toBe('正在读取本机记录');
    cleanup();

    setLocalUsageBridge({
      usageLocal: async () =>
        ok(localData([localRow('claude', 'claude-opus-5-5', 1_000, 0)], { scanning: false, partial: true, skipped: { tooLarge: 0, unreadable: 1, pending: 0 } })),
    });
    ui();
    expect(await screen.findByText('1.0K')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText('正在读取本机记录')).toBeNull();
  });

  it('shows only the service numbers, without an error, when the local read fails', async () => {
    svc.usageRows = [serviceRow('claude', 'claude-opus-5-5', 1_000_000, 0, 0)];
    setLocalUsageBridge({ usageLocal: async () => ({ ok: false, code: 'SCAN_FAILED' }) });
    ui();
    await waitFor(() => expect(screen.queryByRole('radiogroup', { name: '来源' })).toBeNull());
    expect(await screen.findByText('1.0M')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/本机记录/)).toBeNull();
    expect(screen.queryByRole('radio', { name: '在 CLI 里' })).toBeNull();
  });

  it('hides the source switch in the browser preview (no bridge)', async () => {
    svc.usageRows = [serviceRow('claude', 'claude-opus-5-5', 1_000_000, 0, 0)];
    ui();
    expect(await screen.findByText('1.0M')).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: '来源' })).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('buckets unknown local partners into 其他 with tokens only', async () => {
    setLocalUsageBridge({
      usageLocal: async () => ok(localData([localRow('agy' as LocalUsagePartner, 'claude-opus-5-5', 500_000, 0)])),
    });
    ui();
    expect(await screen.findByText('有 1 笔用量查不到模型价格，没算进价值')).toBeTruthy();
    expect(screen.getByRole('radio', { name: /其他/ })).toBeTruthy();
    const card = await cardOf('其他');
    expect(within(card).getByText('500K')).toBeTruthy();
    expect(within(card).getByText('Token')).toBeTruthy();
    expect(within(card).getByText('价表里没有这些模型，没算金额')).toBeTruthy();
    expect(within(card).queryByText(/等值|花费/)).toBeNull();
    // 来源不明: no provider line and no billing-tier pill on the 其他 card.
    expect(within(card).queryByText('API')).toBeNull();
    expect(within(card).queryByText('按量计费')).toBeNull();

    // The 其他 chip filters the page down to that bucket.
    fireEvent.click(screen.getByRole('radio', { name: /其他/ }));
    await waitFor(() => expect(document.querySelectorAll('.v-card')).toHaveLength(1));
    expect(within(document.querySelector('.v-card') as HTMLElement).getByText('500K')).toBeTruthy();
  });

  it('prices local rows like the service and shows tokens only for models missing from the price table', async () => {
    setLocalUsageBridge({
      usageLocal: async () =>
        ok(
          localData([
            localRow('gemini', 'gemini-2.5-pro', 2_000_000, 1_000_000),
            localRow('deepseek', 'deepseek-flash', 1_000_000, 0),
          ]),
        ),
    });
    ui();

    expect(await screen.findByText('有 1 笔用量查不到模型价格，没算进价值')).toBeTruthy();
    expect(screen.getByText('有 1 笔 DeepSeek 用量没记到高峰还是低谷，先按低谷价算')).toBeTruthy();

    // Gemini only has an unpriced model: tokens, no amount.
    const geminiCard = await cardOf('Gemini');
    expect(within(geminiCard).getByText('3.0M')).toBeTruthy();
    expect(within(geminiCard).getByText('Token')).toBeTruthy();
    expect(within(geminiCard).getByText('价表里没有这些模型，没算金额')).toBeTruthy();
    expect(within(geminiCard).queryByText(/等值|花费|¥/)).toBeNull();

    // DeepSeek is in the price table: a real amount is shown.
    const dsCard = await cardOf('DeepSeek');
    expect(within(dsCard).getByText(/^1\.0M Token · 花费 \S+\d/)).toBeTruthy();

    // The notes follow the source switch: no local rows, no local notes.
    fireEvent.click(sourceRadio('在 Tellurion 里'));
    expect(screen.queryByText(/查不到模型价格/)).toBeNull();
    expect(screen.queryByText(/先按低谷价算/)).toBeNull();
    fireEvent.click(sourceRadio('在 CLI 里'));
    expect(await screen.findByText('有 1 笔用量查不到模型价格，没算进价值')).toBeTruthy();
    expect(screen.getByText('有 1 笔 DeepSeek 用量没记到高峰还是低谷，先按低谷价算')).toBeTruthy();
  });
});
