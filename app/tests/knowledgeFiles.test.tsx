// S105: 资料库「档案」清单（进出资料夹、分页、未建索引）与统一搜索框（档名 / 内容两组结果）。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { KnowledgeCard } from '@/components/KnowledgeCard';
import { setKnowledgeBridge, type KnowledgeBridge, type KnowledgeFileEntry, type KnowledgeHit, type KnowledgeRoot, type KnowledgeSkipReason } from '@/lib/knowledge';

configure({ asyncUtilTimeout: 3000 });

const ROOT1: KnowledgeRoot = { id: 'r1', dir: 'D:\\Docs\\工作资料', name: '工作资料', addedAt: 1 };
const ROOT2: KnowledgeRoot = { id: 'r2', dir: 'D:\\Projects\\产品文件', name: '产品文件', addedAt: 2 };

const MTIME = 1_760_000_000_000;

function file(pe: string, rel: string, opts: { size?: number; indexed?: boolean; reason?: KnowledgeSkipReason } = {}): KnowledgeFileEntry {
  return {
    pe_id: pe,
    relative_path: rel,
    name: rel.split('/').pop()!,
    size: opts.size ?? 1000,
    mtimeMs: MTIME,
    indexed: opts.indexed ?? true,
    ...(opts.reason ? { reason: opts.reason } : {}),
  };
}

const DEFAULT_FILES: Record<string, KnowledgeFileEntry[]> = {
  r1: [
    file('r1', '会议/会议记录.docx', { size: 48_320 }),
    file('r1', '财务/预算.xlsx', { size: 152_000 }),
    file('r1', '财务/去年/去年预算.xlsx', { size: 120_500, indexed: false }),
    file('r1', '笔记.md', { size: 3_584, indexed: false }),
  ],
  r2: [file('r2', '规格/接口说明.md', { size: 8_200 })],
};

const CONTENT_HITS: KnowledgeHit[] = [
  { name: '预算.xlsx', pe_id: 'r1', relative_path: '财务/预算.xlsx', locator: { sheet: '第三季' }, snippet: '第三季预算合计 128,000', score: 2 },
];

type Opts = {
  roots?: KnowledgeRoot[];
  files?: Record<string, KnowledgeFileEntry[]>;
  searchFiles?: KnowledgeBridge['searchFiles'];
  listFiles?: KnowledgeBridge['listFiles'];
};

function fakeKnowledge(opts: Opts = {}) {
  const roots = (opts.roots ?? [ROOT1]).slice();
  const files = opts.files ?? DEFAULT_FILES;
  const defaultList = vi.fn(async (rootId: string, rel: string, offset: number, limit: number) => {
    if (!roots.some((r) => r.id === rootId)) return { ok: false as const, code: 'NOT_FOUND' };
    const prefix = rel ? `${rel}/` : '';
    const all = (files[rootId] ?? [])
      .filter((f) => !rel || f.relative_path.startsWith(prefix))
      .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
    if (rel && !all.length) return { ok: false as const, code: 'NOT_FOUND' };
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const lim = Math.min(100, Math.max(1, Math.floor(Number(limit) || 20)));
    return { ok: true as const, data: { items: all.slice(off, off + lim), total: all.length, offset: off, limit: lim } };
  });
  const defaultSearch = vi.fn(async (q: string, limit: number) => {
    const ql = q.toLowerCase();
    const all = roots
      .flatMap((r) => files[r.id] ?? [])
      .filter((f) => f.name.toLowerCase().includes(ql) || f.relative_path.toLowerCase().includes(ql));
    return {
      ok: true as const,
      data: {
        items: all.slice(0, limit).map(({ pe_id, relative_path, name, size, mtimeMs }) => ({ pe_id, relative_path, name, size, mtimeMs })),
        total: all.length,
      },
    };
  });
  const listFiles = opts.listFiles ?? defaultList;
  const searchFiles = opts.searchFiles ?? defaultSearch;
  const bridge = {
    roots: vi.fn(async () => ({ ok: true as const, data: roots.slice() })),
    addRoot: vi.fn(async () => ({ ok: true as const, data: ROOT2 })),
    removeRoot: vi.fn(async (id: string) => ({ ok: true as const, data: { id } })),
    search: vi.fn(async (_q: string, _limit: number) => ({ ok: true as const, data: { hits: CONTENT_HITS, skipped: 1 } })),
    cancelSearch: vi.fn(async () => ({ ok: true as const, data: { cancelled: true } })),
    listFiles,
    searchFiles,
  };
  setKnowledgeBridge(bridge as unknown as KnowledgeBridge);
  return bridge;
}

function mount() {
  return render(
    <I18nProvider locale="zh-CN">
      <KnowledgeCard />
    </I18nProvider>,
  );
}

describe('资料库「档案」清单 (S105)', () => {
  afterEach(() => {
    cleanup();
    setKnowledgeBridge(null);
  });

  it('lists child folders and root files, and flags files that are not indexed yet', async () => {
    const bridge = fakeKnowledge();
    mount();
    expect(await screen.findByRole('button', { name: '进入文件夹「会议」' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '进入文件夹「财务」' })).toBeTruthy();
    expect(bridge.listFiles).toHaveBeenCalledWith('r1', '', 0, 20);

    // Direct file at the root carries the 「还没建索引」 badge; indexed ones do not.
    const note = (await screen.findByText('笔记.md')).closest('li') as HTMLElement;
    expect(within(note).getByText('内容还搜不到')).toBeTruthy();
    expect(within(note).getByText('3.5 KB')).toBeTruthy();

    // Files inside subfolders are reached by entering the folder, not shown flattened at the root.
    expect(screen.queryByText('会议记录.docx')).toBeNull();
    expect(screen.queryByText('预算.xlsx')).toBeNull();
    // 「上一层」 is disabled at the root.
    expect((screen.getByRole('button', { name: '上一层' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('根目录')).toBeTruthy();

    // S108-A: only one page → no prev/next buttons, just the total; file rows carry no relative path.
    expect(screen.getByText('共 4 项')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '上一页' })).toBeNull();
    expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();
    expect(document.querySelector('.kb-file-path')).toBeNull();
  });

  it('enters a subfolder, enters a nested one, and goes back up one level at a time', async () => {
    const bridge = fakeKnowledge();
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '进入文件夹「财务」' }));
    const budget = await screen.findByText('预算.xlsx');
    expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '财务', 0, 20);
    // Inside 财务: the direct file 预算.xlsx is listed, and 去年 shows up as a child folder.
    expect(budget).toBeTruthy();
    expect(budget.closest('li')!.querySelector('.kb-badge-unindexed')).toBeNull();
    expect(screen.getByRole('button', { name: '进入文件夹「去年」' })).toBeTruthy();
    expect(screen.queryByText('笔记.md')).toBeNull();
    expect(screen.getByText('工作资料 / 财务')).toBeTruthy();
    expect((screen.getByRole('button', { name: '上一层' }) as HTMLButtonElement).disabled).toBe(false);
    // S108-A: inside a subfolder each file row no longer repeats its relative path (the breadcrumb covers it).
    expect(screen.queryByText('财务/预算.xlsx')).toBeNull();
    expect(document.querySelector('.kb-file-path')).toBeNull();
    expect(screen.getByText('共 2 项')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '上一页' })).toBeNull();
    expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '进入文件夹「去年」' }));
    const old = await screen.findByText('去年预算.xlsx');
    expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '财务/去年', 0, 20);
    expect(within(old.closest('li') as HTMLElement).getByText('内容还搜不到')).toBeTruthy();
    expect(screen.getByText('工作资料 / 财务 / 去年')).toBeTruthy();
    expect(screen.queryByText('财务/去年/去年预算.xlsx')).toBeNull();
    expect(screen.getByText('共 1 项')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '上一页' })).toBeNull();
    expect(screen.queryByRole('button', { name: '下一页' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '上一层' }));
    await waitFor(() => expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '财务', 0, 20));
    expect(await screen.findByText('预算.xlsx')).toBeTruthy();
    expect(screen.getByText('工作资料 / 财务')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '上一层' }));
    await waitFor(() => expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '', 0, 20));
    expect(await screen.findByText('笔记.md')).toBeTruthy();
    expect(screen.getByText('根目录')).toBeTruthy();
    expect((screen.getByRole('button', { name: '上一层' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('S426: an unindexed PDF badge says why it was skipped', async () => {
    fakeKnowledge({
      files: {
        r1: [
          file('r1', '扫描合约.pdf', { indexed: false, reason: 'pdf-no-text' }),
          file('r1', '有密码.pdf', { indexed: false, reason: 'pdf-encrypted' }),
          file('r1', '坏掉.pdf', { indexed: false, reason: 'pdf-corrupt' }),
        ],
      },
    });
    mount();
    const scanned = (await screen.findByText('扫描合约.pdf')).closest('li') as HTMLElement;
    const badge = scanned.querySelector('.kb-badge-unindexed') as HTMLElement;
    expect(badge.getAttribute('data-reason')).toBe('pdf-no-text');
    expect(badge.textContent).toBe('扫描图片，无文字');
    const encrypted = (screen.getByText('有密码.pdf').closest('li') as HTMLElement).querySelector('.kb-badge-unindexed') as HTMLElement;
    expect(encrypted.getAttribute('data-reason')).toBe('pdf-encrypted');
    expect(encrypted.textContent).toBe('PDF 有密码');
    const corrupt = (screen.getByText('坏掉.pdf').closest('li') as HTMLElement).querySelector('.kb-badge-unindexed') as HTMLElement;
    expect(corrupt.textContent).toBe('PDF 损坏');
  });

  it('shows child folders of a large root only from the current page and pages through files', async () => {
    const many = Array.from({ length: 45 }, (_, i) => file('r1', `f${String(i + 1).padStart(2, '0')}.txt`));
    const bridge = fakeKnowledge({ files: { r1: many } });
    mount();
    expect(await screen.findByText('f01.txt')).toBeTruthy();
    expect(bridge.listFiles).toHaveBeenCalledWith('r1', '', 0, 20);
    expect(screen.getByText('第 1–20 项，共 45 项')).toBeTruthy();
    expect((screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '', 20, 20));
    expect(await screen.findByText('f21.txt')).toBeTruthy();
    expect(screen.getByText('第 21–40 项，共 45 项')).toBeTruthy();
    expect((screen.getByRole('button', { name: '上一页' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '下一页' }));
    await waitFor(() => expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '', 40, 20));
    expect(await screen.findByText('f41.txt')).toBeTruthy();
    expect(screen.getByText('第 41–45 项，共 45 项')).toBeTruthy();
    expect((screen.getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '上一页' }));
    await waitFor(() => expect(bridge.listFiles).toHaveBeenLastCalledWith('r1', '', 20, 20));
  });

  it('switches between library roots when more than one folder is added', async () => {
    const bridge = fakeKnowledge({ roots: [ROOT1, ROOT2] });
    mount();
    await screen.findByText('笔记.md');
    const select = screen.getByRole('combobox', { name: '资料库文件夹' }) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['工作资料', '产品文件']);
    fireEvent.change(select, { target: { value: 'r2' } });
    await waitFor(() => expect(bridge.listFiles).toHaveBeenLastCalledWith('r2', '', 0, 20));
    const folder = await screen.findByRole('button', { name: '进入文件夹「规格」' });
    expect(screen.queryByText('笔记.md')).toBeNull();
    fireEvent.click(folder);
    expect(await screen.findByText('接口说明.md')).toBeTruthy();
    expect(bridge.listFiles).toHaveBeenLastCalledWith('r2', '规格', 0, 20);
  });

  it('says so plainly when the library is empty or the folder has no supported files', async () => {
    fakeKnowledge({ roots: [] });
    mount();
    expect(await screen.findByText('还没有加入文件夹')).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    cleanup();

    fakeKnowledge({ roots: [ROOT1], files: { r1: [] } });
    mount();
    expect(await screen.findByText('这个文件夹里没有支持的文件')).toBeTruthy();
    expect(screen.queryByText('上一页')).toBeNull();
  });

  it('shows plain words for listFiles errors instead of raw codes', async () => {
    const cases: [string, string][] = [
      ['NOT_FOUND', '这个文件夹已经不在了'],
      ['OUTSIDE_ROOT', '这个位置不在资料库文件夹里'],
      ['INVALID', '这个位置不能用'],
      ['SOMETHING_ELSE', '没能读取文件清单'],
    ];
    for (const [code, text] of cases) {
      fakeKnowledge({ listFiles: vi.fn(async () => ({ ok: false as const, code })) });
      mount();
      expect((await screen.findByRole('alert')).textContent).toContain(text);
      cleanup();
    }
    fakeKnowledge({ listFiles: vi.fn(async () => Promise.reject(new Error('boom'))) });
    mount();
    expect((await screen.findByRole('alert')).textContent).toContain('没能读取文件清单');
  });
});

describe('资料库统一搜索框：档名 / 内容两组 (S105)', () => {
  afterEach(() => {
    cleanup();
    setKnowledgeBridge(null);
  });

  it('filters file names as you type and shows relative paths in the 「档名」 group', async () => {
    const bridge = fakeKnowledge();
    mount();
    await screen.findByText('笔记.md');
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: '预算' } });
    await waitFor(() => expect(bridge.searchFiles).toHaveBeenCalledWith('预算', 20));
    const names = await screen.findByRole('region', { name: '文件名' });
    expect(await within(names).findByText('财务/预算.xlsx')).toBeTruthy();
    expect(within(names).getByText('去年预算.xlsx')).toBeTruthy();
    expect(within(names).getAllByText('工作资料').length).toBeGreaterThan(0);
    // Content search has not been submitted yet → no 「内容」 group.
    expect(screen.queryByRole('region', { name: '内容' })).toBeNull();
  });

  it('shows both 「档名」 and 「内容」 groups for the same query', async () => {
    const bridge = fakeKnowledge();
    mount();
    await screen.findByText('笔记.md');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '预算' } });
    await screen.findByRole('region', { name: '文件名' });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await waitFor(() => expect(bridge.search).toHaveBeenCalledWith('预算', 10));
    const content = await screen.findByRole('region', { name: '内容' });
    expect(within(content).getByText('第三季预算合计 128,000')).toBeTruthy();
    expect(within(content).getByText('有 1 个文件读不了，没算进去')).toBeTruthy();
    // The file-name group is still there beside it.
    expect(await within(screen.getByRole('region', { name: '文件名' })).findByText('财务/预算.xlsx')).toBeTruthy();
  });

  it('shows plain no-hit words for both groups', async () => {
    fakeKnowledge({
      searchFiles: vi.fn(async () => ({ ok: true as const, data: { items: [], total: 0 } })),
    });
    mount();
    await screen.findByText('笔记.md');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '没有这个' } });
    const names = await screen.findByRole('region', { name: '文件名' });
    expect(await within(names).findByText('没有符合的文件名')).toBeTruthy();
  });

  it('says how many file-name matches there are when there are more than shown', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      pe_id: 'r1',
      relative_path: `预算/预算${i}.xlsx`,
      name: `预算${i}.xlsx`,
      size: 100,
      mtimeMs: MTIME,
    }));
    fakeKnowledge({ searchFiles: vi.fn(async () => ({ ok: true as const, data: { items: twenty, total: 25 } })) });
    mount();
    await screen.findByText('笔记.md');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '预算' } });
    const names = await screen.findByRole('region', { name: '文件名' });
    expect(await within(names).findByText('共 25 个符合的文件名，只显示前 20 个')).toBeTruthy();
  });

  it('shows plain words when the file-name search fails', async () => {
    fakeKnowledge({ searchFiles: vi.fn(async () => ({ ok: false as const, code: 'INVALID' })) });
    mount();
    await screen.findByText('笔记.md');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '??' } });
    const names = await screen.findByRole('region', { name: '文件名' });
    expect((await within(names).findByRole('alert')).textContent).toContain('这个搜索字词不能用');
    cleanup();

    fakeKnowledge({ searchFiles: vi.fn(async () => ({ ok: false as const, code: 'WHAT' })) });
    mount();
    await screen.findByText('笔记.md');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '预算' } });
    const names2 = await screen.findByRole('region', { name: '文件名' });
    expect((await within(names2).findByRole('alert')).textContent).toContain('没能按文件名搜索');
    cleanup();

    fakeKnowledge({ searchFiles: vi.fn(async () => Promise.reject(new Error('boom'))) });
    mount();
    await screen.findByText('笔记.md');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '预算' } });
    const names3 = await screen.findByRole('region', { name: '文件名' });
    expect((await within(names3).findByRole('alert')).textContent).toContain('没能按文件名搜索');
  });

  it('clears the 「档名」 group when the box is emptied', async () => {
    fakeKnowledge();
    mount();
    await screen.findByText('笔记.md');
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: '预算' } });
    await screen.findByRole('region', { name: '文件名' });
    fireEvent.change(input, { target: { value: '' } });
    await waitFor(() => expect(screen.queryByRole('region', { name: '文件名' })).toBeNull());
  });
});
