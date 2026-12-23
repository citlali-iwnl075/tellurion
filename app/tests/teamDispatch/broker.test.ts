// @vitest-environment node
// S224 (#137): loopback broker for the peer-dispatch tool (tellurion_team).
// Locks token binding (cwd + runId/channelId/partnerId never come from the body), the
// per-request switch re-read, fixed error codes/statuses, body limits and the service seam.
import { afterEach, describe, expect, it } from 'vitest';
import {
  TEAM_DISPATCH_BROKER_MAX_TOKENS,
  TEAM_DISPATCH_BROKER_PROPOSAL_PATH,
  TEAM_DISPATCH_BROKER_REVIEW_PATH,
  TEAM_DISPATCH_BROKER_TASKS_PATH,
  TEAM_DISPATCH_SERVICE_PROPOSAL_PATH,
  TEAM_DISPATCH_SERVICE_REVIEW_PATH,
  TEAM_DISPATCH_SERVICE_SEND_PATH,
  TEAM_DISPATCH_SERVICE_TASKS_PATH,
  createServiceTeamDispatchProposal,
  createServiceTeamDispatchReview,
  createServiceTeamDispatchSend,
  createServiceTeamDispatchTasks,
  createTeamDispatchBroker,
  type TeamDispatchBroker,
  type TeamDispatchBrokerCode,
  type TeamDispatchProposal,
  type TeamDispatchProposalInput,
  type TeamDispatchReview,
  type TeamDispatchReviewInput,
  type TeamDispatchSend,
  type TeamDispatchSendInput,
  type TeamDispatchTaskInput,
  type TeamDispatchTasks,
} from '../../src/main/teamDispatch/broker';
import {
  ALL_ON,
  CHANNEL,
  CWD,
  RUN,
  callBroker,
  makeTask,
  okProposal,
  okReview,
  okSend,
  okTasks,
  settingsStore,
} from './harness';

const brokers: TeamDispatchBroker[] = [];
afterEach(async () => {
  while (brokers.length) await brokers.pop()!.dispose().catch(() => undefined);
});

async function setup(
  opts: {
    send?: TeamDispatchSend;
    tasks?: TeamDispatchTasks;
    review?: TeamDispatchReview;
    proposal?: TeamDispatchProposal;
    switchOn?: () => boolean;
    failSettings?: () => boolean;
    now?: () => number;
    randomToken?: () => string;
    tokenTtlMs?: number;
    maxTokens?: number;
    issue?: { cwd?: string; runId?: string; channelId?: string; partnerId?: string };
  } = {},
) {
  const sendState = opts.send ?? null;
  const fake = sendState ?? okSend().send;
  const state = { on: true, fail: false };
  const settings = settingsStore(() => {
    if (opts.failSettings?.()) return { teamDispatch: true, fail: true };
    return { teamDispatch: opts.switchOn ? opts.switchOn() : state.on };
  });
  const calls: TeamDispatchSendInput[] = [];
  const wrapped: TeamDispatchSend = async (input) => {
    calls.push(input);
    return fake(input);
  };
  const taskFake = opts.tasks ?? okTasks({ list: [makeTask()] }).tasks;
  const taskCalls: TeamDispatchTaskInput[] = [];
  const wrappedTasks: TeamDispatchTasks = async (input) => {
    taskCalls.push(input);
    return taskFake(input);
  };
  const reviewFake = opts.review ?? okReview().review;
  const reviewCalls: TeamDispatchReviewInput[] = [];
  const wrappedReview: TeamDispatchReview = async (input) => {
    reviewCalls.push(input);
    return reviewFake(input);
  };
  const proposalFake = opts.proposal ?? okProposal().proposal;
  const proposalCalls: TeamDispatchProposalInput[] = [];
  const wrappedProposal: TeamDispatchProposal = async (input) => {
    proposalCalls.push(input);
    return proposalFake(input);
  };
  const broker = createTeamDispatchBroker({
    settings,
    send: wrapped,
    tasks: wrappedTasks,
    review: wrappedReview,
    proposal: wrappedProposal,
    now: opts.now,
    randomToken: opts.randomToken,
    tokenTtlMs: opts.tokenTtlMs,
    maxTokens: opts.maxTokens,
  });
  brokers.push(broker);
  const url = await broker.start();
  const token = broker.issue({
    cwd: opts.issue?.cwd ?? CWD,
    runId: opts.issue?.runId ?? RUN,
    channelId: opts.issue?.channelId ?? CHANNEL,
    partnerId: opts.issue?.partnerId ?? 'claude',
  });
  return { broker, url, token, calls, taskCalls, reviewCalls, proposalCalls, state };
}

function sendBody(extra: Record<string, unknown> = {}) {
  return JSON.stringify({ cwd: CWD, to: 'auto', message: '帮我看一下表格', ...extra });
}

describe('createTeamDispatchBroker: transport & token binding', () => {
  it('validates options and starts idempotently on 127.0.0.1', async () => {
    expect(() => createTeamDispatchBroker(undefined as never)).toThrow();
    expect(() => createTeamDispatchBroker({ settings: {} as never })).toThrow();
    expect(() =>
      createTeamDispatchBroker({ settings: settingsStore(), tokenTtlMs: 0 }),
    ).toThrow();
    expect(() =>
      createTeamDispatchBroker({ settings: settingsStore(), maxTokens: 0 }),
    ).toThrow();
    const broker = createTeamDispatchBroker({ settings: settingsStore(), send: okSend().send });
    brokers.push(broker);
    expect(broker.url).toBeNull();
    const [u1, u2] = await Promise.all([broker.start(), broker.start()]);
    expect(u1).toMatch(/^http:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(u2).toBe(u1);
    expect(broker.url).toBe(u1);
    await broker.dispose();
    await broker.dispose();
    expect(broker.url).toBeNull();
  });

  it('rejects malformed issue contexts and malformed token generators', () => {
    const broker = createTeamDispatchBroker({
      settings: settingsStore(),
      send: okSend().send,
      randomToken: () => 'too-short',
    });
    brokers.push(broker);
    const base = { cwd: CWD, runId: RUN, channelId: CHANNEL, partnerId: 'claude' };
    for (const bad of [
      { ...base, cwd: 'relative\\path' },
      { ...base, cwd: '' },
      { ...base, runId: '' },
      { ...base, runId: 'has space' },
      { ...base, runId: 'x'.repeat(129) },
      { ...base, channelId: '' },
      { ...base, channelId: 'has space' },
      { ...base, partnerId: 'gemini' },
      { ...base, partnerId: '' },
    ]) {
      expect(() => broker.issue(bad as never)).toThrow();
    }
    // A well-formed context reaches the token generator, which returns a bad token.
    expect(() => broker.issue(base)).toThrow();
  });

  it('requires POST /v1/send and a valid Bearer token bound to the cwd', async () => {
    const { url, token, calls } = await setup();
    // Wrong path / method are rejected before anything else.
    const wrongPath = await callBroker(url, { path: '/v1/other', token, body: sendBody() });
    expect(wrongPath.status).toBe(400);
    expect(wrongPath.json).toEqual({ ok: false, code: 'INVALID' });
    const wrongMethod = await callBroker(url, { method: 'GET', token, body: sendBody() });
    expect(wrongMethod.status).toBe(400);
    expect(wrongMethod.json).toEqual({ ok: false, code: 'INVALID' });

    const missing = await callBroker(url, { body: sendBody() });
    expect(missing.status).toBe(401);
    expect(missing.json).toEqual({ ok: false, code: 'FORBIDDEN' });
    const unknown = await callBroker(url, { token: 'a'.repeat(64), body: sendBody() });
    expect(unknown.status).toBe(401);
    expect(unknown.json).toEqual({ ok: false, code: 'FORBIDDEN' });

    // Different cwd (absolute) is forbidden: the token is bound to issue-time cwd.
    const otherCwd = await callBroker(url, { token, body: sendBody({ cwd: 'C:\\work\\run-2' }) });
    expect(otherCwd.status).toBe(403);
    expect(otherCwd.json).toEqual({ ok: false, code: 'FORBIDDEN' });
    // Relative or missing cwd is a malformed request.
    const relative = await callBroker(url, { token, body: sendBody({ cwd: 'run-1' }) });
    expect(relative.status).toBe(400);
    expect(relative.json).toEqual({ ok: false, code: 'INVALID' });
    const missingCwd = await callBroker(url, { token, body: JSON.stringify({ to: 'auto', message: 'hi' }) });
    expect(missingCwd.status).toBe(400);
    expect(missingCwd.json).toEqual({ ok: false, code: 'INVALID' });

    expect(calls).toHaveLength(0);
  });

  it('rejects spoofed runId / channelId / partnerId in the body: identity comes only from the token', async () => {
    const { url, token, calls } = await setup();
    const spoofs = [
      { runId: 'run-other' },
      { channelId: 'channel-other' },
      { partnerId: 'codex' },
      { runId: RUN }, // even echoing the real value is not allowed in the body
      { extra: true },
    ];
    for (const extra of spoofs) {
      const r = await callBroker(url, { token, body: sendBody(extra) });
      expect(r.status).toBe(400);
      expect(r.json).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(calls).toHaveLength(0);

    // Without spoofing, the send receives exactly the token-bound context.
    const good = await callBroker(url, { token, body: sendBody() });
    expect(good.status).toBe(200);
    expect(calls).toEqual([
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: 'auto', message: '帮我看一下表格' },
    ]);
  });

  it('rejects malformed / oversized bodies without calling send', async () => {
    const { url, token, calls } = await setup();
    const bodies = [
      '{bad json',
      '[]',
      '"text"',
      'null',
      '{"cwd":' + JSON.stringify(CWD) + ',"to":"auto","message":""}',
      '{"cwd":' + JSON.stringify(CWD) + ',"to":"auto","message":"' + 'x'.repeat(4001) + '"}',
      '{"cwd":' + JSON.stringify(CWD) + ',"to":"auto","message":"hi","prefer":["a"],"to2":1}',
    ];
    for (const body of bodies) {
      const r = await callBroker(url, { token, body });
      expect(r.status).toBe(400);
      expect(r.json).toEqual({ ok: false, code: 'INVALID' });
    }
    // Body over the 64 KiB loopback cap.
    const huge = JSON.stringify({ cwd: CWD, to: 'auto', message: 'x'.repeat(70 * 1024) });
    const r = await callBroker(url, { token, body: huge });
    expect(r.status).toBe(400);
    expect(r.json).toEqual({ ok: false, code: 'INVALID' });
    expect(calls).toHaveLength(0);
  });

  it('accepts a 4000-character message end to end', async () => {
    const { url, token, calls } = await setup();
    const message = '字'.repeat(4000);
    const r = await callBroker(url, { token, body: sendBody({ message }) });
    expect(r.status).toBe(200);
    expect(r.json?.ok).toBe(true);
    expect(calls[0].message).toBe(message);
  });

  it('re-reads the teamDispatch switch on every request', async () => {
    const { url, token, calls, state } = await setup();
    expect((await callBroker(url, { token, body: sendBody() })).status).toBe(200);

    state.on = false;
    const off = await callBroker(url, { token, body: sendBody() });
    expect(off.status).toBe(503);
    expect(off.json).toEqual({ ok: false, code: 'UNAVAILABLE' });

    state.on = true;
    expect((await callBroker(url, { token, body: sendBody() })).status).toBe(200);
    expect(calls).toHaveLength(2);
  });

  it('treats an unreadable settings file as off (UNAVAILABLE)', async () => {
    let fail = false;
    const { url, token } = await setup({ failSettings: () => fail });
    expect((await callBroker(url, { token, body: sendBody() })).status).toBe(200);
    fail = true;
    const r = await callBroker(url, { token, body: sendBody() });
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('forwards normalized args and only sends prefer when non-empty', async () => {
    const { url, token, calls } = await setup();
    const withPrefer = await callBroker(url, {
      token,
      body: sendBody({ to: 'auto', message: '  你好  ', prefer: ['二号', ' 三号 ', '二号'] }),
    });
    expect(withPrefer.status).toBe(200);
    const named = await callBroker(url, { token, body: sendBody({ to: ' 二号 ', message: '早上好' }) });
    expect(named.status).toBe(200);
    const broadcast = await callBroker(url, { token, body: sendBody({ to: 'all', message: '开会了' }) });
    expect(broadcast.status).toBe(200);
    const emptyPrefer = await callBroker(url, { token, body: sendBody({ prefer: [] }) });
    expect(emptyPrefer.status).toBe(200);
    // Omitting `to` defaults to auto.
    const defaultTo = await callBroker(url, {
      token,
      body: JSON.stringify({ cwd: CWD, message: '默认收件' }),
    });
    expect(defaultTo.status).toBe(200);
    expect(calls).toEqual([
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: 'auto', message: '你好', prefer: ['二号', '三号'] },
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: '二号', message: '早上好' },
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: 'all', message: '开会了' },
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: 'auto', message: '帮我看一下表格' },
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: 'auto', message: '默认收件' },
    ]);
  });

  it('returns the fixed success shape unchanged', async () => {
    const picked = { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true };
    const { url, token } = await setup({ send: okSend({ picked }).send });
    const r = await callBroker(url, { token, body: sendBody() });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      ok: true,
      data: { queued: [{ partnerId: 'p2', name: '二号' }], picked },
    });
  });

  it('maps send error outcomes to fixed HTTP statuses and keeps partners details', async () => {
    const cases: [TeamDispatchBrokerCode, number, unknown?][] = [
      ['INVALID', 400],
      ['FORBIDDEN', 403],
      ['UNKNOWN_PARTNER', 404, ['二号', '三号']],
      [
        'NO_FREE_PARTNER',
        409,
        [{ name: '二号', busy: true, quotaUsed: 80, quotaFresh: true }],
      ],
      ['CHAIN_STOPPED', 409],
      ['CHAIN_LIMIT', 409],
      ['RUN_LIMIT', 429],
      ['RATE_LIMIT', 429],
      ['DEPTH_LIMIT', 409],
      ['UNAVAILABLE', 503],
    ];
    for (const [code, status, partners] of cases) {
      const send: TeamDispatchSend = async () =>
        partners === undefined ? { ok: false, code } : { ok: false, code, partners };
      const { url, token } = await setup({ send });
      const r = await callBroker(url, { token, body: sendBody() });
      expect(r.status).toBe(status);
      expect(r.json).toEqual(partners === undefined ? { ok: false, code } : { ok: false, code, partners });
    }
  });

  it('maps thrown send failures and malformed success payloads to fixed codes', async () => {
    const cases: [unknown, TeamDispatchBrokerCode, unknown?][] = [
      [new Error('RATE_LIMIT'), 'RATE_LIMIT'],
      [Object.assign(new Error('x'), { code: 'UNKNOWN_PARTNER', partners: ['二号'] }), 'UNKNOWN_PARTNER', ['二号']],
      [Object.assign(new Error('x'), { error: 'NO_FREE_PARTNER', partners: [{ name: '二号', busy: true, quotaUsed: 50, quotaFresh: true }] }), 'NO_FREE_PARTNER', [{ name: '二号', busy: true, quotaUsed: 50, quotaFresh: true }]],
      [Object.assign(new Error('x'), { status: 429 }), 'RATE_LIMIT'],
      [Object.assign(new Error('x'), { status: 400 }), 'INVALID'],
      [Object.assign(new Error('x'), { status: 403 }), 'FORBIDDEN'],
      [Object.assign(new Error('x'), { status: 404 }), 'UNKNOWN_PARTNER'],
      [Object.assign(new Error('x'), { status: 503 }), 'UNAVAILABLE'],
      [new Error('OFFLINE'), 'UNAVAILABLE'],
      [new Error('boom'), 'UNAVAILABLE'],
      ['weird', 'UNAVAILABLE'],
    ];
    for (const [thrown, code, partners] of cases) {
      const send: TeamDispatchSend = async () => {
        throw thrown;
      };
      const { url, token } = await setup({ send });
      const r = await callBroker(url, { token, body: sendBody() });
      expect(r.json).toEqual(partners === undefined ? { ok: false, code } : { ok: false, code, partners });
    }

    const malformed: TeamDispatchSend[] = [
      async () => ({ ok: false, code: 'SOMETHING_ELSE' as never }),
      async () => ({ ok: true, data: { queued: 'nope', picked: null } as never }),
      async () => ({ ok: true, data: { queued: [], picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: 'yes' } } as never }),
      async () => ({ ok: true, data: null as never }),
      async () => null as never,
    ];
    for (const send of malformed) {
      const { url, token } = await setup({ send });
      const r = await callBroker(url, { token, body: sendBody() });
      expect(r.status).toBe(503);
      expect(r.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
  });

  it('defaults to an explicit UNAVAILABLE (no fake success) when no send is injected', async () => {
    const broker = createTeamDispatchBroker({ settings: settingsStore() });
    brokers.push(broker);
    const url = await broker.start();
    const token = broker.issue({ cwd: CWD, runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    const r = await callBroker(url, { token, body: sendBody() });
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('expires tokens after the TTL, supersedes older tokens for the same cwd, revokes, and caps live tokens', async () => {
    let clock = 1_000;
    let n = 0;
    const { broker, url, token } = await setup({
      now: () => clock,
      tokenTtlMs: 100,
      maxTokens: 2,
      randomToken: () => `${String(++n).padStart(4, '0')}${'a'.repeat(60)}`,
    });
    expect((await callBroker(url, { token, body: sendBody() })).status).toBe(200);
    clock += 100;
    expect((await callBroker(url, { token, body: sendBody() })).status).toBe(401);
    expect(TEAM_DISPATCH_BROKER_MAX_TOKENS).toBeGreaterThanOrEqual(2);

    const fresh = broker.issue({ cwd: CWD, runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    const reissued = broker.issue({ cwd: CWD, runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    expect((await callBroker(url, { token: fresh, body: sendBody() })).status).toBe(401);
    expect((await callBroker(url, { token: reissued, body: sendBody() })).status).toBe(200);
    broker.revoke(reissued);
    expect((await callBroker(url, { token: reissued, body: sendBody() })).status).toBe(401);

    // maxTokens = 2: a third cwd evicts the oldest live token.
    const t1 = broker.issue({ cwd: 'C:\\w\\1', runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    const t2 = broker.issue({ cwd: 'C:\\w\\2', runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    const t3 = broker.issue({ cwd: 'C:\\w\\3', runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    expect((await callBroker(url, { token: t1, body: sendBody({ cwd: 'C:\\w\\1' }) })).status).toBe(401);
    expect((await callBroker(url, { token: t2, body: sendBody({ cwd: 'C:\\w\\2' }) })).status).toBe(200);
    expect((await callBroker(url, { token: t3, body: sendBody({ cwd: 'C:\\w\\3' }) })).status).toBe(200);
  });
});

describe('createServiceTeamDispatchSend (POST /v1/internal/team/send seam, fake request)', () => {
  const input: TeamDispatchSendInput = {
    runId: RUN,
    channelId: CHANNEL,
    partnerId: 'claude',
    to: 'auto',
    message: '帮我看一下表格',
  };

  function fakeRequest(handler: (path: string, method: string, body: unknown) => Promise<unknown>) {
    const calls: { path: string; method: string; body: unknown }[] = [];
    return {
      calls,
      request: async (path: string, method: string, body: unknown) => {
        calls.push({ path, method, body });
        return handler(path, method, body);
      },
    };
  }

  it('posts the contract fields to /v1/internal/team/send and maps the success response', async () => {
    const picked = { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true };
    const { request, calls } = fakeRequest(async () => ({
      queued: [{ partnerId: 'p2', name: '二号' }],
      picked,
    }));
    const send = createServiceTeamDispatchSend(request);
    const out = await send(input);
    expect(out).toEqual({ ok: true, data: { queued: [{ partnerId: 'p2', name: '二号' }], picked } });
    expect(calls).toEqual([
      {
        path: TEAM_DISPATCH_SERVICE_SEND_PATH,
        method: 'POST',
        body: {
          runId: RUN,
          channelId: CHANNEL,
          partnerId: 'claude',
          to: 'auto',
          message: '帮我看一下表格',
        },
      },
    ]);
    expect(TEAM_DISPATCH_SERVICE_SEND_PATH).toBe('/v1/internal/team/send');
  });

  it('includes prefer only when non-empty, capped at 8 names', async () => {
    const { request, calls } = fakeRequest(async () => ({ queued: [], picked: null }));
    const send = createServiceTeamDispatchSend(request);
    await send({ ...input, prefer: ['二号', '三号'] });
    await send({ ...input, prefer: [] });
    await send({ ...input, prefer: Array.from({ length: 12 }, (_, i) => `p${i}`) });
    expect(calls[0].body).toMatchObject({ prefer: ['二号', '三号'] });
    expect(calls[1].body).not.toHaveProperty('prefer');
    expect((calls[2].body as { prefer: string[] }).prefer).toHaveLength(8);
  });

  it('maps the {error,status,partners} failure body (resolved or thrown) to fixed codes', async () => {
    const cases: [unknown, TeamDispatchBrokerCode, unknown?][] = [
      [{ error: 'INVALID', status: 400 }, 'INVALID'],
      [{ error: 'FORBIDDEN', status: 403 }, 'FORBIDDEN'],
      [{ error: 'UNKNOWN_PARTNER', status: 404, partners: ['二号'] }, 'UNKNOWN_PARTNER', ['二号']],
      [
        { error: 'NO_FREE_PARTNER', status: 409, partners: [{ name: '二号', busy: true, quotaUsed: 80, quotaFresh: true }] },
        'NO_FREE_PARTNER',
        [{ name: '二号', busy: true, quotaUsed: 80, quotaFresh: true }],
      ],
      [{ error: 'CHAIN_STOPPED', status: 409 }, 'CHAIN_STOPPED'],
      [{ error: 'CHAIN_LIMIT', status: 409 }, 'CHAIN_LIMIT'],
      [{ error: 'RUN_LIMIT', status: 429 }, 'RUN_LIMIT'],
      [{ error: 'RATE_LIMIT', status: 429 }, 'RATE_LIMIT'],
      [{ error: 'DEPTH_LIMIT', status: 409 }, 'DEPTH_LIMIT'],
      [Object.assign(new Error('x'), { error: 'RATE_LIMIT', status: 429 }), 'RATE_LIMIT'],
      [Object.assign(new Error('x'), { code: 'UNKNOWN_PARTNER', partners: ['二号'] }), 'UNKNOWN_PARTNER', ['二号']],
      [Object.assign(new Error('x'), { body: { error: 'NO_FREE_PARTNER', partners: [] } }), 'NO_FREE_PARTNER', []],
      [Object.assign(new Error('x'), { status: 400 }), 'INVALID'],
      [Object.assign(new Error('x'), { status: 401 }), 'FORBIDDEN'],
      [Object.assign(new Error('x'), { status: 403 }), 'FORBIDDEN'],
      [Object.assign(new Error('x'), { status: 404 }), 'UNKNOWN_PARTNER'],
      [Object.assign(new Error('x'), { status: 429 }), 'RATE_LIMIT'],
      [Object.assign(new Error('x'), { status: 503 }), 'UNAVAILABLE'],
      [new Error('OFFLINE'), 'UNAVAILABLE'],
      [new Error('boom'), 'UNAVAILABLE'],
      ['weird', 'UNAVAILABLE'],
    ];
    for (const [failure, code, partners] of cases) {
      for (const mode of ['resolve', 'throw'] as const) {
        const send = createServiceTeamDispatchSend(async () => {
          if (mode === 'throw') throw failure;
          return failure;
        });
        const out = await send(input);
        expect(out).toEqual(partners === undefined ? { ok: false, code } : { ok: false, code, partners });
      }
    }
  });

  it('treats malformed success payloads as UNAVAILABLE', async () => {
    const bad = [
      null,
      [],
      {},
      { queued: 'nope', picked: null },
      { queued: [], picked: { partnerId: 'p2', name: '二号', quotaUsed: '12', quotaFresh: true } },
      { queued: [], picked: '二号' },
    ];
    for (const payload of bad) {
      const send = createServiceTeamDispatchSend(async () => payload);
      expect(await send(input)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
    // Failing when picked has a bad type.
    const send = createServiceTeamDispatchSend(async () => ({
      queued: [],
      picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true },
    }));
    expect(await send(input)).toEqual({
      ok: true,
      data: { queued: [], picked: { partnerId: 'p2', name: '二号', quotaUsed: 12, quotaFresh: true } },
    });
    expect(ALL_ON.teamDispatch).toBe(true);
  });
});

describe('broker: /v1/tasks task-board tools (S225)', () => {
  const tasks = { path: TEAM_DISPATCH_BROKER_TASKS_PATH, method: 'POST' };
  const postTasks = (s: { url: string; token: string }, body: Record<string, unknown>) =>
    callBroker(s.url, { ...tasks, token: s.token, body: JSON.stringify(body) });

  it('routes list / create / update to the tasks seam with identity from the token (never the body or send seam)', async () => {
    const s = await setup();
    const list = await postTasks(s, { cwd: CWD, op: 'list', status: 'pending' });
    expect(list.status).toBe(200);
    expect(list.json).toEqual({ ok: true, data: { tasks: [makeTask()] } });

    const created = await postTasks(s, {
      cwd: CWD,
      op: 'create',
      title: ' 修好登录 ',
      description: ' 登录按钮没反应 ',
      owner: '二号',
      blockedBy: ['task-0', 'task-0'],
    });
    expect(created.status).toBe(200);
    expect(created.json?.ok).toBe(true);

    const updated = await postTasks(s, {
      cwd: CWD,
      op: 'update',
      id: 'task-1',
      expectedUpdatedAt: 1700000000000,
      status: 'in_progress',
      owner: '三号',
    });
    expect(updated.status).toBe(200);
    expect(updated.json?.ok).toBe(true);

    expect(s.taskCalls).toEqual([
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', op: 'list', status: 'pending' },
      {
        runId: RUN,
        channelId: CHANNEL,
        partnerId: 'claude',
        op: 'create',
        title: '修好登录',
        description: '登录按钮没反应',
        owner: '二号',
        blockedBy: ['task-0'],
      },
      {
        runId: RUN,
        channelId: CHANNEL,
        partnerId: 'claude',
        op: 'update',
        id: 'task-1',
        expectedUpdatedAt: 1700000000000,
        status: 'in_progress',
        owner: '三号',
      },
    ]);
    expect(s.calls).toHaveLength(0);
  });

  it('rejects unknown keys, identity spoofing, bad ops and bad args as 400 INVALID without calling the seam', async () => {
    const s = await setup();
    const bad: Record<string, unknown>[] = [
      { cwd: CWD },
      { cwd: CWD, op: 'delete', id: 'task-1' },
      { cwd: CWD, op: 'list', runId: RUN },
      { cwd: CWD, op: 'list', partnerId: 'deepseek' },
      { cwd: CWD, op: 'list', channelId: CHANNEL },
      { cwd: CWD, op: 'list', to: 'auto' },
      { cwd: CWD, op: 'list', status: 'blocked' },
      { cwd: CWD, op: 'create' },
      { cwd: CWD, op: 'create', title: '   ' },
      { cwd: CWD, op: 'create', title: 'x'.repeat(201) },
      { cwd: CWD, op: 'create', title: 'hi', owner: 'auto' },
      { cwd: CWD, op: 'create', title: 'hi', blockedBy: Array.from({ length: 9 }, (_, i) => `t${i}`) },
      { cwd: CWD, op: 'create', title: 'hi', message: 'hi' },
      { cwd: CWD, op: 'update', id: 'task-1', expectedUpdatedAt: 1 },
      { cwd: CWD, op: 'update', id: 'task-1', status: 'completed' },
      { cwd: CWD, op: 'update', id: 'task-1', expectedUpdatedAt: -1, status: 'completed' },
      { cwd: CWD, op: 'update', id: 'task-1', expectedUpdatedAt: 1, status: 'completed', to: 'all' },
    ];
    for (const body of bad) {
      const res = await postTasks(s, body);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, code: 'INVALID' });
    }
    expect(s.taskCalls).toHaveLength(0);
  });

  it('still enforces the token (401), the bound cwd (403 FORBIDDEN) and the switch per request (503 UNAVAILABLE)', async () => {
    const s = await setup();
    const noToken = await callBroker(s.url, { path: TEAM_DISPATCH_BROKER_TASKS_PATH, body: JSON.stringify({ cwd: CWD, op: 'list' }) });
    expect(noToken.status).toBe(401);
    expect(noToken.json).toEqual({ ok: false, code: 'FORBIDDEN' });

    const wrongCwd = await postTasks(s, { cwd: 'C:\\another\\dir', op: 'list' });
    expect(wrongCwd.status).toBe(403);
    expect(wrongCwd.json).toEqual({ ok: false, code: 'FORBIDDEN' });

    s.state.on = false;
    const off = await postTasks(s, { cwd: CWD, op: 'list' });
    expect(off.status).toBe(503);
    expect(off.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
    s.state.on = true;

    const ok = await postTasks(s, { cwd: CWD, op: 'list' });
    expect(ok.status).toBe(200);
    expect(s.taskCalls).toHaveLength(1);
  });

  it('answers 503 UNAVAILABLE when no tasks seam was injected (default must never fake success)', async () => {
    const settings = settingsStore(() => ({ teamDispatch: true }));
    const broker = createTeamDispatchBroker({ settings });
    brokers.push(broker);
    const url = await broker.start();
    const token = broker.issue({ cwd: CWD, runId: RUN, channelId: CHANNEL, partnerId: 'claude' });
    const res = await callBroker(url, {
      path: TEAM_DISPATCH_BROKER_TASKS_PATH,
      token,
      body: JSON.stringify({ cwd: CWD, op: 'list' }),
    });
    expect(res.status).toBe(503);
    expect(res.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('carries REVISION_CONFLICT latest task and drops malformed task payloads; maps NOT_FOUND', async () => {
    const latest = makeTask({ status: 'in_progress', owner: '二号', updatedAt: 1700000000500 });
    const s = await setup({
      tasks: async (input) => {
        if (input.op === 'list') return { ok: false, code: 'NOT_FOUND' };
        if (input.op === 'create') return { ok: false, code: 'REVISION_CONFLICT', task: { id: 'broken' } };
        return { ok: false, code: 'REVISION_CONFLICT', task: latest };
      },
    });
    const list = await postTasks(s, { cwd: CWD, op: 'list' });
    expect(list.status).toBe(404);
    expect(list.json).toEqual({ ok: false, code: 'NOT_FOUND' });

    const badTask = await postTasks(s, { cwd: CWD, op: 'create', title: 'hi' });
    expect(badTask.status).toBe(409);
    expect(badTask.json).toEqual({ ok: false, code: 'REVISION_CONFLICT' });

    const conflict = await postTasks(s, { cwd: CWD, op: 'update', id: 'task-1', expectedUpdatedAt: 1, status: 'completed' });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toEqual({ ok: false, code: 'REVISION_CONFLICT', task: latest });
  });

  it('caps list results at 100 cards and collapses malformed success data to 503 UNAVAILABLE', async () => {
    const many = Array.from({ length: 130 }, (_, i) => makeTask({ id: `task-${i}` }));
    const capped = await setup({ tasks: async () => ({ ok: true, data: { tasks: many } }) });
    const res = await postTasks(capped, { cwd: CWD, op: 'list' });
    expect(res.status).toBe(200);
    expect(res.json?.data?.tasks).toHaveLength(100);
    expect(res.json?.data?.tasks?.[0].id).toBe('task-0');
    expect(res.json?.data?.tasks?.[99].id).toBe('task-99');

    const garbage = await setup({
      tasks: (async () => ({ ok: true, data: { tasks: 'nope' } })) as never,
    });
    const failed = await postTasks(garbage, { cwd: CWD, op: 'list' });
    expect(failed.status).toBe(503);
    expect(failed.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });
});

describe('createServiceTeamDispatchTasks (S225): POST /v1/internal/team/tasks wire mapping', () => {
  it('posts {runId, channelId, partnerId, op, ...fields} and normalizes the three success shapes', async () => {
    const requests: { path: string; method: string; body: any }[] = [];
    const tasks = createServiceTeamDispatchTasks(async (path, method, rawBody) => {
      const body = rawBody as any;
      requests.push({ path, method, body });
      if (body.op === 'list') return { tasks: [makeTask()] };
      if (body.op === 'create') {
        return {
          task: makeTask({ id: 'task-new', title: '修好登录', owner: '二号', updatedAt: 1700000000100 }),
        };
      }
      return { task: makeTask({ status: 'in_progress', owner: '三号', updatedAt: 1700000000200 }) };
    });

    const base = { runId: 'run-1', channelId: 'chan-1', partnerId: 'deepseek' };
    const listed = await tasks({ ...base, op: 'list', status: 'pending' });
    expect(listed).toEqual({ ok: true, data: { tasks: [makeTask()] } });

    const created = await tasks({
      ...base,
      op: 'create',
      title: '修好登录',
      description: '说明',
      owner: '二号',
      blockedBy: ['task-0'],
    });
    expect(created.ok).toBe(true);

    const updated = await tasks({ ...base, op: 'update', id: 'task-1', expectedUpdatedAt: 1700000000000, status: 'in_progress' });
    expect(updated.ok).toBe(true);

    expect(requests).toEqual([
      {
        path: TEAM_DISPATCH_SERVICE_TASKS_PATH,
        method: 'POST',
        body: { runId: 'run-1', channelId: 'chan-1', partnerId: 'deepseek', op: 'list', status: 'pending' },
      },
      {
        path: TEAM_DISPATCH_SERVICE_TASKS_PATH,
        method: 'POST',
        body: {
          runId: 'run-1',
          channelId: 'chan-1',
          partnerId: 'deepseek',
          op: 'create',
          title: '修好登录',
          description: '说明',
          owner: '二号',
          blockedBy: ['task-0'],
        },
      },
      {
        path: TEAM_DISPATCH_SERVICE_TASKS_PATH,
        method: 'POST',
        body: {
          runId: 'run-1',
          channelId: 'chan-1',
          partnerId: 'deepseek',
          op: 'update',
          id: 'task-1',
          expectedUpdatedAt: 1700000000000,
          status: 'in_progress',
        },
      },
    ]);
    expect(TEAM_DISPATCH_SERVICE_TASKS_PATH).toBe('/v1/internal/team/tasks');
  });

  it('maps { error, status, partners?, task? }, thrown errors and status fallbacks (404 NOT_FOUND, 409 REVISION_CONFLICT)', async () => {
    const base = { runId: 'run-1', channelId: 'chan-1', partnerId: 'deepseek' };
    const latest = makeTask({ status: 'in_progress', updatedAt: 1700000000500 });
    const outcomes: any[] = [];
    const fake = createServiceTeamDispatchTasks(async (_p, _m, rawBody) => {
      const body = rawBody as any;
      if (body.title === 'unknown-owner') return { error: 'UNKNOWN_PARTNER', status: 404, partners: ['二号', '三号'] };
      if (body.title === 'forbidden') throw { error: 'FORBIDDEN', status: 403 };
      if (body.title === 'invalid') return { error: 'INVALID', status: 400 };
      if (body.title === 'not-found') throw { status: 404 };
      if (body.title === 'conflict') return { error: 'REVISION_CONFLICT', status: 409, task: latest };
      if (body.title === 'conflict-fallback') return { status: 409, task: latest };
      if (body.title === 'rate') throw { status: 429 };
      if (body.title === 'offline') throw new Error('OFFLINE');
      if (body.title === 'garbage') return { nope: true };
      return { task: makeTask() };
    });
    for (const title of ['unknown-owner', 'forbidden', 'invalid', 'not-found', 'conflict', 'conflict-fallback', 'rate', 'offline', 'garbage']) {
      outcomes.push(await fake({ ...base, op: 'create', title }));
    }
    expect(outcomes[0]).toEqual({ ok: false, code: 'UNKNOWN_PARTNER', partners: ['二号', '三号'] });
    expect(outcomes[1]).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(outcomes[2]).toEqual({ ok: false, code: 'INVALID' });
    expect(outcomes[3]).toEqual({ ok: false, code: 'NOT_FOUND' });
    expect(outcomes[4]).toEqual({ ok: false, code: 'REVISION_CONFLICT', task: latest });
    expect(outcomes[5]).toEqual({ ok: false, code: 'REVISION_CONFLICT', task: latest });
    expect(outcomes[6]).toEqual({ ok: false, code: 'RATE_LIMIT' });
    expect(outcomes[7]).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(outcomes[8]).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });
});

describe('createTeamDispatchBroker: /v1/review + /v1/proposal peer tools (S234b)', () => {
  const postTo = (s: { url: string; token: string }, path: string, body: Record<string, unknown>) =>
    callBroker(s.url, { path, method: 'POST', token: s.token, body: JSON.stringify(body) });

  it('routes task_review to the review seam with token identity, strips cwd, and returns { ok, data: task }', async () => {
    const s = await setup();
    const res = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, {
      cwd: CWD,
      id: 'task-1',
      verdict: 'pass',
      note: '   ',
    });
    expect(res.status).toBe(200);
    expect(res.json?.ok).toBe(true);
    const task = (res.json?.data as Record<string, unknown> | undefined)?.task as Record<string, unknown> | undefined;
    expect(task?.id).toBe('task-1');
    expect(task?.reviewState).toBe('passed');
    expect(s.reviewCalls).toEqual([{ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'task-1', verdict: 'pass' }]);
    expect(s.calls).toHaveLength(0);
    expect(s.taskCalls).toHaveLength(0);
    expect(s.proposalCalls).toHaveLength(0);

    const changed = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, {
      cwd: CWD,
      id: 'task-1',
      verdict: 'changes',
      note: ' 登录按钮还是没反应 ',
    });
    expect(changed.status).toBe(200);
    expect(s.reviewCalls[1]).toEqual({
      runId: RUN,
      channelId: CHANNEL,
      partnerId: 'claude',
      id: 'task-1',
      verdict: 'changes',
      note: '登录按钮还是没反应',
    });
  });

  it('routes task_propose_change to the proposal seam, parsing to/discussedBy and omitting `to` for delete', async () => {
    const s = await setup();
    const title = await postTo(s, TEAM_DISPATCH_BROKER_PROPOSAL_PATH, {
      cwd: CWD,
      id: 'task-1',
      field: 'title',
      to: ' 修好登录页 ',
      reason: ' 标题写错了 ',
      discussedBy: [' 小克 ', '小克', '二号'],
    });
    expect(title.status).toBe(200);
    expect(title.json).toEqual({ ok: true, data: { id: 'q-card-1', taskId: 'task-1', field: 'title' } });

    const del = await postTo(s, TEAM_DISPATCH_BROKER_PROPOSAL_PATH, {
      cwd: CWD,
      id: 'task-1',
      field: 'delete',
      to: ' ',
      reason: '重复卡片',
      discussedBy: [],
    });
    expect(del.status).toBe(200);
    expect(s.proposalCalls).toEqual([
      {
        runId: RUN,
        channelId: CHANNEL,
        partnerId: 'claude',
        id: 'task-1',
        field: 'title',
        to: '修好登录页',
        reason: '标题写错了',
        discussedBy: ['小克', '二号'],
      },
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'task-1', field: 'delete', reason: '重复卡片', discussedBy: [] },
    ]);
    expect('to' in s.proposalCalls[1]).toBe(false);
  });

  it('rejects spoofed run identity / bad args / non-object bodies with 400 INVALID before the switch or the seam', async () => {
    const s = await setup();
    s.state.on = false;
    const bad: [string, Record<string, unknown>][] = [
      [TEAM_DISPATCH_BROKER_REVIEW_PATH, { id: 'task-1', verdict: 'pass', runId: 'spoofed' }],
      [TEAM_DISPATCH_BROKER_REVIEW_PATH, { cwd: CWD, id: 'task-1', verdict: 'approve' }],
      [TEAM_DISPATCH_BROKER_REVIEW_PATH, { cwd: CWD, id: 'task-1', verdict: 'changes' }],
      [TEAM_DISPATCH_BROKER_REVIEW_PATH, { cwd: CWD, id: 'task-1', verdict: 'pass', note: 'x'.repeat(1001) }],
      [TEAM_DISPATCH_BROKER_PROPOSAL_PATH, { cwd: CWD, id: 'task-1', field: 'title', to: '新标题', reason: 'x', discussedBy: [], channelId: 'spoofed' }],
      [TEAM_DISPATCH_BROKER_PROPOSAL_PATH, { cwd: CWD, id: 'task-1', field: 'owner', reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_BROKER_PROPOSAL_PATH, { cwd: CWD, id: 'task-1', field: 'delete', to: 'task-2', reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_BROKER_PROPOSAL_PATH, { cwd: CWD, id: 'task-1', field: 'move', to: 'bad id', reason: 'x', discussedBy: [] }],
      [TEAM_DISPATCH_BROKER_PROPOSAL_PATH, { cwd: CWD, id: 'task-1', field: 'title', reason: 'x', discussedBy: [] }],
    ];
    for (const [path, body] of bad) {
      const res = await postTo(s, path, body);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, code: 'INVALID' });
    }
    const offBodies: [string, Record<string, unknown>][] = [
      [TEAM_DISPATCH_BROKER_REVIEW_PATH, { cwd: CWD, id: 'task-1', verdict: 'pass' }],
      [TEAM_DISPATCH_BROKER_PROPOSAL_PATH, { cwd: CWD, id: 'task-1', field: 'delete', reason: 'x', discussedBy: [] }],
    ];
    for (const [path, body] of offBodies) {
      const list = await callBroker(s.url, { path, method: 'POST', token: s.token, body: '[]' });
      expect(list.status).toBe(400);
      expect(list.json?.code).toBe('INVALID');
      const off = await postTo(s, path, body);
      expect(off.status).toBe(503);
      expect(off.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
    expect(s.reviewCalls).toHaveLength(0);
    expect(s.proposalCalls).toHaveLength(0);
  });

  it('maps review / proposal seam failures to fixed codes: 403 FORBIDDEN, 404 NOT_FOUND, 409 REVISION_CONFLICT (+task), 400 INVALID, garbage 503', async () => {
    const latest = makeTask({ id: 'task-1', title: '改过的标题', status: 'in_progress', reviewState: 'changes', reviewRound: 1 });
    let mode = 'forbidden';
    const s = await setup({
      review: async () => {
        if (mode === 'forbidden') return { ok: false, code: 'FORBIDDEN' };
        if (mode === 'notfound') return { ok: false, code: 'NOT_FOUND' };
        if (mode === 'conflict') return { ok: false, code: 'REVISION_CONFLICT', task: latest };
        if (mode === 'invalid') return { ok: false, code: 'INVALID' };
        if (mode === 'throw') throw Object.assign(new Error('gone'), { code: 'NOT_FOUND' });
        return { ok: true, data: null } as never;
      },
      proposal: async () => ({ ok: false, code: 'FORBIDDEN' }),
    });
    const reviewBody = { cwd: CWD, id: 'task-1', verdict: 'changes', note: '重做' };

    const forbidden = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, reviewBody);
    expect(forbidden.status).toBe(403);
    expect(forbidden.json).toEqual({ ok: false, code: 'FORBIDDEN' });

    const proposalForbidden = await postTo(s, TEAM_DISPATCH_BROKER_PROPOSAL_PATH, {
      cwd: CWD,
      id: 'task-1',
      field: 'delete',
      reason: '重复',
      discussedBy: [],
    });
    expect(proposalForbidden.status).toBe(403);
    expect(proposalForbidden.json).toEqual({ ok: false, code: 'FORBIDDEN' });

    mode = 'notfound';
    const notFound = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, reviewBody);
    expect(notFound.status).toBe(404);
    expect(notFound.json).toEqual({ ok: false, code: 'NOT_FOUND' });

    mode = 'conflict';
    const conflict = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, reviewBody);
    expect(conflict.status).toBe(409);
    expect(conflict.json).toEqual({ ok: false, code: 'REVISION_CONFLICT', task: latest });

    mode = 'invalid';
    const invalid = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, reviewBody);
    expect(invalid.status).toBe(400);
    expect(invalid.json).toEqual({ ok: false, code: 'INVALID' });

    mode = 'throw';
    const thrown = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, reviewBody);
    expect(thrown.status).toBe(404);
    expect(thrown.json).toEqual({ ok: false, code: 'NOT_FOUND' });

    mode = 'garbage';
    const garbage = await postTo(s, TEAM_DISPATCH_BROKER_REVIEW_PATH, reviewBody);
    expect(garbage.status).toBe(503);
    expect(garbage.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('createServiceTeamDispatchReview / Proposal map the G1b service contract (paths, bodies, 409 task, garbage)', async () => {
    const reviewReqs: { path: string; method: string; body: unknown }[] = [];
    const review = createServiceTeamDispatchReview(async (path, method, body) => {
      reviewReqs.push({ path, method, body });
      if ((body as { id?: string }).id === 'forbidden') return { error: 'FORBIDDEN', status: 403 };
      if ((body as { id?: string }).id === 'missing') return { error: 'NOT_FOUND', status: 404 };
      if ((body as { id?: string }).id === 'conflict') {
        return { error: 'REVISION_CONFLICT', status: 409, task: makeTask({ id: 'task-1', title: '改过的标题' }) };
      }
      if ((body as { id?: string }).id === 'stale') return { error: 'CONFLICT', status: 409 };
      if ((body as { id?: string }).id === 'garbage') return { nope: true };
      return { task: makeTask({ id: 'task-1', status: 'completed', reviewState: 'passed', reviewRound: 1 }) };
    });
    const passed = await review({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'task-1', verdict: 'pass' });
    expect(passed.ok).toBe(true);
    expect(reviewReqs[0]).toEqual({
      path: TEAM_DISPATCH_SERVICE_REVIEW_PATH,
      method: 'POST',
      body: { runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'task-1', verdict: 'pass' },
    });
    expect(await review({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'forbidden', verdict: 'pass' })).toEqual({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(await review({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'missing', verdict: 'pass' })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    });
    const conflict = await review({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'conflict', verdict: 'changes', note: '重做' });
    expect(conflict.ok).toBe(false);
    expect((conflict as { code: string }).code).toBe('REVISION_CONFLICT');
    expect((conflict as { task?: { title: string } }).task?.title).toBe('改过的标题');
    expect(reviewReqs[3].body).toEqual({
      runId: RUN,
      channelId: CHANNEL,
      partnerId: 'claude',
      id: 'conflict',
      verdict: 'changes',
      note: '重做',
    });
    expect(await review({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'garbage', verdict: 'pass' })).toEqual({
      ok: false,
      code: 'UNAVAILABLE',
    });
    // The frozen service refusal shape is { error, status } over HTTP 200; CONFLICT(409) maps to REVISION_CONFLICT.
    expect(await review({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'stale', verdict: 'changes', note: '重做' })).toEqual({
      ok: false,
      code: 'REVISION_CONFLICT',
    });

    const proposalReqs: { path: string; method: string; body: unknown }[] = [];
    const proposal = createServiceTeamDispatchProposal(async (path, method, body) => {
      proposalReqs.push({ path, method, body });
      if ((body as { id?: string }).id === 'conflict') return { error: 'REVISION_CONFLICT', status: 409 };
      if ((body as { id?: string }).id === 'garbage') return { id: 'q-1', taskId: 'task-1', field: 'owner' };
      if ((body as { id?: string }).id === 'stale') return { error: 'CONFLICT', status: 409 };
      if ((body as { id?: string }).id === 'invalid') return { error: 'INVALID', status: 400 };
      return { id: 'q-card-1', taskId: 'task-1', field: 'delete' };
    });
    const okDel = await proposal({
      runId: RUN,
      channelId: CHANNEL,
      partnerId: 'claude',
      id: 'task-1',
      field: 'delete',
      reason: '重复',
      discussedBy: [],
    });
    expect(okDel).toEqual({ ok: true, data: { id: 'q-card-1', taskId: 'task-1', field: 'delete' } });
    expect(proposalReqs[0]).toEqual({
      path: TEAM_DISPATCH_SERVICE_PROPOSAL_PATH,
      method: 'POST',
      body: {
        runId: RUN,
        channelId: CHANNEL,
        partnerId: 'claude',
        id: 'task-1',
        field: 'delete',
        reason: '重复',
        discussedBy: [],
      },
    });
    expect(
      await proposal({
        runId: RUN,
        channelId: CHANNEL,
        partnerId: 'claude',
        id: 'conflict',
        field: 'title',
        to: '新标题',
        reason: '写错',
        discussedBy: ['小克'],
      })
    ).toEqual({ ok: false, code: 'REVISION_CONFLICT' });
    expect(proposalReqs[1].body).toEqual({
      runId: RUN,
      channelId: CHANNEL,
      partnerId: 'claude',
      id: 'conflict',
      field: 'title',
      to: '新标题',
      reason: '写错',
      discussedBy: ['小克'],
    });
    expect(
      await proposal({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'garbage', field: 'delete', reason: 'x', discussedBy: [] })
    ).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect(
      await proposal({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'stale', field: 'delete', reason: 'x', discussedBy: [] })
    ).toEqual({ ok: false, code: 'REVISION_CONFLICT' });
    expect(
      await proposal({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', id: 'invalid', field: 'delete', reason: 'x', discussedBy: [] })
    ).toEqual({ ok: false, code: 'INVALID' });
  });
});
