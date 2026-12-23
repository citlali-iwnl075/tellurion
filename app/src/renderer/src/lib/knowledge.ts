// 办公三件套 · 资料库. The main process owns the folder list and the index (S36/S38,
// app/src/main/knowledge/): it opens the folder picker itself and runs searches in a worker.
// The page lists folders, asks main to add or remove one, and runs a search.

import type { Result } from '@/lib/service';
import { host } from '@/lib/host';
import type {
  KnowledgeFileEntry,
  KnowledgeFileList,
  KnowledgeNameHit,
  KnowledgeNameSearch,
  KnowledgeSkipReason,
} from '../../../shared/knowledge/types';

export type {
  KnowledgeFileEntry,
  KnowledgeFileList,
  KnowledgeNameHit,
  KnowledgeNameSearch,
  KnowledgeSkipReason,
};

export interface KnowledgeRoot {
  id: string;
  dir: string;
  name: string;
  addedAt: number;
}

export interface KnowledgeLocator {
  line?: number;
  sheet?: string;
  slide?: number;
  page?: number;
}

export interface KnowledgeHit {
  name: string;
  pe_id: string;
  relative_path: string;
  locator: KnowledgeLocator;
  snippet: string;
  score: number;
}

export interface KnowledgeBridge {
  roots(): Promise<Result<KnowledgeRoot[]>>;
  /** Main opens the folder picker; the page never sends a path. */
  addRoot(): Promise<Result<KnowledgeRoot>>;
  removeRoot(id: string): Promise<Result<unknown>>;
  search(
    query: string,
    limit: number
  ): Promise<
    Result<{
      hits: KnowledgeHit[];
      skipped: number;
      /** S426: per-reason counts of skipped files (absent on older preloads/test doubles). */
      skippedReasons?: Partial<Record<KnowledgeSkipReason, number>>;
    }>
  >;
  cancelSearch(): Promise<Result<{ cancelled: boolean }>>;
  /**
   * S105: filename search over the indexed files. `limit` 1..20.
   * Errors: INVALID / NO_ROOTS. Optional so an older preload (or an old test double) still works.
   */
  searchFiles?(query: string, limit: number): Promise<Result<KnowledgeNameSearch>>;
  /**
   * S105: one page of files under a root folder. `relativePath` '' = the root itself;
   * `limit` 1..100. Errors: NOT_FOUND / OUTSIDE_ROOT / INVALID.
   */
  listFiles?(rootId: string, relativePath: string, offset: number, limit: number): Promise<Result<KnowledgeFileList>>;
}

let override: KnowledgeBridge | null = null;
/** The preview's demo and tests stand in here. */
export function setKnowledgeBridge(b: KnowledgeBridge | null) {
  override = b;
}
export function knowledgeBridge(): KnowledgeBridge | null {
  return override ?? (host() as { knowledge?: KnowledgeBridge } | undefined)?.knowledge ?? null;
}

/** A pretend library for the browser preview: one folder, a few documents, searches take a moment. */
export function createDemoKnowledge(): KnowledgeBridge {
  let roots: KnowledgeRoot[] = [{ id: 'demo-1', dir: 'D:\\Tellurion\\Documents\\工作资料', name: '工作资料', addedAt: 1 }];
  const docs: KnowledgeHit[] = [
    { name: '预算.xlsx', pe_id: 'demo-1', relative_path: '财务/预算.xlsx', locator: { sheet: '第三季' }, snippet: '第三季预算合计 128,000，其中差旅 18,000。', score: 3 },
    { name: '会议记录.docx', pe_id: 'demo-1', relative_path: '会议/会议记录.docx', locator: { line: 12 }, snippet: '决定下季预算先按九成编列，十月再检讨。', score: 2 },
    { name: '季度汇报.pptx', pe_id: 'demo-1', relative_path: '汇报/季度汇报.pptx', locator: { slide: 4 }, snippet: 'Quarterly revenue grew 12% while costs stayed flat.', score: 1 },
  ];
  type DemoFile = KnowledgeFileEntry;
  const md = 1_760_000_000_000;
  const filesOf = (id: string): DemoFile[] => {
    if (id === 'demo-1') {
      return [
        { pe_id: 'demo-1', relative_path: '会议/会议记录.docx', name: '会议记录.docx', size: 48_320, mtimeMs: md, indexed: true },
        { pe_id: 'demo-1', relative_path: '财务/去年/去年预算.xlsx', name: '去年预算.xlsx', size: 120_500, mtimeMs: md, indexed: false },
        { pe_id: 'demo-1', relative_path: '财务/预算.xlsx', name: '预算.xlsx', size: 152_000, mtimeMs: md, indexed: true },
        { pe_id: 'demo-1', relative_path: '汇报/季度汇报.pptx', name: '季度汇报.pptx', size: 2_400_000, mtimeMs: md, indexed: true },
        { pe_id: 'demo-1', relative_path: '汇报/年度报告.pdf', name: '年度报告.pdf', size: 880_000, mtimeMs: md, indexed: true },
        { pe_id: 'demo-1', relative_path: '汇报/扫描合约.pdf', name: '扫描合约.pdf', size: 5_100_000, mtimeMs: md, indexed: false, reason: 'pdf-no-text' },
        { pe_id: 'demo-1', relative_path: '待办清单.csv', name: '待办清单.csv', size: 1_200, mtimeMs: md, indexed: true },
        { pe_id: 'demo-1', relative_path: '笔记.md', name: '笔记.md', size: 3_480, mtimeMs: md, indexed: false },
      ];
    }
    if (id === 'demo-2') {
      return [
        { pe_id: 'demo-2', relative_path: '规格/接口说明.md', name: '接口说明.md', size: 8_200, mtimeMs: md, indexed: true },
        { pe_id: 'demo-2', relative_path: '原型/首页流程.pptx', name: '首页流程.pptx', size: 9_400_000, mtimeMs: md, indexed: false },
        { pe_id: 'demo-2', relative_path: '会议/周会纪要.docx', name: '周会纪要.docx', size: 39_000, mtimeMs: md, indexed: true },
      ];
    }
    return [];
  };
  let cancelled = false;
  return {
    roots: async () => ({ ok: true, data: roots.slice() }),
    addRoot: async () => {
      const root = { id: `demo-${roots.length + 1}`, dir: 'D:\\Tellurion\\Documents\\产品文件', name: '产品文件', addedAt: Date.now() };
      if (roots.some((r) => r.dir === root.dir)) return { ok: true, data: roots.find((r) => r.dir === root.dir)! };
      roots = [...roots, root];
      return { ok: true, data: root };
    },
    removeRoot: async (id) => {
      roots = roots.filter((r) => r.id !== id);
      return { ok: true, data: { id } };
    },
    searchFiles: async (query, limit) => {
      if (!roots.length) return { ok: false, code: 'NO_ROOTS' };
      const q = String(query ?? '').trim();
      if (!q) return { ok: false, code: 'INVALID' };
      const n = Math.min(20, Math.max(1, Math.trunc(limit) || 20));
      const ql = q.toLowerCase();
      const all = roots.flatMap((r) => filesOf(r.id)).filter((f) => f.name.toLowerCase().includes(ql) || f.relative_path.toLowerCase().includes(ql));
      all.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
      const items: KnowledgeNameHit[] = all.slice(0, n).map(({ pe_id, relative_path, name, size, mtimeMs }) => ({ pe_id, relative_path, name, size, mtimeMs }));
      return { ok: true, data: { items, total: all.length } };
    },
    listFiles: async (rootId, relativePath, offset, limit) => {
      const root = roots.find((r) => r.id === rootId);
      if (!root) return { ok: false, code: 'NOT_FOUND' };
      const dir = String(relativePath ?? '').replace(/^\/+|\/+$/g, '');
      if (dir.split('/').includes('..')) return { ok: false, code: 'OUTSIDE_ROOT' };
      const off = Math.max(0, Math.trunc(offset) || 0);
      const lim = Math.min(100, Math.max(1, Math.trunc(limit) || 20));
      const prefix = dir ? `${dir}/` : '';
      const all = filesOf(rootId)
        .filter((f) => !dir || f.relative_path.startsWith(prefix))
        .sort((a, b) => a.relative_path.localeCompare(b.relative_path));
      if (dir && !all.length) return { ok: false, code: 'NOT_FOUND' };
      const items: KnowledgeFileEntry[] = all.slice(off, off + lim).map((f) => ({ ...f }));
      return { ok: true, data: { items, total: all.length, offset: off, limit: lim } };
    },
    search: async (query) => {
      cancelled = false;
      await new Promise((r) => setTimeout(r, 600));
      if (cancelled) return { ok: false, code: 'CANCELLED' };
      if (!roots.length) return { ok: false, code: 'NO_ROOTS' };
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = docs.filter((d) => roots.some((r) => r.id === d.pe_id) && words.some((w) => d.snippet.toLowerCase().includes(w) || d.name.includes(w)));
      return {
        ok: true,
        data: {
          hits,
          skipped: hits.length ? 1 : 0,
          skippedReasons: hits.length ? { 'pdf-no-text': 1 } : {},
        },
      };
    },
    cancelSearch: async () => {
      cancelled = true;
      return { ok: true, data: { cancelled: true } };
    },
  };
}
