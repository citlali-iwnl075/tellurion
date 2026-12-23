import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TopBar } from '@/components/Navigation';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { openHit, SNIPPET_CONTEXT_CHARS, snippetCut, snippetText, splitSnippet } from '@/lib/search';
import { onNavigateRequest, onOpenTeam } from '@/lib/teams';
import { createDemoService } from '@/mock/memoryService';
import type { Channel, SearchHit } from '../../protocol/index';

configure({ asyncUtilTimeout: 3000 });

const bar = () =>
  render(
    <I18nProvider locale="zh-CN">
      <TopBar screen="home" onNavigate={() => {}} teamBadge={0} crumb="大厅" online={0} partnerDots={[]} />
    </I18nProvider>,
  );
const openPalette = () => fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
const box = () => screen.getByRole('combobox', { name: '搜索对话' }) as HTMLInputElement;

/** The demo service, with its search swapped for a mock. */
function withSearch(search: (...args: never[]) => unknown) {
  const svc = createDemoService(Date.now());
  (svc as unknown as { search: unknown }).search = search;
  setServiceBridge(svc as unknown as ServiceBridge);
}

const hit = (id: string, text: string, at: number): SearchHit => ({
  channelId: 'tellurion',
  channelName: 'Tellurion 1.0 新架构',
  channelSeq: 1,
  messageId: id,
  authorId: 'codex',
  createdAt: at,
  snippet: { text, start: 0, len: 2 },
});

describe('Ctrl+K 搜索对话', () => {
  beforeEach(() => {
    localStorage.clear();
    setServiceBridge(createDemoService(new Date(2026, 11, 17, 1, 30).getTime()));
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('shows the saved author of an imported hit while retaining the current speaker for new replies', async () => {
    withSearch(async () => ({ ok: true, data: { items: [
      { ...hit('old','旧文字',2), importedAuthorName:'原团队小云' },
      hit('new','新文字',3),
    ], nextBefore:null } }));
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '文字' } });
    const list = await screen.findByRole('listbox');
    const rows = within(list).getAllByRole('option');
    expect(rows[0].querySelector('.sp-meta')?.textContent).toContain('原团队小云');
    expect(rows[0].querySelector('.sp-meta')?.textContent).not.toContain('Codex');
    expect(rows[1].querySelector('.sp-meta')?.textContent).toContain('Codex');
  });

  function addArchive() {
    const bridge: ServiceBridge = createDemoService(Date.now());
    const archived = { id: 'old-thread', name: '旧身份', partnerId: 'old', teamId: 't', channelSeq: 160 };
    const index = vi.spyOn(bridge, 'channels').mockResolvedValue({ ok: true, data: {
      seq: 1, items: [{ id: 'room', teamId: 't', kind: 'team', name: '原团队', channelSeq: 0, memberIds: [] }],
      archivedDirects: [archived, { ...archived, id: 'second', partnerId: 'other' }],
    } });
    const messages = vi.spyOn(bridge, 'messages').mockImplementation(async (channelId, before, limit) => {
      const end = (before ?? 161) - 1;
      const size = Math.min(end, limit);
      const items = Array.from({ length: size }, (_, i) => {
        const channelSeq = end - size + i + 1;
        return { id: 'm-' + channelSeq, channelId, channelSeq, requestId: 'r' + channelSeq, deviceId: 'desktop',
          authorId: channelSeq === 40 ? 'owner' : 'old', authorName: channelSeq === 40 ? 'You' : '当时的作者', avatar: 'archive', createdAt: 10000000, text: channelId + '-' + channelSeq };
      });
      return { ok: true as const, data: { items, seq: 1, nextBefore: end > limit ? end - size + 1 : null } };
    });
    vi.spyOn(bridge, 'search').mockResolvedValue({ ok: true, data: {
      items: [{ ...hit('m-55', '历史记录', 1234), channelId: archived.id, channelName: '旧身份', channelSeq: 55 }],
      nextBefore: null,
    } });
    const send = vi.spyOn(bridge, 'send');
    setServiceBridge(bridge);
    bar();
    openPalette();
    return { index, messages, send };
  }

  it('keeps separate historical threads collapsed until opened and reads them without a composer', async () => {
    const { messages, send } = addArchive();
    const folder = await screen.findByText('历史私聊（只读） · 2');
    expect(folder.closest('details')?.open).toBe(false);
    expect(messages).not.toHaveBeenCalled();
    fireEvent.click(folder);
    fireEvent.click(screen.getByRole('button', { name: '原团队 · 旧身份 (2)' }));
    expect(await screen.findByText('second-160')).toBeTruthy();
    expect(screen.getAllByText('当时的作者')).toHaveLength(32);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '更早的消息' }));
    expect(await screen.findByText('second-128')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    expect(await screen.findByText('second-160')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回搜索' }));
    expect(document.activeElement).toBe(box());
    expect(send).not.toHaveBeenCalled();
  });

  it('opens an older archived hit directly, marks its exact sequence and preserves the search on back', async () => {
    const { messages, send } = addArchive();
    const opened = vi.fn();
    const off = onOpenTeam(opened);
    try {
      fireEvent.change(box(), { target: { value: '历史' } });
      await screen.findByRole('option');
      fireEvent.keyDown(box(), { key: 'Enter' });
      expect((await screen.findByText('old-thread-55')).closest('li')?.getAttribute('aria-current')).toBe('true');
      expect(messages).toHaveBeenCalledTimes(1);
      expect(messages).toHaveBeenCalledWith('old-thread', 66, 32);
      expect(screen.queryByText('old-thread-160')).toBeNull();
      expect(screen.getByText('我')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '下一页' }));
      expect(await screen.findByText('old-thread-66')).toBeTruthy();
      expect(screen.getByText('old-thread-97')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '回到最新' }));
      expect(await screen.findByText('old-thread-160')).toBeTruthy();
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(box().value).toBe('历史');
      expect(opened).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally { off(); }
  });

  it('retries reads without sending or opening a live partner', async () => {
    const { messages, send } = addArchive();
    messages.mockRejectedValueOnce(new Error('do not echo'));
    fireEvent.click(await screen.findByText('历史私聊（只读） · 2'));
    fireEvent.click(screen.getByRole('button', { name: '原团队 · 旧身份' }));
    expect((await screen.findByRole('alert')).textContent).not.toContain('do not echo');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('old-thread-160')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  it('Ctrl+K and the top-bar button both open it; Esc closes', () => {
    bar();
    openPalette();
    expect(document.activeElement).toBe(box());
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /搜索对话/ }));
    expect(screen.getByRole('dialog', { name: '搜索对话' })).toBeTruthy();
  });

  it('finds a message in another team, marks the match, and Enter opens that team', async () => {
    const screens: string[] = [];
    const offNav = onNavigateRequest((s) => screens.push(s));
    const opened: string[] = [];
    const offOpen = onOpenTeam((r) => opened.push(r.channelId));
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '会议纪要' } });
    const list = await screen.findByRole('listbox', { name: '搜索结果' });
    const first = within(list).getAllByRole('option')[0]!;
    expect(first.querySelector('mark')?.textContent).toBe('会议纪要');
    expect(first.textContent).toContain('旅行计划');
    expect(first.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(localStorage.getItem('tellurion.currentTeam')).toBe('physics');
    expect(opened).toEqual(['physics']);
    expect(screens).toEqual(['team']);
    offNav();
    offOpen();
  });

  it('says so when nothing matches', async () => {
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '完全不存在的词zzq' } });
    expect(await screen.findByText('没有找到包含“完全不存在的词zzq”的消息')).toBeTruthy();
  });

  it('only the last query is asked once typing pauses', async () => {
    const search = vi.fn(async () => ({ ok: true as const, data: { items: [], nextBefore: null } }));
    withSearch(search);
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '电' } });
    fireEvent.change(box(), { target: { value: '电磁' } });
    await screen.findByText('没有找到包含“电磁”的消息');
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('电磁', null);
  });

  it('arrow keys move the selection; load more appends the next page', async () => {
    const search = vi.fn(async (_q: string, before?: string | null) =>
      before
        ? { ok: true as const, data: { items: [hit('m3', '第三则', 1)], nextBefore: null } }
        : { ok: true as const, data: { items: [hit('m1', '第一则', 3), hit('m2', '第二则', 2)], nextBefore: '2:m2' } },
    );
    withSearch(search);
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '则' } });
    const list = await screen.findByRole('listbox');
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    expect(within(list).getAllByRole('option')[1]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
    await waitFor(() => expect(within(list).getAllByRole('option')).toHaveLength(3));
    expect(search).toHaveBeenLastCalledWith('则', '2:m2');
    expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull();
  });

  it('a failed search offers a retry', async () => {
    const search = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, code: 'STORAGE' })
      .mockResolvedValueOnce({ ok: true, data: { items: [hit('m1', '找到了', 1)], nextBefore: null } });
    withSearch(search);
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '找到' } });
    expect((await screen.findByRole('alert')).textContent).toContain('没搜索成功');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('option')).toBeTruthy();
  });

  it('without the local service it says search is unavailable', async () => {
    setServiceBridge(undefined);
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '电磁' } });
    expect(await screen.findByText('本机服务没连上，现在不能搜索')).toBeTruthy();
  });

  it('shows a clear × only while the query has text; clicking it empties the box and refocuses it', () => {
    bar();
    openPalette();
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
    fireEvent.change(box(), { target: { value: '找到' } });
    const clear = screen.getByRole('button', { name: '清空' });
    expect(box().value).toBe('找到');
    expect(clear.textContent).toBe('×');
    fireEvent.click(clear);
    expect(box().value).toBe('');
    expect(screen.queryByRole('button', { name: '清空' })).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it('a snippet cut mid-sentence at the start shows a leading … in the list', async () => {
    const before = 'x'.repeat(SNIPPET_CONTEXT_CHARS);
    const text = `${before}局域网直连${'y'.repeat(5)}`;
    const search = vi.fn().mockResolvedValue({
      ok: true,
      data: { items: [{ ...hit('m1', text, 1), snippet: { text, start: before.length, len: 5 } }], nextBefore: null },
    });
    withSearch(search);
    bar();
    openPalette();
    fireEvent.change(box(), { target: { value: '局域网' } });
    expect(await screen.findByRole('option')).toBeTruthy();
    expect(document.querySelector('.sp-snippet')!.textContent).toBe(`…${before}局域网直连${'y'.repeat(5)}`);
  });
});

describe('search helpers', () => {
  it('a hit in a partner thread opens its team side by side', () => {
    const channels = [
      { id: 'team-ch', teamId: 't1', kind: 'team', name: 'T', channelSeq: 1 },
      { id: 'dm-codex', teamId: 't1', kind: 'direct', name: '龙娘', channelSeq: 1, partnerId: 'codex' },
    ] as Channel[];
    expect(openHit({ channelId: 'dm-codex' }, channels)).toBe(true);
    expect(localStorage.getItem('tellurion.currentTeam')).toBe('team-ch');
    expect(localStorage.getItem('tellurion.teamView.t1')).toBe('parallel');
    expect(openHit({ channelId: 'gone' }, channels)).toBe(false);
  });

  it('splits on UTF-16 offsets and clamps bad ones', () => {
    expect(splitSnippet({ text: '😀 hi 你好', start: 3, len: 2 })).toEqual(['😀 ', 'hi', ' 你好']);
    expect(splitSnippet({ text: 'abc', start: 9, len: 4 })).toEqual(['abc', '', '']);
  });

  it('adds a leading … only when the snippet was cut at the full 40-character context', () => {
    const full = 'a'.repeat(SNIPPET_CONTEXT_CHARS);
    expect(SNIPPET_CONTEXT_CHARS).toBe(40);
    expect(snippetCut({ text: `${full}局域网直连${'b'.repeat(5)}`, start: full.length, len: 5 })).toEqual({
      lead: true,
      tail: false,
    });
    expect(snippetText({ text: `${full}局域网直连${'b'.repeat(5)}`, start: full.length, len: 5 })).toEqual({
      before: `…${full}`,
      match: '局域网直连',
      after: 'bbbbb',
    });
    // Short context on both sides: shown as-is, no ellipsis.
    expect(snippetText({ text: '看 cale 局域网', start: 2, len: 4 })).toEqual({
      before: '看 ',
      match: 'cale',
      after: ' 局域网',
    });
    // Cut at the end too: trailing ellipsis.
    expect(snippetText({ text: `x${'y'.repeat(40)}`, start: 0, len: 1 })).toEqual({
      before: '',
      match: 'x',
      after: `${'y'.repeat(40)}…`,
    });
  });

  it('counts context characters like the service: an emoji is one character, not two', () => {
    const emoji = '😀'.repeat(SNIPPET_CONTEXT_CHARS);
    expect(emoji.length).toBe(SNIPPET_CONTEXT_CHARS * 2);
    expect(snippetCut({ text: `${emoji}关键词`, start: emoji.length, len: 3 })).toEqual({ lead: true, tail: false });
    expect(snippetCut({ text: `${'😀'.repeat(SNIPPET_CONTEXT_CHARS - 1)}关键词`, start: (SNIPPET_CONTEXT_CHARS - 1) * 2, len: 3 })).toEqual({
      lead: false,
      tail: false,
    });
  });
});
