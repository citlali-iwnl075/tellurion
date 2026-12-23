// @vitest-environment node
// S206 (#123) B3: loopback broker for `tellurion_cross_team` (fake send / listTeams, no Rust).
import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CROSS_TEAM_BROKER_LIST_PATH,
  CROSS_TEAM_BROKER_MAX_BODY_BYTES,
  CROSS_TEAM_BROKER_SEND_PATH,
  createCrossTeamBroker,
  createServiceCrossTeamSend,
  type CrossTeamBroker,
  type CrossTeamIssueContext,
  type CrossTeamSend,
  type CrossTeamSendInput,
  type CrossTeamTeamCandidate,
} from '../../src/main/crossTeam/broker';
import type { PartnerToolSwitches } from '../../src/shared/toolDelivery/types';

const TEAM_A = '11111111-1111-4111-8111-111111111111';
const TEAM_B = '22222222-2222-4222-8222-222222222222';
const TEAM_C = '33333333-3333-4333-8333-333333333333';
const CH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RUN = 'run-1';
const CWD = 'C:\\work\\run-1';

const ALL_ON: PartnerToolSwitches = {
  skills: true,
  knowledge: true,
  teamStatus: true,
  imageGen: true,
  crossTeam: true,
  teamDispatch: true,
  appTools: false,
};

function settingsStore(opts: { crossTeam?: boolean; fail?: boolean } = {}) {
  return {
    partner: async (_partnerId: string) => {
      if (opts.fail) throw new Error('disk gone');
      return { ...ALL_ON, crossTeam: opts.crossTeam ?? false };
    },
  };
}

function fixedSettings(get: () => { crossTeam: boolean; fail?: boolean }) {
  return {
    partner: async (_partnerId: string) => {
      const s = get();
      if (s.fail) throw new Error('disk gone');
      return { ...ALL_ON, crossTeam: s.crossTeam };
    },
  };
}

function okSend(overrides: Partial<{ teamId: string; teamName: string; woke: boolean; wokePartner: string | null }> = {}) {
  const calls: CrossTeamSendInput[] = [];
  const send: CrossTeamSend = async (input) => {
    calls.push(input);
    return {
      ok: true,
      data: {
        teamId: overrides.teamId ?? input.targetTeamId,
        teamName: overrides.teamName ?? 'Team Beta',
        woke: overrides.woke ?? false,
        wokePartner: overrides.wokePartner ?? null,
      },
    };
  };
  return { send, calls };
}

function defaultTeams(): CrossTeamTeamCandidate[] {
  return [
    { id: TEAM_A, name: 'Team Alpha', channelId: CH_A },
    { id: TEAM_B, name: 'Team Beta', channelId: CH_B },
    { id: TEAM_C, name: 'Team Gamma' },
  ];
}

interface Reply {
  status: number;
  text: string;
  json: { ok: boolean; code?: string; data?: { teams?: { id: string; name: string }[]; teamId?: string; teamName?: string; woke?: boolean; wokePartner?: string | null } } | null;
}

function call(
  base: string,
  opts: { method?: string; path?: string; token?: string; body?: string; raw?: string } = {}
): Promise<Reply> {
  const u = new URL(base);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: opts.path ?? CROSS_TEAM_BROKER_LIST_PATH,
        method: opts.method ?? 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Reply['json'] = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      }
    );
    req.on('error', reject);
    if (opts.raw !== undefined) req.end(opts.raw);
    else if (opts.body !== undefined) req.end(opts.body);
    else req.end();
  });
}

const brokers: CrossTeamBroker[] = [];
afterEach(async () => {
  while (brokers.length) {
    const b = brokers.pop();
    if (b) await b.dispose();
  }
});

async function setup(
  opts: {
    send?: CrossTeamSend;
    listTeams?: () => Promise<CrossTeamTeamCandidate[]>;
    settings?: ReturnType<typeof settingsStore> | ReturnType<typeof fixedSettings>;
    now?: () => number;
    randomToken?: () => string;
    tokenTtlMs?: number;
    maxTokens?: number;
  } = {}
) {
  const broker = createCrossTeamBroker({
    listTeams: opts.listTeams ?? (async () => defaultTeams()),
    send: opts.send,
    settings: opts.settings ?? settingsStore({ crossTeam: true }),
    now: opts.now,
    randomToken: opts.randomToken,
    tokenTtlMs: opts.tokenTtlMs,
    maxTokens: opts.maxTokens,
  });
  brokers.push(broker);
  const url = await broker.start();
  const ctx: CrossTeamIssueContext = { cwd: CWD, runId: RUN, channelId: CH_A, partnerId: 'claude' };
  const token = broker.issue(ctx);
  return { broker, url, token, ctx };
}

describe('createCrossTeamBroker', () => {
  it('validates options and blocks bad issue contexts', () => {
    expect(() => createCrossTeamBroker({} as never)).toThrow();
    expect(() => createCrossTeamBroker({ listTeams: async () => [], settings: undefined } as never)).toThrow();
    const broker = createCrossTeamBroker({ listTeams: async () => [], settings: settingsStore() });
    brokers.push(broker);
    const good = { cwd: CWD, runId: RUN, channelId: CH_A, partnerId: 'claude' };
    expect(() => broker.issue({ ...good, cwd: 'relative/path' })).toThrow();
    expect(() => broker.issue({ ...good, runId: '' })).toThrow();
    expect(() => broker.issue({ ...good, runId: 'has space' })).toThrow();
    expect(() => broker.issue({ ...good, channelId: 'x'.repeat(129) })).toThrow();
    expect(() => broker.issue({ ...good, partnerId: 'gemini' })).toThrow();
    expect(typeof broker.issue(good)).toBe('string');
    expect(broker.issue(good).length).toBe(64);
  });

  it('starts on loopback with an ephemeral port and start/dispose are idempotent', async () => {
    const { broker, url } = await setup();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(broker.url).toBe(url);
    expect(await broker.start()).toBe(url);
    await broker.dispose();
    await broker.dispose();
    expect(broker.url).toBeNull();
  });

  it('rejects missing or unknown tokens with 401 and unknown paths with 404', async () => {
    const { url, token } = await setup();
    const body = JSON.stringify({ cwd: CWD });
    expect((await call(url, { body })).status).toBe(401);
    expect((await call(url, { body, token: 'unknown-token-0000000000' })).json?.code).toBe('UNAUTHORIZED');
    expect((await call(url, { body, token: token + 'x' })).status).toBe(401);
    expect((await call(url, { body, token, path: '/v1/nope' })).status).toBe(404);
    expect((await call(url, { body, token, path: '/v1/nope' })).json?.code).toBe('NOT_FOUND');
  });

  it('rejects non-POST methods with 405', async () => {
    const { url, token } = await setup();
    const r = await call(url, { method: 'GET', token });
    expect(r.status).toBe(405);
    expect(r.json?.code).toBe('METHOD_NOT_ALLOWED');
  });

  it('requires the request cwd to match the token cwd (403) and a valid cwd field (400)', async () => {
    const { url, token } = await setup();
    expect((await call(url, { token, body: JSON.stringify({ cwd: 'C:\\elsewhere' }) })).status).toBe(403);
    expect((await call(url, { token, body: JSON.stringify({ cwd: 'C:\\elsewhere' }) })).json?.code).toBe('FORBIDDEN');
    expect((await call(url, { token, body: JSON.stringify({ cwd: 'relative' }) })).status).toBe(400);
    expect((await call(url, { token, body: JSON.stringify({}) })).status).toBe(400);
    // Equivalent paths (trailing separator / dot segment) still resolve to the bound cwd.
    expect((await call(url, { token, body: JSON.stringify({ cwd: `${CWD}\\` }) })).status).toBe(200);
    expect((await call(url, { token, body: JSON.stringify({ cwd: `${CWD}\\.` }) })).status).toBe(200);
  });

  it('rejects unknown fields, malformed JSON and oversized bodies', async () => {
    const { url, token } = await setup();
    const extra = JSON.stringify({ cwd: CWD, extra: 1 });
    expect((await call(url, { token, body: extra })).status).toBe(400);
    expect((await call(url, { token, body: extra })).json?.code).toBe('BAD_REQUEST');
    const sendExtra = JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: 'hi', toPartnerName: '', nope: true });
    expect((await call(url, { token, path: CROSS_TEAM_BROKER_SEND_PATH, body: sendExtra })).status).toBe(400);
    expect((await call(url, { token, body: '{oops' })).status).toBe(400);
    expect((await call(url, { token, body: '[]' })).status).toBe(400);
    expect((await call(url, { token, body: JSON.stringify('text') })).status).toBe(400);
    const big = JSON.stringify({ cwd: CWD, pad: 'x'.repeat(CROSS_TEAM_BROKER_MAX_BODY_BYTES + 10) });
    const r = await call(url, { token, body: big });
    expect(r.status).toBe(413);
    expect(r.json?.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('re-reads the crossTeam switch on every request', async () => {
    let state: { crossTeam: boolean; fail?: boolean } = { crossTeam: true };
    const { url, token } = await setup({ settings: fixedSettings(() => state) });
    const listBody = JSON.stringify({ cwd: CWD });
    const sendBody = JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: 'hello' });
    expect((await call(url, { token, body: listBody })).status).toBe(200);
    state = { crossTeam: false };
    const offList = await call(url, { token, body: listBody });
    expect(offList.status).toBe(503);
    expect(offList.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
    const offSend = await call(url, { token, path: CROSS_TEAM_BROKER_SEND_PATH, body: sendBody });
    expect(offSend.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
    state = { crossTeam: true };
    expect((await call(url, { token, body: listBody })).status).toBe(200);
    state = { crossTeam: false, fail: true };
    expect((await call(url, { token, body: listBody })).json?.code).toBe('UNAVAILABLE');
  });

  it('list_teams returns only {id,name} of other teams and drops bad entries', async () => {
    const teams: CrossTeamTeamCandidate[] = [
      { id: TEAM_A, name: 'Team Alpha', channelId: CH_A },
      { id: TEAM_B, name: ' Team Beta ', channelId: CH_B },
      { id: TEAM_C, name: 'Team Gamma' },
      { id: TEAM_C, name: 'Team Gamma duplicate' },
      { id: 'not-a-uuid', name: 'Bogus', channelId: 'ch' },
      { id: TEAM_B, name: '' },
    ];
    const { url, token } = await setup({ listTeams: async () => teams });
    const r = await call(url, { token, body: JSON.stringify({ cwd: CWD }) });
    expect(r.status).toBe(200);
    expect(r.json?.ok).toBe(true);
    expect(r.json?.data?.teams).toEqual([
      { id: TEAM_B, name: 'Team Beta' },
      { id: TEAM_C, name: 'Team Gamma' },
    ]);
    // Nothing else (no channelId, no members) leaks.
    expect(r.text).not.toContain(CH_B);
  });

  it('list_teams answers UNAVAILABLE when the team list cannot be read', async () => {
    const { url, token } = await setup({
      listTeams: async () => {
        throw new Error('service offline');
      },
    });
    const r = await call(url, { token, body: JSON.stringify({ cwd: CWD }) });
    expect(r.status).toBe(503);
    expect(r.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });

  it('send forwards the bound run context and normalised message to the injected send', async () => {
    const { send, calls } = okSend({ teamName: 'Team Beta' });
    const { url, token, broker } = await setup({ send });
    expect(broker).toBeTruthy();
    const r = await call(url, {
      token,
      path: CROSS_TEAM_BROKER_SEND_PATH,
      body: JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: '  hello team  ', toPartnerName: ' 小克 ' }),
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      ok: true,
      data: { teamId: TEAM_B, teamName: 'Team Beta', woke: false, wokePartner: null },
    });
    expect(calls).toEqual([
      {
        runId: RUN,
        channelId: CH_A,
        partnerId: 'claude',
        targetTeamId: TEAM_B,
        message: 'hello team',
        toPartnerName: '小克',
      },
    ]);
  });

  it('send without toPartnerName passes null (no wake-up)', async () => {
    const { send, calls } = okSend({ woke: true, wokePartner: '小克' });
    const { url, token } = await setup({ send });
    const r = await call(url, {
      token,
      path: CROSS_TEAM_BROKER_SEND_PATH,
      body: JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: 'hello' }),
    });
    expect(r.status).toBe(200);
    expect(r.json?.data?.woke).toBe(true);
    expect(r.json?.data?.wokePartner).toBe('小克');
    expect(calls[0].toPartnerName).toBeNull();
  });

  it('send rejects bad team ids, empty/oversized messages and bad toPartnerName with INVALID_ARGS', async () => {
    const { send, calls } = okSend();
    const { url, token } = await setup({ send });
    const bad = [
      { cwd: CWD, message: 'hi' },
      { cwd: CWD, teamId: '*', message: 'hi' },
      { cwd: CWD, teamId: `${TEAM_B},${TEAM_C}`, message: 'hi' },
      { cwd: CWD, teamId: [TEAM_B, TEAM_C], message: 'hi' },
      { cwd: CWD, teamId: 'not-a-uuid', message: 'hi' },
      { cwd: CWD, teamId: `${TEAM_B}x`, message: 'hi' },
      { cwd: CWD, teamId: TEAM_B, message: '   ' },
      { cwd: CWD, teamId: TEAM_B, message: 'x'.repeat(2001) },
      { cwd: CWD, teamId: TEAM_B, message: 'hi', toPartnerName: '' },
      { cwd: CWD, teamId: TEAM_B, message: 'hi', toPartnerName: 'x'.repeat(65) },
      { cwd: CWD, teamId: TEAM_B, message: 'hi', toPartnerName: 7 },
      { cwd: CWD, teamId: 7, message: 'hi' },
    ];
    for (const b of bad) {
      const r = await call(url, { token, path: CROSS_TEAM_BROKER_SEND_PATH, body: JSON.stringify(b) });
      expect(r.status).toBe(400);
      expect(r.json).toEqual({ ok: false, code: 'INVALID_ARGS' });
    }
    expect(calls).toHaveLength(0);
  });

  it('maps every injected send error code to the matching HTTP status', async () => {
    const cases: [string, number][] = [
      ['INVALID_ARGS', 400],
      ['UNKNOWN_TEAM', 404],
      ['SAME_TEAM', 409],
      ['UNKNOWN_PARTNER', 404],
      ['SAME_PARTNER', 409],
      ['RATE_LIMITED', 429],
      ['LOOP_LIMIT', 409],
      ['UNAVAILABLE', 503],
      ['NOT_IMPLEMENTED', 501],
    ];
    for (const [code, status] of cases) {
      const { url, token } = await setup({ send: async () => ({ ok: false, code: code as never }) });
      const r = await call(url, {
        token,
        path: CROSS_TEAM_BROKER_SEND_PATH,
        body: JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: 'hi' }),
      });
      expect(r.status).toBe(status);
      expect(r.json).toEqual({ ok: false, code });
    }
  });

  it('defaults to an explicit NOT_IMPLEMENTED until B2 and never fakes success', async () => {
    const { url, token } = await setup();
    const r = await call(url, {
      token,
      path: CROSS_TEAM_BROKER_SEND_PATH,
      body: JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: 'hi' }),
    });
    expect(r.status).toBe(501);
    expect(r.json).toEqual({ ok: false, code: 'NOT_IMPLEMENTED' });
  });

  it('turns thrown send failures, unknown codes and malformed success payloads into UNAVAILABLE', async () => {
    const failing: CrossTeamSend[] = [
      async () => {
        throw new Error('boom');
      },
      async () => ({ ok: false, code: 'SOMETHING_ELSE' as never }),
      async () => ({ ok: true, data: { teamId: 1, teamName: 'x', woke: false, wokePartner: null } as never }),
      async () => ({ ok: true, data: null as never }),
    ];
    for (const send of failing) {
      const { url, token } = await setup({ send });
      const r = await call(url, {
        token,
        path: CROSS_TEAM_BROKER_SEND_PATH,
        body: JSON.stringify({ cwd: CWD, teamId: TEAM_B, message: 'hi' }),
      });
      expect(r.status).toBe(503);
      expect(r.json).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
  });

  it('expires tokens after the TTL and revokes older tokens for the same cwd', async () => {
    let clock = 1_000;
    const { broker, url, token } = await setup({ now: () => clock, tokenTtlMs: 100 });
    expect((await call(url, { token, body: JSON.stringify({ cwd: CWD }) })).status).toBe(200);
    clock += 100;
    expect((await call(url, { token, body: JSON.stringify({ cwd: CWD }) })).status).toBe(401);
    const fresh = broker.issue({ cwd: CWD, runId: RUN, channelId: CH_A, partnerId: 'claude' });
    const reissued = broker.issue({ cwd: CWD, runId: RUN, channelId: CH_A, partnerId: 'claude' });
    expect((await call(url, { token: fresh, body: JSON.stringify({ cwd: CWD }) })).status).toBe(401);
    expect((await call(url, { token: reissued, body: JSON.stringify({ cwd: CWD }) })).status).toBe(200);
    broker.revoke(reissued);
    expect((await call(url, { token: reissued, body: JSON.stringify({ cwd: CWD }) })).status).toBe(401);
  });

  it('caps live tokens at maxTokens, evicting the oldest', async () => {
    let n = 0;
    const { broker, url } = await setup({
      maxTokens: 2,
      randomToken: () => `${String(++n).padStart(4, '0')}${'a'.repeat(60)}`,
    });
    const mk = (cwd: string) => broker.issue({ cwd, runId: RUN, channelId: CH_A, partnerId: 'claude' });
    const t1 = mk('C:\\w\\1');
    const t2 = mk('C:\\w\\2');
    const t3 = mk('C:\\w\\3');
    expect((await call(url, { token: t1, body: JSON.stringify({ cwd: 'C:\\w\\1' }) })).status).toBe(401);
    expect((await call(url, { token: t2, body: JSON.stringify({ cwd: 'C:\\w\\2' }) })).status).toBe(200);
    expect((await call(url, { token: t3, body: JSON.stringify({ cwd: 'C:\\w\\3' }) })).status).toBe(200);
  });

  it('rejects a malformed token generator', () => {
    const broker = createCrossTeamBroker({
      listTeams: async () => [],
      settings: settingsStore(),
      randomToken: () => 'short',
    });
    brokers.push(broker);
    expect(() => broker.issue({ cwd: CWD, runId: RUN, channelId: CH_A, partnerId: 'claude' })).toThrow();
  });
});

describe('createServiceCrossTeamSend (B2 seam, fake request)', () => {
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

  const input: CrossTeamSendInput = {
    runId: RUN,
    channelId: CH_A,
    partnerId: 'claude',
    targetTeamId: TEAM_B,
    message: 'hello',
    toPartnerName: '小克',
  };

  it('posts the six contract fields to /v1/internal/cross-team/send and maps the response', async () => {
    const { request, calls } = fakeRequest(async () => ({
      teamId: TEAM_B,
      teamName: 'Team Beta',
      hop: 1,
      woke: true,
      wokePartnerName: '小克',
    }));
    const send = createServiceCrossTeamSend(request);
    const out = await send(input);
    expect(out).toEqual({ ok: true, data: { teamId: TEAM_B, teamName: 'Team Beta', woke: true, wokePartner: '小克' } });
    expect(calls).toEqual([
      {
        path: '/v1/internal/cross-team/send',
        method: 'POST',
        body: {
          runId: RUN,
          channelId: CH_A,
          partnerId: 'claude',
          targetTeamId: TEAM_B,
          message: 'hello',
          toPartnerName: '小克',
        },
      },
    ]);
  });

  it('keeps woke false / missing wokePartnerName as null partner', async () => {
    const send = createServiceCrossTeamSend(async () => ({
      teamId: TEAM_B,
      teamName: 'Team Beta',
      hop: 1,
      woke: false,
      wokePartnerName: 'ignored',
    }));
    expect(await send({ ...input, toPartnerName: null })).toEqual({
      ok: true,
      data: { teamId: TEAM_B, teamName: 'Team Beta', woke: false, wokePartner: null },
    });
  });

  it('maps service error names and statuses to the fixed tool error codes', async () => {
    const cases: [unknown, string][] = [
      [new Error('INVALID'), 'INVALID_ARGS'],
      [new Error('TARGET_NOT_FOUND'), 'UNKNOWN_TEAM'],
      [new Error('TARGET_PARTNER_NOT_FOUND'), 'UNKNOWN_PARTNER'],
      [new Error('SAME_TEAM'), 'SAME_TEAM'],
      [new Error('SAME_PARTNER'), 'SAME_PARTNER'],
      [new Error('LOOP_LIMIT'), 'LOOP_LIMIT'],
      [new Error('RATE_LIMITED'), 'RATE_LIMITED'],
      [Object.assign(new Error('whatever'), { code: 'TARGET_NOT_FOUND' }), 'UNKNOWN_TEAM'],
      [Object.assign(new Error('nope'), { status: 429 }), 'RATE_LIMITED'],
      [Object.assign(new Error('nope'), { status: 400 }), 'INVALID_ARGS'],
      [new Error('ECONNREFUSED'), 'UNAVAILABLE'],
      ['weird', 'UNAVAILABLE'],
    ];
    for (const [err, expected] of cases) {
      const send = createServiceCrossTeamSend(async () => {
        throw err;
      });
      expect(await send(input)).toEqual({ ok: false, code: expected });
    }
  });

  it('treats malformed success payloads as UNAVAILABLE', async () => {
    const bad = [
      null,
      [],
      {},
      { teamId: 1, teamName: 'x', woke: false },
      { teamId: TEAM_B, teamName: 2, woke: false },
      { teamId: TEAM_B, teamName: 'x', woke: 'yes' },
      { teamId: '', teamName: 'x', woke: false },
    ];
    for (const payload of bad) {
      const send = createServiceCrossTeamSend(async () => payload);
      expect(await send(input)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    }
  });
});
