// S237 (G3a): GoalView → Goal mapping for the goal panel (pure: no service, no clock).

import { describe, expect, it } from 'vitest';
import { goalCounts, goalFromView, goalLeaves } from '@/screens/team/goalModel';
import type { GoalView, TeamTaskRow } from '../../../protocol/index';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

function row(over: Partial<TeamTaskRow> & { id: string; title: string }): TeamTaskRow {
  return {
    status: 'pending',
    owner: null,
    blockedBy: [],
    parentId: null,
    position: 0,
    checklist: [],
    updatedAt: NOW - 5 * MIN,
    ...over,
  } as TeamTaskRow;
}

function view(over: Partial<GoalView>): GoalView {
  return { goalTitle: '把登录修好', autopilot: true, tasks: [], ...over };
}

describe('S237 goalFromView: GoalView → goalModel Goal', () => {
  it('maps the four card looks from status / owner / review_state and keeps the title + autopilot', () => {
    const v = view({
      goalTitle: '  把登录修好  ',
      autopilot: false,
      tasks: [
        row({ id: 't-done', title: '已做完', status: 'completed', owner: 'claude', reviewer: 'codex', reviewState: 'passed', updatedAt: NOW - 12 * MIN }),
        row({ id: 't-work', title: '正在做', status: 'in_progress', owner: 'claude', reviewState: 'none' }),
        row({ id: 't-changes', title: '被退回', status: 'in_progress', owner: 'codex', reviewState: 'changes', reviewer: 'claude' }),
        row({ id: 't-wait', title: '等审查', status: 'in_progress', owner: 'codex', reviewState: 'waiting', reviewer: 'claude' }),
        row({ id: 't-reviewing', title: '审查中', status: 'in_progress', owner: 'codex', reviewState: 'reviewing', reviewer: 'claude' }),
        row({ id: 't-open', title: '没人认领', status: 'pending', owner: null }),
        row({ id: 't-pending-owner', title: '有人但要开始', status: 'pending', owner: 'codex' }),
      ],
    });
    const goal = goalFromView(v, NOW);
    expect(goal.title).toBe('把登录修好');
    expect(goal.autopilot).toBe(false);
    const byId = new Map(goal.items.map((i) => [i.id, i]));
    expect(byId.get('t-done')!.state).toBe('done');
    expect(byId.get('t-done')!.ownerId).toBe('claude');
    expect(byId.get('t-done')!.reviewerId).toBe('codex');
    expect(byId.get('t-done')!.doneMinutesAgo).toBe(12);
    expect(byId.get('t-work')!.state).toBe('working');
    expect(byId.get('t-work')!.reviewerId).toBeNull();
    expect(byId.get('t-changes')!.state).toBe('working');
    expect(byId.get('t-changes')!.reviewerId).toBeNull();
    expect(byId.get('t-wait')!.state).toBe('reviewing');
    expect(byId.get('t-wait')!.reviewerId).toBe('claude');
    expect(byId.get('t-reviewing')!.state).toBe('reviewing');
    expect(byId.get('t-reviewing')!.reviewerId).toBe('claude');
    expect(byId.get('t-open')!.state).toBe('unclaimed');
    expect(byId.get('t-open')!.ownerId).toBeNull();
    expect(byId.get('t-pending-owner')!.state).toBe('working');
    expect(byId.get('t-pending-owner')!.doneMinutesAgo).toBeNull();
  });

  it('never reports negative finished minutes and treats a missing checklist as no steps', () => {
    const goal = goalFromView(
      view({
        tasks: [
          row({ id: 'a', title: '刚刚', status: 'completed', updatedAt: NOW + 3 * MIN }),
          row({ id: 'b', title: '没清单', status: 'in_progress', owner: 'claude', checklist: undefined }),
        ],
      }),
      NOW,
    );
    expect(goal.items[0].doneMinutesAgo).toBe(0);
    expect(goal.items[1].steps).toEqual([]);
    expect(goalFromView(view({ autopilot: undefined as unknown as boolean }), NOW).autopilot).toBe(true);
    expect(goalFromView(view({ goalTitle: null }), NOW).title).toBe('');
    expect(goalFromView({ autopilot: true, tasks: null as unknown as TeamTaskRow[] }, NOW).items).toEqual([]);
  });

  it('builds the parent_id tree (branches carry children, leaves carry checklist steps)', () => {
    const goal = goalFromView(
      view({
        tasks: [
          row({ id: 'branch', title: '修登录', status: 'in_progress', owner: 'claude', parentId: null }),
          row({
            id: 'leaf-1',
            title: '查原因',
            status: 'completed',
            owner: 'claude',
            parentId: 'branch',
            checklist: [
              { title: '看日志', done: true },
              { title: '复现', done: false },
            ],
          }),
          row({ id: 'leaf-2', title: '写修补', status: 'pending', parentId: 'branch' }),
          row({ id: 'top-2', title: '写说明', status: 'pending', parentId: null }),
        ],
      }),
      NOW,
    );
    expect(goal.items.map((i) => i.id)).toEqual(['branch', 'top-2']);
    expect(goal.items[0].children.map((i) => i.id)).toEqual(['leaf-1', 'leaf-2']);
    expect(goal.items[0].children[0].steps).toEqual([
      { title: '看日志', done: true },
      { title: '复现', done: false },
    ]);
    expect(goalCounts(goal.items)).toEqual({ done: 1, total: 3 });
    expect(goalLeaves(goal.items).map((i) => i.id)).toEqual(['leaf-1', 'leaf-2', 'top-2']);
  });

  it('lifts rows whose parent is missing or itself to the top level and drops parent cycles', () => {
    const goal = goalFromView(
      view({
        tasks: [
          row({ id: 'orphan', title: '父卡不见了', parentId: 'ghost' }),
          row({ id: 'self', title: '自己是自己的父卡', parentId: 'self' }),
          row({ id: 'c1', title: '环一', parentId: 'c2' }),
          row({ id: 'c2', title: '环二', parentId: 'c1' }),
          row({ id: 'ok', title: '正常顶层', parentId: null }),
        ],
      }),
      NOW,
    );
    expect(goal.items.map((i) => i.id).sort()).toEqual(['ok', 'orphan', 'self']);
    expect(goalLeaves(goal.items).map((i) => i.id).sort()).toEqual(['ok', 'orphan', 'self']);
    // Two rows claiming the same id: the first one wins, the second is skipped instead of looping.
    const dup = goalFromView(
      view({
        tasks: [
          row({ id: 'd', title: '第一张', parentId: null }),
          row({ id: 'd', title: '第二张', parentId: null }),
        ],
      }),
      NOW,
    );
    expect(dup.items.map((i) => i.title)).toEqual(['第一张']);
  });
});
