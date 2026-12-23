import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { AwaySummaryCard } from '@/components/AwaySummaryCard';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import {
  AWAY_HEARTBEAT_MS,
  AWAY_MIN_MS,
  AWAY_SEEN_PREFIX,
  seenKey,
  type AwaySummary,
} from '@/lib/awaySummary';

type Locale = 'zh-CN' | 'zh-TW' | 'en' | 'ja';

const SAMPLE: AwaySummary = {
  speakers: [
    { id: 'claude', name: '小克', count: 3, plus: false },
    { id: 'codex', name: '龙娘', count: 2, plus: false },
  ],
  extraSpeakers: 0,
  messageCount: 5,
  submissions: 2,
  asks: 1,
};

function renderCard(
  summary: AwaySummary,
  locale: Locale = 'zh-CN',
  onViewSubmissions: () => void = () => {},
  onDismiss: () => void = () => {},
) {
  return render(
    <I18nProvider locale={locale}>
      <AwaySummaryCard summary={summary} onViewSubmissions={onViewSubmissions} onDismiss={onDismiss} />
    </I18nProvider>,
  );
}

describe('AwaySummaryCard (component)', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the title, the speaker line, both counters and the two buttons', () => {
    const onView = vi.fn();
    const onDismiss = vi.fn();
    const { container } = renderCard(SAMPLE, 'zh-CN', onView, onDismiss);
    expect(screen.getByText('你离开期间')).toBeTruthy();
    expect(screen.getByText('小克 3 条、龙娘 2 条')).toBeTruthy();
    expect(screen.getByText('2 份提交等你验收')).toBeTruthy();
    expect(screen.getByText('1 个审批或提问等你回复')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '看提交' }));
    expect(onView).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    // No subtitle, no explanation text, no emoji.
    expect(container.textContent ?? '').not.toMatch(/离开了|分钟/);
    expect(container.textContent ?? '').not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}]/u);
  });

  it('appends "，还有 N 人" and the + marker on the busiest speaker', () => {
    const cut: AwaySummary = {
      speakers: [
        { id: 'claude', name: '小克', count: 50, plus: true },
        { id: 'codex', name: '龙娘', count: 12, plus: false },
        { id: 'gemini', name: '哈基米', count: 4, plus: false },
      ],
      extraSpeakers: 2,
      messageCount: 66,
      submissions: 0,
      asks: 0,
    };
    renderCard(cut);
    expect(screen.getByText('小克 50+ 条、龙娘 12 条、哈基米 4 条，还有 2 人')).toBeTruthy();
    expect(screen.queryByText(/份提交等你验收/)).toBeNull();
    expect(screen.queryByText(/个审批或提问等你回复/)).toBeNull();
    expect(screen.queryByRole('button', { name: '看提交' })).toBeNull();
    expect(screen.getByRole('button', { name: '知道了' })).toBeTruthy();
  });

  it('hides the message line when nobody spoke and hides "看提交" without submissions', () => {
    const noTalk: AwaySummary = {
      speakers: [],
      extraSpeakers: 0,
      messageCount: 0,
      submissions: 1,
      asks: 0,
    };
    const { container } = renderCard(noTalk);
    expect(container.querySelector('.away-card-messages')).toBeNull();
    expect(screen.getByText('1 份提交等你验收')).toBeTruthy();
    expect(screen.queryByText(/个审批或提问等你回复/)).toBeNull();
    expect(screen.getByRole('button', { name: '看提交' })).toBeTruthy();
    cleanup();

    const onlyAsks: AwaySummary = {
      speakers: [],
      extraSpeakers: 0,
      messageCount: 0,
      submissions: 0,
      asks: 3,
    };
    renderCard(onlyAsks);
    expect(screen.getByText('3 个审批或提问等你回复')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '看提交' })).toBeNull();
  });

  it.each([
    {
      locale: 'zh-TW' as Locale,
      title: '你離開期間',
      line: '小克 3 則、龙娘 2 則',
      submissions: '2 份提交等你驗收',
      asks: '1 個審批或提問等你回覆',
      view: '看提交',
      dismiss: '知道了',
    },
    {
      locale: 'en' as Locale,
      title: 'While you were away',
      line: '3 from 小克, 2 from 龙娘',
      submissions: 'Submissions to review: 2',
      asks: 'Approvals or questions for you: 1',
      view: 'View submissions',
      dismiss: 'Got it',
    },
    {
      locale: 'ja' as Locale,
      title: '離席中にあったこと',
      line: '小克 3 件、龙娘 2 件',
      submissions: '2 件の提出物が確認待ちです',
      asks: '1 件の承認・質問が返答待ちです',
      view: '提出物を見る',
      dismiss: 'わかりました',
    },
  ])('is fully translated for $locale', (c) => {
    renderCard(SAMPLE, c.locale);
    expect(screen.getByText(c.title)).toBeTruthy();
    expect(screen.getByText(c.line)).toBeTruthy();
    expect(screen.getByText(c.submissions)).toBeTruthy();
    expect(screen.getByText(c.asks)).toBeTruthy();
    expect(screen.getByRole('button', { name: c.view })).toBeTruthy();
    expect(screen.getByRole('button', { name: c.dismiss })).toBeTruthy();
    expect(screen.queryByText(/team\.away\./)).toBeNull();
    expect(screen.queryByText(/\{\{/)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Integration with TeamScreen + the demo service.
// ---------------------------------------------------------------------------

const DEMO_NOW = new Date(2026, 11, 17, 1, 30).getTime();
const MIN = 60_000;
const TEAM_SEEN_KEY = 'tellurion.teamSeen.tellurion';
const CURRENT_ASKS = ['a:ap-1', 'q:q-1'];

let svc: MemoryService;
let clock = 0;
let visibility: DocumentVisibilityState = 'visible';

function renderTeam() {
  localStorage.setItem('tellurion.currentTeam', 'tellurion');
  return render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );
}

function seen(): { v: number; at: number; asks: string[] } | null {
  const raw = localStorage.getItem(TEAM_SEEN_KEY);
  return raw ? (JSON.parse(raw) as { v: number; at: number; asks: string[] }) : null;
}

function seedSeen(at: number, asks: string[] = CURRENT_ASKS) {
  localStorage.setItem(TEAM_SEEN_KEY, JSON.stringify({ v: 1, at, asks }));
}

const cardEl = () => document.querySelector('.away-card') as HTMLElement | null;

async function feedReady() {
  await screen.findByText(/后端第一版已提交/);
}

function blur() {
  act(() => {
    window.dispatchEvent(new Event('blur'));
  });
}

function focus() {
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
}

describe('TeamScreen away summary card', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    delete document.documentElement.dataset.device;
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    clock = DEMO_NOW + 5 * MIN;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    svc = createDemoService(DEMO_NOW);
    setServiceBridge(svc);
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
    Reflect.deleteProperty(document, 'visibilityState');
    delete document.documentElement.dataset.device;
  });

  it('records a per-team baseline on the first visit and shows no card', async () => {
    renderTeam();
    await feedReady();
    await waitFor(() => {
      const s = seen();
      expect(s).not.toBeNull();
      expect(s!.at).toBe(clock);
      expect(s!.asks).toEqual(CURRENT_ASKS);
    });
    expect(seenKey('tellurion')).toBe(`${AWAY_SEEN_PREFIX}tellurion`);
    expect(cardEl()).toBeNull();
    expect(screen.queryByText('你离开期间')).toBeNull();
  });

  it('shows who spoke and how many pending asks arrived while away, without a submissions row', async () => {
    seedSeen(clock - 20 * MIN, []);
    renderTeam();
    await feedReady();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    expect(card).not.toBeNull();
    const scoped = within(card);
    const line = card.querySelector('.away-card-messages')?.textContent ?? '';
    expect(line).toMatch(/DeepSeek 1 条、Codex 1 条|Codex 1 条、DeepSeek 1 条/);
    expect(line).not.toContain('+');
    expect(scoped.getByText('2 个审批或提问等你回复')).toBeTruthy();
    expect(scoped.queryByText(/份提交等你验收/)).toBeNull();
    expect(scoped.queryByRole('button', { name: '看提交' })).toBeNull();
    expect(scoped.getByRole('button', { name: '知道了' })).toBeTruthy();
    await waitFor(() => {
      const s = seen();
      expect(s!.at).toBe(clock);
      expect(s!.asks).toEqual(CURRENT_ASKS);
    });
  });

  it('shows a pending submission with a 看提交 button when it was submitted while away', async () => {
    seedSeen(clock - 85 * MIN, CURRENT_ASKS);
    renderTeam();
    await feedReady();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    const scoped = within(card);
    const line = card.querySelector('.away-card-messages')?.textContent ?? '';
    expect(line).toMatch(/Codex 3 条/);
    expect(line).toMatch(/，还有 1 人/);
    expect(line).not.toContain('+');
    expect(scoped.getByText('1 份提交等你验收')).toBeTruthy();
    expect(scoped.queryByText(/个审批或提问等你回复/)).toBeNull();
    expect(scoped.getByRole('button', { name: '看提交' })).toBeTruthy();
    expect(scoped.getByRole('button', { name: '知道了' })).toBeTruthy();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
      expect(seen()!.asks).toEqual(CURRENT_ASKS);
    });
  });

  it('marks the busiest speaker with + when every loaded message is newer than last seen', async () => {
    seedSeen(clock - 24 * 60 * MIN, CURRENT_ASKS);
    renderTeam();
    await feedReady();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    const scoped = within(card);
    const line = card.querySelector('.away-card-messages')?.textContent ?? '';
    expect(line).toMatch(/Codex 11\+ 条/);
    expect(line).toMatch(/，还有 1 人/);
    expect(scoped.getByText('1 份提交等你验收')).toBeTruthy();
    expect(scoped.queryByText(/个审批或提问等你回复/)).toBeNull();
  });

  it('does not show a card when less than 15 minutes passed', async () => {
    seedSeen(clock - 10 * MIN, CURRENT_ASKS);
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    expect(cardEl()).toBeNull();
  });

  it('does not show a card when nothing happened while away, and refreshes the baseline', async () => {
    clock = DEMO_NOW + 30 * MIN;
    seedSeen(clock - 26 * MIN, CURRENT_ASKS);
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    // Decide ran (baseline moved to now) and still showed nothing.
    expect(cardEl()).toBeNull();
    expect(AWAY_MIN_MS).toBe(15 * MIN);
  });

  it('dismisses the card and does not show it again for the same absence', async () => {
    seedSeen(clock - 20 * MIN, []);
    const first = renderTeam();
    await feedReady();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '知道了' }));
    expect(cardEl()).toBeNull();
    expect(seen()!.at).toBe(clock);

    // Brief switch away and back (2 minutes): the card must stay hidden.
    blur();
    clock += 2 * MIN;
    focus();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    expect(cardEl()).toBeNull();

    // Re-mounting the screen within the same absence must not bring it back either.
    first.unmount();
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    expect(cardEl()).toBeNull();
  });

  it('shows the card again for a later absence, counting only what happened after the last one', async () => {
    seedSeen(clock - 20 * MIN, []);
    renderTeam();
    await feedReady();
    await screen.findByText('你离开期间');
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(cardEl()).toBeNull();
    const consumedAt = seen()!.at;

    blur();
    clock += 16 * MIN;
    svc.writeMessage('tellurion', 'away-second', '第二次离开时的消息', 'desktop', { id: 'claude', name: 'claude' }, clock);
    await screen.findByText('第二次离开时的消息');
    focus();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    expect(card.querySelector('.away-card-messages')?.textContent).toBe('Claude 1 条');
    expect(card.textContent).not.toContain('份提交');
    expect(card.textContent).not.toContain('审批或提问');
    expect(seen()!.at).toBe(clock);
    expect(seen()!.at).toBeGreaterThan(consumedAt);
  });

  it('shows the card after blur → 16 minutes → focus with a new message', async () => {
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    blur();
    expect(seen()!.at).toBe(clock);
    clock += 16 * MIN;
    svc.writeMessage('tellurion', 'away-1', '离开期间的新消息', 'desktop', { id: 'claude', name: 'claude' }, clock);
    await screen.findByText('离开期间的新消息');
    focus();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    expect(card.querySelector('.away-card-messages')?.textContent).toBe('Claude 1 条');
    expect(within(card).queryByText(/份提交等你验收/)).toBeNull();
    expect(within(card).queryByText(/个审批或提问等你回复/)).toBeNull();
    expect(seen()!.at).toBe(clock);
  });

  it('shows the card after the tab was hidden → 16 minutes → visible again', async () => {
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(seen()!.at).toBe(clock);
    clock += 16 * MIN;
    svc.writeMessage('tellurion', 'away-hidden', '切到别的分页时的消息', 'desktop', { id: 'codex', name: 'codex' }, clock);
    await screen.findByText('切到别的分页时的消息');
    visibility = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const title = await screen.findByText('你离开期间');
    expect(title.closest('.away-card')?.querySelector('.away-card-messages')?.textContent).toBe('Codex 1 条');
  });

  it('keeps the last-seen timestamp fresh with a 30 second heartbeat while looking at the team', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    const heartbeat = spy.mock.calls.filter((c) => c[1] === AWAY_HEARTBEAT_MS);
    expect(heartbeat.length).toBeGreaterThanOrEqual(1);
    clock += 30_000;
    act(() => {
      for (const call of heartbeat) {
        if (typeof call[0] === 'function') (call[0] as () => void)();
      }
    });
    expect(seen()!.at).toBe(clock);
    expect(seen()!.asks).toEqual(CURRENT_ASKS);
  });

  it('opens the submissions drawer tab and hides the card when 看提交 is clicked', async () => {
    seedSeen(clock - 85 * MIN, CURRENT_ASKS);
    renderTeam();
    await feedReady();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '看提交' }));
    expect(cardEl()).toBeNull();
    const drawer = document.querySelector('.team-drawer') as HTMLElement;
    const tab = within(drawer).getByRole('tab', { name: /提交/ });
    expect(tab.getAttribute('aria-selected')).toBe('true');
  });

  it('on phones, 看提交 switches the phone tab to submissions, and leaving the feed tab counts as away', async () => {
    document.documentElement.dataset.device = 'phone';
    seedSeen(clock - 85 * MIN, CURRENT_ASKS);
    renderTeam();
    await feedReady();
    const title = await screen.findByText('你离开期间');
    const card = title.closest('.away-card') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: '看提交' }));
    const bar = document.querySelector('.phone-drawer-bar') as HTMLElement;
    expect(within(bar).getByRole('tab', { name: '提交' }).getAttribute('aria-selected')).toBe('true');
    expect(document.querySelector('.team-layout')?.className).toContain('phone-drawer-open');
    expect(cardEl()).toBeNull();

    // Go to a phone tab that is not the feed for 16 minutes while a message arrives.
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    clock += 16 * MIN;
    svc.writeMessage('tellurion', 'away-phone', '手机在别的分页时的消息', 'desktop', { id: 'claude', name: 'claude' }, clock);
    await screen.findByText('手机在别的分页时的消息');
    fireEvent.click(within(bar).getByRole('tab', { name: '频道' }));
    const next = await screen.findByText('你离开期间');
    expect(next.closest('.away-card')?.querySelector('.away-card-messages')?.textContent).toBe('Claude 1 条');
  });

  it('keeps the heartbeat alive in the parallel view so sitting there does not count as away', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    fireEvent.click(screen.getByRole('radio', { name: '并排' }));
    expect(screen.queryByText('你离开期间')).toBeNull();

    clock += 16 * MIN;
    scopedHeartbeat(spy.mock.calls as unknown[][]);
    svc.writeMessage('tellurion', 'away-parallel', '并排期间来的消息', 'desktop', { id: 'claude', name: 'claude' }, clock);
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });

    fireEvent.click(screen.getByRole('radio', { name: '聊天室' }));
    await screen.findByText('并排期间来的消息');
    expect(cardEl()).toBeNull();
    expect(seen()!.at).toBe(clock);
  });

  it('holds a card decided while the parallel view is showing until the chat view is back', async () => {
    renderTeam();
    await feedReady();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    blur();
    clock += 16 * MIN;
    svc.writeMessage('tellurion', 'away-parallel-2', '离开时并排在显示', 'desktop', { id: 'codex', name: 'codex' }, clock);
    await screen.findByText('离开时并排在显示');
    fireEvent.click(screen.getByRole('radio', { name: '并排' }));
    focus();
    await waitFor(() => {
      expect(seen()!.at).toBe(clock);
    });
    expect(screen.queryByText('你离开期间')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '聊天室' }));
    const title = await screen.findByText('你离开期间');
    expect(title.closest('.away-card')?.querySelector('.away-card-messages')?.textContent).toBe('Codex 1 条');
  });
});

function scopedHeartbeat(calls: unknown[][]) {
  const heartbeat = calls.filter((c) => c[1] === AWAY_HEARTBEAT_MS);
  expect(heartbeat.length).toBeGreaterThanOrEqual(1);
  act(() => {
    for (const call of heartbeat) {
      if (typeof call[0] === 'function') (call[0] as () => void)();
    }
  });
}
