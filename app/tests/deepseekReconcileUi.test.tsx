// S401: 设置页 DeepSeek 余额旁的「余额对账」显示（纯显示逻辑，不真的请求 DeepSeek）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ProviderSettingsCard } from '@/components/ProviderSettings';
import { setProviderBridge, type ProviderBridge, type ProviderView } from '@/lib/providers';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import type { BalancePoint } from '@/lib/deepseekReconcile';
import type { UsageRow } from '../../protocol/index';

const base = (): ProviderView[] => [
  { id: 'claude', kind: 'cli', path: null, source: null, hasKey: false, billing: 'subscription' },
  { id: 'deepseek', kind: 'api', path: null, source: null, hasKey: true, billing: 'api' },
];

const midnight = (day: number) => new Date(2026, 2, day, 0, 0, 0, 0).getTime();
const dayKey = (day: number) => `2026-03-${String(day).padStart(2, '0')}`;

/** deepseek-flash 低谷价：input_cache_miss 1 CNY / 百万 tokens。 */
const usageRow = (day: number, input: number): UsageRow => ({
  partnerId: 'deepseek',
  provider: 'deepseek',
  model: 'deepseek-flash',
  billing: 'api',
  window: 'offpeak',
  day: dayKey(day),
  input,
  output: 0,
  cacheRead: 0,
  runs: 1,
  channelId: '',
  channelKind: 'team',
  teamId: null,
});

let bridge: ProviderBridge & { [k: string]: ReturnType<typeof vi.fn> };
let historyMock: ReturnType<typeof vi.fn>;
let balanceMock: ReturnType<typeof vi.fn>;

const ui = () =>
  render(
    <I18nProvider locale="zh-CN">
      <ProviderSettingsCard />
    </I18nProvider>
  );
const row = () => screen.getByText('DeepSeek API').closest('li')! as HTMLElement;
const mount = async () => {
  ui();
  await screen.findByText('伙伴连接');
};

function setUsage(rows: UsageRow[]) {
  setServiceBridge({
    health: vi.fn(async () => ({
      ok: true as const,
      data: { protocol: 1, schema: 1, workspaceId: 'w', deviceId: 'd', seq: 1 },
    })),
    onEvent: vi.fn(() => () => undefined),
    onStreamClosed: vi.fn(() => () => undefined),
    subscribe: vi.fn(async () => ({ ok: true as const, data: true })),
    usage: vi.fn(async () => ({ ok: true as const, data: { items: rows, seq: 1 } })),
  } as unknown as ServiceBridge);
}

describe('S401 DeepSeek 余额对账画面', () => {
  beforeEach(() => {
    resetPartnerSettings();
    historyMock = vi.fn(async () => ({ ok: true as const, data: [] as BalancePoint[] }));
    balanceMock = vi.fn();
    bridge = {
      state: vi.fn(async () => ({ ok: true as const, data: base() })),
      pickPath: vi.fn(),
      clearPath: vi.fn(),
      setKey: vi.fn(),
      setDefaults: vi.fn(),
      deepseekBalance: balanceMock,
      balanceHistory: historyMock,
    } as never;
    setProviderBridge(bridge);
  });

  afterEach(() => {
    cleanup();
    setProviderBridge(undefined);
    setServiceBridge(undefined);
  });

  it('差额超过门槛：显示余额减少、Tellurion 算出、从何时算起，并提示「可能」有用量在外面', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [
        { at: midnight(10), currency: 'CNY', total: 100 },
        { at: midnight(12), currency: 'CNY', total: 50 },
      ],
    });
    setUsage([usageRow(10, 1_000_000), usageRow(11, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('余额少了 ¥50.00')).toBeTruthy();
    expect(scope.getByText('Tellurion 算出 ¥2.00')).toBeTruthy();
    expect(scope.getByText('从 2026-03-10 00:00 算起')).toBeTruthy();
    const alert = scope.getByRole('alert');
    expect(alert.textContent).toBe('差额较大，可能有用量在 Tellurion 外面');
    expect(alert.textContent).toContain('可能');
    expect(alert.textContent).not.toMatch(/DSH|别的程序/);
  });

  it('差额在门槛内：照常显示两个数字，但不提示', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [
        { at: midnight(10), currency: 'CNY', total: 100 },
        { at: midnight(12), currency: 'CNY', total: 98 },
      ],
    });
    setUsage([usageRow(10, 1_000_000), usageRow(11, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('余额少了 ¥2.00')).toBeTruthy();
    expect(scope.getByText('Tellurion 算出 ¥2.00')).toBeTruthy();
    expect(scope.queryByRole('alert')).toBeNull();
  });

  it('快照不足：只显示「还不能比」', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [{ at: midnight(10), currency: 'CNY', total: 100 }],
    });
    setUsage([usageRow(10, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('还不能比：快照不够')).toBeTruthy();
    expect(scope.queryByRole('alert')).toBeNull();
  });

  it('余额变多：当作充值，从那一刻重新起算', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [
        { at: midnight(10), currency: 'CNY', total: 100 },
        { at: midnight(11), currency: 'CNY', total: 130 },
      ],
    });
    setUsage([usageRow(10, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('余额变多，当作充值，从这次重新算起')).toBeTruthy();
    expect(scope.queryByRole('alert')).toBeNull();
  });

  it('时段内有未定价用量：只显示「还不能比」', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [
        { at: midnight(10), currency: 'CNY', total: 100 },
        { at: midnight(12), currency: 'CNY', total: 50 },
      ],
    });
    // 未知型号 → 无法定价
    setUsage([{ ...usageRow(10, 1_000_000), model: 'deepseek-unknown' }]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('还不能比：这段期间有还没定价的用量')).toBeTruthy();
    expect(scope.queryByRole('alert')).toBeNull();
  });

  it('「立即更新余额」会重读一次快照，并更新对账结果', async () => {
    historyMock
      .mockResolvedValueOnce({ ok: true, data: [{ at: midnight(10), currency: 'CNY', total: 100 }] })
      .mockResolvedValueOnce({
        ok: true,
        data: [
          { at: midnight(10), currency: 'CNY', total: 100 },
          { at: midnight(12), currency: 'CNY', total: 50 },
        ],
      });
    balanceMock.mockResolvedValue({
      ok: true,
      data: { available: true, balances: [{ currency: 'CNY', total: '50.00' }] },
    });
    setUsage([usageRow(10, 1_000_000), usageRow(11, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('还不能比：快照不够')).toBeTruthy();
    expect(historyMock).toHaveBeenCalledTimes(1);

    fireEvent.click(scope.getByRole('button', { name: '立即更新余额' }));
    await waitFor(() => expect(balanceMock).toHaveBeenCalledTimes(1));
    expect(await scope.findByText('余额少了 ¥50.00')).toBeTruthy();
    expect(historyMock).toHaveBeenCalledTimes(2);
  });

  it('两笔快照落在同一个当地日：显示「明天再看」，不是「快照不够」', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [
        { at: new Date(2026, 2, 10, 10, 0, 0, 0).getTime(), currency: 'CNY', total: 100 },
        { at: new Date(2026, 2, 10, 22, 0, 0, 0).getTime(), currency: 'CNY', total: 99 },
      ],
    });
    setUsage([usageRow(10, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('还不能比：还没跨过当地午夜，明天再看')).toBeTruthy();
    expect(scope.queryByText('还不能比：快照不够')).toBeNull();
    expect(scope.queryByRole('alert')).toBeNull();
  });

  it('用量记录涵盖不到更早的快照：对比起点只用记录能涵盖的最早那天', async () => {
    historyMock.mockResolvedValue({
      ok: true,
      data: [
        { at: midnight(10), currency: 'CNY', total: 100 },
        { at: midnight(12), currency: 'CNY', total: 91 },
      ],
    });
    // 用量记录最早只到 3/11 → 3/10 那笔快照不能当起点；记录内只剩最新这一笔 → 快照不够
    setUsage([usageRow(11, 1_000_000)]);
    await mount();
    const scope = within(row());
    expect(await scope.findByText('还不能比：快照不够')).toBeTruthy();
    expect(scope.queryByRole('alert')).toBeNull();
  });
});
