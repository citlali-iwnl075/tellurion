// S222 G0 (research/goal-board.md): the team goal tree the goal panel draws.
//
// G0 is a picture only: no service fields exist yet, so the panel runs on demo data
// (`?goalDemo=1`). The shapes below follow the design (task + parent_id / checklist /
// review_state) so G3 can swap the demo tree for the real board without touching the panel.
// S237 (G3a): `goalFromView` turns a real GoalView (GET /v1/channels/{c}/goal) into this Goal.

import type { GoalView, TeamTaskRow } from '../../../../../../protocol/index';

export type GoalItemState = 'done' | 'working' | 'reviewing' | 'unclaimed';

export interface GoalStep {
  title: string;
  done: boolean;
}

export interface GoalItem {
  id: string;
  title: string;
  state: GoalItemState;
  /** Partner doing the item (working / reviewing / done). */
  ownerId: string | null;
  /** Partner reviewing it (reviewing / done). */
  reviewerId: string | null;
  /** Small steps the owner listed (0–8). */
  steps: GoalStep[];
  /** Minutes since the item was finished (done only). */
  doneMinutesAgo: number | null;
  /** A pending assignment keeps its owner in the list but has not started yet. */
  queued?: boolean;
  blockedBy?: readonly string[];
  /** Sub-items: a branch is an item with children and is never worked on directly. */
  children: GoalItem[];
}

export interface Goal {
  title: string;
  autopilot: boolean;
  items: GoalItem[];
}

export function isBranch(item: GoalItem): boolean {
  return item.children.length > 0;
}

/** Every item that is actually worked on (branches are counted through their children). */
export function goalLeaves(items: readonly GoalItem[]): GoalItem[] {
  const out: GoalItem[] = [];
  for (const item of items) {
    if (isBranch(item)) out.push(...goalLeaves(item.children));
    else out.push(item);
  }
  return out;
}

/** Timeline and work queue share the same execution order and dependency check. */
export function goalTimeline(items: readonly GoalItem[]) {
  const complete = new Set<string>();
  const nodes: { item: GoalItem; parents: GoalItem[]; pending: boolean }[] = [];
  function visit(list: readonly GoalItem[], parents: GoalItem[]) {
    for (const item of list) {
      if (item.state === 'done') complete.add(item.id);
      if (isBranch(item)) visit(item.children, [...parents, item]);
      else nodes.push({ item, parents, pending: item.state === 'unclaimed' || !!item.queued });
    }
  }
  visit(items, []);
  const pending = nodes.filter(n => n.pending);
  const ready = pending.filter(n => [...n.parents, n.item].every(row => !row.blockedBy?.some(id => !complete.has(id))));
  return { nodes, pending, ready };
}

export function stepsDone(item: GoalItem): number {
  return item.steps.filter((s) => s.done).length;
}

/** 0..1: how far one item is (done and reviewing count as full, working goes by its steps). */
export function itemProgress(item: GoalItem): number {
  if (item.state === 'done' || item.state === 'reviewing') return 1;
  if (item.state === 'working' && item.steps.length > 0) return stepsDone(item) / item.steps.length;
  return 0;
}

export function goalCounts(items: readonly GoalItem[]): { done: number; total: number } {
  const leaves = goalLeaves(items);
  return { done: leaves.filter((l) => l.state === 'done').length, total: leaves.length };
}

let localSeq = 0;
export function newLocalItem(title: string): GoalItem {
  localSeq += 1;
  return {
    id: `local-${Date.now()}-${localSeq}`,
    title,
    state: 'unclaimed',
    ownerId: null,
    reviewerId: null,
    steps: [],
    doneMinutesAgo: null,
    children: [],
  };
}

function item(
  id: string,
  title: string,
  state: GoalItemState,
  extra: Partial<Omit<GoalItem, 'id' | 'title' | 'state'>> = {},
): GoalItem {
  return {
    id,
    title,
    state,
    ownerId: null,
    reviewerId: null,
    steps: [],
    doneMinutesAgo: null,
    children: [],
    ...extra,
  };
}

function steps(titles: string[], done: number): GoalStep[] {
  return titles.map((title, i) => ({ title, done: i < done }));
}

/**
 * Demo tree for `?goalDemo=1`, using the demo service's partner ids
 * (claude / codex / deepseek / gemini). Content mirrors the real "够用" checklist.
 */
export function demoGoal(): Goal {
  return {
    title: '把 Tellurion 做到够用',
    autopilot: true,
    items: [
      item('g1', '团队频道、提问区、提交、看板', 'done', { ownerId: 'claude', reviewerId: 'codex', doneMinutesAgo: 2880 }),
      item('g2', 'DeepSeek 用团队工具', 'done', { ownerId: 'deepseek', reviewerId: 'claude', doneMinutesAgo: 25 }),
      item('g3', '接上 Codex', 'working', {
        ownerId: 'codex',
        steps: steps(['读旧版接线', '跑通一轮', '工具投送', '中途插话', '真机测'], 2),
      }),
      item('g4', '带上我自己的 Claude 设置', 'working', {
        ownerId: 'deepseek',
        steps: steps(['存设定', '接到 CLI 参数', '设置页开关', '测试'], 3),
      }),
      item('g5', '宠物动画省电', 'reviewing', { ownerId: 'gemini', reviewerId: 'claude' }),
      item('g6', '伙伴之间互相派工', 'working', {
        children: [
          item('g6a', '后端：派工与自动回报', 'working', {
            ownerId: 'deepseek',
            steps: steps(['迁移', '内部路由', '自动回报', '限流与链', '测试'], 1),
          }),
          item('g6b', '工具：send_message', 'unclaimed'),
          item('g6c', '画面：「→ 一号」与停止链', 'unclaimed'),
          item('g6d', '真机实测', 'unclaimed'),
        ],
      }),
      item('g7', '打包安装版', 'unclaimed'),
      item('g8', '定时巡检', 'unclaimed'),
      item('g9', '手机看进度与回话', 'unclaimed'),
    ],
  };
}

function goalStateOfRow(row: TeamTaskRow): GoalItemState {
  if (row.status === 'completed') return 'done';
  if (row.reviewState === 'waiting' || row.reviewState === 'reviewing') return 'reviewing';
  if (row.status === 'in_progress') return 'working';
  return typeof row.owner === 'string' && row.owner.trim() !== '' ? 'working' : 'unclaimed';
}

function goalItemFromRow(row: TeamTaskRow, children: GoalItem[], now: number): GoalItem {
  const state = goalStateOfRow(row);
  const owner = row.ownerId ?? (typeof row.owner === 'string' && row.owner.trim() !== '' ? row.owner : null);
  const reviewer =
    (state === 'reviewing' || state === 'done') && typeof row.reviewer === 'string' && row.reviewer.trim() !== ''
      ? row.reviewerId ?? row.reviewer
      : null;
  const steps: GoalStep[] = Array.isArray(row.checklist)
    ? row.checklist.filter((c) => c && typeof c.title === 'string').map((c) => ({ title: c.title, done: c.done === true }))
    : [];
  const doneMinutesAgo =
    state === 'done' && typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt)
      ? Math.max(0, Math.floor((now - row.updatedAt) / 60000))
      : null;
  return {
    id: row.id,
    title: typeof row.title === 'string' ? row.title : '',
    state,
    ownerId: owner,
    queued: row.status === 'pending' && state !== 'reviewing',
    blockedBy: Array.isArray(row.blockedBy) ? row.blockedBy : [],
    reviewerId: reviewer,
    steps,
    doneMinutesAgo,
    children,
  };
}

/**
 * S237 (G3a): map a real GoalView (GET /v1/channels/{c}/goal) to the Goal the panel draws.
 *
 * - reviewState waiting / reviewing → 'reviewing' (reviewer from `row.reviewer`);
 * - status completed → 'done' (doneMinutesAgo from updatedAt, never negative);
 * - status in_progress, or pending with an owner → 'working' (checklist becomes steps);
 * - pending without an owner → 'unclaimed'.
 * Rows are linked by `parentId`; a row whose parent is missing or itself becomes top-level, and
 * cycles that never reach a top-level row are dropped. Pure: `now` is passed in for "n minutes ago".
 */
export function goalFromView(view: GoalView, now: number = Date.now()): Goal {
  const rows: TeamTaskRow[] = Array.isArray(view.tasks) ? view.tasks : [];
  const ids = new Set<string>();
  for (const row of rows) {
    if (row && typeof row.id === 'string' && row.id !== '') ids.add(row.id);
  }
  const childrenOf = new Map<string | null, TeamTaskRow[]>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.id === '') continue;
    const rawParent = typeof row.parentId === 'string' ? row.parentId : null;
    const parentId = rawParent !== null && rawParent !== row.id && ids.has(rawParent) ? rawParent : null;
    const list = childrenOf.get(parentId);
    if (list) list.push(row);
    else childrenOf.set(parentId, [row]);
  }
  const seen = new Set<string>();
  const build = (parentId: string | null): GoalItem[] => {
    const list = childrenOf.get(parentId);
    if (!list) return [];
    const out: GoalItem[] = [];
    for (const row of list) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(goalItemFromRow(row, build(row.id), now));
    }
    return out;
  };
  const items = build(null);
  const title = typeof view.goalTitle === 'string' ? view.goalTitle.trim() : '';
  return { title, autopilot: view.autopilot !== false, items };
}
