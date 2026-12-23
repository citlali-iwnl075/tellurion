// S224 (#137) test helpers for the peer-dispatch tool (`tellurion_team` / `send_message`).
// S225: helpers for the task-board tools (`task_list` / `task_create` / `task_update`).
// S234b: helpers for `task_review` / `task_propose_change`.
import { request as httpRequest } from 'node:http';
import type { PartnerToolSwitches } from '../../src/shared/toolDelivery/types';
import type {
  TeamDispatchGoal,
  TeamDispatchGoalInput,
  TeamDispatchGoalOutcome,
  TeamDispatchProposal,
  TeamDispatchProposalInput,
  TeamDispatchProposalOutcome,
  TeamDispatchReview,
  TeamDispatchReviewInput,
  TeamDispatchReviewOutcome,
  TeamDispatchSend,
  TeamDispatchTaskInput,
  TeamDispatchTaskOutcome,
  TeamDispatchTasks,
} from '../../src/main/teamDispatch/broker';
import type { TeamDispatchGoalView, TeamDispatchTask } from '../../src/shared/teamDispatch/tool';

export const CWD = 'C:\\work\\run-1';
export const RUN = 'run-1';
export const CHANNEL = 'channel-team-1';

export const ALL_ON: PartnerToolSwitches = {
  skills: true,
  knowledge: true,
  teamStatus: true,
  imageGen: true,
  crossTeam: true,
  teamDispatch: true,
  appTools: false,
};

export function settingsStore(get: () => { teamDispatch: boolean; fail?: boolean } = () => ({ teamDispatch: true })) {
  return {
    partner: async (_partnerId: string) => {
      const s = get();
      if (s.fail) throw new Error('disk gone');
      return { ...ALL_ON, teamDispatch: s.teamDispatch };
    },
  };
}

export interface BrokerReply {
  status: number;
  text: string;
  json: {
    ok?: boolean;
    code?: string;
    partners?: unknown;
    task?: unknown;
    data?: {
      queued?: { partnerId: string; name: string }[];
      picked?: { partnerId: string; name: string; quotaUsed: number; quotaFresh: boolean } | null;
      tasks?: TeamDispatchTask[];
      task?: TeamDispatchTask;
      goalTitle?: string | null;
      autopilot?: boolean;
      id?: string;
      taskId?: string;
      field?: string;
    };
  } | null;
}

export function callBroker(
  base: string,
  opts: { method?: string; path?: string; token?: string; body?: string; raw?: string } = {},
): Promise<BrokerReply> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: opts.path ?? '/v1/send',
        method: opts.method ?? 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: BrokerReply['json'] = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      },
    );
    req.on('error', reject);
    if (opts.raw !== undefined) req.end(opts.raw);
    else if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

export function okSend(overrides: Partial<{ names: string[]; picked: { partnerId: string; name: string; quotaUsed: number; quotaFresh: boolean } | null }> = {}) {
  const calls: Parameters<TeamDispatchSend>[0][] = [];
  const send: TeamDispatchSend = async (input) => {
    calls.push(input);
    const names = overrides.names ?? ['二号'];
    return {
      ok: true,
      data: {
        queued: names.map((name, i) => ({ partnerId: `p${i + 2}`, name })),
        picked: overrides.picked === undefined ? null : overrides.picked,
      },
    };
  };
  return { send, calls };
}

export function toolCall(id: string, name: string, args = '{}') {
  return { id, type: 'function', function: { name, arguments: args } };
}

export const SAMPLE_TASK: TeamDispatchTask = {
  id: 'task-1',
  title: '修好登录',
  status: 'pending',
  owner: null,
  blockedBy: [],
  updatedAt: 1700000000000,
};

export function makeTask(overrides: Partial<TeamDispatchTask> = {}): TeamDispatchTask {
  return { ...SAMPLE_TASK, ...overrides };
}

/** Fake task-board seam: list returns `list`, create/update return `task` (or a derived card). */
export function okTasks(overrides: { list?: TeamDispatchTask[]; task?: TeamDispatchTask } = {}) {
  const calls: TeamDispatchTaskInput[] = [];
  const tasks: TeamDispatchTasks = async (input): Promise<TeamDispatchTaskOutcome> => {
    calls.push(input);
    if (input.op === 'list') {
      return { ok: true, data: { tasks: overrides.list ?? [] } };
    }
    if (overrides.task) return { ok: true, data: { task: overrides.task } };
    if (input.op === 'create') {
      return {
        ok: true,
        data: {
          task: makeTask({
            id: 'task-new',
            title: input.title,
            status: 'pending',
            owner: input.owner ?? null,
            blockedBy: input.blockedBy ?? [],
            updatedAt: 1700000000100,
          }),
        },
      };
    }
    return {
      ok: true,
      data: {
        task: makeTask({
          id: input.id,
          status: input.status ?? 'pending',
          owner: input.owner ?? null,
          updatedAt: 1700000000200,
        }),
      },
    };
  };
  return { tasks, calls };
}

/** S234: a fake `goal` seam: answers `GoalView` and records `{ runId, channelId, partnerId }` inputs. */
export function okGoal(overrides: Partial<TeamDispatchGoalView> = {}): {
  goal: TeamDispatchGoal;
  calls: TeamDispatchGoalInput[];
  view: TeamDispatchGoalView;
} {
  const calls: TeamDispatchGoalInput[] = [];
  const view: TeamDispatchGoalView = {
    goalTitle: overrides.goalTitle === undefined ? '把登录修好' : overrides.goalTitle,
    autopilot: overrides.autopilot ?? true,
    tasks: overrides.tasks ?? [SAMPLE_TASK],
  };
  const goal: TeamDispatchGoal = async (input): Promise<TeamDispatchGoalOutcome> => {
    calls.push(input);
    return { ok: true, data: view };
  };
  return { goal, calls, view };
}

/** S234b: a fake `review` seam: answers `{ task }` (a passed card unless overridden) and records inputs. */
export function okReview(overrides: { task?: TeamDispatchTask } = {}): {
  review: TeamDispatchReview;
  calls: TeamDispatchReviewInput[];
} {
  const calls: TeamDispatchReviewInput[] = [];
  const review: TeamDispatchReview = async (input): Promise<TeamDispatchReviewOutcome> => {
    calls.push(input);
    return {
      ok: true,
      data: {
        task:
          overrides.task ??
          makeTask({ id: input.id, status: 'completed', reviewState: 'passed', reviewRound: 1 }),
      },
    };
  };
  return { review, calls };
}

/** S234b: a fake `proposal` seam: answers `{ id, taskId, field }` (echoing the task id / field) and records inputs. */
export function okProposal(overrides: { id?: string } = {}): {
  proposal: TeamDispatchProposal;
  calls: TeamDispatchProposalInput[];
} {
  const calls: TeamDispatchProposalInput[] = [];
  const proposal: TeamDispatchProposal = async (input): Promise<TeamDispatchProposalOutcome> => {
    calls.push(input);
    return { ok: true, data: { id: overrides.id ?? 'q-card-1', taskId: input.id, field: input.field } };
  };
  return { proposal, calls };
}
