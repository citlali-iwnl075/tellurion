// #64: the home quota cards show both windows (5 hours and 7 days) as text, each with its reset
// time when the service knows it. Renderer only; data comes from the existing pulse quota rows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { formatResetTime, HomeScreen } from '@/screens/HomeScreen';
import { quotaWindowsOf, resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetProfile } from '@/lib/profile';
import { createDemoService } from '@/mock/memoryService';
import type { Pulse } from '@/lib/host';
import type { QuotaRow } from '../../protocol/index';

const pulseState = vi.hoisted(() => ({ value: null as Pulse | null }));
vi.mock('@/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/host')>();
  return { ...actual, usePulse: () => pulseState.value };
});

const MIN = 60_000;
const NOW = Date.now();

function row(partnerId: string, windowMinutes: number, usedPercent: number, resetsAt: number | null): QuotaRow {
  return { partnerId, limitId: partnerId, windowMinutes, usedPercent, observedAt: NOW - MIN, resetsAt } as QuotaRow;
}

describe('formatResetTime (#64)', () => {
  it('shows only the time for today and month/day plus time otherwise', () => {
    const base = new Date(2026, 11, 20, 10, 0).getTime();
    expect(formatResetTime(new Date(2026, 11, 20, 11, 0).getTime(), base)).toBe('11:00');
    expect(formatResetTime(new Date(2026, 11, 25, 23, 5).getTime(), base)).toBe('12/25 23:05');
  });
});

describe('quotaWindowsOf keeps the reset time (#64)', () => {
  it('copies resetsAt from the row and leaves it out when unknown', () => {
    const at = NOW + 60 * MIN;
    const pair = quotaWindowsOf('claude', { kind: 'h5', usedPercent: null }, [row('claude', 300, 55, at), row('claude', 10080, 34, null)], NOW);
    expect(pair.h5.resetsAt).toBe(at);
    expect('resetsAt' in pair.week).toBe(false);
  });
});

describe('Home quota cards (#64)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetProfile();
    resetDrafts();
    setServiceBridge(createDemoService(NOW));
  });
  afterEach(() => {
    cleanup();
    pulseState.value = null;
  });

  it('lists both windows with their reset times', async () => {
    const h5Reset = NOW + 30 * MIN;
    const weekReset = NOW + 5 * 24 * 60 * MIN;
    pulseState.value = { quota: [row('claude', 300, 55, h5Reset), row('claude', 10080, 34, weekReset)] } as unknown as Pulse;
    render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
    await waitFor(() => expect(document.querySelector('.p-quota-row[data-window="week"]')).not.toBeNull());
    const card = document.querySelector('.p-quota-row[data-window="h5"]')!.closest('.p-card') as HTMLElement;
    const h5 = card.querySelector('.p-quota-row[data-window="h5"]')!.textContent!;
    const week = card.querySelector('.p-quota-row[data-window="week"]')!.textContent!;
    expect(h5).toContain('5 小时');
    expect(h5).toContain(`55% · ${formatResetTime(h5Reset, NOW)} 重置`);
    expect(week).toContain('7 天');
    expect(week).toContain(`34% · ${formatResetTime(weekReset, NOW)} 重置`);
  });

  it('keeps the single-window row when there are no quota rows', async () => {
    pulseState.value = null;
    render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
    await waitFor(() => expect(document.querySelector('.p-card')).not.toBeNull());
    expect(document.querySelector('.p-quota-row[data-window]')).toBeNull();
    expect(document.querySelector('.p-quota-row')).not.toBeNull();
  });
});

describe('About dialog tagline (#149)', () => {
  it('has the tagline in all four locales', async () => {
    const locales = await Promise.all(['zh-CN', 'zh-TW', 'en', 'ja'].map((l) => import(`@/i18n/locales/${l}.ts`)));
    for (const mod of locales) {
      const dict = Object.values(mod).find((v) => typeof v === 'object' && v && 'about.tagline' in (v as object)) as Record<string, string>;
      expect(dict['about.tagline']).toBeTruthy();
    }
  });
});
