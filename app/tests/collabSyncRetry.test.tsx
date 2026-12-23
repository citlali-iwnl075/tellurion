// S122: 「给你的」tab / board sync failure line + 重试 (useCollaboration retry, loadMoreBoard error).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type { Collaboration } from '../../protocol/index';
import type { Result } from '@/lib/service';
import { I18nProvider } from '@/i18n';
import { setServiceBridge } from '@/lib/service';
import { useCollaboration } from '@/lib/collaboration';
import { TeamDrawerBody } from '@/screens/team/TeamDrawer';
import { TeamScreen } from '@/screens/TeamScreen';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { PARTNERS } from '@/mock/data';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

let svc: MemoryService;
let offNav: (() => void) | null = null;
const FAIL: Result<Collaboration> = { ok: false, code: 'OFFLINE', status: 0 };

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
});

afterEach(() => {
  cleanup();
  if (offNav) offNav();
  offNav = null;
  setServiceBridge(undefined);
});

const collab = () => svc.collab.get('tellurion')!;

const wrap = (node: React.ReactNode) => render(<I18nProvider locale="zh-CN">{node}</I18nProvider>);

describe('S122 useCollaboration retry and load-more errors', () => {
  it('a failed load-more sets error, keeps the rows and the cursor; pressing load-more again retries the same cursor', async () => {
    svc.boardPage = 2;
    const original = svc.collaboration.bind(svc);
    const calls: Array<[string, string | null]> = [];
    let failMore = true;
    svc.collaboration = async (channelId, after) => {
      calls.push([channelId, after]);
      if (after && failMore) return FAIL;
      return original(channelId, after);
    };
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    const firstPage = result.current.data!.board.length;
    const cursor = result.current.data!.nextTask;
    expect(cursor).toBeTruthy();

    await act(async () => {
      await result.current.loadMoreBoard();
    });
    expect(result.current.error).toBe('OFFLINE');
    // old rows and the cursor are kept
    expect(result.current.data!.board).toHaveLength(firstPage);
    expect(result.current.data!.nextTask).toBe(cursor);

    failMore = false;
    await act(async () => {
      await result.current.loadMoreBoard();
    });
    expect(calls).toEqual([
      ['tellurion', null],
      ['tellurion', cursor],
      ['tellurion', cursor],
    ]);
    await waitFor(() => expect(result.current.error).toBeNull());
    expect(result.current.data!.board.length).toBeGreaterThan(firstPage);
  });

  it('retry reads the snapshot again after a failed first load', async () => {
    const original = svc.collaboration.bind(svc);
    let fail = true;
    let calls = 0;
    svc.collaboration = async (channelId, after) => {
      calls++;
      if (fail) return FAIL;
      return original(channelId, after);
    };
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.error).toBe('OFFLINE'));
    expect(result.current.data).toBeNull();

    fail = false;
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.data).not.toBeNull());
    expect(result.current.error).toBeNull();
    expect(calls).toBe(2);
  });

  it('a failed refresh keeps the old snapshot on screen and retry clears the error when the service recovers', async () => {
    const original = svc.collaboration.bind(svc);
    let fail = false;
    let calls = 0;
    svc.collaboration = async (channelId, after) => {
      calls++;
      if (fail) return FAIL;
      return original(channelId, after);
    };
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    const before = result.current.data!.approvals.length;

    fail = true;
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.error).toBe('OFFLINE'));
    expect(result.current.data!.approvals).toHaveLength(before);

    fail = false;
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.error).toBeNull());
    expect(calls).toBe(3);
  });

  it('a refresh whose later board page fails also reports a sync error (cursor stays for load-more)', async () => {
    svc.boardPage = 2;
    const original = svc.collaboration.bind(svc);
    let failSecond = false;
    svc.collaboration = async (channelId, after) => {
      if (after && failSecond) return FAIL;
      return original(channelId, after);
    };
    const { result } = renderHook(() => useCollaboration('tellurion'));
    await waitFor(() => expect(result.current.data).not.toBeNull());
    await act(async () => {
      await result.current.loadMoreBoard();
    });
    await waitFor(() => expect(result.current.data!.board.length).toBeGreaterThan(2));
    expect(result.current.error).toBeNull();

    failSecond = true;
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(result.current.error).toBe('OFFLINE'));
    expect(result.current.data!.nextTask).toBeTruthy();
  });
});

describe('S122 sync failure line in 「给你的」 and at the top of the board', () => {
  it('「给你的」tab: one alert line with 重试 above the old data; absent when in sync', () => {
    let retried = 0;
    const props = {
      tab: 'asks' as const,
      partners: PARTNERS,
      collab: collab(),
      channelId: 'tellurion',
      assignees: PARTNERS,
      onMoreBoard: () => {},
    };
    const view = wrap(<TeamDrawerBody {...props} />);
    expect(document.querySelector('.drawer-body .sync-alert')).toBeNull();
    expect(screen.getByRole('button', { name: '允许一次' })).toBeTruthy();
    view.unmount();

    const oldRows = collab().approvals.length + collab().questions.length;
    wrap(<TeamDrawerBody {...props} syncError onRetrySync={() => (retried += 1)} />);
    const alert = document.querySelector('.drawer-body > .sync-alert') as HTMLElement;
    expect(alert).toBeTruthy();
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('没同步到最新内容');
    expect(within(alert).getByRole('button', { name: '重试' })).toBeTruthy();
    // the alert is the first thing in the tab; the old approvals/questions are still below it
    expect(document.querySelector('.drawer-body')!.firstElementChild).toBe(alert);
    expect(screen.getByRole('button', { name: '允许一次' })).toBeTruthy();
    expect(oldRows).toBeGreaterThan(0);
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(retried).toBe(1);
  });

  it('board top: one alert line with 重试 above the board bar; old tasks stay visible; absent when in sync', () => {
    let retried = 0;
    const props = {
      tab: 'board' as const,
      partners: PARTNERS,
      collab: collab(),
      channelId: 'tellurion',
      assignees: PARTNERS,
      onMoreBoard: () => {},
    };
    const view = wrap(<TeamDrawerBody {...props} />);
    expect(document.querySelector('.drawer-body .sync-alert')).toBeNull();
    const firstTitle = collab().board[0]!.title;
    expect(screen.getByText(firstTitle)).toBeTruthy();
    view.unmount();

    wrap(<TeamDrawerBody {...props} syncError onRetrySync={() => (retried += 1)} />);
    const alert = document.querySelector('.drawer-body > .sync-alert') as HTMLElement;
    expect(alert).toBeTruthy();
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('没同步到最新内容');
    expect(document.querySelector('.drawer-body')!.firstElementChild).toBe(alert);
    expect(document.querySelector('.drawer-body .board-bar')).toBeTruthy();
    expect(screen.getByText(firstTitle)).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(retried).toBe(1);
  });

  it('no snapshot yet + sync failure: the alert replaces the blank body instead of spinning forever', () => {
    let retried = 0;
    wrap(
      <TeamDrawerBody
        tab="asks"
        partners={PARTNERS}
        collab={null}
        channelId="tellurion"
        assignees={PARTNERS}
        onMoreBoard={() => {}}
        syncError
        onRetrySync={() => (retried += 1)}
      />,
    );
    const alert = document.querySelector('.drawer-body .sync-alert') as HTMLElement;
    expect(alert).toBeTruthy();
    expect(alert.getAttribute('role')).toBe('alert');
    expect(document.querySelector('.drawer-body')!.getAttribute('aria-busy')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(retried).toBe(1);
    cleanup();

    wrap(
      <TeamDrawerBody
        tab="asks"
        partners={PARTNERS}
        collab={null}
        channelId="tellurion"
        assignees={PARTNERS}
        onMoreBoard={() => {}}
      />,
    );
    expect(document.querySelector('.drawer-body .sync-alert')).toBeNull();
    expect(document.querySelector('.drawer-body')!.getAttribute('aria-busy')).toBe('true');
  });
});

describe('S122 TeamScreen wiring', () => {
  const team = () => {
    localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
    offNav = onNavigateRequest(() => {});
    return wrap(<TeamScreen />);
  };
  const drawerAlert = () => document.querySelector('.team-drawer .sync-alert') as HTMLElement | null;
  /**
   * S269: 「允许一次」按钮在小小的 `.team-drawer` 面板里（约 40 个节点）。在整页 TeamScreen 上按 role+name 查
   * 会逐个计算约 170 个按钮的无障碍名称与 computed style（jsdom 一次约 0.5 秒），全套并行负载下容易逾时；
   * 同样的 role/name/可见性断言限定在抽屉里只要几毫秒。
   */
  const drawerAllow = () => {
    const drawer = document.querySelector<HTMLElement>('.team-drawer');
    if (!drawer) throw new Error('team drawer is not rendered');
    return within(drawer).getByRole('button', { name: '允许一次' });
  };
  const findDrawerAllow = async () => {
    await waitFor(() => expect(document.querySelector('.team-drawer')).toBeTruthy());
    return within(document.querySelector<HTMLElement>('.team-drawer')!).findByRole('button', { name: '允许一次' });
  };

  it('shows the sync line in 「给你的」 when the first sync fails, and 重试 loads the data', async () => {
    const original = svc.collaboration.bind(svc);
    let fail = true;
    let calls = 0;
    svc.collaboration = async (channelId, after) => {
      calls++;
      if (fail) return FAIL;
      return original(channelId, after);
    };
    team();
    await waitFor(() => expect(drawerAlert()).toBeTruthy());
    const alert = drawerAlert()!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('没同步到最新内容');
    expect(calls).toBeGreaterThanOrEqual(1);

    fail = false;
    const before = calls;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(drawerAlert()).toBeNull());
    expect(await findDrawerAllow()).toBeTruthy();
    expect(calls).toBeGreaterThanOrEqual(before + 1);
  });

  it('keeps showing old 「给你的」 data when a refresh fails, and 重试 brings in the new data', async () => {
    const original = svc.collaboration.bind(svc);
    let fail = false;
    let calls = 0;
    svc.collaboration = async (channelId, after) => {
      calls++;
      if (fail) return FAIL;
      return original(channelId, after);
    };
    team();
    expect(await findDrawerAllow()).toBeTruthy();
    expect(drawerAlert()).toBeNull();

    // a service event asks for a refresh, which now fails
    fail = true;
    act(() => {
      svc.ask('tellurion', { questions: [{ id: 'q-s122', partnerId: 'claude', body: '同频道新问题 S122' }] });
    });
    await waitFor(() => expect(drawerAlert()).toBeTruthy());
    expect(calls).toBeGreaterThanOrEqual(2);
    // old rows are still there, the new question is not
    expect(drawerAllow()).toBeTruthy();
    expect(screen.queryByText('同频道新问题 S122')).toBeNull();

    fail = false;
    fireEvent.click(within(drawerAlert()!).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(drawerAlert()).toBeNull());
    expect(await screen.findByText('同频道新问题 S122')).toBeTruthy();
  });
});
