import { describe, expect, it } from 'vitest';
import { computeWindow, indexAtOffset, offsetsOf } from '@/screens/team/feedWindow';

/**
 * S111 长聊天室视窗化的纯计算：不碰 DOM，只算「该挂载哪一段消息」和上下留白高度。
 * extents[i] = 第 i 则消息量到的高度 + 栏位间距 gap。
 */

const GAP = 14;
const H = 100; // 每则 100px 高 → extent = 114

function extents(n: number, h = H) {
  return Array.from({ length: n }, () => h + GAP);
}

function totalHeightForLayout(win: ReturnType<typeof computeWindow>, heights: number[], gap: number) {
  const mounted = heights.slice(win.start, win.end);
  const children: number[] = [];
  if (win.topPad > 0) children.push(win.topPad);
  children.push(...mounted);
  if (win.bottomPad > 0) children.push(win.bottomPad);
  // Flex column: sum of children + gap between every two neighbouring children.
  return children.reduce((a, b) => a + b, 0) + gap * Math.max(0, children.length - 1);
}

describe('S111 feedWindow：computeWindow / offsetsOf / indexAtOffset', () => {
  it('空清单给出空范围', () => {
    expect(computeWindow([], GAP, 0, 800, 600)).toEqual({ start: 0, end: 0, topPad: 0, bottomPad: 0 });
  });

  it('在最底部：只挂载靠近底部的最后几则，底下不留空白', () => {
    const ex = extents(2000);
    const total = ex.reduce((a, b) => a + b, 0);
    const win = computeWindow(ex, GAP, total - 800, 800, 600);
    expect(win.bottomPad).toBe(0);
    expect(win.end).toBe(2000);
    expect(win.end - win.start).toBeLessThan(40);
    expect(win.start).toBeGreaterThan(1900);
    // 顶部留白让挂载区正好从原本的位置开始。
    const wantTop = win.start * (H + GAP) - GAP;
    expect(win.topPad).toBeCloseTo(wantTop, 3);
  });

  it('在最顶部：从第 0 则开始挂载，上面不留空白，下面有留白', () => {
    const win = computeWindow(extents(2000), GAP, 0, 800, 600);
    expect(win.start).toBe(0);
    expect(win.topPad).toBe(0);
    expect(win.end).toBeGreaterThan(0);
    expect(win.end).toBeLessThan(40);
    expect(win.bottomPad).toBeGreaterThan(0);
  });

  it('挂载区间的总高度与不视窗化时完全一致（各种滚动位置、大小不一的行）', () => {
    const heights = Array.from({ length: 500 }, (_, i) => 40 + ((i * 37) % 260));
    const ex = heights.map((h) => h + GAP);
    const total = ex.reduce((a, b) => a + b, 0);
    for (const top of [0, 1, 1234, 5000, total / 2, total - 700, total - 1]) {
      const win = computeWindow(ex, GAP, top, 700, 600);
      // 不视窗化时的 flex 总高 = 所有行高度 + 每两行之间的 gap。
      const natural = heights.reduce((a, b) => a + b, 0) + GAP * (heights.length - 1);
      expect(totalHeightForLayout(win, heights, GAP)).toBeCloseTo(natural, 3);
      expect(win.start).toBeGreaterThanOrEqual(0);
      expect(win.end).toBeLessThanOrEqual(heights.length);
      expect(win.end).toBeGreaterThan(win.start);
    }
  });

  it('换行距（手机 12px）时留白仍让总高一致', () => {
    const gap = 12;
    const heights = extents(300, 80).map((e) => e - GAP);
    const ex = heights.map((h) => h + gap);
    const win = computeWindow(ex, gap, 3000, 600, 500);
    const natural = heights.reduce((a, b) => a + b, 0) + gap * (heights.length - 1);
    expect(totalHeightForLayout(win, heights, gap)).toBeCloseTo(natural, 3);
  });

  it('视窗覆盖到应有的消息，overscan 决定额外挂载量', () => {
    const ex = extents(1000);
    // scrollTop=11400 正对第 100 则开头，视窗 800px 覆盖约 7 则，overscan 600 上下再多约 6 则。
    const win = computeWindow(ex, GAP, 100 * (H + GAP), 800, 600);
    expect(win.start).toBeLessThanOrEqual(100 - 5);
    expect(win.end).toBeGreaterThanOrEqual(100 + 7 + 5);
  });

  it('indexAtOffset 找出包含某个内容位置的列，并夹在范围内', () => {
    const offs = offsetsOf([110, 110, 110]);
    expect(offs).toEqual(new Float64Array([0, 110, 220, 330]));
    expect(indexAtOffset(offs, -5)).toBe(0);
    expect(indexAtOffset(offs, 0)).toBe(0);
    expect(indexAtOffset(offs, 109.9)).toBe(0);
    expect(indexAtOffset(offs, 110)).toBe(1);
    expect(indexAtOffset(offs, 300)).toBe(2);
    expect(indexAtOffset(offs, 9999)).toBe(2);
  });
});
