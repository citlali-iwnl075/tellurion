// @vitest-environment node
/**
 * S219 (#29): API partner team tools.
 *
 * Locks the in-process tool set that protocol/apiToolLoop.mjs receives for DeepSeek / custom
 * API partners in team channels:
 *  - gate (TELLURION_TOOL_DELIVERY=1), teamChannel + complete run context, API partner only;
 *  - per-partner PartnerToolSwitches (teamStatus / crossTeam), re-read on every call;
 *  - team_system_status reads the same <userData>/team-status/status.json snapshot;
 *  - list_teams / send_team_message follow the cross-team broker rules (own team hidden,
 *    dedupe/sort, same args parsing, same error codes/messages, send input bound to the run);
 *  - results stay `{ ok: true, ... }` so a model-visible business error never kills the loop;
 *  - runToolLoop round-trip with a fake provider + dispatch.mjs wiring via providers.apiTeamTools.
 */
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runToolLoop } from '../../../protocol/apiToolLoop.mjs';
import { startDispatch } from '../../../protocol/dispatch.mjs';
import { createApiTeamTools, type ApiTeamToolSet } from '../../src/main/teamTools/apiTeamTools';
import { createToolDeliverySettingsStore } from '../../src/main/toolDeliverySettings';
import { createTeamStatusStore } from '../../src/main/teamStatus/snapshot';
import {
  CROSS_TEAM_ERROR_TEXTS,
  CROSS_TEAM_TOOL_LIST_TEAMS,
  CROSS_TEAM_TOOL_SEND_MESSAGE,
} from '../../src/shared/crossTeam/tool';
import { TEAM_STATUS_TOOL_NAME, TEAM_STATUS_UNAVAILABLE_TEXT } from '../../src/main/teamStatus/mcpServer';
import {
  TEAM_DISPATCH_ERROR_TEXTS,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_UNAVAILABLE_TEXT,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
} from '../../src/shared/teamDispatch/tool';

// S225: the tellurion_team server now offers send_message plus the three task-board tools.
const DISPATCH_TOOLS = [
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_TOOL_GOAL_VIEW,
  TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
  TEAM_DISPATCH_TOOL_TASK_REVIEW,
];

const NOW = 1_700_000_000_000;
const SNAPSHOT = {
  version: 1 as const,
  generatedAt: NOW - 4000,
  teams: [{ name: 'S219团队', members: [{ name: '小鲸鱼', state: 'idle' as const, queued: 0 }] }],
  quota: [],
};
const JOB = { runId: 'run-s219', channelId: 'chan-team-1', partnerId: 'deepseek', teamChannel: true };
const TEAM_OWN = '11111111-1111-4111-8111-111111111111';
const TEAM_B = '22222222-2222-4222-8222-222222222222';
const TEAM_A = '33333333-3333-4333-8333-333333333333';
const TEAM_Z = '44444444-4444-4444-8444-444444444444';
// Rust team ids are UUIDs (CROSS_TEAM_TEAM_ID_RE); fixtures mirror that.
const TEAMS = [
  { id: TEAM_OWN, name: '自己的团队', channelId: 'chan-team-1' },
  { id: TEAM_B, name: 'Beta', channelId: 'chan-b' },
  { id: TEAM_A, name: 'Alpha', channelId: 'chan-a' },
  { id: TEAM_A, name: 'Alpha 重复', channelId: 'chan-a2' },
  { id: '', name: '坏条目', channelId: 'chan-x' },
  { id: 'not-a-team-id', name: '坏 id', channelId: 'chan-y' },
  { id: '55555555-5555-4555-8555-555555555555', name: '', channelId: 'chan-c' },
];

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (dirs.length) await fsp.rm(dirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

async function makeTemp(): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'tellurion-s219-'));
  dirs.push(dir);
  return dir;
}

async function setup(opts: { env?: Record<string, string | undefined>; snapshot?: boolean } = {}) {
  const dir = await makeTemp();
  const env = opts.env ?? { TELLURION_TOOL_DELIVERY: '1' };
  const settings = createToolDeliverySettingsStore({ userDataPath: dir, env });
  const statusStore = createTeamStatusStore({ userDataPath: dir, now: () => NOW });
  if (opts.snapshot !== false) await statusStore.write(SNAPSHOT);
  const listTeams = vi.fn(async () => TEAMS);
  const send = vi.fn(async (_input: unknown) => ({
    ok: true as const,
    data: { teamId: TEAM_B, teamName: 'Beta', woke: true, wokePartner: '龙娘' },
  }));
  // S224 (#137): peer-dispatch send seam (same lazy service call the broker uses).
  const teamDispatchSend = vi.fn(async (_input: unknown) => ({
    ok: true as const,
    data: { queued: [{ partnerId: 'p2', name: '二号' }], picked: null },
  }));
  // S225: task-board seam (same lazy service call the broker uses).
  const teamDispatchTasks = vi.fn(async (input: any): Promise<any> => {
    if (input?.op === 'list') return { ok: true, data: { tasks: [] } };
    if (input?.op === 'create') {
      return {
        ok: true,
        data: {
          task: {
            id: 'task-new',
            title: input.title,
            status: 'pending',
            owner: input.owner ?? null,
            blockedBy: input.blockedBy ?? [],
            updatedAt: 1700000000100,
          },
        },
      };
    }
    return {
      ok: true,
      data: {
        task: {
          id: input?.id ?? 'task-1',
          title: '修好登录',
          status: input?.status ?? 'pending',
          owner: input?.owner ?? null,
          blockedBy: [],
          updatedAt: 1700000000200,
        },
      },
    };
  });
  // S234: goal-board seam (POST /v1/internal/team/goal behind the broker).
  const teamDispatchGoal = vi.fn(async (_input: any): Promise<any> => ({
    ok: true,
    data: {
      goalTitle: '把登录修好',
      autopilot: true,
      tasks: [
        {
          id: 'task-1',
          title: '修好登录',
          status: 'in_progress',
          owner: '二号',
          blockedBy: [],
          updatedAt: NOW,
          position: 0,
          checklist: [
            { title: '改 CSS', done: true },
            { title: '补测试', done: false },
          ],
          needsReview: true,
          reviewState: 'waiting',
          reviewRound: 1,
        },
      ],
    },
  }));
  // S234b: review / proposal seams (POST /v1/internal/team/review|proposal behind the broker).
  const teamDispatchReview = vi.fn(async (input: any): Promise<any> => ({
    ok: true,
    data: {
      task: {
        id: input.id,
        title: '修好登录',
        status: input.verdict === 'pass' ? 'completed' : 'in_progress',
        owner: '二号',
        blockedBy: [],
        updatedAt: NOW,
        needsReview: true,
        reviewState: input.verdict === 'pass' ? 'passed' : 'changes',
        reviewRound: 1,
      },
    },
  }));
  const teamDispatchProposal = vi.fn(async (input: any): Promise<any> => ({
    ok: true,
    data: { id: 'q-card-1', taskId: input.id, field: input.field },
  }));
  const make = (overrides: Record<string, unknown> = {}) =>
    createApiTeamTools({
      userDataPath: dir,
      settings,
      statusStore,
      listTeams,
      send: send as never,
      teamDispatchSend: teamDispatchSend as never,
      teamDispatchTasks: teamDispatchTasks as never,
      teamDispatchGoal: teamDispatchGoal as never,
      teamDispatchReview: teamDispatchReview as never,
      teamDispatchProposal: teamDispatchProposal as never,
      env,
      now: () => NOW,
      ...overrides,
    });
  return { dir, env, settings, statusStore, listTeams, send, teamDispatchSend, teamDispatchTasks, teamDispatchGoal, teamDispatchReview, teamDispatchProposal, make };
}

function toolCall(id: string, name: string, args = '{}') {
  return { id, type: 'function', function: { name, arguments: args } };
}

function names(set: ApiTeamToolSet): string[] {
  return set.tools().map((def) => ((def.function as { name: string })?.name ?? ''));
}

function parseContent(content: string): any {
  return JSON.parse(content);
}

describe('createApiTeamTools: eligibility', () => {
  it('S346: default-on packaged API team tools still respect switches and channel boundaries', async () => {
    const s = await setup({ env: {}, snapshot: false });
    const api = s.make({ isPackaged: true });
    for (const partnerId of ['deepseek', 'custom-local']) {
      const job = { ...JOB, partnerId, channelId: 'hm-' + 'c'.repeat(64) };
      expect(names((await api.forRun(job))!)).toEqual(DISPATCH_TOOLS);
      expect(await api.forRun({ ...job, teamChannel: false })).toBeNull();
      expect(await s.make({ isPackaged: true, env: { TELLURION_TOOL_DELIVERY: '0' } }).forRun(job)).toBeNull();
      await s.settings.patch(partnerId, { teamDispatch: false });
      expect(await api.forRun(job)).toBeNull();
    }
  });

  it('returns null when the tool delivery gate is off', async () => {
    const s = await setup({ env: {} });
    await s.settings.patch('deepseek', { crossTeam: true });
    const set = await s.make().forRun(JOB);
    expect(set).toBeNull();
  });

  it('requires teamChannel, the API partner id and a complete run context', async () => {
    const s = await setup();
    const factory = s.make();
    expect(await factory.forRun({ ...JOB, teamChannel: false })).toBeNull();
    expect(await factory.forRun({ ...JOB, runId: '' })).toBeNull();
    expect(await factory.forRun({ ...JOB, runId: 'has space' })).toBeNull();
    expect(await factory.forRun({ ...JOB, runId: 'x'.repeat(129) })).toBeNull();
    expect(await factory.forRun({ ...JOB, channelId: undefined })).toBeNull();
    expect(await factory.forRun({ ...JOB, partnerId: '' })).toBeNull();
    expect(await factory.forRun({ ...JOB, partnerId: 'claude' })).toBeNull();
    expect(await factory.forRun({ ...JOB, partnerId: 'codex' })).toBeNull();
    expect(await factory.forRun({ ...JOB, partnerId: 'gemini' })).toBeNull();
    expect(await factory.forRun(null)).toBeNull();
    expect(await factory.forRun('job')).toBeNull();
    expect(await factory.forRun({ ...JOB, runId: 'r1', channelId: 'c1', partnerId: 'deepseek', teamChannel: true })).not.toBeNull();
    expect(await factory.forRun({ ...JOB, partnerId: 'custom-abc_1' })).not.toBeNull();
  });

  it('builds the directory from PartnerToolSwitches (teamStatus + teamDispatch default on, crossTeam opt-in)', async () => {
    const s = await setup();
    // default switches (S224/S225): teamStatus on, teamDispatch on (send_message + 3 task tools), crossTeam off
    let set = await s.make().forRun(JOB);
    expect(names(set!)).toEqual([TEAM_STATUS_TOOL_NAME, ...DISPATCH_TOOLS]);
    let def = set!.tools()[0] as any;
    expect(def.type).toBe('function');
    expect(def.function.name).toBe(TEAM_STATUS_TOOL_NAME);
    expect(typeof def.function.description).toBe('string');
    expect(def.function.parameters).toMatchObject({ type: 'object' });

    // all three off → no tools at all
    await s.settings.patch('deepseek', { teamStatus: false, crossTeam: false, teamDispatch: false });
    expect(await s.make().forRun(JOB)).toBeNull();

    // crossTeam only → the two cross-team tools even without a snapshot
    await s.settings.patch('deepseek', { teamStatus: false, crossTeam: true });
    set = await s.make().forRun(JOB);
    expect(names(set!)).toEqual([CROSS_TEAM_TOOL_LIST_TEAMS, CROSS_TEAM_TOOL_SEND_MESSAGE]);

    // teamDispatch only → send_message + the three task-board tools
    await s.settings.patch('deepseek', { crossTeam: false, teamDispatch: true });
    set = await s.make().forRun(JOB);
    expect(names(set!)).toEqual(DISPATCH_TOOLS);

    // teamStatus on but snapshot missing → only teamDispatch (default on) is offered
    const s2 = await setup({ snapshot: false });
    expect(names((await s2.make().forRun(JOB))!)).toEqual(DISPATCH_TOOLS);
    await s2.settings.patch('deepseek', { crossTeam: true });
    expect(names((await s2.make().forRun(JOB))!)).toEqual([
      CROSS_TEAM_TOOL_LIST_TEAMS,
      CROSS_TEAM_TOOL_SEND_MESSAGE,
      ...DISPATCH_TOOLS,
    ]);

    // switches are per partner: custom-other keeps defaults (teamDispatch on, no snapshot)
    const c = await s2.make().forRun({ ...JOB, partnerId: 'custom-other' });
    expect(names(c!)).toEqual(DISPATCH_TOOLS);
    await s2.settings.patch('custom-other', { teamStatus: true, crossTeam: true });
    expect(names((await s2.make().forRun({ ...JOB, partnerId: 'custom-other' }))!)).toEqual([
      CROSS_TEAM_TOOL_LIST_TEAMS,
      CROSS_TEAM_TOOL_SEND_MESSAGE,
      ...DISPATCH_TOOLS,
    ]);
  });
});

describe('createApiTeamTools: team_system_status', () => {
  it('reads the same snapshot file and returns the view', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([toolCall('call_1', TEAM_STATUS_TOOL_NAME)]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    const parsed = parseContent(out[0].content);
    expect(parsed).toEqual({
      ok: true,
      data: {
        version: 1,
        generatedAt: NOW - 4000,
        ageSeconds: 4,
        stale: false,
        teams: SNAPSHOT.teams,
        quota: [],
      },
    });
  });

  it('re-checks the switch and snapshot on every call, and validates args', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    expect(parseContent((await set.run([toolCall('c', TEAM_STATUS_TOOL_NAME, '{"x":1}')]))[0].content)).toEqual({
      ok: true,
      error: { code: 'INVALID_ARGS', message: CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS },
    });
    expect(parseContent((await set.run([toolCall('c', TEAM_STATUS_TOOL_NAME, '{bad')]))[0].content)).toEqual({
      ok: true,
      error: { code: 'INVALID_ARGS', message: CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS },
    });

    await s.settings.patch('deepseek', { teamStatus: false });
    expect(parseContent((await set.run([toolCall('c', TEAM_STATUS_TOOL_NAME)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_STATUS_UNAVAILABLE_TEXT },
    });

    await s.settings.patch('deepseek', { teamStatus: true });
    await fsp.rm(s.statusStore.file, { force: true });
    expect(parseContent((await set.run([toolCall('c', TEAM_STATUS_TOOL_NAME)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_STATUS_UNAVAILABLE_TEXT },
    });
  });
});

describe('createApiTeamTools: list_teams / send_team_message', () => {
  it('list_teams hides the own team, dedupes and sorts; reads switches per call', async () => {
    const s = await setup();
    await s.settings.patch('deepseek', { crossTeam: true });
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([toolCall('list_1', CROSS_TEAM_TOOL_LIST_TEAMS)]);
    expect(parseContent(out[0].content)).toEqual({
      ok: true,
      data: { teams: [{ id: TEAM_A, name: 'Alpha' }, { id: TEAM_B, name: 'Beta' }] },
    });
    expect(s.listTeams).toHaveBeenCalledTimes(1);

    expect(parseContent((await set.run([toolCall('l', CROSS_TEAM_TOOL_LIST_TEAMS, '{"x":1}')]))[0].content)).toEqual({
      ok: true,
      error: { code: 'INVALID_ARGS', message: CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS },
    });

    await s.settings.patch('deepseek', { crossTeam: false });
    expect(parseContent((await set.run([toolCall('l', CROSS_TEAM_TOOL_LIST_TEAMS)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE },
    });
    expect(s.listTeams).toHaveBeenCalledTimes(1);

    await s.settings.patch('deepseek', { crossTeam: true });
    s.listTeams.mockRejectedValueOnce(new Error('offline'));
    expect(parseContent((await set.run([toolCall('l', CROSS_TEAM_TOOL_LIST_TEAMS)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE },
    });
  });

  it('send_team_message passes the run context and maps broker outcomes', async () => {
    const s = await setup();
    await s.settings.patch('deepseek', { crossTeam: true });
    const set = (await s.make().forRun(JOB))!;

    const ok = await set.run([
      toolCall(
        'send_1',
        CROSS_TEAM_TOOL_SEND_MESSAGE,
        `{"team_id":" ${TEAM_B} ","message":" 你好 ","to_partner":" 龙娘 "}`,
      ),
    ]);
    expect(s.send).toHaveBeenCalledWith({
      runId: 'run-s219',
      channelId: 'chan-team-1',
      partnerId: 'deepseek',
      targetTeamId: TEAM_B,
      message: '你好',
      toPartnerName: '龙娘',
    });
    expect(parseContent(ok[0].content)).toEqual({
      ok: true,
      data: { teamId: TEAM_B, teamName: 'Beta', woke: true, wokePartner: '龙娘' },
    });

    s.send.mockResolvedValueOnce({
      ok: true,
      data: { teamId: TEAM_B, teamName: 'Beta', woke: false, wokePartner: 'ignored' },
    } as never);
    expect(
      parseContent(
        (
          await set.run([
            toolCall('send_2', CROSS_TEAM_TOOL_SEND_MESSAGE, `{"team_id":"${TEAM_B}","message":"hi"}`),
          ])
        )[0].content,
      ),
    ).toEqual({ ok: true, data: { teamId: TEAM_B, teamName: 'Beta', woke: false, wokePartner: null } });

    for (const code of ['UNKNOWN_TEAM', 'RATE_LIMITED', 'LOOP_LIMIT', 'SAME_TEAM', 'SAME_PARTNER'] as const) {
      s.send.mockResolvedValueOnce({ ok: false, code } as never);
      expect(
        parseContent(
          (
            await set.run([
              toolCall('send_e', CROSS_TEAM_TOOL_SEND_MESSAGE, `{"team_id":"${TEAM_Z}","message":"hi"}`),
            ])
          )[0].content,
        ),
      ).toEqual({ ok: true, error: { code, message: CROSS_TEAM_ERROR_TEXTS[code] } });
    }

    // invalid args → model-visible, send not called
    const callsBefore = s.send.mock.calls.length;
    for (const bad of [
      '{}',
      `{"team_id":"${TEAM_B}"}`,
      `{"team_id":"${TEAM_B}","message":"hi","extra":1}`,
      'not json',
    ]) {
      const out = await set.run([toolCall('bad', CROSS_TEAM_TOOL_SEND_MESSAGE, bad)]);
      expect(parseContent(out[0].content)).toEqual({
        ok: true,
        error: { code: 'INVALID_ARGS', message: CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS },
      });
    }
    expect(s.send.mock.calls.length).toBe(callsBefore);

    // switch turned off mid-run → UNAVAILABLE, send not called
    await s.settings.patch('deepseek', { crossTeam: false });
    const beforeOff = s.send.mock.calls.length;
    expect(
      parseContent(
        (
          await set.run([
            toolCall('off', CROSS_TEAM_TOOL_SEND_MESSAGE, `{"team_id":"${TEAM_B}","message":"hi"}`),
          ])
        )[0].content,
      ),
    ).toEqual({ ok: true, error: { code: 'UNAVAILABLE', message: CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE } });
    expect(s.send.mock.calls.length).toBe(beforeOff);

    // send throwing / malformed outcome → UNAVAILABLE
    await s.settings.patch('deepseek', { crossTeam: true });
    s.send.mockRejectedValueOnce(new Error('boom'));
    expect(
      parseContent(
        (
          await set.run([
            toolCall('boom', CROSS_TEAM_TOOL_SEND_MESSAGE, `{"team_id":"${TEAM_B}","message":"hi"}`),
          ])
        )[0].content,
      ),
    ).toEqual({ ok: true, error: { code: 'UNAVAILABLE', message: CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE } });
    s.send.mockResolvedValueOnce({ ok: false, code: 'WAT' } as never);
    expect(
      parseContent(
        (
          await set.run([
            toolCall('weird', CROSS_TEAM_TOOL_SEND_MESSAGE, `{"team_id":"${TEAM_B}","message":"hi"}`),
          ])
        )[0].content,
      ),
    ).toEqual({ ok: true, error: { code: 'UNAVAILABLE', message: CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE } });
  });
});

describe('createApiTeamTools: run/stop shape', () => {
  it('returns one tool message per call, stops cleanly and reports CANCELLED afterwards', async () => {
    const s = await setup();
    await s.settings.patch('deepseek', { crossTeam: true });
    const set = (await s.make().forRun(JOB))!;
    expect(set.stopped).toBe(false);

    const out = await set.run([
      toolCall('a', TEAM_STATUS_TOOL_NAME),
      toolCall('b', CROSS_TEAM_TOOL_LIST_TEAMS),
      toolCall('c', 'not_a_tool'),
    ]);
    expect(out.map((m) => m.tool_call_id)).toEqual(['a', 'b', 'c']);
    expect(parseContent(out[0].content).ok).toBe(true);
    expect(parseContent(out[1].content).ok).toBe(true);
    expect(parseContent(out[2].content)).toEqual({
      ok: true,
      error: { code: 'INVALID_ARGS', message: CROSS_TEAM_ERROR_TEXTS.INVALID_ARGS },
    });

    const controller = new AbortController();
    controller.abort();
    set.stop();
    expect(set.stopped).toBe(true);
    expect(names(set)).toEqual([
      TEAM_STATUS_TOOL_NAME,
      CROSS_TEAM_TOOL_LIST_TEAMS,
      CROSS_TEAM_TOOL_SEND_MESSAGE,
      ...DISPATCH_TOOLS,
    ]);
    const after = await set.run([toolCall('d', TEAM_STATUS_TOOL_NAME)], controller.signal);
    expect(parseContent(after[0].content)).toEqual({
      ok: true,
      error: { code: 'CANCELLED', message: 'The run was cancelled.' },
    });
  });
});

describe('createApiTeamTools: runToolLoop + fake provider', () => {
  it('lists the tools, executes a call and feeds the result back into the next round', async () => {
    const s = await setup();
    await s.settings.patch('deepseek', { crossTeam: true });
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
              tool_calls: [toolCall('call_1', TEAM_STATUS_TOOL_NAME, '{}')],
            },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      },
      {
        model: 'deepseek-chat',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '团队 S219团队 空闲' } }],
        usage: { prompt_tokens: 4, completion_tokens: 3 },
      },
    ];
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json(responses[requests.length - 1]);
    });

    const result = (await runToolLoop({
      job: { runId: 'run-s219', partnerId: 'deepseek', channelId: 'chan-team-1', text: '请查团队状态', history: [] },
      baseUrl: 'https://api.deepseek.com',
      key: 'sk-fixture',
      model: 'deepseek-chat',
      signal: new AbortController().signal,
      tools: set,
    })) as any;

    expect(requests).toHaveLength(2);
    expect(requests[0].url).toContain('/chat/completions');
    const listed = (requests[0].body.tools as any[]).map((t) => t.function.name);
    expect(listed).toEqual([
      TEAM_STATUS_TOOL_NAME,
      CROSS_TEAM_TOOL_LIST_TEAMS,
      CROSS_TEAM_TOOL_SEND_MESSAGE,
      ...DISPATCH_TOOLS,
    ]);
    expect(requests[0].body.parallel_tool_calls).toBe(false);
    const secondMessages = requests[1].body.messages as any[];
    const toolMessage = secondMessages.find((m) => m.role === 'tool');
    expect(toolMessage.tool_call_id).toBe('call_1');
    expect(JSON.parse(toolMessage.content)).toMatchObject({ ok: true, data: { teams: SNAPSHOT.teams } });
    expect(result.text).toBe('团队 S219团队 空闲');
    // runToolLoop itself does not stop the set; the providers wrapper does in its finally.
    expect(set.stopped).toBe(false);
    set.stop();
    expect(set.stopped).toBe(true);
  });
});

describe('dispatch.mjs wiring for apiTeamTools', () => {
  function startHarness(job: Record<string, unknown>, providers: Record<string, unknown>) {
    const updates: Array<Record<string, any>> = [];
    let claimed = false;
    const request = vi.fn(async (path: string, method?: string, body?: any) => {
      if (path === '/v1/internal/claim' && method === 'POST') {
        if (!claimed) {
          claimed = true;
          return job;
        }
        return null;
      }
      if (path === '/v1/internal/runs/' + job.runId && method === 'POST') {
        updates.push(body);
        return {};
      }
      if (path === '/v1/internal/quota') return {};
      if (path === '/v1/partners') return { items: [] };
      return {};
    });
    const stream = { readyState: 1, addEventListener: vi.fn(), close: vi.fn() };
    const stop = startDispatch(
      request as any,
      (_after: number, _onEvent: (e: any) => void) => stream as any,
      'profile',
      providers,
      0,
      undefined,
      undefined,
      undefined,
    );
    return { updates, request, stop };
  }

  async function waitForTerminal(updates: Array<Record<string, any>>): Promise<Record<string, any>> {
    const start = Date.now();
    while (Date.now() - start < 8000) {
      const last = [...updates].reverse().find((u) => u.phase === 'completed' || u.phase === 'failed');
      if (last) return last;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('timeout waiting for dispatch update');
  }

  it('hands the team tools to a DeepSeek team-channel run', async () => {
    const s = await setup();
    await s.settings.patch('deepseek', { crossTeam: true });
    const factory = s.make();
    const requests: any[] = [];
    const responses = [
      {
        model: 'deepseek-chat',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: '', tool_calls: [toolCall('call_1', TEAM_STATUS_TOOL_NAME, '{}')] },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
      {
        model: 'deepseek-chat',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '好了' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      },
    ];
    vi.stubGlobal('fetch', async (url: any, init: any) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json(responses[requests.length - 1]);
    });

    const h = startHarness(
      {
        runId: 'run-ds-1',
        requestId: 'req-ds-1',
        partnerId: 'deepseek',
        channelId: 'chan-team-1',
        text: '请查团队状态',
        history: [],
        teamChannel: true,
        model: 'deepseek-chat',
        effort: 'low',
      },
      {
        deepseek: { apiKey: 'sk-fixture', model: 'deepseek-chat', effort: 'low' },
        apiTeamTools: (job: unknown) => factory.forRun(job),
      },
    );
    try {
      const last = await waitForTerminal(h.updates);
      expect(last.phase).toBe('completed');
      expect(last.text).toBe('好了');
    } finally {
      h.stop();
    }
    expect(requests).toHaveLength(2);
    const listed = (requests[0].body.tools as any[]).map((t) => t.function.name);
    expect(listed).toEqual([
      TEAM_STATUS_TOOL_NAME,
      CROSS_TEAM_TOOL_LIST_TEAMS,
      CROSS_TEAM_TOOL_SEND_MESSAGE,
      ...DISPATCH_TOOLS,
    ]);
    const toolMessage = (requests[1].body.messages as any[]).find((m) => m.role === 'tool');
    expect(JSON.parse(toolMessage.content)).toMatchObject({
      ok: true,
      data: { teams: [{ name: 'S219团队' }] },
    });
  });

  it('leaves a non-team-channel API run text-only (apiTeamTools is still asked, returns null)', async () => {
    const s = await setup();
    await s.settings.patch('deepseek', { crossTeam: true });
    const factory = s.make();
    const apiTeamTools = vi.fn((job: unknown) => factory.forRun(job));
    vi.stubGlobal('fetch', async () => Response.json({
      model: 'deepseek-chat',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '纯文字' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }));
    const h = startHarness(
      {
        runId: 'run-ds-2',
        requestId: 'req-ds-2',
        partnerId: 'deepseek',
        channelId: 'chan-chat',
        text: '你好',
        history: [],
        teamChannel: false,
        model: 'deepseek-chat',
        effort: 'low',
      },
      {
        deepseek: { apiKey: 'sk-fixture', model: 'deepseek-chat', effort: 'low' },
        apiTeamTools,
      },
    );
    try {
      const last = await waitForTerminal(h.updates);
      expect(last.phase).toBe('completed');
      expect(last.text).toBe('纯文字');
    } finally {
      h.stop();
    }
    expect(apiTeamTools).toHaveBeenCalledTimes(1);
  });
});

describe('PartnerToolSwitches storage for API partners (S219)', () => {
  it('accepts deepseek / custom-* only for teamStatus, crossTeam & teamDispatch and persists them', async () => {
    const s = await setup();
    expect(await s.settings.patch('gemini', { teamStatus: false })).toEqual({ ok: false, code: 'INVALID' });
    expect(await s.settings.patch('deepseek', { skills: false })).toEqual({ ok: false, code: 'INVALID' });
    expect(await s.settings.patch('custom-abc', { knowledge: false })).toEqual({ ok: false, code: 'INVALID' });
    expect(await s.settings.patch('custom-', { crossTeam: true })).toEqual({ ok: false, code: 'INVALID' });
    expect(await s.settings.patch('deepseek', { crossTeam: 'yes' })).toEqual({ ok: false, code: 'INVALID' });

    expect(await s.settings.patch('deepseek', { teamStatus: false, crossTeam: true })).toMatchObject({ ok: true });
    expect(await s.settings.patch('custom-uuid-1', { crossTeam: true })).toMatchObject({ ok: true });

    // fresh store (same dir) reads the stored values back
    const again = createToolDeliverySettingsStore({
      userDataPath: s.dir,
      env: { TELLURION_TOOL_DELIVERY: '1' },
    });
    expect(await again.partner('deepseek')).toEqual({
      skills: true,
      knowledge: true,
      teamStatus: false,
      imageGen: true,
      crossTeam: true,
      teamDispatch: true,
      // S262: app tools (cron / skill drafts) are CLI-only, never stored on for API partners.
      appTools: false,
    });
    expect((await again.partner('custom-uuid-1')).crossTeam).toBe(true);
    expect((await again.state()).partners.deepseek.crossTeam).toBe(true);
  });
});

describe('createApiTeamTools: goal_view + G1a task-board fields (S234)', () => {
  it('offers goal_view last with an empty object schema and returns the goal board as plain-language text', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    expect(names(set)).toEqual([TEAM_STATUS_TOOL_NAME, ...DISPATCH_TOOLS]);
    const goalDef = set.tools().find((d) => (d as any).function.name === TEAM_DISPATCH_TOOL_GOAL_VIEW) as any;
    expect(goalDef.function.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: false });

    const out = await set.run([toolCall('goal-1', TEAM_DISPATCH_TOOL_GOAL_VIEW, '{}')]);
    const parsed = parseContent(out[0].content);
    expect(parsed.ok).toBe(true);
    expect(parsed.text).toContain('团队目标：「把登录修好」，自动推进：开着。');
    expect(parsed.text).toContain('目标看板共 1 张卡片');
    expect(parsed.text).toContain('小步骤 1/2（[x] 改 CSS；[ ] 补测试）');
    expect(parsed.text).toContain('审查：排队等审查（第 1 轮）');
    expect(s.teamDispatchGoal).toHaveBeenCalledTimes(1);
    expect(s.teamDispatchGoal).toHaveBeenCalledWith({
      runId: 'run-s219',
      channelId: 'chan-team-1',
      partnerId: 'deepseek',
    });
  });

  it('rejects goal_view arguments as INVALID and reports a missing seam as UNAVAILABLE', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([
      toolCall('g1', TEAM_DISPATCH_TOOL_GOAL_VIEW, '{"runId":"other"}'),
      toolCall('g2', TEAM_DISPATCH_TOOL_GOAL_VIEW, '{"cwd":"C:\\\\work"}'),
      toolCall('g3', TEAM_DISPATCH_TOOL_GOAL_VIEW, '{"limit":3}'),
    ]);
    for (const m of out) {
      expect(parseContent(m.content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    expect(s.teamDispatchGoal).not.toHaveBeenCalled();

    const missing = (await s.make({ teamDispatchGoal: undefined }).forRun(JOB))!;
    const res = await missing.run([toolCall('g4', TEAM_DISPATCH_TOOL_GOAL_VIEW)]);
    expect(parseContent(res[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });
  });

  it('passes FORBIDDEN through and masks garbage/throw as UNAVAILABLE', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;

    s.teamDispatchGoal.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' } as never);
    const forbidden = parseContent((await set.run([toolCall('f', TEAM_DISPATCH_TOOL_GOAL_VIEW)]))[0].content);
    expect(forbidden).toEqual({ ok: true, error: { code: 'FORBIDDEN', message: TEAM_DISPATCH_ERROR_TEXTS.FORBIDDEN } });

    s.teamDispatchGoal.mockResolvedValueOnce({ ok: true, data: { tasks: [{ id: 'task-1' }] } } as never);
    const garbage = parseContent((await set.run([toolCall('b', TEAM_DISPATCH_TOOL_GOAL_VIEW)]))[0].content);
    expect(garbage).toEqual({ ok: true, error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT } });

    s.teamDispatchGoal.mockRejectedValueOnce(new Error('boom'));
    const thrown = parseContent((await set.run([toolCall('t', TEAM_DISPATCH_TOOL_GOAL_VIEW)]))[0].content);
    expect(thrown).toEqual({ ok: true, error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT } });
  });

  it('forwards parentId/checklist on task_create and checklist/note on task_update, rejecting bad shapes as INVALID', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([
      toolCall(
        'c1',
        TEAM_DISPATCH_TOOL_TASK_CREATE,
        JSON.stringify({ title: '补测试', parentId: ' task-1 ', checklist: [{ title: ' 改 CSS ', done: true }] })
      ),
      toolCall(
        'u1',
        TEAM_DISPATCH_TOOL_TASK_UPDATE,
        JSON.stringify({ id: 'task-1', expectedUpdatedAt: NOW, checklist: [], note: '  先别动  ' })
      ),
      toolCall('bad1', TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: 'x', status: 'pending' })),
      toolCall('bad2', TEAM_DISPATCH_TOOL_TASK_CREATE, JSON.stringify({ title: 'x', checklist: [{ title: 'a', done: 'yes' }] })),
      toolCall('bad3', TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: NOW, parentId: 'task-0' })),
      toolCall('bad4', TEAM_DISPATCH_TOOL_TASK_UPDATE, JSON.stringify({ id: 'task-1', expectedUpdatedAt: NOW, note: 'x'.repeat(2001) })),
    ]);
    expect(parseContent(out[0].content).ok).toBe(true);
    expect(parseContent(out[1].content).ok).toBe(true);
    for (const i of [2, 3, 4, 5]) {
      expect(parseContent(out[i].content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    expect(s.teamDispatchTasks).toHaveBeenCalledTimes(2);
    expect(s.teamDispatchTasks.mock.calls[0][0]).toMatchObject({
      runId: 'run-s219',
      channelId: 'chan-team-1',
      partnerId: 'deepseek',
      op: 'create',
      title: '补测试',
      parentId: 'task-1',
      checklist: [{ title: '改 CSS', done: true }],
    });
    expect(s.teamDispatchTasks.mock.calls[1][0]).toMatchObject({
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: NOW,
      checklist: [],
      note: '先别动',
    });
  });
});

describe('createApiTeamTools: task_review + task_propose_change (S234b)', () => {
  it('offers both G1b tools after goal_view with the shared schemas', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    expect(names(set)).toEqual([TEAM_STATUS_TOOL_NAME, ...DISPATCH_TOOLS]);
    const defs = set.tools() as any[];
    const proposal = defs.find((d) => d.function.name === TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE)!.function;
    const review = defs.find((d) => d.function.name === TEAM_DISPATCH_TOOL_TASK_REVIEW)!.function;
    expect(proposal.parameters).toMatchObject({
      type: 'object',
      required: ['id', 'field', 'reason', 'discussedBy'],
      additionalProperties: false,
    });
    expect(Object.keys(proposal.parameters.properties).sort()).toEqual(['discussedBy', 'field', 'id', 'reason', 'to']);
    expect(review.parameters).toMatchObject({
      type: 'object',
      required: ['id', 'verdict'],
      additionalProperties: false,
    });
    expect(Object.keys(review.parameters.properties).sort()).toEqual(['id', 'note', 'verdict']);
  });

  it('binds the run identity, forwards parsed review args and returns plain-language texts', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([
      toolCall('r1', TEAM_DISPATCH_TOOL_TASK_REVIEW, JSON.stringify({ id: 'task-1', verdict: 'pass', note: '   ' })),
      toolCall(
        'r2',
        TEAM_DISPATCH_TOOL_TASK_REVIEW,
        JSON.stringify({ id: 'task-1', verdict: 'changes', note: ' 登录按钮还是没反应 ' })
      ),
    ]);
    expect(parseContent(out[0].content)).toEqual({
      ok: true,
      text: '审查通过：id=task-1，标题「修好登录」，状态：已完成，负责人：二号，审查：审查通过（第 1 轮）。这张卡片已经完成，不用再做什么。',
    });
    expect(parseContent(out[1].content)).toEqual({
      ok: true,
      text: '已退回修改（第 1 轮，卡片已经退回给负责人修改）：id=task-1，标题「修好登录」，状态：进行中，负责人：二号，审查：要改（第 1 轮）。',
    });
    expect(s.teamDispatchReview.mock.calls.map((c) => c[0])).toEqual([
      { runId: 'run-s219', channelId: 'chan-team-1', partnerId: 'deepseek', id: 'task-1', verdict: 'pass' },
      {
        runId: 'run-s219',
        channelId: 'chan-team-1',
        partnerId: 'deepseek',
        id: 'task-1',
        verdict: 'changes',
        note: '登录按钮还是没反应',
      },
    ]);

    s.teamDispatchReview.mockResolvedValueOnce({
      ok: true,
      data: {
        task: {
          id: 'task-1',
          title: '修好登录',
          status: 'in_progress',
          owner: '二号',
          blockedBy: [],
          updatedAt: NOW,
          needsReview: true,
          reviewState: 'changes',
          reviewRound: 2,
        },
      },
    } as never);
    const twice = parseContent(
      (await set.run([toolCall('r3', TEAM_DISPATCH_TOOL_TASK_REVIEW, JSON.stringify({ id: 'task-1', verdict: 'changes', note: '第二次' }))]))[0]
        .content
    );
    expect(twice.ok).toBe(true);
    expect(twice.text).toBe(
      '已退回修改（第 2 轮，已经退回两次，接下来由用户决定是否继续）：id=task-1，标题「修好登录」，状态：进行中，负责人：二号，审查：要改（第 2 轮）。'
    );
  });

  it('binds the run identity, forwards parsed proposal args (no `to` for delete) and explains the user decides', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const out = await set.run([
      toolCall(
        'p1',
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        JSON.stringify({
          id: 'task-1',
          field: 'title',
          to: ' 修好登录页 ',
          reason: ' 标题写错了 ',
          discussedBy: [' 小克 ', '小克', '二号'],
        })
      ),
      toolCall(
        'p2',
        TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE,
        JSON.stringify({ id: 'task-1', field: 'delete', to: ' ', reason: '重复卡片', discussedBy: [] })
      ),
    ]);
    expect(parseContent(out[0].content)).toEqual({
      ok: true,
      text:
        '已送出改动提议（改标题）：卡片 id=task-1，提议编号=q-card-1。看板上的卡片现在还没有改：' +
        '提议会出现在用户那边的协作面板里，等用户按「同意」才会生效；按「不同意」会把理由交回给你。' +
        '不要自己改看板，也不要重复送同一份提议。',
    });
    expect(parseContent(out[1].content)).toEqual({
      ok: true,
      text:
        '已送出改动提议（删除卡片）：卡片 id=task-1，提议编号=q-card-1。看板上的卡片现在还没有改：' +
        '提议会出现在用户那边的协作面板里，等用户按「同意」才会生效；按「不同意」会把理由交回给你。' +
        '不要自己改看板，也不要重复送同一份提议。',
    });
    expect(s.teamDispatchProposal.mock.calls.map((c) => c[0])).toEqual([
      {
        runId: 'run-s219',
        channelId: 'chan-team-1',
        partnerId: 'deepseek',
        id: 'task-1',
        field: 'title',
        to: '修好登录页',
        reason: '标题写错了',
        discussedBy: ['小克', '二号'],
      },
      {
        runId: 'run-s219',
        channelId: 'chan-team-1',
        partnerId: 'deepseek',
        id: 'task-1',
        field: 'delete',
        reason: '重复卡片',
        discussedBy: [],
      },
    ]);
    expect('to' in s.teamDispatchProposal.mock.calls[1][0]).toBe(false);
  });

  it('rejects bad review / proposal args as INVALID (and non-object args as INVALID_ARGS) before calling seams', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const badArgs: [string, Record<string, unknown>][] = [
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'approve' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'changes', note: '   ' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', note: 'x'.repeat(1001) }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', runId: 'other' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'task-1', verdict: 'pass', partnerId: 'claude' }],
      [TEAM_DISPATCH_TOOL_TASK_REVIEW, { id: 'bad id', verdict: 'pass' }],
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
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'description', to: 5, reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, { id: 'task-1', field: 'delete', reason: 'x', discussedBy: [], extra: 1 }],
    ];
    const out = await set.run([
      ...badArgs.map(([name, args], i) => toolCall(`bad${i}`, name, JSON.stringify(args))),
      toolCall('badJson1', TEAM_DISPATCH_TOOL_TASK_REVIEW, '{bad'),
      toolCall('badJson2', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, '[]'),
    ]);
    for (const m of out.slice(0, badArgs.length)) {
      expect(parseContent(m.content)).toEqual({
        ok: true,
        error: { code: 'INVALID', message: TEAM_DISPATCH_ERROR_TEXTS.INVALID },
      });
    }
    for (const m of out.slice(badArgs.length)) {
      expect(parseContent(m.content).error.code).toBe('INVALID_ARGS');
    }
    expect(s.teamDispatchReview).not.toHaveBeenCalled();
    expect(s.teamDispatchProposal).not.toHaveBeenCalled();
  });

  it('passes FORBIDDEN / REVISION_CONFLICT (with latest card) through and masks missing seams, throws and garbage as UNAVAILABLE', async () => {
    const s = await setup();
    const set = (await s.make().forRun(JOB))!;
    const reviewArgs = JSON.stringify({ id: 'task-1', verdict: 'changes', note: '重做' });
    const proposalArgs = JSON.stringify({ id: 'task-1', field: 'delete', reason: '重复', discussedBy: [] });

    s.teamDispatchReview.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' } as never);
    expect(parseContent((await set.run([toolCall('f', TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'FORBIDDEN', message: TEAM_DISPATCH_ERROR_TEXTS.FORBIDDEN },
    });

    s.teamDispatchProposal.mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND' } as never);
    expect(parseContent((await set.run([toolCall('n', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'NOT_FOUND', message: TEAM_DISPATCH_ERROR_TEXTS.NOT_FOUND },
    });

    s.teamDispatchReview.mockResolvedValueOnce({
      ok: false,
      code: 'REVISION_CONFLICT',
      task: {
        id: 'task-1',
        title: '改过的标题',
        status: 'in_progress',
        owner: '二号',
        blockedBy: [],
        updatedAt: NOW,
        needsReview: true,
        reviewState: 'changes',
        reviewRound: 1,
      },
    } as never);
    const conflict = parseContent((await set.run([toolCall('c', TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs)]))[0].content);
    expect(conflict.ok).toBe(true);
    expect(conflict.error.code).toBe('REVISION_CONFLICT');
    expect(conflict.error.message.startsWith(`${TEAM_DISPATCH_ERROR_TEXTS.REVISION_CONFLICT}最新状态：`)).toBe(true);
    expect(conflict.error.message).toContain('改过的标题');
    expect(conflict.error.message).toContain('id=task-1');

    s.teamDispatchReview.mockResolvedValueOnce({ ok: true, data: { task: { id: 'task-1' } } } as never);
    expect(parseContent((await set.run([toolCall('g', TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });

    s.teamDispatchProposal.mockResolvedValueOnce({ ok: true, data: { id: 'q-1', taskId: 'task-1', field: 'owner' } } as never);
    expect(parseContent((await set.run([toolCall('g2', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });

    s.teamDispatchProposal.mockRejectedValueOnce(new Error('boom'));
    expect(parseContent((await set.run([toolCall('t', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });

    const noReview = (await s.make({ teamDispatchReview: undefined }).forRun(JOB))!;
    expect(parseContent((await noReview.run([toolCall('m1', TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });
    const noProposal = (await s.make({ teamDispatchProposal: undefined }).forRun(JOB))!;
    expect(
      parseContent((await noProposal.run([toolCall('m2', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs)]))[0].content)
    ).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });

    await s.settings.patch('deepseek', { teamDispatch: false });
    const beforeReview = s.teamDispatchReview.mock.calls.length;
    const beforeProposal = s.teamDispatchProposal.mock.calls.length;
    expect(parseContent((await set.run([toolCall('o1', TEAM_DISPATCH_TOOL_TASK_REVIEW, reviewArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });
    expect(parseContent((await set.run([toolCall('o2', TEAM_DISPATCH_TOOL_TASK_PROPOSE_CHANGE, proposalArgs)]))[0].content)).toEqual({
      ok: true,
      error: { code: 'UNAVAILABLE', message: TEAM_DISPATCH_UNAVAILABLE_TEXT },
    });
    expect(s.teamDispatchReview).toHaveBeenCalledTimes(beforeReview);
    expect(s.teamDispatchProposal).toHaveBeenCalledTimes(beforeProposal);
  });
});

describe('app tools for API partners (S418, #121)', () => {
  async function appSetup(appTools: boolean, job: Record<string, unknown> = JOB) {
    let on = appTools;
    const client = { request: vi.fn(async () => ({ items: [] })) };
    const request = client.request;
    const offer = vi.fn(() => true);
    const off = { skills: false, knowledge: false, teamStatus: false, imageGen: false, crossTeam: false, teamDispatch: false };
    const tools = createApiTeamTools({
      userDataPath: await makeTemp(), env: { TELLURION_TOOL_DELIVERY: '1' }, listTeams: async () => [], send: vi.fn(), teamDispatchSend: vi.fn(),
      teamDispatchTasks: vi.fn(), settings: { partner: async () => ({ ...off, appTools: on }) },
      appTools: { client: () => client as never, offer },
    });
    const set = await tools.forRun(job);
    const call = async (name: string, args: unknown) => JSON.parse((await set!.run([{ id: 'c', function: { name, arguments: JSON.stringify(args) } }]))[0]!.content);
    return { set, call, request, offer, turnOff: () => { on = false; } };
  }

  it('gives nothing while the switch is off', async () => {
    expect((await appSetup(false)).set).toBeNull();
  });

  it.each([true, false])('works in team and private chats (team: %s) and obeys the switch on every call', async (teamChannel) => {
    const { set, call, request, offer, turnOff } = await appSetup(true, { ...JOB, teamChannel });
    expect(set!.tools().map(t => (t.function as { name: string }).name)).toEqual(['cron_list', 'cron_create', 'cron_disable', 'skill_draft', 'conversation_draft', 'team_draft', 'settings_suggest', 'office_create']);
    expect(await call('cron_list', {})).toEqual({ ok: true, data: [] });
    expect(await call('team_draft', { name: '读书会', memberIds: [] })).toMatchObject({ ok: true, data: { status: 'pending_user_confirmation' } });
    expect(offer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'team', partnerId: 'deepseek', channelId: 'chan-team-1' }));
    expect(await call('conversation_draft', {title:'新主题'})).toMatchObject({ok:true,data:{status:'pending_user_confirmation'}});
    expect(offer).toHaveBeenCalledWith(expect.objectContaining({kind:'conversation',partnerId:'deepseek',title:'新主题'}));
    expect(await call('conversation_draft', {title:'新主题',partnerId:'other'})).toMatchObject({ok:true,error:{code:'INVALID_ARGS'}});
    expect(await call('cron_list', { channelId: 'other' })).toMatchObject({ ok: true, error: { code: 'INVALID_ARGS' } });
    turnOff();
    expect(await call('cron_list', {})).toMatchObject({ ok: true, error: { code: 'FORBIDDEN' } });
    expect(request).toHaveBeenCalledTimes(1);
  });
});
