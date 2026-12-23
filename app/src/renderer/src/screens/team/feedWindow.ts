/**
 * S111: tiny variable-height window calculator for the chat feed.
 *
 * The feed is a flex column with a fixed row gap. A message's "extent" is its measured
 * height plus that gap; offset[i] is where message i starts (extent of every earlier message
 * summed up), offset[n] is the modelled total height. Rows that have never been mounted use
 * an estimate until the ResizeObserver reports their real height.
 */

export interface FeedWindow {
  /** First message index kept mounted. */
  start: number;
  /** One past the last message index kept mounted. */
  end: number;
  /** Height of the spacer above the mounted rows (0 when start is 0). */
  topPad: number;
  /** Height of the spacer below the mounted rows (0 when end is the last message). */
  bottomPad: number;
}

export function offsetsOf(extents: ArrayLike<number>): Float64Array {
  const n = extents.length;
  const out = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) out[i + 1] = out[i] + extents[i];
  return out;
}

/** Index of the message that contains content offset y (clamped to [0, n-1]). */
export function indexAtOffset(offsets: Float64Array, y: number): number {
  const n = offsets.length - 1;
  if (n <= 0) return 0;
  if (y <= 0) return 0;
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return Math.min(lo, Math.max(0, n - 1));
}

/**
 * Which contiguous slice of messages to mount for the current scroll position.
 * `gap` is the flex row gap in px (spacers are flex children too, so their gaps are part
 * of the model: a top spacer is `offset[start] - gap` tall and a bottom spacer is
 * `total - offset[end] - gap` tall, which makes the flex container exactly as tall as the
 * modelled content).
 */
export function computeWindow(
  extents: ArrayLike<number>,
  gap: number,
  scrollTop: number,
  clientHeight: number,
  overscan: number,
): FeedWindow {
  const n = extents.length;
  if (n === 0) return { start: 0, end: 0, topPad: 0, bottomPad: 0 };
  const offsets = offsetsOf(extents);
  const top = Math.max(0, scrollTop - overscan);
  const bottom = scrollTop + Math.max(0, clientHeight) + overscan;
  let start = 0;
  while (start < n && offsets[start + 1] <= top) start++;
  let end = start;
  while (end < n && offsets[end] < bottom) end++;
  if (end === start) end = Math.min(n, start + 1);
  const topPad = start > 0 ? Math.max(0, offsets[start] - gap) : 0;
  const bottomPad = end < n ? Math.max(0, offsets[n] - offsets[end] - gap) : 0;
  return { start, end, topPad, bottomPad };
}
