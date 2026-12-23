import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { LONG_PRESS_MS, LONG_PRESS_MOVE_PX } from '@/lib/useLongPressQuote';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const box = () => document.querySelector('.team-composer textarea') as HTMLTextAreaElement;
const pop = () => document.querySelector('.quote-pop') as HTMLElement | null;
const quoteBar = () => document.querySelector('.quote-bar') as HTMLElement | null;

/** The message row whose own body text (not a quote card) contains the given text. */
const findRow = (text: string) =>
  waitFor(() => {
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[data-mid]'));
    const row = rows.find((r) => r.querySelector('.script-text, .pv-text')?.textContent?.includes(text));
    if (!row) throw new Error(`no message row with text: ${text}`);
    return row;
  });

const touch = (el: Element, x = 60, y = 120) => fireEvent.touchStart(el, { touches: [{ identifier: 1, clientX: x, clientY: y }] });
const touchMove = (el: Element, x: number, y: number) =>
  fireEvent.touchMove(el, { touches: [{ identifier: 1, clientX: x, clientY: y }] });
const touchEnd = (el: Element, x = 60, y = 120) =>
  fireEvent.touchEnd(el, { touches: [], changedTouches: [{ identifier: 1, clientX: x, clientY: y }] });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Touch long-press quote (S125 #34)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    resetAttachmentDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('holding a finger on a message pops up 「引用」, and picking it fills the quote bar without sending', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'lp-src', '长按这一句来引用', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await findRow('长按这一句来引用');
    const body = row.querySelector('.script-text') as HTMLElement;
    const before = svc.store.get('tellurion')!.length;

    touch(body);
    await waitFor(() => expect(pop()).toBeTruthy(), { timeout: LONG_PRESS_MS + 1000 });
    expect(within(pop()!).getByRole('menuitem', { name: '引用' })).toBeTruthy();

    // Lifting the finger keeps the button up so the reader can tap it.
    touchEnd(body);
    expect(pop()).toBeTruthy();

    fireEvent.click(within(pop()!).getByRole('menuitem', { name: '引用' }));
    await waitFor(() => expect(quoteBar()).toBeTruthy());
    expect(within(quoteBar()!).getByText('回复 小克')).toBeTruthy();
    expect(within(quoteBar()!).getByText('长按这一句来引用')).toBeTruthy();
    expect(pop()).toBeNull();

    // Nothing was sent by quoting: no new message, composer still empty.
    await wait(60);
    expect(svc.store.get('tellurion')!.length).toBe(before);
    expect(box().value).toBe('');
  }, 10000);

  it('a short tap (finger lifted before the hold finishes) does not pop the button', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'lp-tap', '只是点一下', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await findRow('只是点一下');
    const body = row.querySelector('.script-text') as HTMLElement;

    touch(body);
    touchEnd(body);
    await wait(LONG_PRESS_MS + 150);
    expect(pop()).toBeNull();
  }, 10000);

  it('moving the finger further than the slop (scrolling) cancels the press', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'lp-move', '滑动时会取消', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await findRow('滑动时会取消');
    const body = row.querySelector('.script-text') as HTMLElement;

    touch(body, 60, 120);
    touchMove(body, 60 + LONG_PRESS_MOVE_PX + 10, 120);
    await wait(LONG_PRESS_MS + 150);
    expect(pop()).toBeNull();
  }, 10000);

  it('rows without a quote button (summaries) do not pop up the quote action', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    // Summaries are opt-in in the demo seed; they render as a summary card and have no .msg-act.
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime(), { summaries: true });
    setServiceBridge(svc);
    ui();
    const summary = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-mid] .script-summary');
      if (!el) throw new Error('no summary card yet');
      return el;
    });

    touch(summary);
    await wait(LONG_PRESS_MS + 150);
    expect(pop()).toBeNull();
  }, 10000);

  it('touching a button inside a message keeps its normal tap (no long-press popup)', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'lp-btn', '按钮上的触碰不算长按', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await findRow('按钮上的触碰不算长按');
    const btn = within(row).getByRole('button', { name: '引用' });

    touch(btn);
    await wait(LONG_PRESS_MS + 150);
    expect(pop()).toBeNull();
  }, 10000);

  it('tapping somewhere else closes the popped button', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    svc.writeMessage('tellurion', 'lp-out', '点别处就关掉', 'desktop', { id: 'claude', name: '小克' });
    ui();
    const row = await findRow('点别处就关掉');
    const body = row.querySelector('.script-text') as HTMLElement;

    touch(body);
    await waitFor(() => expect(pop()).toBeTruthy(), { timeout: LONG_PRESS_MS + 1000 });
    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(pop()).toBeNull());
  }, 10000);
});
