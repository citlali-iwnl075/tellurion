// @vitest-environment node
// S224 (#137): API partners (DeepSeek / custom API) get the same `send_message` tool in their
// in-process tool loop: same parser, same plain-language texts, same switch (default on),
// team-channel runs only, identity from the job, one full runToolLoop round with a fake provider.
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runToolLoop } from '../../../protocol/apiToolLoop.mjs';
import { createApiTeamTools, type ApiTeamToolSet } from '../../src/main/teamTools/apiTeamTools';
import { createToolDeliverySettingsStore } from '../../src/main/toolDeliverySettings';
import {
  TEAM_DISPATCH_ERROR_TEXTS,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_UNAVAILABLE_TEXT,
} from '../../src/shared/teamDispatch/tool';
import type {
  TeamDispatchGoalInput,
  TeamDispatchProposalInput,
  TeamDispatchReviewInput,
  TeamDispatchSendInput,
  TeamDispatchTaskInput,
} from '../../src/main/teamDispatch/broker';
import { makeTask, SAMPLE_TASK, toolCall } from './harness';

const JOB = { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', teamChannel: true };
const NOW = 1_700_000_000_000;
const dirs: string[] = [];
const ALL_TENANT_TOOLS = [
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (dirs.length) await fsp.rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

async function setup(
  opts: {
    env?: Record<string, string | undefined>;
    send?: (input: TeamDispatchSendInput) => Promise<any>;
    tasks?: (input: TeamDispatchTaskInput) => Promise<any>;
    goal?: (input: TeamDispatchGoalInput) => Promise<any>;
    review?: (input: TeamDispatchReviewInput) => Promise<any>;
    proposal?: (input: TeamDispatchProposalInput) => Promise<any>;
  } = {}
) {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-s224-api-'));
  dirs.push(dir);
  const env = opts.env ?? { TELLURION_TOOL_DELIVERY: '1' };
  const settings = createToolDeliverySettingsStore({ userDataPath: dir, env });
  const calls: TeamDispatchSendInput[] = [];
  const teamDispatchSend = vi.fn(async (input: TeamDispatchSendInput) => {
    calls.push(input);
    if (opts.send) return opts.send(input);
    return {
      ok: true as const,
      data: {
        queued: [{ partnerId: 'p2', name: '二号' }],
        picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true },
      },
    };
  });
  const taskCalls: TeamDispatchTaskInput[] = [];
  const teamDispatchTasks = vi.fn(async (input: TeamDispatchTaskInput) => {
    taskCalls.push(input);
    if (opts.tasks) return opts.tasks(input);
    if (input.op === 'list') return { ok: true as const, data: { tasks: [SAMPLE_TASK] } };
    if (input.op === 'create') {
      return {
        ok: true as const,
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
      ok: true as const,
      data: {
        task: makeTask({
          id: input.id,
          status: input.status ?? 'pending',
          owner: input.owner ?? null,
          updatedAt: 1700000000200,
        }),
      },
    };
  });
  const goalCalls: TeamDispatchGoalInput[] = [];
  const teamDispatchGoal = vi.fn(async (input: TeamDispatchGoalInput) => {
    goalCalls.push(input);
    if (opts.goal) return opts.goal(input);
    return {
      ok: true as const,
      data: { goalTitle: '把登录修好', autopilot: true, tasks: [SAMPLE_TASK] },
    };
  });
  const reviewCalls: TeamDispatchReviewInput[] = [];
  const teamDispatchReview = vi.fn(async (input: TeamDispatchReviewInput) => {
    reviewCalls.push(input);
    if (opts.review) return opts.review(input);
    return {
      ok: true as const,
      data: {
        task: makeTask({
          id: input.id,
          status: input.verdict === 'pass' ? 'completed' : 'in_progress',
          owner: '二号',
          reviewState: input.verdict === 'pass' ? 'passed' : 'changes',
          reviewRound: 1,
        }),
      },
    };
  });
  const proposalCalls: TeamDispatchProposalInput[] = [];
  const teamDispatchProposal = vi.fn(async (input: TeamDispatchProposalInput) => {
    proposalCalls.push(input);
    if (opts.proposal) return opts.proposal(input);
    return { ok: true as const, data: { id: 'q-card-1', taskId: input.id, field: input.field } };
  });
  const make = (overrides: Record<string, unknown> = {}) =>
    createApiTeamTools({
      userDataPath: dir,
      settings,
      listTeams: vi.fn(async () => []),
      send: vi.fn(async () => ({ ok: true, data: {} })) as never,
      teamDispatchSend: teamDispatchSend as never,
      teamDispatchTasks: teamDispatchTasks as never,
      teamDispatchGoal: teamDispatchGoal as never,
      teamDispatchReview: teamDispatchReview as never,
      teamDispatchProposal: teamDispatchProposal as never,
      env,
      now: () => NOW,
      ...overrides,
    });
  return { dir, env, settings, teamDispatchSend, teamDispatchTasks, teamDispatchGoal, teamDispatchReview, teamDispatchProposal, calls, taskCalls, goalCalls, reviewCalls, proposalCalls, make };
}

function names(set: ApiTeamToolSet): string[] {
  return set.tools().map((def) => (def.function as { name: string })?.name ?? '');
}

describe('apiTeamTools: send_message for API partners (S224)', () => {
  it('offers send_message by default for a team-channel API run and hides it when the switch is off', async () => {
    const s = await setup();
    // Default switches: teamStatus on (no snapshot here), crossTeam off, teamDispatch on → send_message + 3 task tools.
    const set = (await s.make().forRun(JOB))!;
    expect(set).not.toBeNull();
    expect(names(set!)).toEqual(ALL_TENANT_TOOLS);
    const def = set!.tools()[0] as any;
    expect(def.type).toBe('function');
    expect(def.function.name).toBe('send_message');
    expect(def.function.description).toContain('"auto"');
    expect(def.function.parameters).toMatchObject({ type: 'object', required: ['message'], additionalProperties: false });

    // Switch off → the tool disappears (no other switch has anything to offer here).
    await s.settings.patch('deepseek', { teamStatus: false, teamDispatch: false });
    expect(await s.make().forRun(JOB)).toBeNull();

    // Private chat runs never get the tool set, even with the switch on.
    await s.settings.patch('deepseek', { teamDispatch: true });
    const privateJobs = [
      undefined,
      { ...JOB, teamChannel: false },
      { ...JOB, teamChannel: 'true' },
      { runId: JOB.runId, channelId: JOB.channelId, partnerId: 'deepseek' },
      { ...JOB, runId: '' },
      { ...JOB, channelId: 'has space' },
      { ...JOB, partnerId: 'claude' },
    ];
    for (const job of privateJobs) {
      expect(await s.make().forRun(job as never)).toBeNull();
    }
  });

  it('re-reads the switch on every call: turning it off mid-run yields UNAVAILABLE text', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    await s.settings.patch('deepseek', { teamDispatch: false });
    const out = await set.run([toolCall('c1', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'auto', message: 'hi' }))]);
    expect(JSON.parse(out[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });
    expect(s.calls).toHaveLength(0);
    await s.settings.patch('deepseek', { teamDispatch: true });
    const back = await set.run([toolCall('c2', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'auto', message: 'hi' }))]);
    expect(JSON.parse(back[0].content).text).toContain('已排队给二号');
    expect(s.calls).toHaveLength(1);
  });

  it('binds runId / channelId / partnerId to the job and forwards normalized args', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([
      toolCall('a', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ message: '  帮我看一下  ' })),
      toolCall('b', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'auto', message: 'hi', prefer: ['三号', ' 三号 ', '二号'] })),
      toolCall('c', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'all', message: '开会了' })),
      toolCall('d', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: ' 二号 ', message: '早上好' })),
    ]);
    expect(out.map((m) => m.tool_call_id)).toEqual(['a', 'b', 'c', 'd']);
    expect(s.calls).toEqual([
      { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', to: 'auto', message: '帮我看一下' },
      { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', to: 'auto', message: 'hi', prefer: ['三号', '二号'] },
      { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', to: 'all', message: '开会了' },
      { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', to: '二号', message: '早上好' },
    ]);
    const ok0 = JSON.parse(out[0].content);
    expect(ok0.ok).toBe(true);
    expect(ok0.text).toContain('已排队给二号');
    expect(ok0.text).toContain('自动挑选：二号，有空，额度用了 12%');
    expect(ok0.text).not.toContain('已读');
  });

  it('rejects bad arguments and spoofed identity keys as INVALID without calling send', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const bad = [
      {},
      { message: '' },
      { message: '   ' },
      { message: 'x'.repeat(4001) },
      { to: 'auto', message: 'hi', prefer: '二号' },
      { to: 'auto', message: 'hi', prefer: Array.from({ length: 9 }, (_, i) => `p${i}`) },
      { to: '二号', message: 'hi', prefer: ['三号'] },
      { to: 'auto', message: 'hi', runId: 'other' },
      { to: 'auto', message: 'hi', channelId: 'other' },
      { to: 'auto', message: 'hi', partnerId: 'claude' },
    ];
    const out = await set.run(
      bad.map((args, i) => toolCall(`b${i}`, TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify(args)))
    );
    for (const m of out) {
      expect(JSON.parse(m.content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    expect(s.calls).toHaveLength(0);

    // Unparseable / non-object argument strings are rejected by apiTeamTools' shared parseArgs (INVALID_ARGS).
    const weird = await set.run([
      toolCall('w1', TEAM_DISPATCH_TOOL_SEND_MESSAGE, 'not json'),
      toolCall('w2', TEAM_DISPATCH_TOOL_SEND_MESSAGE, '[]'),
    ]);
    for (const m of weird) expect(JSON.parse(m.content).error.code).toBe('INVALID_ARGS');
    expect(s.calls).toHaveLength(0);
  });

  it('renders business errors and thrown send failures as plain text with next steps', async () => {
    const busy = await setup({
      send: async () => ({
        ok: false as const,
        code: 'NO_FREE_PARTNER' as const,
        partners: [{ name: '二号', busy: true, quotaUsed: 80, quotaFresh: true }],
      }),
    });
    const set = (await busy.make().forRun(JOB))!;
    const [m] = await set.run([toolCall('e', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'auto', message: 'hi' }))]);
    const busyMsg = JSON.parse(m.content);
    expect(busyMsg.ok).toBe(true);
    expect(busyMsg.error.code).toBe('NO_FREE_PARTNER');
    expect(busyMsg.error.message.startsWith('现在没有空闲的伙伴可以接活：')).toBe(true);
    expect(busyMsg.error.message).toContain('二号：忙，额度用了 80%');
    expect(busyMsg.error.message).toContain('排队等他有空');

    for (const send of [
      async () => {
        throw new Error('service down');
      },
      async () => ({ ok: false, code: 'SOMETHING_ELSE' }),
      async () => ({ ok: true, data: { queued: 'nope' } }),
      async () => null,
    ]) {
      const s = await setup({ send: send as never });
      const toolSet = (await s.make().forRun(JOB))!;
      const [r] = await toolSet.run([toolCall('t', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'auto', message: 'hi' }))]);
      expect(JSON.parse(r.content)).toEqual({
        ok: true,
        error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
      });
    }
  });

  it.each([401, 403, 500])('keeps only explicit authentication failures as sign-out evidence (%i)', async status => {
    const s = await setup();
    const tools = (await s.make().forRun(JOB))!;
    vi.stubGlobal('fetch', async () => new Response('private diagnostic', { status }));
    const failure = await runToolLoop({
      job: { ...JOB, text: 'test', history: [] },
      baseUrl: 'https://example.invalid', key: 'fixture', model: 'test',
      signal: new AbortController().signal, tools,
    }).catch(error => error);
    expect(failure.message).toBe('API_FAILED');
    expect(failure.signedOut === true).toBe(status === 401);
    expect(JSON.stringify(failure)).not.toContain('private');
  });

  it('runs one full API tool-loop round with a fake provider and stub fetch', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const requests: any[] = [];
    const responses = [
      {
        model: 'deepseek-chat',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                toolCall('call_1', TEAM_DISPATCH_TOOL_SEND_MESSAGE, JSON.stringify({ to: 'auto', message: '帮我查一下表格' })),
              ],
            },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      },
      {
        model: 'deepseek-chat',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已经派给二号了' } }],
        usage: { prompt_tokens: 4, completion_tokens: 3 },
      },
    ];
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json(responses[requests.length - 1]);
    });

    const result = (await runToolLoop({
      job: { runId: 'run-s224', partnerId: 'deepseek', channelId: 'channel-team-224', text: '把表格检查派出去', history: [] },
      baseUrl: 'https://api.deepseek.com',
      key: 'sk-fixture',
      model: 'deepseek-chat',
      signal: new AbortController().signal,
      tools: set,
    })) as any;

    expect(requests).toHaveLength(2);
    expect(requests[0].url).toContain('/chat/completions');
    const listed = (requests[0].body.tools as any[]).map((t) => t.function.name);
    expect(listed).toEqual(ALL_TENANT_TOOLS);
    expect(requests[0].body.parallel_tool_calls).toBe(false);
    const toolMessage = (requests[1].body.messages as any[]).find((m) => m.role === 'tool');
    expect(toolMessage.tool_call_id).toBe('call_1');
    const loopPayload = JSON.parse(toolMessage.content);
    expect(loopPayload.ok).toBe(true);
    expect(loopPayload.text).toContain('已排队给二号');
    expect(loopPayload.text).toContain('自动挑选：二号，有空，额度用了 12%');
    expect(loopPayload.text).not.toContain('已读');
    expect(s.calls).toEqual([
      { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', to: 'auto', message: '帮我查一下表格' },
    ]);
    expect(result.text).toBe('已经派给二号了');
    set.stop();
    expect(set.stopped).toBe(true);
  });
});

describe('apiTeamTools: task-board tools for API partners (S225)', () => {
  const runOne = async (
    set: ApiTeamToolSet,
    name: string,
    args: string | Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<any> => {
    const raw = typeof args === 'string' ? args : JSON.stringify(args);
    const out = await set.run([toolCall('t', name, raw)], signal);
    return JSON.parse(out[0].content);
  };

  it('offers task_list / task_create / task_update with the shared schemas and hides them when teamDispatch is off', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const defs = set!.tools() as any[];
    expect(defs.map((d) => d.function.name)).toEqual(ALL_TENANT_TOOLS);
    const byName = new Map(defs.map((d) => [d.function.name, d.function]));
    expect(byName.get('task_list').parameters).toMatchObject({ type: 'object', additionalProperties: false });
    expect(byName.get('task_list').parameters.properties.status.enum).toEqual(['pending', 'in_progress', 'completed']);
    expect(byName.get('task_create').parameters.required).toEqual(['title']);
    expect(byName.get('task_create').parameters.properties.blockedBy.maxItems).toBe(8);
    expect(byName.get('task_create').parameters.properties.title.maxLength).toBe(200);
    expect(byName.get('task_create').description).toContain('send_message');
    expect(byName.get('task_update').parameters.required).toEqual(['id', 'expectedUpdatedAt']);

    await s.settings.patch('deepseek', { teamStatus: false, teamDispatch: false });
    expect(await s.make().forRun(JOB)).toBeNull();
  });

  it('binds job identity, calls the tasks seam for create/list/update and returns plain-language text', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;
    const base = { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek' };

    const created = await runOne(set, TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: '修好登录', description: '登录按钮没反应', owner: '二号', blockedBy: ['task-0'] }), signal);
    expect(created.ok).toBe(true);
    expect(created.text).toContain('已建卡：修好登录');
    expect(created.text).toContain('send_message');
    expect(s.taskCalls[0]).toEqual({
      ...base,
      op: 'create',
      title: '修好登录',
      description: '登录按钮没反应',
      owner: '二号',
      blockedBy: ['task-0'],
    });

    const listed = await runOne(set, TEAM_DISPATCH_TOOL_TASK_LIST, '{}', signal);
    expect(listed.ok).toBe(true);
    expect(listed.text).toContain('这个频道现在有 1 张卡片');
    expect(listed.text).toContain('id=task-1');
    expect(listed.text).toContain('updatedAt=1700000000000');
    expect(s.taskCalls[1]).toEqual({ ...base, op: 'list' });

    const updated = await runOne(set, TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: 1700000000000, status: 'in_progress', owner: '三号' }), signal);
    expect(updated.ok).toBe(true);
    expect(updated.text).toContain('已更新卡片「修好登录」');
    expect(updated.text).toContain('状态：进行中');
    expect(updated.text).toContain('负责人：三号');
    expect(s.taskCalls[2]).toEqual({
      ...base,
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: 1700000000000,
      status: 'in_progress',
      owner: '三号',
    });
  });

  it('rejects bad arguments and identity spoofing with INVALID before touching the service', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;
    const cases: [string, string][] = [
      [TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: '' })],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: '  修好登录  ', runId: 'rag-someone-else' })],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: '修好登录', owner: 'auto' })],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: '修好登录', op: 'create' })],
      [TEAM_DISPATCH_TOOL_TASK_LIST, JSON.stringify({ status: 'blocked' })],
      [TEAM_DISPATCH_TOOL_TASK_LIST, JSON.stringify({ runId: 'run-x' })],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: 1700000000000 })],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: 1700000000000, partnerId: 'deepseek' })],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: '1700000000000', status: 'completed' })],
    ];
    for (const [name, args] of cases) {
      const result = await runOne(set, name, args, signal);
      expect(result.ok).toBe(true);
      expect(result.error.code).toBe('INVALID');
      expect(result.error.message).toBe(TEAM_DISPATCH_ERROR_TEXTS.INVALID);
    }
    expect(s.taskCalls).toHaveLength(0);
  });

  it('passes through task errors with plain text (REVISION_CONFLICT includes the latest card)', async () => {
    const latest = makeTask({ id: 'task-1', status: 'in_progress', owner: '二号', updatedAt: 1700000000500 });
    let mode: 'conflict' | 'notfound' | 'garbage' | 'throw' | 'empty' = 'conflict';
    const s = await setup({
      tasks: async (input) => {
        if (mode === 'throw') throw new Error('boom');
        if (mode === 'garbage') return { ok: true, data: { nope: true } };
        if (input.op === 'list' && mode === 'empty') return { ok: true, data: { tasks: [] } };
        if (mode === 'notfound') return { ok: false, code: 'NOT_FOUND' };
        return { ok: false, code: 'REVISION_CONFLICT', task: latest };
      },
    });
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;

    const conflict = await runOne(set, TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: 1700000000000, status: 'completed' }), signal);
    expect(conflict.ok).toBe(true);
    expect(conflict.error.code).toBe('REVISION_CONFLICT');
    expect(conflict.error.message).toContain(TEAM_DISPATCH_ERROR_TEXTS.REVISION_CONFLICT);
    expect(conflict.error.message).toContain('id=task-1');
    expect(conflict.error.message).toContain('状态：进行中');
    expect(conflict.error.message).toContain('updatedAt=1700000000500');

    mode = 'notfound';
    const missing = await runOne(set, TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-9', expectedUpdatedAt: 1, status: 'completed' }), signal);
    expect(missing.error).toEqual({ code: 'NOT_FOUND', message: TEAM_DISPATCH_ERROR_TEXTS.NOT_FOUND });

    mode = 'empty';
    const empty = await runOne(set, TEAM_DISPATCH_TOOL_TASK_LIST, JSON.stringify({ status: 'completed' }), signal);
    expect(empty.ok).toBe(true);
    expect(empty.text).toContain('已完成');
    expect(empty.text).toContain('一张也没有');

    mode = 'garbage';
    const garbage = await runOne(set, TEAM_DISPATCH_TOOL_TASK_LIST, '{}', signal);
    expect(garbage.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });

    mode = 'throw';
    const thrown = await runOne(set, TEAM_DISPATCH_TOOL_TASK_LIST, '{}', signal);
    expect(thrown.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
  });

  it('re-reads the switch on every call: turning teamDispatch off mid-run makes the next task tool call UNAVAILABLE', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;
    const first = await runOne(set, TEAM_DISPATCH_TOOL_TASK_LIST, '{}', signal);
    expect(first.ok).toBe(true);
    await s.settings.patch('deepseek', { teamDispatch: false });
    const second = await runOne(set, TEAM_DISPATCH_TOOL_TASK_LIST, '{}', signal);
    expect(second.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
    expect(s.taskCalls).toHaveLength(1);
  });

  it('runs one full runToolLoop round with task_create (fake provider + stub fetch)', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const requests: { url: string; body: any }[] = [];
    const responses: any[] = [
      {
        model: 'deepseek-chat',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_t1',
                  type: 'function',
                  function: { name: TEAM_DISPATCH_TOOL_TASK_CREATE, arguments: JSON.stringify({ title: '修好登录', owner: '二号' }) },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      },
      {
        model: 'deepseek-chat',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '已经建好卡片，并另外通知二号' } }],
        usage: { prompt_tokens: 4, completion_tokens: 3 },
      },
    ];
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json(responses[requests.length - 1]);
    });

    const result = (await runToolLoop({
      job: { runId: 'run-s224', partnerId: 'deepseek', channelId: 'channel-team-224', text: '开一张卡片给二号', history: [] },
      baseUrl: 'https://api.deepseek.com',
      key: 'sk-fixture',
      model: 'deepseek-chat',
      signal: new AbortController().signal,
      tools: set,
    })) as any;

    expect(requests).toHaveLength(2);
    const listed = (requests[0].body.tools as any[]).map((t) => t.function.name);
    expect(listed).toEqual(ALL_TENANT_TOOLS);
    const toolMessage = (requests[1].body.messages as any[]).find((m) => m.role === 'tool');
    const loopPayload = JSON.parse(toolMessage.content);
    expect(loopPayload.ok).toBe(true);
    expect(loopPayload.text).toContain('已建卡：修好登录');
    expect(loopPayload.text).toContain('send_message');
    expect(s.taskCalls).toEqual([
      { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek', op: 'create', title: '修好登录', owner: '二号' },
    ]);
    expect(result.text).toBe('已经建好卡片，并另外通知二号');
  });
});

describe('apiTeamTools: goal_view + G1a task-board fields for API partners (S234)', () => {
  const runOne = async (
    set: ApiTeamToolSet,
    name: string,
    args: string | Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<any> => {
    const raw = typeof args === 'string' ? args : JSON.stringify(args);
    const out = await set.run([toolCall('t', name, raw)], signal);
    return JSON.parse(out[0].content);
  };

  const PARENT = makeTask({
    id: 'task-1',
    title: '修好登录',
    status: 'in_progress',
    owner: '二号',
    position: 0,
    checklist: [
      { title: '改 CSS', done: true },
      { title: '补测试', done: false },
    ],
    needsReview: true,
    reviewState: 'waiting',
    reviewRound: 1,
  });
  const CHILD = makeTask({
    id: 'task-2',
    title: '补测试',
    status: 'pending',
    owner: null,
    parentId: 'task-1',
    position: 0,
    reviewState: 'passed',
  });

  it('offers goal_view with an empty object schema and hides it when teamDispatch is off', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const defs = set.tools() as any[];
    expect(defs.map((d) => d.function.name)).toEqual(ALL_TENANT_TOOLS);
    const goal = defs.find((d) => d.function.name === TEAM_DISPATCH_TOOL_GOAL_VIEW)!.function;
    expect(goal.name).toBe(TEAM_DISPATCH_TOOL_GOAL_VIEW);
    expect(goal.description).toContain('目标看板');
    expect(goal.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: false });

    await s.settings.patch('deepseek', { teamStatus: true, teamDispatch: true });
    expect(await s.make().forRun({ ...JOB, teamChannel: false })).toBeNull();
  });

  it('binds job identity, calls the goal seam with no extra args, and returns plain-language text with hierarchy/checklist/review', async () => {
    const s = await setup({
      goal: async () => ({ ok: true as const, data: { goalTitle: '把登录修好', autopilot: true, tasks: [PARENT, CHILD] } }),
    });
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;

    const result = await runOne(set, TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}', signal);
    expect(result.ok).toBe(true);
    expect(result.text).toContain('团队目标：「把登录修好」，自动推进：开着。');
    expect(result.text).toContain('目标看板共 2 张卡片');
    expect(result.text).toContain('小步骤 1/2（[x] 改 CSS；[ ] 补测试）');
    expect(result.text).toContain('审查：排队等审查（第 1 轮）');
    expect(result.text).toContain('\n  1.1. id=task-2');
    expect(result.text).toContain('审查：审查通过');
    expect(result.text).not.toContain('C:\\');
    expect(s.goalCalls).toEqual([{ runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek' }]);
    expect(s.taskCalls).toHaveLength(0);

    const listed = await runOne(set, TEAM_DISPATCH_TOOL_GOAL_VIEW, {}, signal);
    expect(listed.ok).toBe(true);
    expect(listed.text).toContain('团队目标：「把登录修好」');
    expect(s.goalCalls).toHaveLength(2);
  });

  it('rejects any argument (including spoofed identity) as INVALID before calling goal', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const bad = [
      { runId: 'other' },
      { channelId: 'other' },
      { partnerId: 'claude' },
      { cwd: 'C:\\work' },
      { limit: 5 },
      { nested: { a: 1 } },
    ];
    const out = await set.run(bad.map((args, i) => toolCall(`b${i}`, TEAM_DISPATCH_TOOL_GOAL_VIEW, JSON.stringify(args))));
    for (const m of out) {
      expect(JSON.parse(m.content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    const weird = await set.run([
      toolCall('w1', TEAM_DISPATCH_TOOL_GOAL_VIEW, 'not json'),
      toolCall('w2', TEAM_DISPATCH_TOOL_GOAL_VIEW, '[]'),
    ]);
    for (const m of weird) expect(JSON.parse(m.content).error.code).toBe('INVALID_ARGS');
    expect(s.goalCalls).toHaveLength(0);
  });

  it('turns switch-off, missing seam, thrown errors and bad payloads into UNAVAILABLE, and passes known codes through', async () => {
    let mode: 'forbidden' | 'unavailable' | 'garbage' | 'throw' | 'not-object' = 'forbidden';
    const s = await setup({
      goal: async () => {
        if (mode === 'throw') throw new Error('boom');
        if (mode === 'not-object') return 'nope';
        if (mode === 'garbage') return { ok: true, data: { tasks: [{ id: 'task-1' }] } };
        if (mode === 'unavailable') return { ok: false, code: 'UNAVAILABLE' };
        return { ok: false, code: 'FORBIDDEN' };
      },
    });
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;

    const forbidden = await runOne(set, TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}', signal);
    expect(forbidden.error).toEqual({ code: 'FORBIDDEN', message: TEAM_DISPATCH_ERROR_TEXTS.FORBIDDEN });

    mode = 'unavailable';
    const unavailable = await runOne(set, TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}', signal);
    expect(unavailable.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });

    for (const next of ['garbage', 'throw', 'not-object'] as const) {
      mode = next;
      const out = await runOne(set, TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}', signal);
      expect(out.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
    }

    const noSeam = (await s.make({ teamDispatchGoal: undefined }).forRun(JOB))!;
    const missing = await runOne(noSeam, TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}', signal);
    expect(missing.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });

    await s.settings.patch('deepseek', { teamDispatch: false });
    const callsBefore = s.goalCalls.length;
    const off = await runOne(set, TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}', signal);
    expect(off.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
    expect(s.goalCalls).toHaveLength(callsBefore);
  });

  it('forwards parentId/checklist on task_create and checklist/note on task_update, rejects illegal field mixes as INVALID', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;
    const base = { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek' };

    const created = await runOne(
      set,
      TEAM_DISPATCH_TOOL_TASK_CREATE,
      { title: '补测试', parentId: ' task-1 ', checklist: [{ title: ' 改 CSS ', done: true }, { title: '补测试', done: false }] },
      signal
    );
    expect(created.ok).toBe(true);
    expect(created.text).toContain('已建卡：补测试');

    const updated = await runOne(
      set,
      TEAM_DISPATCH_TOOL_TASK_UPDATE,
      { id: 'task-1', expectedUpdatedAt: 1700000000000, checklist: [], note: '  先别动  ' },
      signal
    );
    expect(updated.ok).toBe(true);

    expect(s.taskCalls).toEqual([
      {
        ...base,
        op: 'create',
        title: '补测试',
        parentId: 'task-1',
        checklist: [
          { title: '改 CSS', done: true },
          { title: '补测试', done: false },
        ],
      },
      {
        ...base,
        op: 'update',
        id: 'task-1',
        expectedUpdatedAt: 1700000000000,
        checklist: [],
        note: '先别动',
      },
    ]);

    const bad: [string, Record<string, unknown>][] = [
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x', status: 'pending' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x', note: 'n' }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x', parentId: 7 }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x', checklist: [{ title: 'a', done: 'yes' }] }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x', checklist: [{ title: '', done: true }] }],
      [TEAM_DISPATCH_TOOL_TASK_CREATE, { title: 'x', checklist: Array.from({ length: 9 }, () => ({ title: 'a', done: false })) }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1700000000000, parentId: 'task-0' }],
      [TEAM_DISPATCH_TOOL_TASK_UPDATE, { id: 'task-1', expectedUpdatedAt: 1700000000000, status: 'pending', note: 'x'.repeat(2001) }],
    ];
    const out = await set.run(bad.map(([name, args], i) => toolCall(`g${i}`, name, JSON.stringify(args))));
    for (const m of out) {
      expect(JSON.parse(m.content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    expect(s.taskCalls).toHaveLength(2);
  });
});

describe('apiTeamTools: task_propose_change + task_review for API partners (S234b)', () => {
  const runOne = async (
    set: ApiTeamToolSet,
    name: string,
    args: string | Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<any> => {
    const raw = typeof args === 'string' ? args : JSON.stringify(args);
    const out = await set.run([toolCall('t', name, raw)], signal);
    return JSON.parse(out[0].content);
  };

  const BASE = { runId: 'run-s224', channelId: 'channel-team-224', partnerId: 'deepseek' };

  it('offers the two G1b tools after goal_view with their schemas and hides them when teamDispatch is off', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const defs = set.tools() as any[];
    expect(defs.map((d) => d.function.name)).toEqual(ALL_TENANT_TOOLS);
    const [proposal, review] = defs.slice(5).map((d) => d.function);
    expect(proposal.name).toBe(TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE);
    expect(proposal.parameters).toMatchObject({
      type: 'object',
      required: ['id', 'field', 'reason', 'discussedBy'],
      additionalProperties: false,
    });
    expect(Object.keys(proposal.parameters.properties).sort()).toEqual(['discussedBy', 'field', 'id', 'reason', 'to']);
    expect(review.name).toBe(TEAM_DISPATCH_TOOL_TASK_REVIEW);
    expect(review.parameters).toMatchObject({
      type: 'object',
      required: ['id', 'verdict'],
      additionalProperties: false,
    });
    expect(Object.keys(review.parameters.properties).sort()).toEqual(['id', 'note', 'verdict']);

    await s.settings.patch('deepseek', { teamStatus: false, teamDispatch: false });
    expect(await s.make().forRun(JOB)).toBeNull();
  });

  it('binds job identity, calls the review seam with parsed args, and returns the plain-language review texts', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;

    const passed = await runOne(set, TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', note: '   ' }, signal);
    expect(passed).toEqual({
      ok: true,
      text: '审查通过：id=task-1，标题「修好登录」，状态：已完成，负责人：二号，审查：审查通过（第 1 轮）。这张卡片已经完成，不用再做什么。',
    });

    const changed = await runOne(
      set,
      TEAM_DISPATCH_TOOL_TASK_REVIEW,
      { id: 'task-1', verdict: 'changes', note: ' 登录按钮还是没反应 ' },
      signal
    );
    expect(changed).toEqual({
      ok: true,
      text: '已退回修改（第 1 轮，卡片已经退回给负责人修改）：id=task-1，标题「修好登录」，状态：进行中，负责人：二号，审查：要改（第 1 轮）。',
    });

    expect(s.reviewCalls).toEqual([
      { ...BASE, id: 'task-1', verdict: 'pass' },
      { ...BASE, id: 'task-1', verdict: 'changes', note: '登录按钮还是没反应' },
    ]);
    expect(s.taskCalls).toHaveLength(0);
    expect(s.proposalCalls).toHaveLength(0);
  });

  it('calls the proposal seam with parsed args (no `to` for delete) and explains that the user decides', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;

    const title = await runOne(
      set,
      TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
      { id: 'task-1', field: 'title', to: ' 修好登录页 ', reason: ' 标题写错了 ', discussedBy: [' 小克 ', '小克', '二号'] },
      signal
    );
    expect(title).toEqual({
      ok: true,
      text:
        '已送出改动提议（改标题）：卡片 id=task-1，提议编号=q-card-1。看板上的卡片现在还没有改：' +
        '提议会出现在用户那边的协作面板里，等用户按「同意」才会生效；按「不同意」会把理由交回给你。' +
        '不要自己改看板，也不要重复送同一份提议。',
    });

    const moved = await runOne(
      set,
      TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
      { id: 'task-1', field: 'move', to: ' ', reason: '独立出来', discussedBy: [] },
      signal
    );
    expect(moved.ok).toBe(true);
    expect(moved.text).toContain('已送出改动提议（换父卡片）：卡片 id=task-1，提议编号=q-card-1。');

    const del = await runOne(
      set,
      TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
      { id: 'task-1', field: 'delete', reason: '重复卡片', discussedBy: ['小克', '二号'] },
      signal
    );
    expect(del.ok).toBe(true);

    expect(s.proposalCalls).toEqual([
      { ...BASE, id: 'task-1', field: 'title', to: '修好登录页', reason: '标题写错了', discussedBy: ['小克', '二号'] },
      { ...BASE, id: 'task-1', field: 'move', to: null, reason: '独立出来', discussedBy: [] },
      { ...BASE, id: 'task-1', field: 'delete', reason: '重复卡片', discussedBy: ['小克', '二号'] },
    ]);
    expect(s.reviewCalls).toHaveLength(0);
  });

  it('rejects review / proposal argument mistakes as INVALID (or INVALID_ARGS for non-JSON) before calling the seams', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const bad: [string, Record<string, unknown>][] = [
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'approve' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes', note: '   ' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', note: 'x'.repeat(1001) }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', runId: 'other' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', partnerId: 'claude' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'bad id', verdict: 'pass' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { verdict: 'pass' }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'owner', reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'title', reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'title', to: '新标题', reason: ' ', discussedBy: [] }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'title', to: '新标题', reason: 'x' }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'delete', to: 'task-2', reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'move', to: 'bad id', reason: 'x', discussedBy: [] }],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'move', reason: 'x', discussedBy: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'move', reason: 'x'.repeat(501), discussedBy: [] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'description', to: 5, reason: 'x', discussedBy: [] },
      ],
      [
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        { id: 'task-1', field: 'delete', reason: 'x', discussedBy: [], extra: true },
      ],
    ];
    const out = await set.run(bad.map(([name, args], i) => toolCall(`b${i}`, name, JSON.stringify(args))));
    for (const m of out) {
      expect(JSON.parse(m.content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    const weird = await set.run([
      toolCall('w1', TEAM_DISPATCH_TOOL_TASK_REVIEW, 'not json'),
      toolCall('w2', TEAM_DISPATCH_TOOL_TASK_REVIEW, '[]'),
      toolCall('w3', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, 'not json'),
    ]);
    for (const m of weird) expect(JSON.parse(m.content).error.code).toBe('INVALID_ARGS');
    expect(s.reviewCalls).toHaveLength(0);
    expect(s.proposalCalls).toHaveLength(0);
  });

  it('maps FORBIDDEN / REVISION_CONFLICT (with latest card) through and collapse switch-off, missing seams, throws and garbage to UNAVAILABLE', async () => {
    let reviewMode: 'forbidden' | 'conflict' | 'notfound' | 'throw' | 'not-object' | 'garbage' = 'forbidden';
    const latest = makeTask({ id: 'task-1', title: '改过的标题', status: 'in_progress', reviewState: 'changes', reviewRound: 1 });
    const s = await setup({
      review: async () => {
        if (reviewMode === 'throw') throw new Error('boom');
        if (reviewMode === 'not-object') return 'nope';
        if (reviewMode === 'garbage') return { ok: true, data: { task: { id: 'task-1' } } };
        if (reviewMode === 'notfound') return { ok: false, code: 'NOT_FOUND' };
        if (reviewMode === 'conflict') return { ok: false, code: 'REVISION_CONFLICT', task: latest };
        return { ok: false, code: 'FORBIDDEN' };
      },
      proposal: async () => ({ ok: false, code: 'UNAVAILABLE' }),
    });
    const set = (await s.make().forRun(JOB))!;
    const signal = new AbortController().signal;
    const reviewArgs = { id: 'task-1', verdict: 'changes', note: '重做' };
    const proposalArgs = { id: 'task-1', field: 'delete', reason: '重复', discussedBy: [] };

    const forbidden = await runOne(set, TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs, signal);
    expect(forbidden).toEqual({ ok: true, error: { code: 'FORBIDDEN', message: TEAM_DISPATCH_ERROR_TEXTS.FORBIDDEN } });

    reviewMode = 'notfound';
    const notFound = await runOne(set, TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs, signal);
    expect(notFound).toEqual({ ok: true, error: { code: 'NOT_FOUND', message: TEAM_DISPATCH_ERROR_TEXTS.NOT_FOUND } });

    reviewMode = 'conflict';
    const conflict = await runOne(set, TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs, signal);
    expect(conflict.ok).toBe(true);
    expect(conflict.error.code).toBe('REVISION_CONFLICT');
    expect(conflict.error.message.startsWith(`${TEAM_DISPATCH_ERROR_TEXTS.REVISION_CONFLICT}最新状态：`)).toBe(true);
    expect(conflict.error.message).toContain('改过的标题');
    expect(conflict.error.message).toContain('id=task-1');

    for (const next of ['throw', 'not-object', 'garbage'] as const) {
      reviewMode = next;
      const out = await runOne(set, TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs, signal);
      expect(out).toEqual({ ok: true, error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT } });
    }

    const proposalUnavailable = await runOne(set, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs, signal);
    expect(proposalUnavailable).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });

    const noReview = (await s.make({ teamDispatchReview: undefined }).forRun(JOB))!;
    const missing = await runOne(noReview, TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs, signal);
    expect(missing.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
    const noProposal = (await s.make({ teamDispatchProposal: undefined }).forRun(JOB))!;
    const missingProposal = await runOne(noProposal, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs, signal);
    expect(missingProposal.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });

    await s.settings.patch('deepseek', { teamDispatch: false });
    const reviewBefore = s.reviewCalls.length;
    const proposalBefore = s.proposalCalls.length;
    const offReview = await runOne(set, TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs, signal);
    const offProposal = await runOne(set, TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs, signal);
    expect(offReview.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
    expect(offProposal.error).toEqual({ code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT });
    expect(s.reviewCalls).toHaveLength(reviewBefore);
    expect(s.proposalCalls).toHaveLength(proposalBefore);
  });
});
