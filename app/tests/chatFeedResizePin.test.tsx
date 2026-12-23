// S117: after a view switch remounts the chat room feed, its box can shrink a frame later (the
// composer settles); a feed that is pinned to the newest message must re-pin instead of leaving the
// last message cut off. A reader who scrolled away keeps their position.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

const SCROLL_H = 3470;
let feedH = 773;
let svc: MemoryService;
let offNav: () => void;

class FakeRO {
  static instances: FakeRO[] = [];
  targets = new Set<Element>();
  constructor(private cb: ResizeObserverCallback) {
    FakeRO.instances.push(this);
  }
  observe(t: Element) {
    this.targets.add(t);
  }
  unobserve(t: Element) {
    this.targets.delete(t);
  }
  disconnect() {
    this.targets.clear();
  }
  fire() {
    if (this.targets.size > 0) this.cb([], this as unknown as ResizeObserver);
  }
}

const prevRO = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
const prevClient = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
const prevScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  // Keep this fixed-height fixture below the virtual-list threshold.
  for (const ch of svc.channelList) if (ch.kind === 'direct') svc.store.set(ch.id, []);
  setServiceBridge(svc);
  localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
  offNav = onNavigateRequest(() => {});
  feedH = 773;
  FakeRO.instances = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeRO;
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains('script-feed') ? feedH : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList?.contains('script-feed') ? SCROLL_H : 0;
    },
  });
});

afterEach(() => {
  cleanup();
  offNav();
  setServiceBridge(undefined);
  if (prevRO === undefined) delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  else (globalThis as { ResizeObserver?: unknown }).ResizeObserver = prevRO;
  if (prevClient) Object.defineProperty(HTMLElement.prototype, 'clientHeight', prevClient);
  if (prevScroll) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', prevScroll);
});

const feedEl = () => document.querySelector('.script-feed') as HTMLElement;
const feedRO = () => FakeRO.instances.find((r) => r.targets.has(feedEl()));

describe('S117 chat feed stays pinned when its box shrinks', () => {
  it('re-pins to the newest message when the feed height changes while at the bottom', async () => {
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText(/后端第一版已提交/);
    const feed = feedEl();
    expect(feed.scrollTop).toBe(SCROLL_H);
    const ro = feedRO();
    expect(ro).toBeTruthy();

    // The composer finishes laying out a frame later: the feed box shrinks and the browser clamps
    // scrollTop, leaving a gap above the newest message.
    feedH = 742;
    feed.scrollTop = SCROLL_H - 30;
    ro!.fire();
    expect(feed.scrollTop).toBe(SCROLL_H);
  });

  it('keeps the position of a reader who scrolled away from the newest message', async () => {
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText(/后端第一版已提交/);
    const feed = feedEl();
    feed.scrollTop = 100;
    fireEvent.scroll(feed);
    const ro = feedRO();
    expect(ro).toBeTruthy();

    feedH = 742;
    ro!.fire();
    expect(feed.scrollTop).toBe(100);
  });
});
