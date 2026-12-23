// S402: per-partner daily quota limit — renderer side.
//  - PartnerDailyLimit: the 1..100 / off field in the partner settings card.
//  - HomeScreen: the "今天已用 x／上限 y" line on the quota card (only for partners with a limit).
//  - The five new i18n key groups exist in all four locales.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PartnerDailyLimit } from '@/components/PartnerDailyLimit';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { HomeScreen } from '@/screens/HomeScreen';
import { setDailyQuotaBridge } from '@/lib/dailyQuota';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetProfile } from '@/lib/profile';
import { createDemoService } from '@/mock/memoryService';
import type { Pulse } from '@/lib/host';
import type {
  DailyQuotaBridge,
  DailyQuotaResult,
  DailyQuotaSnapshot,
  DailyQuotaView,
} from '../../src/shared/quota/dailyQuota';

vi.mock('@/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/host')>();
  return { ...actual, usePulse: () => null as Pulse | null };
});

const EMPTY: DailyQuotaSnapshot = { limits: {}, starts: {}, views: {} };
const DAY = '2026-12-22';

function makeView(_partnerId: string, limit: number, patch: Partial<DailyQuotaView> = {}): DailyQuotaView {
  const used = patch.used === undefined ? 10 : patch.used;
  return {
    status: 'normal',
    used,
    limit,
    remaining: used === null ? null : limit - used,
    since: null,
    day: DAY,
    ...patch,
  };
}

/** Fake main store: keeps limits + views, `setLimit` answers like the real store (off deletes the view). */
function makeBridge(initial: DailyQuotaSnapshot = EMPTY, options: { failSet?: boolean; rejectSet?: boolean } = {}) {
  const snap = structuredClone(initial);
  const read = vi.fn(async (): Promise<DailyQuotaResult> => ({ ok: true, data: structuredClone(snap) }));
  const observe = vi.fn(async (): Promise<DailyQuotaResult> => ({ ok: true, data: structuredClone(snap) }));
  const setLimit = vi.fn(async (partnerId: string, limit: number | null): Promise<DailyQuotaResult> => {
    if (options.rejectSet) throw new Error('ipc failed');
    if (options.failSet) return { ok: false, code: 'STORAGE' };
    if (limit === null) {
      delete snap.limits[partnerId];
      delete snap.views[partnerId];
    } else {
      snap.limits[partnerId] = limit;
      snap.views[partnerId] = makeView(partnerId, limit, { used: 0 });
    }
    return { ok: true, data: structuredClone(snap) };
  });
  const bridge: DailyQuotaBridge = { read, observe, setLimit };
  return { bridge, read, observe, setLimit, snap };
}

function openField(partnerId = 'claude') {
  return render(
    <I18nProvider locale="zh-CN">
      <PartnerDailyLimit partnerId={partnerId} />
    </I18nProvider>
  );
}

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetProfile();
  resetDrafts();
  setServiceBridge(createDemoService(Date.now()));
});

afterEach(() => {
  cleanup();
  setDailyQuotaBridge(null);
});

describe('PartnerDailyLimit field (S402)', () => {
  it('renders a 1..100 field and saves a whole number on Enter', async () => {
    const { bridge, setLimit } = makeBridge();
    setDailyQuotaBridge(bridge);
    openField('claude');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input.getAttribute('placeholder')).toBe('1～100，留空 = 不设上限');
    expect(screen.getByText('每天 00:00 起算，用掉的占周额度百分比')).toBeTruthy();

    fireEvent.change(input, { target: { value: '40' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(setLimit).toHaveBeenCalledWith('claude', 40));
    await waitFor(() => expect(input.value).toBe('40'));
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the saved limit as-is and can turn it off with the 关闭上限 button', async () => {
    const { bridge, setLimit } = makeBridge({
      limits: { claude: 35 },
      starts: {},
      views: { claude: makeView('claude', 35, { used: 5 }) },
    });
    setDailyQuotaBridge(bridge);
    const view = openField('claude');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('35'));
    const off = screen.getByRole('button', { name: '关闭上限' });
    fireEvent.click(off);
    await waitFor(() => expect(setLimit).toHaveBeenCalledWith('claude', null));
    await waitFor(() => expect(input.value).toBe(''));
    expect(view.container.querySelector('[data-daily-limit="claude"]')).toBeTruthy();
  });

  it('clearing the field and leaving it also turns the limit off', async () => {
    const { bridge, setLimit } = makeBridge({
      limits: { claude: 60 },
      starts: {},
      views: { claude: makeView('claude', 60) },
    });
    setDailyQuotaBridge(bridge);
    openField('claude');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('60'));
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    await waitFor(() => expect(setLimit).toHaveBeenCalledWith('claude', null));
  });

  it('rejects 0, 101, decimals and text without calling setLimit', async () => {
    const { bridge, setLimit } = makeBridge({
      limits: { claude: 50 },
      starts: {},
      views: { claude: makeView('claude', 50) },
    });
    setDailyQuotaBridge(bridge);
    openField('claude');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    for (const bad of ['0', '101', '12.5', 'abc', '-3', '1e2']) {
      fireEvent.change(input, { target: { value: bad } });
      fireEvent.keyDown(input, { key: 'Enter' });
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('请输入 1～100 的整数，或留空关闭');
      expect(input.getAttribute('aria-invalid')).toBe('true');
    }
    expect(setLimit).not.toHaveBeenCalled();
  });

  it('accepts the boundaries 1 and 100', async () => {
    const { bridge, setLimit } = makeBridge();
    setDailyQuotaBridge(bridge);
    openField('codex');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(setLimit).toHaveBeenCalledWith('codex', 1));
    fireEvent.change(input, { target: { value: '100' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(setLimit).toHaveBeenCalledWith('codex', 100));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a plain failure message when main returns STORAGE and keeps the field usable', async () => {
    const { bridge } = makeBridge(EMPTY, { failSet: true });
    setDailyQuotaBridge(bridge);
    openField('claude');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toBe('没有保存成功，再试一次');
    expect(input.disabled).toBe(false);
  });

  it('reports a rejected setLimit as a save failure', async () => {
    const { bridge } = makeBridge(EMPTY, { rejectSet: true });
    setDailyQuotaBridge(bridge);
    openField('claude');
    const input = (await screen.findByRole('textbox', { name: '每日额度上限' })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '20' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toBe('没有保存成功，再试一次');
    await waitFor(() => expect(input.disabled).toBe(false));
  });

  it('renders nothing in a plain browser without the preload bridge', () => {
    setDailyQuotaBridge(null);
    const view = openField('claude');
    expect(view.container.innerHTML).toBe('');
  });

  it('is wired into every partner card in PartnerSettingsList', async () => {
    const { bridge } = makeBridge();
    setDailyQuotaBridge(bridge);
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>
    );
    const claudeCard = screen.getByRole('button', { name: '改Claude的昵称' }).closest('.ps-item') as HTMLElement;
    await waitFor(() => expect(claudeCard.querySelector('[data-daily-limit="claude"]')).toBeTruthy());
    expect(claudeCard.querySelector('input.ps-daily-input')).toBeTruthy();
    const deepseekCard = screen.getByRole('button', { name: '改DeepSeek的昵称' }).closest('.ps-item') as HTMLElement;
    const geminiCard = screen.getByRole('button', { name: '改Gemini的昵称' }).closest('.ps-item') as HTMLElement;
    await waitFor(() => expect(deepseekCard.querySelector('[data-daily-limit="deepseek"]')).toBeTruthy());
    expect(geminiCard.querySelector('[data-daily-limit="gemini"]')).toBeTruthy();
  });
});

describe('Home quota card daily line (S402)', () => {
  function openHome() {
    return render(
      <I18nProvider locale="zh-CN">
        <HomeScreen />
      </I18nProvider>
    );
  }

  function rowOf(partnerId: string): HTMLElement | null {
    return document.querySelector(`[data-daily-quota="${partnerId}"]`) as HTMLElement | null;
  }

  it('shows 今天已用 x／上限 y only for partners with a limit', async () => {
    const { bridge } = makeBridge({
      limits: { claude: 50 },
      starts: {},
      views: { claude: makeView('claude', 50, { used: 25, status: 'normal' }) },
    });
    setDailyQuotaBridge(bridge);
    openHome();
    await waitFor(() => expect(rowOf('claude')).not.toBeNull());
    const row = rowOf('claude')!;
    expect(row.textContent).toContain('今日额度');
    expect(row.textContent).toContain('今天已用 25%／上限 50%');
    expect(row.getAttribute('data-daily-status')).toBe('normal');
    expect(row.className).not.toContain('quota-near');
    expect(row.className).not.toContain('quota-reached');
    expect(row.textContent).not.toContain('自动派工会跳过');
    // No limit → no extra line (codex / gemini / deepseek cards are unchanged).
    expect(rowOf('codex')).toBeNull();
    expect(rowOf('gemini')).toBeNull();
    expect(rowOf('deepseek')).toBeNull();
    // The partner card still has its weekly quota rows.
    const card = row.closest('.p-card') as HTMLElement;
    expect(card).toBeTruthy();
    // weekly quota rows are still there next to the new daily line (total > 1)
    expect(card.querySelectorAll('.p-quota-row').length).toBeGreaterThan(1);
  });

  it('adds 从 HH:MM 起算 when the start point is the first reading after 00:00', async () => {
    const { bridge } = makeBridge({
      limits: { claude: 80 },
      starts: {},
      views: { claude: makeView('claude', 80, { used: 12.5, since: '09:30' }) },
    });
    setDailyQuotaBridge(bridge);
    openHome();
    await waitFor(() => expect(rowOf('claude')).not.toBeNull());
    expect(rowOf('claude')!.textContent).toContain('今天已用 12.5%／上限 80%');
    expect(rowOf('claude')!.textContent).toContain('从 09:30 起算');
  });

  it('marks 接近上限 when at most 2 points are left', async () => {
    const { bridge } = makeBridge({
      limits: { claude: 60 },
      starts: {},
      views: { claude: makeView('claude', 60, { used: 58, status: 'near' }) },
    });
    setDailyQuotaBridge(bridge);
    openHome();
    await waitFor(() => expect(rowOf('claude')).not.toBeNull());
    const row = rowOf('claude')!;
    expect(row.textContent).toContain('今天已用 58%／上限 60%');
    expect(row.textContent).toContain('接近上限');
    expect(row.textContent).not.toContain('自动派工会跳过');
    expect(row.getAttribute('data-daily-status')).toBe('near');
    expect(row.className).toContain('quota-near');
  });

  it('marks 已到上限 when today used reaches the limit', async () => {
    const { bridge } = makeBridge({
      limits: { claude: 60 },
      starts: {},
      views: { claude: makeView('claude', 60, { used: 61.5, status: 'reached' }) },
    });
    setDailyQuotaBridge(bridge);
    openHome();
    await waitFor(() => expect(rowOf('claude')).not.toBeNull());
    const row = rowOf('claude')!;
    expect(row.textContent).toContain('今天已用 61.5%／上限 60%');
    expect(row.textContent).toContain('已到上限');
    // S402 step 2: the home row tells the user automatic dispatch will skip this partner.
    expect(row.textContent).toContain('自动派工会跳过');
    expect(row.getAttribute('data-daily-status')).toBe('reached');
    expect(row.className).toContain('quota-reached');
  });

  it('shows 未知 (never 0%) when the reading is stale or missing', async () => {
    const { bridge } = makeBridge({
      limits: { claude: 40 },
      starts: {},
      views: { claude: makeView('claude', 40, { used: null, status: 'unknown', remaining: null }) },
    });
    setDailyQuotaBridge(bridge);
    openHome();
    await waitFor(() => expect(rowOf('claude')).not.toBeNull());
    const row = rowOf('claude')!;
    expect(row.textContent).toContain('今天已用未知／上限 40%');
    expect(row.textContent).not.toContain('已用 0%');
    expect(row.textContent).not.toContain('已用 0.0%');
    expect(row.textContent).not.toContain('接近上限');
    expect(row.textContent).not.toContain('已到上限');
    expect(row.textContent).not.toContain('自动派工会跳过');
    expect(row.getAttribute('data-daily-status')).toBe('unknown');
  });

  it('leaves the home screen unchanged when no partner has a limit', async () => {
    const { bridge } = makeBridge();
    setDailyQuotaBridge(bridge);
    openHome();
    await waitFor(() => expect(document.querySelector('.p-card')).not.toBeNull());
    await waitFor(() => expect(bridge.read).toHaveBeenCalled());
    expect(document.querySelector('[data-daily-quota]')).toBeNull();
    expect(document.querySelector('.p-daily-row')).toBeNull();
  });
});

describe('S402 i18n keys', () => {
  const keys = [
    'home.dailyQuota',
    'home.dailyQuotaUsed',
    'home.dailyQuotaUnknown',
    'home.dailyQuotaSince',
    'home.dailyQuotaNear',
    'home.dailyQuotaReached',
    'home.dailyQuotaAutoSkip',
    'partner.dailyLimit',
    'partner.dailyLimitPlaceholder',
    'partner.dailyLimitOff',
    'partner.dailyLimitInvalid',
    'partner.dailyLimitFailed',
    'partner.dailyLimitHint',
  ];

  it('exist and are non-empty in zh-CN, zh-TW, en and ja', async () => {
    const locales = await Promise.all(
      ['zh-CN', 'zh-TW', 'en', 'ja'].map((l) => import(`@/i18n/locales/${l}.ts`))
    );
    for (const mod of locales) {
      const dict = Object.values(mod).find(
        (v) => typeof v === 'object' && v && 'home.dailyQuota' in (v as object)
      ) as Record<string, string>;
      for (const key of keys) {
        expect(typeof dict[key]).toBe('string');
        expect(dict[key].length).toBeGreaterThan(0);
      }
      expect(dict['home.dailyQuotaUsed']).toContain('{{used}}');
      expect(dict['home.dailyQuotaUsed']).toContain('{{limit}}');
      expect(dict['home.dailyQuotaSince']).toContain('{{time}}');
    }
  });
});
