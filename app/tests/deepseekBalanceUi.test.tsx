import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { ProviderSettingsCard } from '@/components/ProviderSettings';
import { setProviderBridge, type ProviderBridge, type ProviderView } from '@/lib/providers';
import { resetPartnerSettings } from '@/lib/partnerSettings';

const base = (): ProviderView[] => [
  { id: 'claude', kind: 'cli', path: null, source: null, hasKey: false, billing: 'subscription' },
  { id: 'deepseek', kind: 'api', path: null, source: null, hasKey: true, billing: 'api' },
];

let bridge: ProviderBridge & { [k: string]: ReturnType<typeof vi.fn> };
let balanceMock: ReturnType<typeof vi.fn>;
const ui = () => render(<I18nProvider locale="zh-CN"><ProviderSettingsCard /></I18nProvider>);
const row = (name: string) => screen.getByText(name).closest('li')! as HTMLElement;

describe('DeepSeek balance button', () => {
  beforeEach(() => {
    resetPartnerSettings();
    balanceMock = vi.fn();
    bridge = {
      state: vi.fn(async () => ({ ok: true as const, data: base() })),
      pickPath: vi.fn(),
      clearPath: vi.fn(),
      setKey: vi.fn(),
      setDefaults: vi.fn(),
      deepseekBalance: balanceMock,
    } as never;
    setProviderBridge(bridge);
  });
  afterEach(() => {
    cleanup();
    setProviderBridge(undefined);
  });

  it('checks only on click and shows the formatted CNY balance', async () => {
    balanceMock.mockResolvedValue({
      ok: true,
      data: { available: true, balances: [{ currency: 'CNY', total: '12.34' }] },
    });
    ui();
    await screen.findByText('伙伴连接');
    expect(balanceMock).not.toHaveBeenCalled();
    fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '立即更新余额' }));
    await waitFor(() => expect(within(row('DeepSeek API')).getByText('余额 ¥12.34')).toBeTruthy());
    expect(balanceMock).toHaveBeenCalledTimes(1);
  });

  it('formats USD with $ and other currencies with their code', async () => {
    balanceMock.mockResolvedValue({
      ok: true,
      data: {
        available: true,
        balances: [
          { currency: 'USD', total: '0.50' },
          { currency: 'EUR', total: '3.20' },
        ],
      },
    });
    ui();
    await screen.findByText('伙伴连接');
    fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '立即更新余额' }));
    await waitFor(() => expect(within(row('DeepSeek API')).getByText('余额 $0.50 · EUR 3.20')).toBeTruthy());
  });

  it('shows 余额不足 when available=false', async () => {
    balanceMock.mockResolvedValue({
      ok: true,
      data: { available: false, balances: [{ currency: 'CNY', total: '0.00' }] },
    });
    ui();
    await screen.findByText('伙伴连接');
    fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '立即更新余额' }));
    await waitFor(() => expect(within(row('DeepSeek API')).getByText('余额不足')).toBeTruthy());
  });

  it('maps error codes to short messages', async () => {
    const cases: Array<[string, string]> = [
      ['NO_KEY', '读不到已保存的 API Key，重新输入一次'],
      ['UNAUTHORIZED', 'DeepSeek 不接受这个 API Key'],
      ['NETWORK', '连不上 DeepSeek'],
      ['BAD_RESPONSE', '看不懂 DeepSeek 回传的余额'],
      ['FAILED', '没查到余额'],
    ];
    balanceMock.mockResolvedValueOnce({ ok: false, code: 'UNAUTHORIZED' });
    ui();
    await screen.findByText('伙伴连接');
    fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '立即更新余额' }));
    await waitFor(() => expect(within(row('DeepSeek API')).getByRole('alert')).toHaveProperty('textContent', 'DeepSeek 不接受这个 API Key'));
    for (const [code, text] of cases) {
      balanceMock.mockResolvedValueOnce({ ok: false, code });
      fireEvent.click(within(row('DeepSeek API')).getByRole('button', { name: '立即更新余额' }));
      await waitFor(() => expect(within(row('DeepSeek API')).getByRole('alert')).toHaveProperty('textContent', text));
    }
  });

  it('shows the button only for the DeepSeek row', async () => {
    ui();
    await screen.findByText('伙伴连接');
    expect(within(row('DeepSeek API')).getByRole('button', { name: '立即更新余额' })).toBeTruthy();
    expect(within(row('Claude Code')).queryByRole('button', { name: '立即更新余额' })).toBeNull();
  });
});
