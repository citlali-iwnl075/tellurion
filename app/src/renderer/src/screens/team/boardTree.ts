/**
 * S251 (goal board G3b): arrange the 「看板」 cards into a parent/child tree using
 * the goal tasks' `parentId` (the board rows from the collaboration snapshot do not
 * carry one; the caller joins them by task id).
 *
 * The rules the UI relies on:
 * - rows without a parent stay at the top level;
 * - if the data is unusable — a parent that is not in the list, a self-parent, a loop,
 *   or a repeated id — the whole list falls back to a flat display (`flat: true`)
 *   instead of throwing or hanging.
 */

export interface BoardTreeProgress {
  done: number;
  total: number;
}

export interface BoardTreeNode<T> {
  row: T;
  depth: number;
  hasChildren: boolean;
  children: BoardTreeNode<T>[];
  /** Direct children completed / direct children total; null when there are no children. */
  progress: BoardTreeProgress | null;
}

export interface BoardTree<T> {
  /** True when the parent links could not be used, so callers draw the plain flat list. */
  flat: boolean;
  roots: BoardTreeNode<T>[];
  /** Every node in pre-order (parents before children). */
  nodes: BoardTreeNode<T>[];
}

/** What the parent link said for a row; null / undefined / '' all mean "no parent". */
export type BoardParentOf<T> = (row: T) => string | null | undefined;

export function buildBoardTree<T extends { id: string }>(
  rows: readonly T[],
  parentOf: BoardParentOf<T>,
  isDone: (row: T) => boolean,
): BoardTree<T> {
  const flatTree = (): BoardTree<T> => {
    const nodes: BoardTreeNode<T>[] = rows.map((row) => ({
      row,
      depth: 0,
      hasChildren: false,
      children: [],
      progress: null,
    }));
    return { flat: true, roots: nodes, nodes: [...nodes] };
  };

  if (rows.length === 0) return { flat: false, roots: [], nodes: [] };

  // Duplicate ids make the parent links ambiguous → flat display.
  const ids = new Set<string>();
  for (const row of rows) {
    if (ids.has(row.id)) return flatTree();
    ids.add(row.id);
  }

  const parent = new Map<string, string | null>();
  for (const row of rows) {
    const raw = parentOf(row);
    const pid = typeof raw === 'string' && raw !== '' ? raw : null;
    if (pid !== null && (pid === row.id || !ids.has(pid))) return flatTree();
    parent.set(row.id, pid);
  }

  // Walk every parent chain; meeting a node that is still on the current trail = loop → flat.
  const state = new Map<string, 1 | 2>();
  for (const row of rows) {
    const trail: string[] = [];
    let cur: string | null = row.id;
    while (cur !== null) {
      const seen = state.get(cur);
      if (seen === 1) return flatTree();
      if (seen === 2) break;
      state.set(cur, 1);
      trail.push(cur);
      cur = parent.get(cur) ?? null;
    }
    for (const id of trail) state.set(id, 2);
  }

  const kids = new Map<string, T[]>();
  const top: T[] = [];
  for (const row of rows) {
    const pid = parent.get(row.id) ?? null;
    if (pid === null) {
      top.push(row);
      continue;
    }
    const list = kids.get(pid);
    if (list) list.push(row);
    else kids.set(pid, [row]);
  }

  const nodes: BoardTreeNode<T>[] = [];
  const build = (row: T, depth: number): BoardTreeNode<T> => {
    const childRows = kids.get(row.id) ?? [];
    const node: BoardTreeNode<T> = {
      row,
      depth,
      hasChildren: childRows.length > 0,
      children: [],
      progress: null,
    };
    nodes.push(node);
    for (const child of childRows) node.children.push(build(child, depth + 1));
    if (childRows.length > 0) {
      node.progress = { done: childRows.filter((child) => isDone(child)).length, total: childRows.length };
    }
    return node;
  };
  const roots = top.map((row) => build(row, 0));
  return { flat: false, roots, nodes };
}

/** Pre-order walk that hides the children of collapsed nodes. */
export function visibleBoardNodes<T extends { id: string }>(
  roots: readonly BoardTreeNode<T>[],
  collapsed: ReadonlySet<string>,
): BoardTreeNode<T>[] {
  const out: BoardTreeNode<T>[] = [];
  const walk = (list: readonly BoardTreeNode<T>[]) => {
    for (const node of list) {
      out.push(node);
      if (node.hasChildren && !collapsed.has(node.row.id)) walk(node.children);
    }
  };
  walk(roots);
  return out;
}
