import type { RevisionDiffLine } from '../../shared/revisions/types';

/** Upper bound on `linesA.length + linesB.length`; above it diff returns TOO_LARGE. */
export const MAX_DIFF_TOTAL_LINES = 20_000;
/**
 * Upper bound on the Myers edit distance (insertions + deletions) after
 * trimming the common prefix and suffix. Myers runs in O((N+M)·D), so capping
 * D keeps the worst case bounded while long files with only a few edits (for
 * example a 3000-line document whose first and last lines both changed) still
 * produce a diff.
 */
export const MAX_DIFF_EDIT_DISTANCE = 5000;

/** Depth interval between stored V-array checkpoints used to rebuild the edit script. */
const CHECKPOINT_STRIDE = 64;

export class DiffTooLargeError extends Error {
  constructor() {
    super('Diff too large');
    this.name = 'DiffTooLargeError';
  }
}

/** Split text into lines; CRLF/CR normalize to LF and one trailing newline is ignored. */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Line-level diff using Myers' O((N+M)·D) shortest-edit-script algorithm
 * (self-written: forward pass over the V array with checkpointed snapshots,
 * then backtracking one block at a time). The common prefix/suffix are trimmed
 * first. Output order is old lines ('del') before new lines ('add') at each
 * change block; common lines are 'same'.
 *
 * Throws DiffTooLargeError as soon as the edit distance would exceed
 * MAX_DIFF_EDIT_DISTANCE, so an entirely different pair stops early instead
 * of running the search to the end.
 */
export function diffLineArrays(a: readonly string[], b: readonly string[]): RevisionDiffLine[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const out: RevisionDiffLine[] = [];
  for (let i = 0; i < prefix; i++) out.push({ type: 'same', text: a[i] });

  const aStart = prefix;
  const aEnd = a.length - suffix;
  const bStart = prefix;
  const bEnd = b.length - suffix;
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  if (n === 0) {
    for (let j = bStart; j < bEnd; j++) out.push({ type: 'add', text: b[j] });
  } else if (m === 0) {
    for (let i = aStart; i < aEnd; i++) out.push({ type: 'del', text: a[i] });
  } else {
    const middle = myersDiff(a, aStart, n, b, bStart, m);
    for (const line of middle) out.push(line);
  }

  for (let i = a.length - suffix; i < a.length; i++) out.push({ type: 'same', text: a[i] });
  return out;
}

/** Copy the reachable part (k in [-d, d]) of the V array into a trimmed snapshot. */
function snapshot(V: Int32Array, off: number, d: number): Int32Array {
  const snap = new Int32Array(2 * d + 1);
  for (let k = -d; k <= d; k++) snap[k + d] = V[off + k];
  return snap;
}

/**
 * Myers forward search over the middle slices `a[aStart .. aStart+n)` and
 * `b[bStart .. bStart+m)`, then backtrack to an edit script.
 *
 * V[k] stores the furthest x reached on diagonal k = x - y. Snapshots are kept
 * only every CHECKPOINT_STRIDE depths (O(D² / CHECKPOINT_STRIDE) memory), and
 * during backtracking each block is re-run from its checkpoint to recover the
 * per-depth V values, so memory stays small even when D is at the cap.
 */
function myersDiff(
  a: readonly string[],
  aStart: number,
  n: number,
  b: readonly string[],
  bStart: number,
  m: number,
): RevisionDiffLine[] {
  const limit = Math.min(MAX_DIFF_EDIT_DISTANCE, n + m);
  const off = limit + 1;
  const V = new Int32Array(2 * limit + 3);
  const checkpoints: Int32Array[] = [];
  let editDistance = -1;

  for (let d = 0; d <= limit; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) {
        // Move down: insert b[y] (add).
        x = V[off + k + 1];
      } else {
        // Move right: delete a[x] (del).
        x = V[off + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
      }
      V[off + k] = x;
      if (x >= n && y >= m) {
        editDistance = d;
        break;
      }
    }
    if (editDistance >= 0) break;
    if (d % CHECKPOINT_STRIDE === 0) checkpoints.push(snapshot(V, off, d));
  }
  if (editDistance < 0) throw new DiffTooLargeError();

  const reversed: RevisionDiffLine[] = [];
  let x = n;
  let y = m;
  let blockHi = editDistance;
  while (blockHi > 0) {
    const blockLo = Math.floor((blockHi - 1) / CHECKPOINT_STRIDE) * CHECKPOINT_STRIDE;
    const base = checkpoints[blockLo / CHECKPOINT_STRIDE];
    // Restore V to its state at depth blockLo.
    for (let k = -blockLo; k <= blockLo; k++) V[off + k] = base[k + blockLo];

    // Re-run the forward steps inside this block, keeping V_d for every depth
    // d in [blockLo + 1, blockHi - 1] (backtracking at depth d needs V_{d-1}).
    const blockSnaps: Int32Array[] = [];
    for (let d = blockLo + 1; d < blockHi; d++) {
      for (let k = -d; k <= d; k += 2) {
        let px: number;
        if (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) {
          px = V[off + k + 1];
        } else {
          px = V[off + k - 1] + 1;
        }
        let py = px - k;
        while (px < n && py < m && a[aStart + px] === b[bStart + py]) {
          px++;
          py++;
        }
        V[off + k] = px;
      }
      blockSnaps.push(snapshot(V, off, d));
    }

    for (let d = blockHi; d > blockLo; d--) {
      const prev = d - 1 === blockLo ? base : blockSnaps[d - 1 - blockLo - 1];
      const k = x - y;
      let prevK: number;
      if (k === -d || (k !== d && prev[k - 1 + d - 1] < prev[k + 1 + d - 1])) {
        prevK = k + 1;
      } else {
        prevK = k - 1;
      }
      const prevX = prev[prevK + d - 1];
      const prevY = prevX - prevK;
      if (prevK === k + 1) {
        // The step was an insertion (add) followed by a snake of same lines.
        while (x > prevX && y > prevY + 1) {
          reversed.push({ type: 'same', text: a[aStart + x - 1] });
          x--;
          y--;
        }
        reversed.push({ type: 'add', text: b[bStart + y - 1] });
      } else {
        // The step was a deletion (del) followed by a snake of same lines.
        while (x > prevX + 1 && y > prevY) {
          reversed.push({ type: 'same', text: a[aStart + x - 1] });
          x--;
          y--;
        }
        reversed.push({ type: 'del', text: a[aStart + x - 1] });
      }
      x = prevX;
      y = prevY;
    }
    blockHi = blockLo;
  }
  while (x > 0 && y > 0) {
    reversed.push({ type: 'same', text: a[aStart + x - 1] });
    x--;
    y--;
  }

  const script = reversed.reverse();
  // Keep the output convention: inside each change block all 'del' lines come
  // before all 'add' lines (the multiset of edits in the block is unchanged).
  const result: RevisionDiffLine[] = [];
  for (let i = 0; i < script.length; ) {
    if (script[i].type === 'same') {
      result.push(script[i]);
      i++;
      continue;
    }
    let j = i;
    while (j < script.length && script[j].type !== 'same') j++;
    for (let t = i; t < j; t++) if (script[t].type === 'del') result.push(script[t]);
    for (let t = i; t < j; t++) if (script[t].type === 'add') result.push(script[t]);
    i = j;
  }
  return result;
}
