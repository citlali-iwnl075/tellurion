// S349: DeepSeek shows its balance where pay-as-you-go partners used to say 按量计费.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { setProviderBridge, type ProviderBridge } from '@/lib/providers';
import {
  BALANCE_REFRESH_MS,
  balanceText,
  noteDeepseekBalance,
  resetDeepseekBalance,
} from '@/lib/deepseekBalance';
import { MeteredLabel } from '@/components/MeteredLabel';

function bridgeWith(fn: () => Promise<unknown>): ProviderBridge {
  return { deepseekBalance: fn } as unknown as ProviderBridge;
}

const ok = (total: string, usd = '0.00') => ({
  ok: true as const,
  data: { available: true, balances: [{ currency: 'CNY', total }, { currency: 'USD', total: usd }] },
});

function show(provider: string) {
  return render(
    <I18nProvider locale="zh-CN">
      <MeteredLabel provider={provider} />
    </I18nProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  resetDeepseekBalance();
});
afterEach(() => {
  cleanup();
  setProviderBridge(undefined);
  resetDeepseekBalance();
  vi.useRealTimers();
});

describe('balanceText', () => {
  it('drops zero currencies and keeps both when both hold money', () => {
    expect(balanceText(ok('409.57').data)).toBe('¥409.57');
    expect(balanceText(ok('409.57', '1.20').data)).toBe('¥409.57 · $1.20');
    expect(balanceText(ok('0.00').data)).toBe('¥0.00');
    expect(balanceText({ available: false, balances: [] })).toBeNull();
  });
});

describe('MeteredLabel', () => {
  it('shows the DeepSeek balance read from the bridge', async () => {
    const fetch = vi.fn(async () => ok('409.57'));
    setProviderBridge(bridgeWith(fetch));
    show('deepseek');
    await waitFor(() => expect(screen.getByTestId('metered-balance').textContent).toBe('余额 ¥409.57'));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to 按量计费 without a key and never asks for other providers', async () => {
    const fetch = vi.fn(async () => ({ ok: false as const, code: 'NO_KEY' }));
    setProviderBridge(bridgeWith(fetch));
    show('deepseek');
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(screen.getByText('按量计费')).toBeTruthy();
    cleanup();
    resetDeepseekBalance();
    fetch.mockClear();
    show('custom-api');
    expect(screen.getByText('按量计费')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('several labels share one request and refresh every 30 minutes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fetch = vi.fn(async () => ok('409.57'));
    setProviderBridge(bridgeWith(fetch));
    render(
      <I18nProvider locale="zh-CN">
        <MeteredLabel provider="deepseek" />
        <MeteredLabel provider="deepseek" />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('metered-balance')).toHaveLength(2));
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockImplementation(async () => ok('400.00'));
    await act(async () => {
      vi.advanceTimersByTime(BALANCE_REFRESH_MS);
    });
    await waitFor(() => expect(screen.getAllByTestId('metered-balance')[0].textContent).toBe('余额 ¥400.00'));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('a manual check on the settings page updates every label', async () => {
    setProviderBridge(bridgeWith(async () => ({ ok: false as const, code: 'NETWORK' })));
    show('deepseek');
    expect(screen.getByText('按量计费')).toBeTruthy();
    act(() => noteDeepseekBalance(ok('12.34').data));
    expect(screen.getByTestId('metered-balance').textContent).toBe('余额 ¥12.34');
  });
});
