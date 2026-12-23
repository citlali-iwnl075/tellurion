// S181 (#20): file-collision notices on the team screen — the amber dot on the 提交 tab
// and the banner that only appears for collisions that show up after the channel is open,
// once per group (file + partners) and never again after it has been shown or dismissed.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { refreshCollaboration } from '@/lib/collaboration';
import { COLLISION_SEEN_KEY, collisionGroupKey } from '@/lib/collisionSeen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import type { FileCollision } from '../../protocol/index';

let svc: MemoryService;
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
};
const ui = async () => {
  const r = render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
  await flush();
  return r;
};
const coll = (path: string, minutesAgo = 2, partnerIds = ['claude', 'codex']): FileCollision => ({ path, partnerIds, minutesAgo, editedAt: 0 });
const setCollisions = (list: FileCollision[]) => {
  svc.collab.get('tellurion')!.collisions = list;
  refreshCollaboration();
};
const banner = () => document.querySelector('.collision-banner') as HTMLElement | null;
const bannerText = () => document.querySelector('.collision-banner-text')?.textContent ?? '';
const dots = () => document.querySelectorAll('.dtab-warn');
const storedKeys = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(COLLISION_SEEN_KEY) ?? '{}').tellurion ?? [];
  } catch {
    return [];
  }
};

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  resetDrafts();
  setServiceBridge(undefined);
});

describe('collision notice (S181)', () => {
  it('marks the 提交 tab for collisions already present on open, without a banner, and remembers them', async () => {
    svc.collab.get('tellurion')!.collisions = [coll('src/app.ts')];
    await ui();
    // Both tab bars (phone bar + drawer tabs) carry the dot; the tab name itself stays plain "提交".
    await waitFor(() => expect(dots().length).toBeGreaterThan(0));
    expect(Array.from(dots()).every((d) => d.getAttribute('title') === '1 个文件被几位伙伴同时改过')).toBe(true);
    expect(screen.getAllByRole('tab', { name: '提交' }).length).toBeGreaterThan(0);
    expect(banner()).toBeNull();
    expect(document.body.textContent).not.toContain('几位伙伴在 30 分钟内都改了');
    // Remembered on this machine so a later refresh does not start announcing it.
    expect(storedKeys()).toContain(collisionGroupKey(coll('src/app.ts')));
  });

  it('shows a plain-language banner when a new collision arrives, joins several paths and never duplicates one', async () => {
    await ui();
    await screen.findAllByRole('tab', { name: '提交' });
    expect(banner()).toBeNull();
    expect(dots()).toHaveLength(0);

    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(banner()!.getAttribute('role')).toBe('status');
    expect(bannerText()).toBe('只看得到本频道的改档。几位伙伴在 30 分钟内都改了 src/app.ts');
    expect(document.body.textContent).not.toContain('撞档');
    expect(dots()[0].getAttribute('title')).toBe('1 个文件被几位伙伴同时改过');
    expect(storedKeys()).toContain('src/app.ts|claude,codex');

    // Refreshing with the same paths neither repeats the text nor clears the banner.
    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(bannerText()).not.toContain('src/app.ts、src/app.ts'));
    expect(bannerText()).toBe('只看得到本频道的改档。几位伙伴在 30 分钟内都改了 src/app.ts');

    // A second new path is joined with the locale separator.
    act(() => setCollisions([coll('src/app.ts'), coll('docs/plan.md', 8)]));
    await waitFor(() => expect(bannerText()).toContain('docs/plan.md'));
    expect(bannerText()).toBe('只看得到本频道的改档。几位伙伴在 30 分钟内都改了 src/app.ts、docs/plan.md');
    expect(Array.from(dots()).every((d) => d.getAttribute('title') === '2 个文件被几位伙伴同时改过')).toBe(true);
  });

  it('jumps to the 提交 tab from the banner and clears the banner, keeping the dot', async () => {
    await ui();
    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(banner()).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '看提交' }));
    await waitFor(() => expect(banner()).toBeNull());
    await waitFor(() => expect(document.querySelector('.collision-card')).toBeTruthy());
    expect(document.querySelector('.collision-card')!.textContent).toContain('几位伙伴改了同一个文件');
    expect(document.querySelector('.collision-card')!.textContent).toContain('src/app.ts：Claude、Codex 在 30 分钟内都改过');
    expect(dots().length).toBeGreaterThan(0);
  });

  it('dismisses the banner with its close button while the tab dot stays', async () => {
    await ui();
    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(banner()).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '关闭提醒' }));
    await waitFor(() => expect(banner()).toBeNull());
    expect(dots().length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('几位伙伴在 30 分钟内都改了');

    // A collision that arrives later brings the banner back — with only the new path.
    act(() => setCollisions([coll('src/app.ts'), coll('src/lib/x.ts', 1)]));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(bannerText()).toBe('只看得到本频道的改档。几位伙伴在 30 分钟内都改了 src/lib/x.ts');
  });

  it('announces a group only once: refreshing, resolving and reopening do not bring it back', async () => {
    const first = await ui();
    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(banner()).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '关闭提醒' }));
    await waitFor(() => expect(banner()).toBeNull());

    // The collision clears (resolved / window passed), then the same group shows up again.
    act(() => setCollisions([]));
    await waitFor(() => expect(dots()).toHaveLength(0));
    act(() => setCollisions([coll('src/app.ts', 1)]));
    await waitFor(() => expect(dots().length).toBeGreaterThan(0));
    expect(banner()).toBeNull();

    // Reloading the app: same collision still present, still no banner.
    first.unmount();
    await ui();
    await waitFor(() => expect(dots().length).toBeGreaterThan(0));
    expect(banner()).toBeNull();
    expect(storedKeys()).toContain('src/app.ts|claude,codex');
  });

  it('treats the same file with a different partner as a new group', async () => {
    await ui();
    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(banner()).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '关闭提醒' }));
    await waitFor(() => expect(banner()).toBeNull());

    act(() => setCollisions([coll('src/app.ts', 1, ['claude', 'gemini'])]));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(bannerText()).toBe('只看得到本频道的改档。几位伙伴在 30 分钟内都改了 src/app.ts');
    expect(storedKeys()).toEqual(expect.arrayContaining(['src/app.ts|claude,codex', 'src/app.ts|claude,gemini']));
  });

  it('announces only the new path when a refresh also still lists collisions that were there at open', async () => {
    svc.collab.get('tellurion')!.collisions = [coll('src/app.ts')];
    await ui();
    await waitFor(() => expect(dots().length).toBeGreaterThan(0));
    expect(banner()).toBeNull();

    act(() => setCollisions([coll('src/app.ts'), coll('src/lib/new.ts', 1)]));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(bannerText()).toBe('只看得到本频道的改档。几位伙伴在 30 分钟内都改了 src/lib/new.ts');
  });

  it('ignores a corrupted local record and still announces a new group', async () => {
    localStorage.setItem(COLLISION_SEEN_KEY, '{not json');
    await ui();
    act(() => setCollisions([coll('src/app.ts')]));
    await waitFor(() => expect(banner()).toBeTruthy());
    expect(storedKeys()).toContain('src/app.ts|claude,codex');
  });
});
