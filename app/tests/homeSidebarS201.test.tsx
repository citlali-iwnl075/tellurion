// S201: collapsible left sidebar on the home screen (desktop + tablet).
// Two groups: partners (opens the existing PartnerCard) and recent teams (openTeam -> team screen).
// Collapsed state lives in localStorage; phones keep the original home layout with no sidebar.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/i18n';
import { App } from '@/App';
import { resetDrafts } from '@/lib/drafts';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setProviderBridge } from '@/lib/providers';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { HOME_SIDE_KEY, HOME_SIDE_WIDTH_KEY, HOME_SIDE_RECENT_LIMIT } from '@/components/HomeSidebar';
import { PARTNERS } from '@/mock/data';
import { createDemoService } from '@/mock/memoryService';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
const realWidth = window.innerWidth;

const setWidth = (width: number) => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true });
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
};

let svc: ReturnType<typeof createDemoService>;

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
  svc = createDemoService(NOW);
  setServiceBridge(svc);
});

afterEach(() => {
  cleanup();
  setProviderBridge(undefined);
  setWidth(realWidth);
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
});

const wrap = (node: ReactNode) => <I18nProvider locale="zh-CN">{node}</I18nProvider>;

const aside = () => document.querySelector('.home-side') as HTMLElement | null;

describe('S201 home sidebar', () => {
  it('uses the title bar to hide the whole column, including an open card, and preserves the draft and preference', async () => {
    render(wrap(<App />));
    const side = aside()!;
    expect(side.hidden).toBe(false);
    expect([...side.querySelectorAll('.home-side-title')].map((e) => e.textContent)).toEqual(['伙伴', '最近']);
    const bar = () => within(document.querySelector('.topbar') as HTMLElement);
    const toggle = bar().getByRole('button', { name: '收起侧栏' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-controls')).toBe(side.id);
    expect(toggle.getAttribute('title')).toBe('收起侧栏');
    const draft = document.querySelector('.home-composer textarea') as HTMLTextAreaElement;
    fireEvent.change(draft, { target: { value: '未发送草稿' } });
    const partner = side.querySelector('.hs-item[data-partner-id]')!;
    fireEvent.click(partner);
    await waitFor(() => expect(document.querySelector('.home-side-pop')).toBeTruthy());
    fireEvent.click(toggle);
    expect(side.hidden).toBe(true);
    expect(document.querySelector('.home-side-pop')).toBeNull();
    expect(side.querySelectorAll('.hs-item')).toHaveLength(0);
    expect(localStorage.getItem(HOME_SIDE_KEY)).toBe('1');
    expect(bar().getByRole('button', { name: '展开侧栏' }).getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.home-composer textarea')).toBe(draft);
    expect(draft.value).toBe('未发送草稿');

    cleanup();
    render(wrap(<App />));
    expect(aside()!.hidden).toBe(true);
    fireEvent.click(bar().getByRole('button', { name: '展开侧栏' }));
    expect(aside()!.hidden).toBe(false);
    expect(localStorage.getItem(HOME_SIDE_KEY)).toBe('0');
    expect(document.querySelector('.home-side-pop')).toBeNull();
  });

  it('keeps the full-height sidebar beside the notices, outside the scrolling home screen', async () => {
    setProviderBridge({
      state: async () => ({ ok: true, data: [] }),
      pickPath: vi.fn(), clearPath: vi.fn(), setKey: vi.fn(),
      setDefaults: async () => ({ ok: true, data: true }),
      dispatchState: async () => ({ ok: true, data: { active: false, next: false } }),
    });
    render(wrap(<App />));
    const shell = document.querySelector('.topbar + .home-shell')!;
    expect(shell.firstElementChild).toBe(aside());
    await waitFor(() => expect(shell.querySelector('.home-content > .rb-wrap')).toBeTruthy());
    expect(shell.querySelector('.home-content > .main .home-wrap')).toBeTruthy();
    expect(document.querySelector('.topbar + .rb-wrap')).toBeNull();
  });

  it('bounds the sidebar as space changes, remembers the chosen width and resets on double-click', () => {
    setWidth(1280);
    localStorage.setItem(HOME_SIDE_WIDTH_KEY, 'not-a-size');
    render(wrap(<App />));
    const handle = () => within(aside()!).getByRole('separator', { name: '调整侧栏宽度' });
    const width = () => Number(handle().getAttribute('aria-valuenow'));
    const key = (key: string) => fireEvent.keyDown(handle(), { key });
    expect(width()).toBe(220);
    expect(handle().getAttribute('aria-orientation')).toBe('vertical');
    key('ArrowRight');
    expect(width()).toBe(230);
    key('Home');
    key('ArrowLeft');
    expect(width()).toBe(180);
    key('End');
    expect(width()).toBe(360);
    key('ArrowLeft');
    expect(width()).toBe(350);
    setWidth(720);
    expect(width()).toBe(200);
    expect(localStorage.getItem(HOME_SIDE_WIDTH_KEY)).toBe('350');
    setWidth(1280);
    expect(aside()!.style.width).toBe('350px');
    cleanup();
    render(wrap(<App />));
    expect(width()).toBe(350);
    fireEvent.doubleClick(handle());
    expect(width()).toBe(220);
    expect(localStorage.getItem(HOME_SIDE_WIDTH_KEY)).toBe('220');
  });

  it('previews pointer drags, discards cancelled ones and only saves on release by the same pointer', () => {
    setWidth(1280);
    render(wrap(<App />));
    const side = aside()!;
    const handle = within(side).getByRole('separator');
    const capture = vi.fn();
    Object.defineProperty(handle, 'setPointerCapture', { value: capture });
    const pointer = (type: string, clientX: number, pointerId = 7) => {
      const event = new MouseEvent(type, { clientX, button: 0, bubbles: true });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      fireEvent(handle, event);
    };
    pointer('pointerdown', 218);
    expect(capture).toHaveBeenCalledWith(7);
    pointer('pointermove', 300);
    expect(side.style.width).toBe('302px');
    pointer('pointerup', 110, 8);
    expect(localStorage.getItem(HOME_SIDE_WIDTH_KEY)).toBeNull();
    pointer('pointercancel', 300);
    expect(side.style.width).toBe('220px');
    pointer('pointerdown', 223);
    pointer('pointermove', 900);
    expect(side.style.width).toBe('360px');
    pointer('pointerup', 285);
    expect(side.style.width).toBe('282px');
    expect(localStorage.getItem(HOME_SIDE_WIDTH_KEY)).toBe('282');
  });

  it('lists every partner with avatar, nickname and status dot; clicking opens the existing PartnerCard beside it', async () => {
    render(wrap(<App />));
    const side = aside()!;
    const rows = [...side.querySelectorAll('.hs-item[data-partner-id]')] as HTMLElement[];
    expect(rows.length).toBe(PARTNERS.length);
    rows.forEach((row, i) => {
      expect(row.querySelector('.p-badge')).toBeTruthy();
      expect(row.querySelector('.hs-name')?.textContent).toBe(PARTNERS[i].nickname);
      expect(row.querySelector('.p-status')).toBeTruthy();
      expect(row.getAttribute('aria-haspopup')).toBe('dialog');
      expect(row.getAttribute('aria-expanded')).toBe('false');
    });

    const first = rows[0];
    fireEvent.click(first);
    await waitFor(() => expect(document.querySelector('.home-side-pop .partner-card')).toBeTruthy());
    // the card is portalled out (not clipped by the sidebar scroller) and not inside the title bar slot
    expect(side.querySelector('.partner-card')).toBeNull();
    expect(document.querySelector('.topbar .partner-card')).toBeNull();
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(first.className).toContain('active');

    fireEvent.click(first);
    await waitFor(() => expect(document.querySelector('.home-side-pop')).toBeNull());
    expect(first.getAttribute('aria-expanded')).toBe('false');
  });

  it('lists at most 8 recent teams by last activity and clicking one opens the team screen with that team selected', async () => {
    const ch = await svc.channels();
    const teams = ch.ok ? ch.data.items.filter((c) => c.kind === 'team') : [];
    const withTime = await Promise.all(
      teams.map(async (t) => {
        const p = await svc.messages(t.id, null, 1);
        const m = p.ok ? p.data.items[p.data.items.length - 1] : undefined;
        return { id: t.id, at: m?.createdAt ?? 0 };
      }),
    );
    const expected = withTime
      .sort((a, b) => b.at - a.at)
      .slice(0, HOME_SIDE_RECENT_LIMIT)
      .map((x) => x.id);

    render(wrap(<App />));
    const side = aside()!;
    await waitFor(() => expect(side.querySelectorAll('.hs-item-team').length).toBeGreaterThan(0));
    const items = [...side.querySelectorAll('.hs-item-team')] as HTMLElement[];
    expect(items.length).toBeLessThanOrEqual(HOME_SIDE_RECENT_LIMIT);
    expect(items.map((b) => b.dataset.teamId)).toEqual(expected);
    expect(items[0].querySelector('.hs-name')?.textContent).toBeTruthy();
    // S326: a team with members shows up to two member badges; S203's first-character square
    // stays only for teams without members.
    items.forEach((b) => {
      const name = b.querySelector('.hs-name')!.textContent ?? '';
      const cover = b.querySelector('.hs-ico-cover');
      if (cover) {
        const n = cover.querySelectorAll('.p-badge').length;
        expect(n).toBeGreaterThan(0);
        expect(n).toBeLessThanOrEqual(2);
        expect(b.querySelector('.hs-ico-team')).toBeNull();
      } else {
        const glyph = b.querySelector('.hs-ico-team')!;
        expect(glyph.textContent).toBe([...name.trim()][0].toUpperCase());
        expect(glyph.querySelector('svg')).toBeNull();
      }
    });
    expect(items.some((b) => b.querySelector('.hs-ico-cover'))).toBe(true);

    const target = items[0];
    fireEvent.click(target);
    await waitFor(() => expect(document.querySelector('.topbar.has-team .tb-team .team-top')).toBeTruthy());
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(target.dataset.teamId);
    // the home sidebar is gone once we are on the team screen
    expect(aside()).toBeNull();
  });

  it('is hidden on phones (data-device="phone") with the original home layout, and shown on tablets', () => {
    setWidth(390);
    render(wrap(<App />));
    expect(document.documentElement.dataset.device).toBe('phone');
    expect(aside()).toBeNull();
    expect(document.querySelector('.home-shell')).toBeNull();
    expect(document.querySelector('.home-side-toggle')).toBeNull();
    // home markup is back to the original direct child of the active screen
    const homeWrap = document.querySelector('.home-wrap') as HTMLElement;
    expect(homeWrap.parentElement?.className).toContain('screen');

    cleanup();
    setWidth(820);
    render(wrap(<App />));
    expect(document.documentElement.dataset.device).toBe('tablet');
    expect(aside()).toBeTruthy();
    expect(aside()!.hidden).toBe(false);
    expect(document.querySelector('.home-shell .home-wrap')).toBeTruthy();
  });
});
