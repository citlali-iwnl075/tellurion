import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { FOCUS_MS } from '@/screens/team/ChatFeed';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { openHit } from '@/lib/search';
import { focusMessage, onOpenTeam, openTeam, type OpenTeamRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';

let svc: MemoryService;
let scrolled: HTMLElement[];
let scrollArgs: unknown[];
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });
const feed = () => document.querySelector<HTMLElement>('.script-feed')!;
const olderCalls = (calls: Array<number | null>) => calls.filter((b) => b !== null).length;

/** Let pending promises and React updates settle without relying on timers. */
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
  });
};

const seed = (channelId: string, count: number, start = Date.now()) => {
  let last: { channelSeq: number; text: string } | null = null;
  for (let i = 0; i < count; i++) {
    const text = `较早的讯息 ${i}`;
    const e = svc.writeMessage(channelId, `focus-seed-${channelId}-${start}-${i}`, text, 'desktop', { id: 'gemini', name: 'gemini' }, start + i * 1000);
    last = { channelSeq: e.message!.channelSeq, text };
  }
  return last!;
};

describe('Ctrl+K search hit: scroll to the message and highlight it', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    scrolled = [];
    scrollArgs = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: Element, ...args: unknown[]) {
        scrolled.push(this as HTMLElement);
        scrollArgs.push(...args);
      }),
    });
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it('opens the owning channel but stores the private view against the team id', async () => {
    svc.channelList = svc.channelList.map(c => c.teamId === 'tellurion' ? { ...c, teamId: 'legacy-id' } : c);
    ui();
    await screen.findByText(/后端第一版已提交/);
    const seen: OpenTeamRequest[] = [];
    const off = onOpenTeam(req => seen.push(req));
    try {
      act(() => { focusMessage('d-tellurion-codex', 1); });
      expect(seen).toEqual([{ channelId: 'tellurion', teamId: 'legacy-id', view: 'parallel', focus: { channelId: 'd-tellurion-codex', channelSeq: 1 } }]);
    } finally { off(); }
  });

  it('openHit carries channelId and channelSeq into the focus request', () => {
    const seen: OpenTeamRequest[] = [];
    const off = onOpenTeam((req) => seen.push(req));
    return svc.channels().then((res) => {
      const channels = res.ok ? res.data.items : [];
      let ok = false;
      act(() => {
        ok = openHit({ channelId: 'tellurion', channelSeq: 7 }, channels);
      });
      off();
      expect(ok).toBe(true);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.channelId).toBe('tellurion');
      expect(seen[0]!.focus).toEqual({ channelId: 'tellurion', channelSeq: 7 });
    });
  });

  it('target on the first page: an already-open team scrolls straight to it and highlights it', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const e = svc.writeMessage('tellurion', 'focus-new', '刚发的目标讯息', 'desktop', { id: 'claude', name: 'claude' });
    const seq = e.message!.channelSeq;
    ui();
    await screen.findByText('刚发的目标讯息');
    expect(scrolled).toHaveLength(0);

    act(() => {
      openTeam('tellurion', { focus: { channelId: 'tellurion', channelSeq: seq } });
    });
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0]!.dataset.seq).toBe(String(seq));
    expect(scrolled[0]!.textContent).toContain('刚发的目标讯息');
    expect(scrollArgs[0]).toEqual({ block: 'center' });
    await waitFor(() => expect(scrolled[0]!.classList.contains('msg-focus')).toBe(true));
  });

  it('target in an older page: loads page by page until it shows, then scrolls', async () => {
    localStorage.setItem('tellurion.currentTeam', 'physics');
    seed('physics', 130);
    const calls: Array<number | null> = [];
    const orig = svc.messages.bind(svc);
    vi.spyOn(svc, 'messages').mockImplementation((ch, before, limit) => {
      calls.push(before);
      return orig(ch, before, limit);
    });
    ui();
    await screen.findByText('较早的讯息 129');
    const before = calls.length;
    expect(olderCalls(calls)).toBe(0);

    // physics seq 1 is the seeded original message; 131 messages → 3 pages, so 2 older pages.
    act(() => {
      openTeam('physics', { focus: { channelId: 'physics', channelSeq: 1 } });
    });
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(olderCalls(calls.slice(before))).toBe(2);
    expect(scrolled[0]!.dataset.seq).toBe('1');
    expect(scrolled[0]!.textContent).toContain('会议的要点整理好了');
    expect(scrollArgs[0]).toEqual({ block: 'center' });
    expect(scrolled[0]!.classList.contains('msg-focus')).toBe(true);
  });

  it('not found: gives up quietly once there is no older page left', async () => {
    localStorage.setItem('tellurion.currentTeam', 'physics');
    seed('physics', 130);
    const calls: Array<number | null> = [];
    const orig = svc.messages.bind(svc);
    vi.spyOn(svc, 'messages').mockImplementation((ch, before, limit) => {
      calls.push(before);
      return orig(ch, before, limit);
    });
    ui();
    await screen.findByText('较早的讯息 129');
    act(() => {
      openTeam('physics', { focus: { channelId: 'physics', channelSeq: 99999 } });
    });
    await waitFor(() => expect(olderCalls(calls)).toBe(2));
    await flush();
    expect(olderCalls(calls)).toBe(2);
    expect(scrolled).toHaveLength(0);
    expect(document.querySelector('.msg-focus')).toBeNull();
    expect(screen.getByText('较早的讯息 129')).toBeTruthy();
  });

  it('gives up after 20 older pages even when more history remains', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    // Endless history that never contains the target: cheap way to exercise the 20-page cap.
    const calls: Array<number | null> = [];
    vi.spyOn(svc, 'messages').mockImplementation((_ch, before) => {
      calls.push(before);
      return Promise.resolve({ ok: true as const, data: { items: [] as never[], nextBefore: 1, seq: 0 } });
    });
    ui();
    await flush();
    act(() => {
      openTeam('tellurion', { focus: { channelId: 'tellurion', channelSeq: 999999 } });
    });
    await waitFor(() => expect(olderCalls(calls)).toBe(20), { timeout: 5000 });
    await flush();
    expect(olderCalls(calls)).toBe(20);
    expect(scrolled).toHaveLength(0);
    expect(document.querySelector('.msg-focus')).toBeNull();
  });

  it('switching from another team ignores that team’s messages and scrolls to the hit in the new team', async () => {
    localStorage.setItem('tellurion.currentTeam', 'physics');
    const e = svc.writeMessage('tellurion', 'focus-switch', '切换团队后的目标讯息', 'desktop', { id: 'claude', name: 'claude' });
    const seq = e.message!.channelSeq;
    // Seed physics past that seq so its (stale) page also holds a message with the same channelSeq.
    const last = seed('physics', seq + 5);
    ui();
    await screen.findByText(last.text);
    // physics also has a message with this channelSeq: the stale page must not be matched.
    expect(document.querySelector(`.script-feed [data-seq="${seq}"]`)).not.toBeNull();

    act(() => {
      openTeam('tellurion', { focus: { channelId: 'tellurion', channelSeq: seq } });
    });
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0]!.dataset.seq).toBe(String(seq));
    expect(scrolled[0]!.textContent).toContain('切换团队后的目标讯息');
    expect(document.querySelector('.team-top')!.textContent).toContain('官网改版');
  });

  it('the highlight fades away after about 2 seconds (fake timers)', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const e = svc.writeMessage('tellurion', 'focus-fade', '标亮两秒的讯息', 'desktop', { id: 'claude', name: 'claude' });
    const seq = e.message!.channelSeq;
    ui();
    await screen.findByText('标亮两秒的讯息');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => {
      openTeam('tellurion', { focus: { channelId: 'tellurion', channelSeq: seq } });
    });
    const node = document.querySelector<HTMLElement>(`.script-feed [data-seq="${seq}"]`)!;
    expect(node.classList.contains('msg-focus')).toBe(true);
    expect(scrolled).toHaveLength(1);

    act(() => {
      vi.advanceTimersByTime(FOCUS_MS - 50);
    });
    expect(node.classList.contains('msg-focus')).toBe(true);
    act(() => {
      vi.advanceTimersByTime(50);
    });
    expect(document.querySelector<HTMLElement>(`.script-feed [data-seq="${seq}"]`)!.classList.contains('msg-focus')).toBe(false);
  });

  it('a partner’s own thread (parallel view): openHit switches view and scrolls that column to the hit', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const dm = svc.writeMessage('d-tellurion-claude', 'focus-dm', '伙伴单独对话里的目标讯息', 'desktop', { id: 'claude', name: 'claude' });
    const dseq = dm.message!.channelSeq;
    const res = await svc.channels();
    const channels = res.ok ? res.data.items : [];
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-feed [data-seq]').length).toBeGreaterThan(0));

    act(() => {
      openHit({ channelId: 'd-tellurion-claude', channelSeq: dseq }, channels);
    });
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('伙伴单独对话里的目标讯息');
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0]!.dataset.seq).toBe(String(dseq));
    expect(claude.contains(scrolled[0]!)).toBe(true);
    expect(scrolled[0]!.classList.contains('msg-focus')).toBe(true);
  });

  it('a partner’s column loads older pages of that thread until the hit shows', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    // d-tellurion-codex already has a few seeded lines; push enough to need older pages.
    const dm = svc.writeMessage('d-tellurion-codex', 'focus-dm-old', '待找的旧讯息', 'desktop', { id: 'owner', name: 'You' });
    const targetSeq = dm.message!.channelSeq;
    // More messages after the target so it is not on the newest page: write after with earlier time.
    for (let i = 0; i < 120; i++) {
      svc.writeMessage('d-tellurion-codex', `focus-dm-later-${i}`, `后来的讯息 ${i}`, 'desktop', { id: 'owner', name: 'You' }, Date.now() + i * 1000);
    }
    // Wait: the target was written before the 120 later ones, so it is 121 back from the end (3 pages).
    const res = await svc.channels();
    const channels = res.ok ? res.data.items : [];
    ui();
    const codex = await waitFor(() => column('Codex'));
    await within(codex).findByText('后来的讯息 119');

    act(() => {
      openHit({ channelId: 'd-tellurion-codex', channelSeq: targetSeq }, channels);
    });
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0]!.dataset.seq).toBe(String(targetSeq));
    expect(scrolled[0]!.textContent).toContain('待找的旧讯息');
    expect(codex.contains(scrolled[0]!)).toBe(true);
    expect(scrolled[0]!.classList.contains('msg-focus')).toBe(true);
  });

  it('scrolling by hand stops the search and is never pulled back', async () => {
    localStorage.setItem('tellurion.currentTeam', 'physics');
    seed('physics', 130);
    const calls: Array<number | null> = [];
    const orig = svc.messages.bind(svc);
    let release: (() => void) | null = null;
    vi.spyOn(svc, 'messages').mockImplementation((ch, before, limit) => {
      calls.push(before);
      if (before !== null && !release) {
        return new Promise((resolve) => {
          release = () => resolve(orig(ch, before, limit));
        });
      }
      return orig(ch, before, limit);
    });
    ui();
    await screen.findByText('较早的讯息 129');
    act(() => {
      openTeam('physics', { focus: { channelId: 'physics', channelSeq: 1 } });
    });
    await waitFor(() => expect(release).not.toBeNull());

    const feedEl = feed();
    feedEl.scrollTop = 200;
    fireEvent.scroll(feedEl);
    act(() => release!());
    await flush();
    expect(scrolled).toHaveLength(0);
    expect(olderCalls(calls)).toBe(1);
    expect(document.querySelector('.msg-focus')).toBeNull();
  });

  it('typing in the composer stops the search and is never pulled back', async () => {
    localStorage.setItem('tellurion.currentTeam', 'physics');
    seed('physics', 130);
    const calls: Array<number | null> = [];
    const orig = svc.messages.bind(svc);
    let release: (() => void) | null = null;
    vi.spyOn(svc, 'messages').mockImplementation((ch, before, limit) => {
      calls.push(before);
      if (before !== null && !release) {
        return new Promise((resolve) => {
          release = () => resolve(orig(ch, before, limit));
        });
      }
      return orig(ch, before, limit);
    });
    ui();
    await screen.findByText('较早的讯息 129');
    act(() => {
      openTeam('physics', { focus: { channelId: 'physics', channelSeq: 1 } });
    });
    await waitFor(() => expect(release).not.toBeNull());

    const box = document.querySelector<HTMLTextAreaElement>('.team-composer textarea')!;
    fireEvent.input(box, { target: { value: '我先打字' } });
    act(() => release!());
    await flush();
    expect(scrolled).toHaveLength(0);
    expect(olderCalls(calls)).toBe(1);
    expect(document.querySelector('.msg-focus')).toBeNull();
  });
});
