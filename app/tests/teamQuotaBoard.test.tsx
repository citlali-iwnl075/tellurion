// S277 (#79): team quota overview board — each member's tighter window used %,
// reset time, and a short flag (low / hold off / stale / no data), sorted by remaining.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamQuotaBoard, teamQuotaCounts, teamQuotaRows } from '@/components/TeamQuota';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService } from '@/mock/memoryService';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import type { Pulse } from '@/lib/host';
import type { Partner, QuotaWindow } from '@/mock/data';
import type { QuotaRow } from '../../protocol/index';
import { TeamScreen } from '@/screens/TeamScreen';

const pulseState = vi.hoisted(() => ({ value: null as Pulse | null }));
vi.mock('@/lib/host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/host')>();
  return { ...actual, usePulse: () => pulseState.value };
});

const NOW = 1_790_000_000_000;
const MIN = 60_000;

function row(
  partnerId: string,
  windowMinutes: number,
  usedPercent: number,
  ageMinutes: number,
  resetsAt: number | null = null
): QuotaRow {
  return { partnerId, limitId: partnerId, windowMinutes, usedPercent, observedAt: NOW - ageMinutes * MIN, resetsAt } as QuotaRow;
}

const win = (kind: QuotaWindow['kind'], usedPercent: number | null, extra: Partial<QuotaWindow> = {}): QuotaWindow => ({
  kind,
  usedPercent,
  ...extra,
});

function partner(id: string, quota: QuotaWindow = win('h5', null)): Partner {
  return {
    id,
    nickname: id,
    product: 'P',
    provider: 'anthropic',
    connection: 'cli',
    device: '',
    model: 'm',
    models: ['m'],
    effort: 'medium',
    efforts: [],
    status: 'idle',
    quota,
    color: '#000',
    initial: 'X',
  };
}

describe('S277 teamQuotaRows — flags, tighter window, ordering', () => {
  it('flags >=90 hold off, >=70 low, stale and no-data last while sorting by remaining', () => {
    const partners = [partner('a'), partner('b'), partner('c'), partner('d'), partner('e')];
    const rows = [
      row('a', 10080, 95, 1), // stop, 5% left
      row('b', 300, 40, 1), // ok, 60% left
      row('c', 300, 75, 1), // low, 25% left
      row('d', 300, 20, 40), // observed 40 min ago -> stale
    ];
    const out = teamQuotaRows(partners, rows, NOW);
    expect(out.map((r) => r.partner.id)).toEqual(['b', 'c', 'a', 'd', 'e']);
    expect(out.map((r) => r.flag)).toEqual(['ok', 'low', 'stop', 'stale', 'none']);
    expect(out.map((r) => r.remaining)).toEqual([60, 25, 5, null, null]);
    expect(out[0]).toMatchObject({ kind: 'h5', usedPercent: 40 });
    expect(out[2]).toMatchObject({ kind: 'week', usedPercent: 95 });
    // stale never reports its old percentage as fresh
    expect(out[3]).toMatchObject({ kind: 'h5', usedPercent: null, remaining: null });
    expect(out[4]).toMatchObject({ kind: null, usedPercent: null, remaining: null });
  });

  it('picks the tighter window, and prefers the 5-hour window on a tie', () => {
    const rows = [row('a', 300, 30, 1), row('a', 10080, 80, 1), row('b', 300, 40, 1), row('b', 10080, 40, 1)];
    const out = teamQuotaRows([partner('a'), partner('b')], rows, NOW);
    // b has more left (60% vs 20%) so it sorts first
    expect(out.map((r) => r.partner.id)).toEqual(['b', 'a']);
    const a = out.find((r) => r.partner.id === 'a')!;
    const b = out.find((r) => r.partner.id === 'b')!;
    expect(a).toMatchObject({ kind: 'week', usedPercent: 80, flag: 'low' });
    expect(b).toMatchObject({ kind: 'h5', usedPercent: 40, flag: 'ok' });
  });

  it('falls back to the fresh window when the other is stale; stays stale only when both are stale', () => {
    const rows = [
      row('a', 300, 96, 40), // stale
      row('a', 10080, 52, 2), // fresh -> used as the tighter fresh window
      row('b', 300, 99, 40),
      row('b', 10080, 88, 50),
    ];
    const out = teamQuotaRows([partner('a'), partner('b')], rows, NOW);
    expect(out[0]).toMatchObject({ partner: { id: 'a' }, kind: 'week', usedPercent: 52, flag: 'ok' });
    expect(out[1]).toMatchObject({ partner: { id: 'b' }, usedPercent: null, flag: 'stale' });
  });

  it('keeps resetsAt on the picked window and treats a metered base as no data', () => {
    const rows = [row('a', 300, 71, 1, NOW + 2 * 60 * MIN)];
    const out = teamQuotaRows([partner('a'), partner('b', win('metered', 30))], rows, NOW);
    expect(out[0]).toMatchObject({ kind: 'h5', usedPercent: 71, flag: 'low', resetsAt: NOW + 2 * 60 * MIN });
    expect(out[1]).toMatchObject({ flag: 'none', kind: null });
  });
});

describe('S277 TeamQuotaBoard rendering', () => {
  afterEach(() => {
    cleanup();
    pulseState.value = null;
  });

  it('renders one row per member in sorted order with percent, reset time and flags', () => {
    const now = Date.now();
    pulseState.value = {
      asks: 0,
      working: [],
      quota: [
        { ...row('ok1', 300, 40, 0), observedAt: now - MIN, resetsAt: now + 90 * MIN },
        { ...row('low1', 10080, 75, 0), observedAt: now - MIN, resetsAt: null },
        { ...row('stop1', 300, 92, 0), observedAt: now - MIN },
        { ...row('stale1', 300, 20, 0), observedAt: now - 40 * MIN },
        { ...row('stale1', 10080, 20, 0), observedAt: now - 40 * MIN },
      ],
    } as Pulse;
    const partners = [partner('none1'), partner('stale1'), partner('stop1'), partner('low1'), partner('ok1')];
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaBoard partners={partners} channel={null} />
      </I18nProvider>
    );
    const section = container.querySelector('[data-testid="team-quota-board"]') as HTMLDetailsElement;
    expect(section).toBeTruthy();
    expect(section.tagName).toBe('DETAILS');
    expect(section.open).toBe(false);
    // S277b: collapsed by default, one-line summary only
    const summary = container.querySelector('[data-testid="team-quota-summary"]') as HTMLElement;
    expect(summary.tagName).toBe('SUMMARY');
    expect(summary.textContent).toBe('团队额度 · 1 位先别派 · 1 位快用完 · 1 位资料过期 · 1 位没资料');
    const items = Array.from(container.querySelectorAll('[data-testid="team-quota-row"]')) as HTMLElement[];
    expect(items.map((el) => el.getAttribute('data-partner-id'))).toEqual(['ok1', 'low1', 'stop1', 'stale1', 'none1']);
    expect(items.map((el) => el.getAttribute('data-flag'))).toEqual(['ok', 'low', 'stop', 'stale', 'none']);
    expect(items[0].textContent).toContain('ok1');
    expect(items[0].textContent).toContain('40%');
    expect(items[0].textContent).not.toContain('剩 60%');
    expect(items[0].textContent).toMatch(/重置$/);
    expect(items[0].querySelector('[data-testid="team-quota-flag"]')).toBeNull();
    expect(items[1].textContent).toContain('75%');
    expect(items[1].textContent).toContain('重置时间未知');
    expect(items[1].textContent).toContain('快用完');
    expect(items[2].textContent).toContain('92%');
    expect(items[2].textContent).toContain('先别派');
    // stale and empty rows carry no old percentage
    expect(items[3].textContent).toContain('资料过期');
    expect(items[3].textContent).not.toContain('20%');
    expect(items[3].querySelector('[data-testid="team-quota-reset"]')).toBeNull();
    expect(items[4].textContent).toContain('没有额度资料');
    expect(items[4].querySelector('[data-testid="team-quota-reset"]')).toBeNull();
    // S277b: no duplicated "left" wording anywhere and no inline styles left
    expect(section.textContent).not.toContain('剩');
    expect(container.querySelectorAll('[style]').length).toBe(0);
  });

  it('shows "都还够用" in the summary when every member has room left', () => {
    const now = Date.now();
    pulseState.value = {
      asks: 0,
      working: [],
      quota: [
        { ...row('a', 300, 20, 0), observedAt: now - MIN },
        { ...row('b', 300, 69, 0), observedAt: now - MIN },
      ],
    } as Pulse;
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaBoard partners={[partner('a'), partner('b')]} channel={null} />
      </I18nProvider>
    );
    const details = container.querySelector('[data-testid="team-quota-board"]') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(container.querySelector('[data-testid="team-quota-summary"]')!.textContent).toBe('团队额度 · 都还够用');
    expect(container.querySelectorAll('[data-testid="team-quota-row"]').length).toBe(2);
  });

  it('counts flags for the summary (teamQuotaCounts)', () => {
    const rows = teamQuotaRows(
      [partner('a'), partner('b'), partner('c'), partner('d'), partner('e'), partner('f')],
      [
        row('a', 300, 95, 1),
        row('b', 300, 90, 1),
        row('c', 300, 70, 1),
        row('d', 300, 10, 40),
        row('e', 300, 10, 1),
      ],
      NOW
    );
    expect(teamQuotaCounts(rows)).toEqual({ stop: 2, low: 1, stale: 1, none: 1 });
  });

  it('has the four locale flag texts', () => {
    const now = Date.now();
    pulseState.value = { asks: 0, working: [], quota: [{ ...row('a', 300, 75, 0), observedAt: now - MIN }] } as Pulse;
    const cases: Array<['zh-CN' | 'zh-TW' | 'en' | 'ja', string]> = [
      ['zh-CN', '快用完'],
      ['zh-TW', '快用完'],
      ['en', 'Running low'],
      ['ja', '残りわずか'],
    ];
    for (const [locale, label] of cases) {
      const { container } = render(
        <I18nProvider locale={locale}>
          <TeamQuotaBoard partners={[partner('a')]} channel={null} />
        </I18nProvider>
      );
      expect(container.querySelector('[data-testid="team-quota-flag"]')!.textContent).toBe(label);
      cleanup();
    }
  });

  it('renders nothing when there are no members', () => {
    pulseState.value = null;
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamQuotaBoard partners={[]} channel={null} />
      </I18nProvider>
    );
    expect(container.querySelector('[data-testid="team-quota-board"]')).toBeNull();
  });
});

describe('S277 team page shows the quota board', () => {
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

  it('places the board on the team page with members sorted by remaining quota', async () => {
    const now = Date.now();
    pulseState.value = {
      asks: 0,
      working: [],
      quota: [
        { ...row('claude', 300, 34, 0), observedAt: now - MIN },
        { ...row('claude', 10080, 52, 0), observedAt: now - MIN },
        { ...row('codex', 300, 94, 0), observedAt: now - MIN },
        { ...row('gemini', 300, 78, 0), observedAt: now - MIN },
      ],
    } as Pulse;
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>
    );
    await waitFor(() => expect(container.querySelector('[data-testid="team-quota-board"]')).toBeTruthy());
    const details = container.querySelector('[data-testid="team-quota-board"]') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(container.querySelector('[data-testid="team-quota-summary"]')!.textContent).toBe(
      '团队额度 · 1 位先别派 · 1 位快用完 · 1 位没资料'
    );
    const items = Array.from(container.querySelectorAll('[data-testid="team-quota-row"]')) as HTMLElement[];
    const ids = items.map((el) => el.getAttribute('data-partner-id'));
    // 小克 52% (48 left) > 哈基米 78% (22 left) > 龙娘 94% (6 left); 一号 (deepseek) has no data -> last
    expect(ids.indexOf('claude')).toBeLessThan(ids.indexOf('gemini'));
    expect(ids.indexOf('gemini')).toBeLessThan(ids.indexOf('codex'));
    expect(ids.indexOf('codex')).toBeLessThan(ids.indexOf('deepseek'));
    const byId = (id: string) => items.find((el) => el.getAttribute('data-partner-id') === id)!;
    expect(byId('claude').getAttribute('data-flag')).toBe('ok');
    expect(byId('gemini').textContent).toContain('快用完');
    expect(byId('codex').textContent).toContain('先别派');
    expect(byId('deepseek').textContent).toContain('没有额度资料');
  });
});
