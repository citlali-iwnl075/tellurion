// S387: how many partner columns fit side by side, and which ones get them.

import { useLayoutEffect, useState, type RefObject } from 'react';
import { useDevice } from '@/lib/useDevice';

const MIN = { desktop: 280, tablet: 320 } as const;
const MAX_COLUMNS = 4;

export function columnsFor(width: number, min: number): number {
  return Math.min(MAX_COLUMNS, Math.max(1, Math.floor(width / min)));
}

/** Phones show one column at a time through their own tabs, so they get no limit here. Unmeasured: no limit. */
export function useColumnCount(root: RefObject<HTMLElement | null>): number {
  const device = useDevice();
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => setWidth(el.clientWidth);
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [root]);
  return device === 'phone' || width === 0 ? Infinity : columnsFor(width, device === 'tablet' ? MIN.tablet : MIN.desktop);
}

/** The columns the user opened keep their places; free places go to the rest in team order. */
export function fillColumns(all: string[], opened: string[], count: number): string[] {
  if (all.length <= count) return all;
  const kept = opened.filter((id) => all.includes(id));
  return [...kept, ...all.filter((id) => !kept.includes(id))].slice(0, count);
}

/** Give `id` the last column that nobody is busy in or waiting on; if all are, simply the last one. */
export function swapIn(open: string[], id: string, inUse: (id: string) => boolean): string[] {
  if (open.includes(id) || open.length === 0) return open;
  let at = open.length - 1;
  while (at >= 0 && inUse(open[at]!)) at -= 1;
  if (at < 0) at = open.length - 1;
  return open.map((other, i) => (i === at ? id : other));
}
