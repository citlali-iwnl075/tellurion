import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';

/**
 * S111 长聊天室：滚动位置与跟随行为。
 *
 * jsdom 没有真实排版，这里在 Element.prototype 上装一个简单的假布局：
 * 每则消息固定 ROW 像素高，顶部提示条 TOP 像素，可视区 CLIENT 像素。
 * 这样 scrollHeight / clientHeight / scrollTop 就会随 DOM 行数变化，
 * 可以验证「往上载入更早的一页后，阅读位置不跳」以及「在底部自动跟随」。
 */

const ROW = 100;
const TOP = 16;
const CLIENT = 500;
const JUMP_TEXT = '有新消息 · 跳到最新';

let svc: MemoryService;
let saved: PropertyDescriptor | undefined;
let savedClient: PropertyDescriptor | undefined;
let savedTop: PropertyDescriptor | undefined;
const tops = new WeakMap<Element, number>();

const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const feed = () => document.querySelector<HTMLElement>('.script-feed')!;
const jump = () => document.querySelector<HTMLButtonElement>('.feed-jump');
const rows = () => document.querySelectorAll('.script-feed .msg-row').length;

const installFakeLayout = () => {
  saved = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
  savedClient = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
  savedTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  const isFeed = (el: Element) => el.classList.contains('script-feed');
  Object.defineProperty(Element.prototype, 'scrollHeight', {
    configurable: true,
    get(this: Element) {
      return isFeed(this) ? this.querySelectorAll('.msg-row').length * ROW + TOP : 0;
    },
  });
  Object.defineProperty(Element.prototype, 'clientHeight', {
    configurable: true,
    get(this: Element) {
      return isFeed(this) ? CLIENT : 0;
    },
  });
  Object.defineProperty(Element.prototype, 'scrollTop', {
    configurable: true,
    get(this: Element) {
      return tops.get(this) ?? 0;
    },
    set(this: Element, v: number) {
      tops.set(this, v);
    },
  });
};

const restoreFakeLayout = () => {
  if (saved) Object.defineProperty(Element.prototype, 'scrollHeight', saved);
  else delete (Element.prototype as { scrollHeight?: unknown }).scrollHeight;
  if (savedClient) Object.defineProperty(Element.prototype, 'clientHeight', savedClient);
  else delete (Element.prototype as { clientHeight?: unknown }).clientHeight;
  if (savedTop) Object.defineProperty(Element.prototype, 'scrollTop', savedTop);
  else delete (Element.prototype as { scrollTop?: unknown }).scrollTop;
};

/** Fill a channel with enough messages that the newest page (50) has older pages behind it. */
const seed = (channelId: string, count: number) => {
  const base = new Date(2026, 11, 17, 2, 0).getTime();
  for (let i = 0; i < count; i++) {
    svc.writeMessage(
      channelId,
      `long-seed-${channelId}-${i}`,
      `较早的长室讯息 ${i}`,
      'desktop',
      { id: 'gemini', name: 'gemini' },
      base + i * 1000,
    );
  }
};

const scrollUpTo = (el: HTMLElement, top: number) => {
  el.scrollTop = top;
  fireEvent.scroll(el);
};

describe('S111 长聊天室滚动：往上载入更早不跳、底部自动跟随、新讯息按钮', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    installFakeLayout();
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    restoreFakeLayout();
    vi.restoreAllMocks();
  });

  it('往上滑到顶载入更早的一页：保持阅读位置，不被拉回顶部也不出现新讯息按钮', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    seed('tellurion', 130);
    ui();
    await waitFor(() => expect(rows()).toBe(50));

    const el = feed();
    // 首屏载入后在底部。
    expect(el.scrollTop).toBe(el.scrollHeight);
    const before = el.scrollHeight;
    const oldestSeq = document.querySelector('.script-feed .msg-row')!.getAttribute('data-seq');

    // 用户滑到最顶：触发载入更早的一页。
    scrollUpTo(el, 0);
    await waitFor(() => expect(rows()).toBe(100));

    // 上面多了 50 行（5000px）：scrollTop 应该跟着往下移同样的高度，视线停在原本那则讯息上。
    const added = el.scrollHeight - before;
    expect(added).toBe(50 * ROW);
    expect(el.scrollTop).toBe(added);
    // 原先看到的第一则讯息现在排在新载入的 50 则之后，仍留在画面上方。
    const after = document.querySelectorAll('.script-feed .msg-row');
    expect(after[0]!.getAttribute('data-seq')).not.toBe(oldestSeq);
    expect(after[50]!.getAttribute('data-seq')).toBe(oldestSeq);
    // 补历史不是新讯息：不应该弹出「新消息」按钮。
    expect(jump()).toBeNull();
  });

  it('已经在最底下时新讯息自动跟随到底', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    seed('tellurion', 130);
    ui();
    await waitFor(() => expect(rows()).toBe(50));
    const el = feed();
    expect(el.scrollTop).toBe(el.scrollHeight);

    act(() => {
      svc.writeMessage('tellurion', 'long-new-1', '长室底部的新讯息', 'desktop', { id: 'claude', name: 'claude' });
    });
    await screen.findByText('长室底部的新讯息');
    await waitFor(() => expect(rows()).toBe(51));
    expect(el.scrollTop).toBe(el.scrollHeight);
    expect(jump()).toBeNull();
  });

  it('用户往上看旧讯息时新讯息不把人拉回底部，而是出现「有新消息」按钮', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    seed('tellurion', 130);
    ui();
    await waitFor(() => expect(rows()).toBe(50));
    const el = feed();

    // 停在中间偏上的位置看旧讯息（距底部远超 STICK）。
    scrollUpTo(el, 1500);
    const stay = el.scrollTop;

    act(() => {
      svc.writeMessage('tellurion', 'long-new-2', '长室上方来的新讯息', 'desktop', { id: 'claude', name: 'claude' });
    });
    await screen.findByText('长室上方来的新讯息');
    await waitFor(() => expect(jump()).not.toBeNull());
    expect(jump()!.textContent).toBe(JUMP_TEXT);
    // 不被拉回底部。
    expect(el.scrollTop).toBe(stay);
  });

  it('点「有新消息」按钮回到最底部，按钮消失', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    seed('tellurion', 130);
    ui();
    await waitFor(() => expect(rows()).toBe(50));
    const el = feed();

    scrollUpTo(el, 1500);
    act(() => {
      svc.writeMessage('tellurion', 'long-new-3', '长室等待跳转的新讯息', 'desktop', { id: 'claude', name: 'claude' });
    });
    await screen.findByText('长室等待跳转的新讯息');
    await waitFor(() => expect(jump()).not.toBeNull());

    fireEvent.click(jump()!);
    await waitFor(() => expect(jump()).toBeNull());
    expect(el.scrollTop).toBe(el.scrollHeight);
  });

  it('往上载入更早一页之后，在底部附近收到新讯息仍然正确处理（书签不会错位）', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    seed('tellurion', 130);
    ui();
    await waitFor(() => expect(rows()).toBe(50));
    const el = feed();

    // 第一次载入更早的一页。
    scrollUpTo(el, 0);
    await waitFor(() => expect(rows()).toBe(100));
    expect(el.scrollTop).toBe(50 * ROW);

    // 滑回底部并让下面滚动事件把「在底部」状态更新回来。
    el.scrollTop = el.scrollHeight;
    fireEvent.scroll(el);
    act(() => {
      svc.writeMessage('tellurion', 'long-new-4', '长室第二轮新讯息', 'desktop', { id: 'claude', name: 'claude' });
    });
    await screen.findByText('长室第二轮新讯息');
    await waitFor(() => expect(rows()).toBe(101));
    expect(el.scrollTop).toBe(el.scrollHeight);
    expect(jump()).toBeNull();
  });

  it('S427 往上读旧消息失败：列表顶端说没读到并可重试，已读消息与滚动位置不动；重试成功后接回旧页', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    seed('tellurion', 130);
    const spy = vi.spyOn(svc, 'messages');
    ui();
    await waitFor(() => expect(rows()).toBe(50));

    const el = feed();
    const before = el.scrollHeight;
    const oldestSeq = document.querySelector('.script-feed .msg-row')!.getAttribute('data-seq');

    // 第二次读（往上翻页）失败。
    spy.mockRejectedValueOnce(new Error('boom'));
    scrollUpTo(el, 40);
    await waitFor(() => expect(within(el).getByRole('alert').textContent).toBe('没读到更早的消息'));
    // 已经读到的消息与滚动位置都没有动。
    expect(rows()).toBe(50);
    expect(el.scrollHeight).toBe(before);
    expect(el.scrollTop).toBe(40);
    expect(document.querySelector('.script-feed .msg-row')!.getAttribute('data-seq')).toBe(oldestSeq);

    // 按「重试」：这一页读回来了，视线仍停在原本那则讯息上。
    fireEvent.click(within(el).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(rows()).toBe(100));
    expect(within(el).queryByRole('alert')).toBeNull();
    const after = document.querySelectorAll('.script-feed .msg-row');
    expect(after[50]!.getAttribute('data-seq')).toBe(oldestSeq);
    expect(el.scrollTop).toBe(40 + (el.scrollHeight - before));
  });
});
