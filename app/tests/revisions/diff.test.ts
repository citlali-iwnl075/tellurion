// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  DiffTooLargeError,
  diffLineArrays,
  MAX_DIFF_EDIT_DISTANCE,
  MAX_DIFF_TOTAL_LINES,
  splitLines,
} from '../../src/main/revisions/diff';

function countsOf<T extends { type: 'same' | 'add' | 'del' }>(
  diff: readonly T[],
): { same: number; add: number; del: number } {
  const counts = { same: 0, add: 0, del: 0 };
  for (const line of diff) counts[line.type]++;
  return counts;
}

/** Small deterministic PRNG (mulberry32) so the fuzz cases are reproducible. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Brute-force O(n·m) LCS length used as the reference for minimality. */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  const width = b.length + 1;
  const table = new Int32Array((a.length + 1) * width);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      table[i * width + j] =
        a[i - 1] === b[j - 1]
          ? table[(i - 1) * width + j - 1] + 1
          : Math.max(table[(i - 1) * width + j], table[i * width + j - 1]);
    }
  }
  return table[a.length * width + b.length];
}

describe('splitLines', () => {
  it('normalizes CRLF/CR and ignores one trailing newline', () => {
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a')).toEqual(['a']);
    expect(splitLines('a\n')).toEqual(['a']);
    expect(splitLines('a\r\nb\rc')).toEqual(['a', 'b', 'c']);
    expect(splitLines('a\nb\n')).toEqual(['a', 'b']);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
    expect(splitLines('\n')).toEqual(['']);
  });
});

describe('diffLineArrays', () => {
  it('marks identical input as all same', () => {
    expect(diffLineArrays([], [])).toEqual([]);
    expect(diffLineArrays(['a', 'b'], ['a', 'b'])).toEqual([
      { type: 'same', text: 'a' },
      { type: 'same', text: 'b' },
    ]);
  });

  it('handles pure additions and pure deletions', () => {
    expect(diffLineArrays([], ['x', 'y'])).toEqual([
      { type: 'add', text: 'x' },
      { type: 'add', text: 'y' },
    ]);
    expect(diffLineArrays(['x'], [])).toEqual([{ type: 'del', text: 'x' }]);
    expect(diffLineArrays(['x', 'y'], [])).toEqual([
      { type: 'del', text: 'x' },
      { type: 'del', text: 'y' },
    ]);
  });

  it('handles an insertion in the middle', () => {
    expect(diffLineArrays(['a', 'c'], ['a', 'b', 'c'])).toEqual([
      { type: 'same', text: 'a' },
      { type: 'add', text: 'b' },
      { type: 'same', text: 'c' },
    ]);
  });

  it('emits old lines (del) before new lines (add) in a change block', () => {
    expect(diffLineArrays(['one', 'two', 'three', 'four'], ['one', '2', 'three', 'four', 'five'])).toEqual([
      { type: 'same', text: 'one' },
      { type: 'del', text: 'two' },
      { type: 'add', text: '2' },
      { type: 'same', text: 'three' },
      { type: 'same', text: 'four' },
      { type: 'add', text: 'five' },
    ]);
  });

  it('keeps the longest common subsequence for interleaved changes', () => {
    expect(diffLineArrays(['a', 'b', 'c', 'd'], ['b', 'x', 'd', 'e'])).toEqual([
      { type: 'del', text: 'a' },
      { type: 'same', text: 'b' },
      { type: 'del', text: 'c' },
      { type: 'add', text: 'x' },
      { type: 'same', text: 'd' },
      { type: 'add', text: 'e' },
    ]);
  });

  it('diffs a 3000-line file whose first and last lines both changed', () => {
    const oldLines = Array.from({ length: 3000 }, (_, i) => `line-${i}`);
    const newLines = oldLines.slice();
    newLines[0] = 'head changed';
    newLines[2999] = 'tail changed';
    const diff = diffLineArrays(oldLines, newLines);
    expect(countsOf(diff)).toEqual({ same: 2998, add: 2, del: 2 });
    expect(diff.slice(0, 2)).toEqual([
      { type: 'del', text: 'line-0' },
      { type: 'add', text: 'head changed' },
    ]);
    expect(diff.slice(-2)).toEqual([
      { type: 'del', text: 'line-2999' },
      { type: 'add', text: 'tail changed' },
    ]);
    expect(diff.filter((line) => line.type !== 'del').map((line) => line.text)).toEqual(newLines);
    expect(diff.filter((line) => line.type !== 'add').map((line) => line.text)).toEqual(oldLines);
  });

  it('diffs 10,000 lines with 50 scattered edits and both sides reconstruct', () => {
    const oldLines = Array.from({ length: 10_000 }, (_, i) => `line-${i}`);
    const newLines = oldLines.slice();
    for (let i = 0; i < 50; i++) {
      const index = 100 + i * 197; // 100 .. 9753, spread through the middle
      newLines[index] = `changed-${i}`;
    }
    const diff = diffLineArrays(oldLines, newLines);
    expect(countsOf(diff)).toEqual({ same: 9950, add: 50, del: 50 });
    expect(diff.filter((line) => line.type !== 'del').map((line) => line.text)).toEqual(newLines);
    expect(diff.filter((line) => line.type !== 'add').map((line) => line.text)).toEqual(oldLines);
  });

  it('matches a brute-force LCS reference on 200 random small inputs (fixed seed)', () => {
    const rand = mulberry32(0x5eed1234);
    for (let caseIndex = 0; caseIndex < 200; caseIndex++) {
      const n = Math.floor(rand() * 13);
      const m = Math.floor(rand() * 13);
      const a = Array.from({ length: n }, () => String.fromCharCode(97 + Math.floor(rand() * 4)));
      const b = Array.from({ length: m }, () => String.fromCharCode(97 + Math.floor(rand() * 4)));
      const diff = diffLineArrays(a, b);
      const counts = countsOf(diff);
      expect(counts.same).toBe(lcsLength(a, b));
      expect(counts.del).toBe(n - counts.same);
      expect(counts.add).toBe(m - counts.same);
      expect(diff.filter((line) => line.type !== 'del').map((line) => line.text)).toEqual(b);
      expect(diff.filter((line) => line.type !== 'add').map((line) => line.text)).toEqual(a);
      let seenAdd = false;
      for (const line of diff) {
        if (line.type === 'same') seenAdd = false;
        else if (line.type === 'add') seenAdd = true;
        else expect(seenAdd).toBe(false);
      }
    }
  });

  it('throws DiffTooLargeError when the edit distance exceeds MAX_DIFF_EDIT_DISTANCE', () => {
    expect(MAX_DIFF_TOTAL_LINES).toBe(20_000);
    expect(MAX_DIFF_EDIT_DISTANCE).toBe(5000);
    // No common lines, so the shortest edit script is 3001 deletions + 3001 additions.
    const a = Array.from({ length: 3001 }, (_, i) => `a-${i}`);
    const b = Array.from({ length: 3001 }, (_, i) => `b-${i}`);
    expect(() => diffLineArrays(a, b)).toThrow(DiffTooLargeError);
  });

  it('rejects two completely different 10k-line files with DiffTooLargeError (generous time bound)', () => {
    const a = Array.from({ length: 10_000 }, (_, i) => `old-${i}-${'x'.repeat(40)}`);
    const b = Array.from({ length: 10_000 }, (_, i) => `new-${i}-${'y'.repeat(40)}`);
    const start = performance.now();
    expect(() => diffLineArrays(a, b)).toThrow(DiffTooLargeError);
    const elapsed = performance.now() - start;
    // Generous bound: catches pathological slowdowns without flaking on a busy machine.
    expect(elapsed).toBeLessThan(3000);
  });

  it('still resolves a large fully-changed block just under the edit distance cap', () => {
    const size = 1000;
    const a = Array.from({ length: size }, (_, i) => `a-${i}`);
    const b = Array.from({ length: size }, (_, i) => `b-${i}`);
    expect(size * 2).toBeLessThanOrEqual(MAX_DIFF_EDIT_DISTANCE);
    const start = performance.now();
    const diff = diffLineArrays(a, b);
    const elapsed = performance.now() - start;
    expect(diff).toHaveLength(size * 2);
    expect(diff.slice(0, size)).toEqual(a.map((text) => ({ type: 'del', text })));
    expect(diff.slice(size)).toEqual(b.map((text) => ({ type: 'add', text })));
    // Generous bound: catches pathological slowdowns without flaking on a busy machine.
    expect(elapsed).toBeLessThan(3000);
  });
});
