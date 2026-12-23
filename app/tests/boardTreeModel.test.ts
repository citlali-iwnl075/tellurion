import { describe, expect, it } from 'vitest';
import { buildBoardTree, visibleBoardNodes, type BoardTreeNode } from '@/screens/team/boardTree';

interface Row {
  id: string;
  title: string;
  status?: string;
}

const r = (id: string, status = 'pending'): Row => ({ id, title: id, status });
const done = (row: Row) => row.status === 'completed';
const parents = (map: Record<string, string | null | undefined>) => (row: Row) => map[row.id];

const ids = (nodes: BoardTreeNode<Row>[]) => nodes.map((n) => n.row.id);
const shape = (nodes: BoardTreeNode<Row>[]) => nodes.map((n) => `${n.depth}:${n.row.id}`);

describe('buildBoardTree (S251)', () => {
  it('returns an empty, non-flat tree for no rows', () => {
    const tree = buildBoardTree([], () => null, done);
    expect(tree).toEqual({ flat: false, roots: [], nodes: [] });
  });

  it('keeps rows without a parent at the top level, in their original order', () => {
    const rows = [r('a'), r('b')];
    const tree = buildBoardTree(rows, parents({ a: null, b: undefined }), done);
    expect(tree.flat).toBe(false);
    expect(ids(tree.roots)).toEqual(['a', 'b']);
    expect(shape(tree.nodes)).toEqual(['0:a', '0:b']);
    expect(tree.nodes.every((n) => !n.hasChildren && n.progress === null)).toBe(true);
  });

  it('puts children under their parent, gives depths, and keeps each level in list order', () => {
    const rows = [r('a'), r('b'), r('c'), r('d'), r('e')];
    // a has children c, d (in list order); c has child e; b is another top-level row.
    const tree = buildBoardTree(rows, parents({ a: null, b: null, c: 'a', d: 'a', e: 'c' }), done);
    expect(tree.flat).toBe(false);
    expect(ids(tree.roots)).toEqual(['a', 'b']);
    expect(shape(tree.nodes)).toEqual(['0:a', '1:c', '2:e', '1:d', '0:b']);
    expect(ids(visibleBoardNodes(tree.roots, new Set()))).toEqual(['a', 'c', 'e', 'd', 'b']);
    const a = tree.roots[0]!;
    expect(a.hasChildren).toBe(true);
    expect(ids(a.children)).toEqual(['c', 'd']);
  });

  it('counts direct children only for progress (done = completed)', () => {
    const rows = [r('p'), r('c1', 'completed'), r('c2', 'pending'), r('c3', 'completed'), r('g', 'pending')];
    const tree = buildBoardTree(rows, parents({ p: null, c1: 'p', c2: 'p', c3: 'p', g: 'c2' }), done);
    const p = tree.roots[0]!;
    expect(p.progress).toEqual({ done: 2, total: 3 });
    const c2 = p.children[1]!;
    expect(c2.progress).toEqual({ done: 0, total: 1 });
    expect(p.children[0]!.progress).toBeNull();
    expect(p.children[2]!.progress).toBeNull();
  });

  it('treats an empty-string parentId as no parent', () => {
    const tree = buildBoardTree([r('a'), r('b')], parents({ a: '', b: 'a' }), done);
    expect(tree.flat).toBe(false);
    expect(ids(tree.roots)).toEqual(['a']);
    expect(shape(tree.nodes)).toEqual(['0:a', '1:b']);
  });

  it('falls back to a flat list when a parent is not in the rows', () => {
    const rows = [r('a'), r('b'), r('c')];
    const tree = buildBoardTree(rows, parents({ a: null, b: 'missing', c: 'a' }), done);
    expect(tree.flat).toBe(true);
    expect(ids(tree.roots)).toEqual(['a', 'b', 'c']);
    expect(shape(tree.nodes)).toEqual(['0:a', '0:b', '0:c']);
    expect(tree.nodes.every((n) => !n.hasChildren && n.progress === null && n.children.length === 0)).toBe(true);
  });

  it('falls back to a flat list on a self-parent', () => {
    const tree = buildBoardTree([r('a'), r('b')], parents({ a: 'a', b: null }), done);
    expect(tree.flat).toBe(true);
    expect(shape(tree.nodes)).toEqual(['0:a', '0:b']);
  });

  it('falls back to a flat list on a two-node loop and on a longer loop', () => {
    const two = buildBoardTree([r('a'), r('b'), r('c')], parents({ a: 'b', b: 'a', c: null }), done);
    expect(two.flat).toBe(true);
    expect(ids(two.roots)).toEqual(['a', 'b', 'c']);

    const three = buildBoardTree(
      [r('root'), r('a'), r('b'), r('c')],
      parents({ root: null, a: 'c', b: 'a', c: 'b' }),
      done,
    );
    expect(three.flat).toBe(true);
    expect(ids(three.roots)).toEqual(['root', 'a', 'b', 'c']);
    expect(shape(three.nodes)).toEqual(['0:root', '0:a', '0:b', '0:c']);
  });

  it('falls back to a flat list when two rows share an id', () => {
    const tree = buildBoardTree([r('a'), r('a'), r('b')], parents({ a: null, b: 'a' }), done);
    expect(tree.flat).toBe(true);
    expect(tree.nodes.map((n) => n.depth)).toEqual([0, 0, 0]);
  });

  it('does not hang or throw on degenerate input', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => r(`n${i}`));
    // A long chain n0 <- n1 <- ... <- n1999.
    const chain: Record<string, string | null> = {};
    rows.forEach((row, i) => {
      chain[row.id] = i === 0 ? null : `n${i - 1}`;
    });
    const tree = buildBoardTree(rows, parents(chain), done);
    expect(tree.flat).toBe(false);
    expect(tree.nodes).toHaveLength(2000);
    expect(tree.nodes[1999]!.depth).toBe(1999);
    expect(tree.roots[0]!.progress).toEqual({ done: 0, total: 1 });

    // The same chain closed into a loop.
    const loop = buildBoardTree(rows, parents({ ...chain, n0: 'n1999' }), done);
    expect(loop.flat).toBe(true);
    expect(loop.nodes.every((n) => n.depth === 0)).toBe(true);
  });
});

describe('visibleBoardNodes (S251)', () => {
  const rows = [r('p'), r('c1'), r('c2'), r('g')];
  const tree = buildBoardTree(rows, parents({ p: null, c1: 'p', c2: 'p', g: 'c1' }), done);

  it('keeps everything visible with no collapsed ids', () => {
    expect(ids(visibleBoardNodes(tree.roots, new Set()))).toEqual(['p', 'c1', 'g', 'c2']);
  });

  it('hides only the children of a collapsed node, keeping the node itself', () => {
    expect(ids(visibleBoardNodes(tree.roots, new Set(['p'])))).toEqual(['p']);
    expect(ids(visibleBoardNodes(tree.roots, new Set(['c1'])))).toEqual(['p', 'c1', 'c2']);
    expect(ids(visibleBoardNodes(tree.roots, new Set(['c1', 'p'])))).toEqual(['p']);
  });

  it('ignores collapsed ids that are not in the tree', () => {
    expect(ids(visibleBoardNodes(tree.roots, new Set(['nope'])))).toEqual(['p', 'c1', 'g', 'c2']);
  });
});
