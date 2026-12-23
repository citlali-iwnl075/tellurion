// S358: pure helpers for the team page「进行中」panel.
//
// Tasks carry createdBy / batchId / createdAt / startedAt / completedAt since S357. Older or imported
// tasks have none of them, so every helper treats the new fields as optional and never guesses.

import type { TeamTaskRow } from '../../../../../protocol/index';

export type ProgressState = 'done' | 'review' | 'working' | 'blocked' | 'pending';

const isReview = (row: TeamTaskRow) => row.reviewState === 'waiting' || row.reviewState === 'reviewing';

/** One display state per task; review beats status because a submitted task stays `in_progress`. */
export function progressState(row: TeamTaskRow, completed: ReadonlySet<string>): ProgressState {
  if (row.status === 'completed') return 'done';
  if (isReview(row)) return 'review';
  if (row.status === 'in_progress') return 'working';
  if (row.blockedBy.some((id) => !completed.has(id))) return 'blocked';
  return 'pending';
}

export interface ProgressNode {
  row: TeamTaskRow;
  state: ProgressState;
}

export interface ProgressBatch {
  /** null = tasks without a batch (old or imported data). */
  id: string | null;
  nodes: ProgressNode[];
  done: number;
}

const order = (a: TeamTaskRow, b: TeamTaskRow) =>
  (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.position ?? 0) - (b.position ?? 0) || a.id.localeCompare(b.id);

/**
 * The batch the panel draws as t1…tn: the newest batch that still has open work, otherwise the
 * newest batch. Branch tasks (those with children) are left out because nobody works on them.
 */
export function currentBatch(tasks: readonly TeamTaskRow[]): ProgressBatch | null {
  const parents = new Set(tasks.map((r) => r.parentId).filter((id): id is string => !!id));
  const leaves = tasks.filter((r) => !parents.has(r.id));
  if (!leaves.length) return null;
  const completed = new Set(tasks.filter((r) => r.status === 'completed').map((r) => r.id));
  const groups = new Map<string | null, TeamTaskRow[]>();
  for (const row of leaves) {
    const key = row.batchId ?? null;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  const batches: ProgressBatch[] = [...groups].map(([id, rows]) => {
    const nodes = rows.sort(order).map((row) => ({ row, state: progressState(row, completed) }));
    return { id, nodes, done: nodes.filter((n) => n.state === 'done').length };
  });
  const newest = (b: ProgressBatch) => Math.max(...b.nodes.map((n) => n.row.createdAt ?? 0));
  batches.sort((a, b) => newest(b) - newest(a) || (a.id === null ? 1 : 0) - (b.id === null ? 1 : 0));
  return batches.find((b) => b.done < b.nodes.length) ?? batches[0];
}

/** Short task label shown on the rail and in sentences: t1, t2 … inside the batch. */
export function nodeLabel(index: number): string {
  return 't' + (index + 1);
}

/** Whole minutes/seconds between two times, for「做了多久」. Missing start → null (never guessed). */
export function durationSeconds(startedAt: number | null | undefined, endedAt: number | null | undefined, now: number): number | null {
  if (startedAt == null) return null;
  const end = endedAt ?? now;
  return Math.max(0, Math.floor((end - startedAt) / 1000));
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  const s = seconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
