// S244: team page member chips show both quota windows (5-hour and weekly used %),
// or "—" when the data is stale/missing. Renderer only; data comes from the existing pulse quota rows.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamQuotaMini } from '@/components/TeamQuota';
import { quotaWindowsOf } from '@/lib/partnerSettings';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService } from '@/mock/memoryService';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import type { Pulse } from '@/lib/host';
import type { QuotaRow } from '../../protocol/index';
import type { QuotaWindow } from '@/mock/data';

const pulseState = vi.hoisted(() => ({ value: null as Pulse | null }));

vi.mock('@/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/host')>();
  return { ...actual, usePulse: () => pulseState.value };
});

const NOW = 1_790_000_000_000;
const MIN = 60_000;

function row(partnerId: string, windowMinutes: number, usedPercent: number, ageMinutes: number): QuotaRow {
  return {
    partnerId,
    limitId: partnerId,
    windowMinutes,
    usedPercent,
    observedAt: NOW - ageMinutes * MIN,
    resetsAt: null,
  } as QuotaRow;
}

const win = (kind: 'h5' | 'week' | 'metered', usedPercent: number | null, staleMinutes?: number): QuotaWindow => ({
  kind,
  usedPercent,
  ...(staleMinutes === undefined ? {} : { staleMinutes }),
});

describe('S244 quotaWindowsOf — keep 5-hour and weekly windows separate', () => {
  it('returns both windows when main reports both rows', () => {
    const rows = [row('claude', 300, 34.4, 1), row('claude', 10080, 52.6, 2)];
    expect(quotaWindowsOf('claude', win('h5', null), rows, NOW)).toEqual({
      h5: win('h5', 34),
      week: win('week', 53),
    });
  });

  it('marks a window stale past 15 minutes instead of reporting its number as fresh', () => {
    const rows = [row('claude', 300, 80, 40), row('claude', 10080, 10, 3)];
    const pair = quotaWindowsOf('claude', win('h5', null), rows, NOW);
    expect(pair.h5.kind).toBe('h5');
    expect(pair.h5.usedPercent).toBe(80);
    expect(pair.h5.staleMinutes).toBe(40);
    expect(pair.week).toEqual(win('week', 10));
  });

  it('uses null usedPercent for a missing window (shows —), never 0% / plenty', () => {
    const rows = [row('claude', 300, 20, 1)];
    const pair = quotaWindowsOf('claude', win('h5', null), rows, NOW);
    expect(pair.h5).toEqual(win('h5', 20));
    expect(pair.week).toEqual(win('week', null));
  });

  it('ignores rows of other partners, other limits, or already reset rows', () => {
    const rows = [
      row('codex', 300, 90, 1),
      { ...row('claude', 10080, 90, 1), limitId: 'other' },
      { ...row('claude', 10080, 90, 1), resetsAt: NOW - 1 },
    ] as QuotaRow[];
    expect(quotaWindowsOf('claude', win('h5', null), rows, NOW)).toEqual({
      h5: win('h5', null),
      week: win('week', null),
    });
  });

  it('outside the desktop app (no rows) keeps only the sample window of its own kind', () => {
    expect(quotaWindowsOf('claude', win('h5', 34), [], NOW)).toEqual({
      h5: win('h5', 34),
      week: win('week', null),
    });
    expect(quotaWindowsOf('codex', win('week', 52), [], NOW)).toEqual({
      h5: win('h5', null),
      week: win('week', 52),
    });
    expect(quotaWindowsOf('deepseek', win('metered', 30), [], NOW)).toEqual({
      h5: win('h5', null),
      week: win('week', null),
    });
  });
});

describe('S244b TeamQuotaMini rendering — one tight window in the chip, both in title/aria-label', () => {
  afterEach(() => cleanup());

  it('shows only the tighter window as ring + used % (no window words visible)', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 34), week: win('week', 52) }} />
      </I18nProvider>
    );
    const items = container.querySelectorAll('.team-quota-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toBe('52%');
    expect(items[0].getAttribute('data-window')).toBe('week');
    expect(items[0].getAttribute('data-level')).toBe('ok');
    expect(container.querySelectorAll('.quota-ring')).toHaveLength(1);
    expect(container.textContent).not.toContain('5 小时');
    expect(container.textContent).not.toContain('每周');
    const wrap = container.querySelector('.team-quota') as HTMLElement;
    expect(wrap.getAttribute('title')).toBe('5 小时额度已用 34%，每周额度已用 52%');
    expect(wrap.getAttribute('aria-label')).toBe('5 小时额度已用 34%，每周额度已用 52%');
  });

  it('picks the 5-hour window when both are equal', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 40), week: win('week', 40) }} />
      </I18nProvider>
    );
    const items = container.querySelectorAll('.team-quota-item');
    expect(items).toHaveLength(1);
    expect(items[0].getAttribute('data-window')).toBe('h5');
    expect(items[0].textContent).toBe('40%');
  });

  it('falls back to the window that still has data when the tighter one is stale (old number never shown as fresh)', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 95, 40), week: win('week', 52) }} />
      </I18nProvider>
    );
    const items = container.querySelectorAll('.team-quota-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toBe('52%');
    expect(items[0].getAttribute('data-window')).toBe('week');
    expect(container.querySelectorAll('.quota-ring')).toHaveLength(1);
    const wrap = container.querySelector('.team-quota') as HTMLElement;
    expect(wrap.getAttribute('title')).toBe('5 小时额度资料太旧，每周额度已用 52%');
  });

  it('picks the window with data when the other is missing/metered', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 34), week: win('metered', 40) }} />
      </I18nProvider>
    );
    const items = container.querySelectorAll('.team-quota-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toBe('34%');
    expect(items[0].getAttribute('data-window')).toBe('h5');
    const wrap = container.querySelector('.team-quota') as HTMLElement;
    expect(wrap.getAttribute('title')).toBe('5 小时额度已用 34%，每周额度暂无资料');
  });

  it('shows a single — (no ring) when both windows are missing or stale', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 80, 40), week: win('metered', 40) }} />
      </I18nProvider>
    );
    const items = container.querySelectorAll('.team-quota-item');
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toBe('—');
    expect(items[0].getAttribute('data-level')).toBe('none');
    expect(container.querySelectorAll('.quota-ring')).toHaveLength(0);
    const wrap = container.querySelector('.team-quota') as HTMLElement;
    expect(wrap.getAttribute('title')).toBe('5 小时额度资料太旧，每周额度暂无资料');
    expect(wrap.getAttribute('aria-label')).toBe('5 小时额度资料太旧，每周额度暂无资料');
  });

  it('shows a single — when both windows have no data', () => {
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', null), week: win('week', null) }} />
      </I18nProvider>
    );
    expect(container.querySelectorAll('.team-quota-item')).toHaveLength(1);
    expect(container.querySelector('.team-quota-item')!.textContent).toBe('—');
    const wrap = container.querySelector('.team-quota') as HTMLElement;
    expect(wrap.getAttribute('title')).toBe('5 小时额度暂无资料，每周额度暂无资料');
  });

  it('colours high usage like the ring (mid / low) on the picked window', () => {
    const mid = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 80), week: win('week', 50) }} />
      </I18nProvider>
    );
    expect(mid.container.querySelector('.team-quota-item')!.getAttribute('data-level')).toBe('mid');
    cleanup();
    const low = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaMini pair={{ h5: win('h5', 20), week: win('week', 95) }} />
      </I18nProvider>
    );
    expect(low.container.querySelector('.team-quota-item')!.getAttribute('data-level')).toBe('low');
  });

  it('has the four locale full title texts', () => {
    const cases: Array<['zh-CN' | 'zh-TW' | 'en' | 'ja', string]> = [
      ['zh-CN', '5 小时额度已用 12%，每周额度已用 23%'],
      ['zh-TW', '5 小時額度已用 12%，每週額度已用 23%'],
      ['en', '5 hours quota: 12% used, weekly quota: 23% used'],
      ['ja', '5 時間の利用枠：12% 使用済み、週間の利用枠：23% 使用済み'],
    ];
    for (const [locale, full] of cases) {
      const { container } = render(
        <I18nProvider locale={locale}>
          <TeamQuotaMini pair={{ h5: win('h5', 12), week: win('week', 23) }} />
        </I18nProvider>
      );
      const wrap = container.querySelector('.team-quota') as HTMLElement;
      expect(wrap.getAttribute('title')).toBe(full);
      expect(wrap.getAttribute('aria-label')).toBe(full);
      // only the tighter numeric value is visible
      expect(container.textContent).toBe('23%');
      cleanup();
    }
  });
});

describe('S244 team page member chips show both quota windows', () => {
  let offNav: () => void;
  beforeEach(() => {
    pulseState.value = null;
    localStorage.clear();
    resetDrafts();
    resetPartnerSettings();
    setServiceBridge(createDemoService(new Date(2026, 11, 17, 1, 30).getTime()));
    localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
    offNav = onNavigateRequest(() => {});
  });
  afterEach(() => {
    cleanup();
    pulseState.value = null;
    offNav();
    setServiceBridge(undefined);
  });

  it('shows one tight window per chip, full accessible labels, an expanded quota card and no native tooltip', async () => {
    const now = Date.now();
    pulseState.value = {
      asks: 0,
      working: [],
      quota: [
        { ...row('claude', 300, 34, 0), observedAt: now - 1 * MIN, resetsAt: now + 10 * MIN },
        { ...row('claude', 10080, 52, 0), observedAt: now - 2 * MIN },
        { ...row('codex', 300, 88, 0), observedAt: now - 40 * MIN },
      ],
    } as Pulse;

    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>
    );
    await waitFor(() => expect(container.querySelectorAll('.partner-chip').length).toBeGreaterThan(0));

    const chip = (name: string) =>
      Array.from(container.querySelectorAll('.partner-chip')).find((el) => (el.textContent ?? '').includes(name)) as HTMLElement;

    await waitFor(() => {
      const claude = chip('Claude');
      expect(claude).toBeTruthy();
      const q = claude.querySelector('.team-quota') as HTMLElement;
      expect(q).toBeTruthy();
      // tighter window (weekly 52%) is the only visible item
      expect(q.textContent).toBe('52%');
      expect(q.getAttribute('title')).toBe('');
      expect(q.querySelector('.quota-ring')?.hasAttribute('title')).toBe(false);
      expect(q.getAttribute('aria-label')).toBe('5 小时额度已用 34%，每周额度已用 52%');
      expect(claude.querySelectorAll('.team-quota-item')).toHaveLength(1);
      expect(claude.querySelectorAll('.team-quota .quota-ring')).toHaveLength(1);
    });

    const codex = chip('Codex');
    expect(codex).toBeTruthy();
    const cq = codex.querySelector('.team-quota') as HTMLElement;
    expect(cq.textContent).toBe('—');
    expect(cq.getAttribute('aria-label')).toBe('5 小时额度资料太旧，每周额度暂无资料');
    expect(codex.querySelectorAll('.team-quota .quota-ring')).toHaveLength(0);

    // no pulse rows at all for Gemini -> single —
    const gemini = chip('Gemini');
    expect(gemini).toBeTruthy();
    const gq = gemini.querySelector('.team-quota') as HTMLElement;
    expect(gq.textContent).toBe('—');
    expect(gq.getAttribute('aria-label')).toBe('5 小时额度暂无资料，每周额度暂无资料');

    const source = chip('Claude');
    fireEvent.mouseEnter(source.querySelector('.team-quota')!);
    const tip = screen.getByRole('tooltip');
    expect(tip.parentElement).toBe(document.body);
    expect(source.getAttribute('aria-describedby')).toBe(tip.id);
    expect(tip.textContent).toContain('Claude的额度');
    fireEvent.scroll(container.querySelector('.team-main')!);
    expect(screen.getByRole('tooltip')).toBe(tip);
    expect(within(tip).getByRole('meter', {name:'5 小时'}).getAttribute('aria-valuenow')).toBe('34');
    expect(within(tip).getByRole('meter', {name:'每周'}).getAttribute('aria-valuenow')).toBe('52');
    expect(within(tip).getByText(/\d\d:\d\d 重置/)).toBeTruthy();
    expect(within(tip).getByText('重置时间未知')).toBeTruthy();
    expect(tip.textContent).toContain('1 分钟前更新');
    fireEvent.keyDown(window, {key:'Escape'});
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(cq);
    expect(screen.getByRole('tooltip').textContent).toContain('资料已过期');
    expect(screen.getByRole('tooltip').textContent).not.toContain('88%');
    fireEvent.scroll(window);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(gq);
    expect(screen.getByRole('tooltip').textContent).toContain('没有更新时间');
    fireEvent.mouseLeave(gq);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    fireEvent.mouseEnter(gq);
    fireEvent.click(gemini);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.querySelector('.partner-card')).not.toBeNull();
  });
});
