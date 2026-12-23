import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelList, DirectActivity, PartnerList, QuotaPage } from '../../../protocol/index';
import { createSkillStore } from '../../src/main/skills/skillStore';
import { createKnowledgeRoots } from '../../src/main/knowledge/rootsStore';
import {
  CLAUDE_MCP_CONFIG_FILE,
  KNOWLEDGE_MCP_SERVER_NAME,
  TOOL_DELIVERY_ENV,
  claudeMcpConfig,
  codexMcpArgs,
  codexTeamStatusMcpArgs,
  createToolDelivery,
} from '../../src/main/toolDelivery';
import { knowledgeMcpLaunch } from '../../src/main/knowledge/mcpLaunch';
import {
  buildTeamStatus,
  clipTeamStatusName,
  parseTeamStatusSnapshot,
  viewTeamStatus,
  type TeamStatusInput,
  type TeamStatusSnapshot,
} from '../../src/main/teamStatus/status';
import { fetchTeamStatus, fetchTeamStatusInput, type TeamStatusRequest } from '../../src/main/teamStatus/fetch';
import {
  TEAM_STATUS_MAX_FILE_BYTES,
  createTeamStatusStore,
  teamStatusSnapshotPath,
} from '../../src/main/teamStatus/snapshot';
import {
  TEAM_STATUS_LATEST_PROTOCOL_VERSION,
  TEAM_STATUS_PROTOCOL_VERSIONS,
  TEAM_STATUS_SERVER_INFO_NAME,
  TEAM_STATUS_SERVER_VERSION,
  TEAM_STATUS_TOOL_NAME,
  TEAM_STATUS_UNAVAILABLE_TEXT,
  createTeamStatusMcp,
  type JsonRpcResponse,
} from '../../src/main/teamStatus/mcpServer';
import {
  TEAM_STATUS_LABEL,
  TEAM_STATUS_USERDATA_ENV,
  parseTeamStatusEnv,
  runTeamStatusMcpStdio,
} from '../../src/main/teamStatus/mcpStdio';
import { TEAM_STATUS_MCP_SERVER_NAME, teamStatusMcpLaunch } from '../../src/main/teamStatus/mcpLaunch';

const NOW = 1_766_000_000_000;
const created: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of created.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch((): undefined => undefined);
  }
});

// ---------------------------------------------------------------------------
// Fixtures: raw service responses with plenty of fields that must never leak.
// ---------------------------------------------------------------------------

function partner(id: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name,
    provider: 'claude',
    avatar: `D:\\tellurion-secret\\avatars\\${id}.png`,
    model: 'claude-sonnet',
    effort: 'medium',
    baseUrl: 'http://127.0.0.1:9999/secret-endpoint',
    apiKey: 'sk-super-secret-key',
    token: 'Bearer tok-secret',
    ...extra,
  };
}

function teamChannel(id: string, name: string, members: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    teamId: `team-${id}`,
    kind: 'team',
    name,
    channelSeq: 1,
    memberIds: members.map((m) => m.partnerId),
    members,
    workspaceDir: 'C:\\Users\\someone\\projects\\secret-workspace',
    filePolicy: 'workspace',
    ...extra,
  };
}

function directChannel(id: string, partnerId: string): Record<string, unknown> {
  return {
    id,
    teamId: 'team-t1',
    kind: 'direct',
    name: `与 ${partnerId} 的对话`,
    channelSeq: 2,
    partnerId,
    workspaceDir: 'D:\\private\\lane',
  };
}

function lane(partnerId: string, phase: string, queued: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channelId: 'c-team',
    partnerId,
    seq: 10,
    runId: 'run-123',
    messageId: 'msg-456',
    phase,
    queued,
    busySince: NOW - 60_000,
    thinkingSeconds: 42,
    steps: ['C:\\Users\\someone\\cmd.exe /c secret'],
    queue: [{ text: 'private prompt', attachments: ['D:\\a.docx'] }],
    ...extra,
  };
}

interface RawFixture {
  partners: Record<string, unknown>[];
  channels: Record<string, unknown>[];
  activities: Record<string, unknown>[][];
  quota: Record<string, unknown>[];
}

function rawFixture(): RawFixture {
  return {
    partners: [
      partner('claude', '小克'),
      partner('codex', 'Deepseek 二号'),
      partner('gemini', '一号'),
    ],
    channels: [
      teamChannel('c-team', '小明的团队', [
        { partnerId: 'claude', nickname: '小克同学' },
        { partnerId: 'codex', nickname: null },
      ], { memberIds: ['claude', 'codex', 'gemini'] }),
      directChannel('d-team-claude', 'claude'),
      directChannel('d-team-codex', 'codex'),
    ],
    activities: [
      // one lane list per channel (same order as channels): [team, direct, direct]
      [lane('claude', 'running', 0), lane('codex', 'idle', 2)],
      [lane('claude', 'running', 0, { channelId: 'd-team-claude' })],
      [lane('codex', 'queued', 1, { channelId: 'd-team-codex' }), lane('codex', 'queued', 1, { channelId: 'd-team-codex' })],
    ],
    quota: [
      { partnerId: 'claude', limitId: 'claude', windowMinutes: 300, usedPercent: 34.56, resetsAt: NOW + 90_001, observedAt: NOW - 1000 },
      { partnerId: 'claude', limitId: 'claude', windowMinutes: 10080, usedPercent: 61, resetsAt: NOW + 3 * 24 * 3600_000, observedAt: NOW - 1000 },
      { partnerId: 'codex', limitId: 'codex', windowMinutes: 300, usedPercent: 12.3, resetsAt: null, observedAt: NOW - 1000 },
      // expired window (already reset) must be dropped
      { partnerId: 'gemini', limitId: 'gemini', windowMinutes: 300, usedPercent: 99, resetsAt: NOW - 1, observedAt: NOW - 1000 },
      // older observation of the same window must lose to the newer one
      { partnerId: 'codex', limitId: 'codex', windowMinutes: 300, usedPercent: 55, resetsAt: null, observedAt: NOW - 5000 },
      // unknown window length
      { partnerId: 'gemini', limitId: 'gemini', windowMinutes: 60, usedPercent: 130, resetsAt: null, observedAt: NOW - 1000 },
      // malformed rows are ignored
      { partnerId: '', windowMinutes: 300, usedPercent: 1, resetsAt: null, observedAt: NOW },
      { partnerId: 'claude', windowMinutes: 0, usedPercent: 1, resetsAt: null, observedAt: NOW },
      { partnerId: 'claude', windowMinutes: 300, usedPercent: Number.NaN, resetsAt: null, observedAt: NOW },
    ],
  };
}

function inputFixture(raw: RawFixture = rawFixture()): TeamStatusInput {
  return {
    partners: { items: raw.partners, seq: 1 } as unknown as PartnerList,
    channels: { items: raw.channels, seq: 1 } as unknown as ChannelList,
    quota: { items: raw.quota, seq: 1 } as unknown as QuotaPage,
    activities: raw.activities as unknown as DirectActivity[][],
  };
}

/** Fake service client: records every path and answers from a fixture map. */
function fakeRequest(raw: RawFixture = rawFixture()): { request: TeamStatusRequest; paths: string[] } {
  const paths: string[] = [];
  const request: TeamStatusRequest = async (path) => {
    paths.push(path);
    if (path === '/v1/partners') return { items: raw.partners, seq: 1 };
    if (path === '/v1/channels') return { items: raw.channels, seq: 1 };
    if (path === '/v1/quota') return { items: raw.quota, seq: 1 };
    const m = /^\/v1\/channels\/([^/]+)\/activities$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const idx = raw.channels.findIndex((c) => c.id === id);
      if (idx >= 0) return raw.activities[idx] ?? [];
    }
    throw new Error(`unexpected path ${path}`);
  };
  return { request, paths };
}

function expectNoLeaks(value: string): void {
  for (const needle of [
    'http://', '127.0.0.1', 'sk-super-secret', 'tok-secret', 'secret-endpoint',
    'C:\\', 'D:\\', 'Users', 'workspaceDir', 'workspace', 'secret-workspace',
    'baseUrl', 'apiKey', 'avatar', 'steps', 'cmd.exe', 'private prompt', 'private\\lane',
    'run-123', 'msg-456', 'channelId', 'partnerId',
  ]) {
    expect(value.includes(needle), `leaked: ${needle}`).toBe(false);
  }
}

// ---------------------------------------------------------------------------
// 1. Pure projection: buildTeamStatus
// ---------------------------------------------------------------------------

describe('S187 buildTeamStatus', () => {
  it('lists team members with busy/idle state and queued counts', () => {
    const snap = buildTeamStatus(inputFixture(), NOW);
    expect(snap.version).toBe(1);
    expect(snap.generatedAt).toBe(NOW);
    expect(snap.teams).toHaveLength(1);
    const team = snap.teams[0];
    expect(team.name).toBe('小明的团队');
    expect(team.members).toEqual([
      // nickname wins over partner name; running in a lane makes the member busy
      { name: '小克同学', state: 'busy', queued: 0 },
      // no nickname -> partner name; queued runs (2 on the team lane + 2 on the direct lane) -> busy
      { name: 'Deepseek 二号', state: 'busy', queued: 4 },
      // listed only in memberIds -> partner name; no activity -> idle
      { name: '一号', state: 'idle', queued: 0 },
    ]);
  });

  it('treats a member listed in a lane with phase "queued" as busy even without a running lane', () => {
    const raw = rawFixture();
    raw.activities = [[lane('gemini', 'queued', 0)]];
    const snap = buildTeamStatus(inputFixture(raw), NOW);
    const gemini = snap.teams[0].members.find((m) => m.name === '一号');
    expect(gemini).toEqual({ name: '一号', state: 'busy', queued: 0 });
  });

  it('falls back to the partner id when neither nickname nor partner name exists, and clips long names', () => {
    const raw = rawFixture();
    raw.partners = [];
    raw.channels = [
      teamChannel('c-team', 'x'.repeat(200), [
        { partnerId: 'ghost', nickname: '   \u0000  ' },
        { partnerId: 'claude', nickname: 'a\nb\t  c' },
      ]),
    ];
    raw.activities = [];
    const snap = buildTeamStatus(inputFixture(raw), NOW);
    expect(snap.teams[0].name.length).toBe(80);
    expect(snap.teams[0].members[0]).toEqual({ name: 'ghost', state: 'idle', queued: 0 });
    expect(snap.teams[0].members[1].name).toBe('a b c');
    expect(clipTeamStatusName(123)).toBe('');
  });

  it('drops duplicate team channels, ignores direct channels and caps team/member counts', () => {
    const raw = rawFixture();
    raw.activities = [];
    const manyMembers = Array.from({ length: 230 }, (_, i) => ({ partnerId: `p${i}`, nickname: `m${i}` }));
    raw.channels = [
      raw.channels[0],
      { ...raw.channels[0], name: 'duplicate channel id' },
      ...Array.from({ length: 60 }, (_, i) => teamChannel(`c-${i}`, `T${i}`, manyMembers.slice(0, 2))),
    ];
    const snap = buildTeamStatus(inputFixture(raw), NOW);
    expect(snap.teams).toHaveLength(50);
    expect(snap.teams[0].name).toBe('小明的团队');
    expect(snap.teams[0].members.length).toBe(3);
    // direct channels have no members of their own and never show up as teams
    expect(snap.teams.some((t) => t.name.includes('对话'))).toBe(false);
  });

  it('caps members per team at 200', () => {
    const raw = rawFixture();
    raw.activities = [];
    raw.channels = [
      teamChannel('c-big', '大团队', [], {
        members: [],
        memberIds: Array.from({ length: 260 }, (_, i) => `p${i}`),
      }),
    ];
    const snap = buildTeamStatus(inputFixture(raw), NOW);
    expect(snap.teams[0].members).toHaveLength(200);
    expect(snap.teams[0].members[199].name).toBe('p199');
  });

  it('quota: the team tool omits stale, future and undated observations', () => {
    const raw = rawFixture();
    raw.quota = [NOW - 900_001, NOW + 60_001, undefined, NOW - 900_000].map((observedAt, i) =>
      ({ ...raw.quota[0], observedAt, usedPercent: i, windowMinutes: 300 + i }));
    expect(buildTeamStatus(inputFixture(raw), NOW).quota.map(q => q.usedPercent)).toEqual([3]);
  });

  it('quota: drops reset windows, keeps the freshest row per (partner, window), clamps and rounds usedPercent', () => {
    const snap = buildTeamStatus(inputFixture(), NOW);
    // partner order: claude, codex, gemini; windows ascending inside a partner
    expect(snap.quota).toEqual([
      { name: '小克', window: '5h', windowMinutes: 300, usedPercent: 34.6, resetsAt: NOW + 90_001, resetInMinutes: 2 },
      { name: '小克', window: 'week', windowMinutes: 10080, usedPercent: 61, resetsAt: NOW + 3 * 24 * 3600_000, resetInMinutes: 4320 },
      { name: 'Deepseek 二号', window: '5h', windowMinutes: 300, usedPercent: 12.3, resetsAt: null, resetInMinutes: null },
      { name: '一号', window: 'other', windowMinutes: 60, usedPercent: 100, resetsAt: null, resetInMinutes: null },
    ]);
    expect(snap.quota.some((q) => q.usedPercent === 99)).toBe(false);
    expect(snap.quota.some((q) => q.usedPercent === 55)).toBe(false);
    expect(snap.quota.some((q) => q.usedPercent > 100 || q.usedPercent < 0)).toBe(false);
  });

  it('quota: clamps negative percentages to 0 and caps the list at 100 rows', () => {
    const raw = rawFixture();
    raw.quota = [
      { partnerId: 'claude', limitId: 'claude', windowMinutes: 300, usedPercent: -20, resetsAt: null, observedAt: NOW },
      ...Array.from({ length: 130 }, (_, i) => ({
        partnerId: 'codex',
        limitId: 'codex',
        windowMinutes: i + 1,
        usedPercent: 10,
        resetsAt: null,
        observedAt: NOW,
      })),
    ];
    const snap = buildTeamStatus(inputFixture(raw), NOW);
    expect(snap.quota).toHaveLength(100);
    expect(snap.quota[0]).toMatchObject({ name: '小克', usedPercent: 0 });
  });

  it('never copies keys, URLs, avatars, workspace paths, steps or queue payloads into the snapshot', () => {
    const snap = buildTeamStatus(inputFixture(), NOW);
    const serialized = JSON.stringify(snap);
    expectNoLeaks(serialized);
    // exact key whitelist at every level
    expect(Object.keys(snap).sort()).toEqual(['generatedAt', 'quota', 'teams', 'version']);
    expect(Object.keys(snap.teams[0]).sort()).toEqual(['members', 'name']);
    for (const m of snap.teams[0].members) expect(Object.keys(m).sort()).toEqual(['name', 'queued', 'state']);
    for (const q of snap.quota) {
      expect(Object.keys(q).sort()).toEqual(['name', 'resetInMinutes', 'resetsAt', 'usedPercent', 'window', 'windowMinutes']);
    }
  });

  it('viewTeamStatus adds ageSeconds and flips stale after 120 seconds', () => {
    const snap = buildTeamStatus(inputFixture(), NOW);
    expect(viewTeamStatus(snap, NOW + 5_000)).toMatchObject({ ageSeconds: 5, stale: false });
    expect(viewTeamStatus(snap, NOW + 120_000)).toMatchObject({ ageSeconds: 120, stale: false });
    expect(viewTeamStatus(snap, NOW + 121_000)).toMatchObject({ ageSeconds: 121, stale: true });
    // clock skew (now before generatedAt) never yields a negative age
    expect(viewTeamStatus(snap, NOW - 60_000)).toMatchObject({ ageSeconds: 0, stale: false });
  });
});

// ---------------------------------------------------------------------------
// 2. Snapshot validation
// ---------------------------------------------------------------------------

describe('S187 parseTeamStatusSnapshot', () => {
  it('round-trips a built snapshot and keeps only whitelisted fields', () => {
    const snap = buildTeamStatus(inputFixture(), NOW);
    const parsed = parseTeamStatusSnapshot({ ...snap, injected: 'x', teams: [{ ...snap.teams[0], extra: 1 }] });
    expect(parsed).toEqual(snap);
    expect(JSON.stringify(parsed)).not.toContain('injected');
    expect(JSON.stringify(parsed)).not.toContain('"extra"');
  });

  it('rejects anything that is not a version 1 snapshot', () => {
    const snap = buildTeamStatus(inputFixture(), NOW);
    expect(parseTeamStatusSnapshot(null)).toBeNull();
    expect(parseTeamStatusSnapshot('snapshot')).toBeNull();
    expect(parseTeamStatusSnapshot([])).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, version: 2 })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, generatedAt: 'now' })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, teams: 'none' })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, quota: 'none' })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, teams: [{ name: 'T', members: [{ name: 'a', state: 'sleeping', queued: 0 }] }] })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, teams: [{ name: 'T', members: [{ name: 'a', state: 'idle', queued: 1.5 }] }] })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, quota: [{ name: 'a', window: '5h', windowMinutes: 300, usedPercent: 101, resetsAt: null, resetInMinutes: null }] })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, quota: [{ name: 'a', window: 'day', windowMinutes: 300, usedPercent: 1, resetsAt: null, resetInMinutes: null }] })).toBeNull();
    expect(parseTeamStatusSnapshot({ ...snap, quota: [{ name: 'a', window: '5h', windowMinutes: 300, usedPercent: 1, resetsAt: 'later', resetInMinutes: null }] })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Fetching from the local service (injected request, GET only)
// ---------------------------------------------------------------------------

describe('S187 fetchTeamStatusInput', () => {
  it('reads partners, channels, quota and one activity lane per channel using GET paths only', async () => {
    const { request, paths } = fakeRequest();
    const input = await fetchTeamStatusInput(request);
    expect(paths.slice(0, 3).sort()).toEqual(['/v1/channels', '/v1/partners', '/v1/quota']);
    expect(paths.slice(3).sort()).toEqual([
      '/v1/channels/c-team/activities',
      '/v1/channels/d-team-claude/activities',
      '/v1/channels/d-team-codex/activities',
    ]);
    expect(input.activities).toHaveLength(3);
    expect(input.activities[0][0]).toMatchObject({ partnerId: 'claude', phase: 'running' });
  });

  it('encodes channel ids in the activities path', async () => {
    const raw = rawFixture();
    raw.channels = [{ ...teamChannel('c/1 2', 'T', [{ partnerId: 'claude', nickname: null }]) }];
    raw.activities = [[]];
    const seen: string[] = [];
    const request: TeamStatusRequest = async (path) => {
      seen.push(path);
      if (path === '/v1/partners') return { items: raw.partners, seq: 1 };
      if (path === '/v1/channels') return { items: raw.channels, seq: 1 };
      if (path === '/v1/quota') return { items: raw.quota, seq: 1 };
      if (path === '/v1/channels/c%2F1%202/activities') return [];
      throw new Error('unexpected ' + path);
    };
    await fetchTeamStatusInput(request);
    expect(seen).toContain('/v1/channels/c%2F1%202/activities');
  });

  it('throws REQUEST_FAILED when the service rejects and BAD_RESPONSE on malformed payloads', async () => {
    await expect(fetchTeamStatusInput(async () => Promise.reject(new Error('down')))).rejects.toMatchObject({ code: 'REQUEST_FAILED' });
    await expect(fetchTeamStatusInput(async (path) => (path === '/v1/partners' ? { nope: true } : { items: [] }))).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    const raw = rawFixture();
    const badActivities: TeamStatusRequest = async (path) => {
      if (path === '/v1/partners') return { items: [], seq: 1 };
      if (path === '/v1/channels') return { items: [{ id: 'c1', kind: 'team', name: 'T', members: [] }], seq: 1 };
      if (path === '/v1/quota') return { items: [], seq: 1 };
      return { not: 'an array' };
    };
    await expect(fetchTeamStatusInput(badActivities)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    void raw;
  });

  it('fetchTeamStatus projects the fetched input with the given clock', async () => {
    const { request } = fakeRequest();
    const snap = await fetchTeamStatus(request, NOW);
    expect(snap).toEqual(buildTeamStatus(inputFixture(), NOW));
  });
});

// ---------------------------------------------------------------------------
// 4. Snapshot store (real fs in a temp userData)
// ---------------------------------------------------------------------------

describe('S187 createTeamStatusStore', () => {
  it('refreshes from the service, writes <userData>/team-status/status.json atomically and reads it back', async () => {
    const userData = await makeTemp('tellurion-team-status-data-');
    const store = createTeamStatusStore({ userDataPath: userData, now: () => NOW });
    expect(store.file).toBe(teamStatusSnapshotPath(userData));
    expect(store.file).toBe(join(userData, 'team-status', 'status.json'));
    expect(await store.read()).toBeNull();
    expect(await store.has()).toBe(false);

    const { request, paths } = fakeRequest();
    const snap = await store.refresh(request);
    expect(snap).toEqual(buildTeamStatus(inputFixture(), NOW));
    expect(paths.length).toBeGreaterThan(0);
    expect(await store.has()).toBe(true);
    expect(await store.read()).toEqual(snap);

    // only the final status.json is left behind (no temp file)
    const files = await fsp.readdir(join(userData, 'team-status'));
    expect(files).toEqual(['status.json']);
    // and the file itself carries no secrets or local paths
    expectNoLeaks(await fsp.readFile(store.file, 'utf8'));
  });

  it('refresh keeps the previous snapshot and returns null when the service fails', async () => {
    const userData = await makeTemp('tellurion-team-status-data-');
    const store = createTeamStatusStore({ userDataPath: userData, now: () => NOW });
    expect(await store.refresh(fakeRequest().request)).not.toBeNull();
    const good = await store.read();
    expect(await store.refresh(async () => Promise.reject(new Error('offline')))).toBeNull();
    expect(await store.read()).toEqual(good);
  });

  it('write rejects invalid snapshots and leaves no file behind', async () => {
    const userData = await makeTemp('tellurion-team-status-data-');
    const store = createTeamStatusStore({ userDataPath: userData });
    await expect(store.write({ version: 1, generatedAt: NOW, teams: 'bad' } as unknown as TeamStatusSnapshot)).rejects.toThrow('INVALID_SNAPSHOT');
    expect(await store.read()).toBeNull();
  });

  it('read returns null for corrupt, oversized or non-file entries', async () => {
    const userData = await makeTemp('tellurion-team-status-data-');
    const store = createTeamStatusStore({ userDataPath: userData });
    await fsp.mkdir(join(userData, 'team-status'), { recursive: true });
    await fsp.writeFile(store.file, '{not json', 'utf8');
    expect(await store.read()).toBeNull();
    await fsp.writeFile(store.file, JSON.stringify({ version: 1, generatedAt: 1, teams: [], quota: [], junk: true }), 'utf8');
    expect(await store.read()).toEqual({ version: 1, generatedAt: 1, teams: [], quota: [] });
    // oversized file is treated as no snapshot
    await fsp.writeFile(store.file, 'x'.repeat(TEAM_STATUS_MAX_FILE_BYTES + 1), 'utf8');
    expect(await store.read()).toBeNull();
    // a directory where the file should be
    await fsp.rm(store.file, { force: true });
    await fsp.mkdir(store.file);
    expect(await store.read()).toBeNull();
  });

  it('rejects an empty userDataPath', () => {
    expect(() => createTeamStatusStore({ userDataPath: '' })).toThrow(TypeError);
    expect(() => createTeamStatusStore(null as unknown as { userDataPath: string })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// 5. MCP JSON-RPC core
// ---------------------------------------------------------------------------

function snapshotFixture(): TeamStatusSnapshot {
  return buildTeamStatus(inputFixture(), NOW);
}

async function callMcp(
  mcp: ReturnType<typeof createTeamStatusMcp>,
  method: string,
  params?: unknown,
  id: number | string | null = 1
): Promise<JsonRpcResponse | undefined> {
  const message: Record<string, unknown> = { jsonrpc: '2.0', method };
  if (id !== null) message.id = id;
  if (params !== undefined) message.params = params;
  return mcp.handle(message);
}

describe('S187 createTeamStatusMcp', () => {
  it('initialize negotiates the protocol version from a fixed list and advertises only tools', async () => {
    const mcp = createTeamStatusMcp({ readSnapshot: async () => snapshotFixture(), now: () => NOW });
    for (const version of TEAM_STATUS_PROTOCOL_VERSIONS) {
      const res = await callMcp(mcp, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'x', version: '1' } });
      expect(res).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: TEAM_STATUS_SERVER_INFO_NAME, version: TEAM_STATUS_SERVER_VERSION },
        },
      });
    }
    const unknown = await callMcp(mcp, 'initialize', { protocolVersion: '1999-01-01' });
    expect((unknown as { result: { protocolVersion: string } }).result.protocolVersion).toBe(TEAM_STATUS_LATEST_PROTOCOL_VERSION);
    const result = (unknown as { result: Record<string, unknown> }).result;
    expect(Object.keys(result.capabilities as object)).toEqual(['tools']);
  });

  it('never answers notifications and answers ping', async () => {
    const mcp = createTeamStatusMcp({ readSnapshot: async () => snapshotFixture(), now: () => NOW });
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
    expect(await mcp.handle({ jsonrpc: '2.0', method: 'tools/list' })).toBeUndefined();
    expect(await callMcp(mcp, 'ping')).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('tools/list exposes exactly one read-only, argument-less tool named team_system_status', async () => {
    const mcp = createTeamStatusMcp({ readSnapshot: async () => snapshotFixture(), now: () => NOW });
    const res = await callMcp(mcp, 'tools/list');
    const tools = (res as { result: { tools: Array<Record<string, unknown>> } }).result.tools;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      name: 'team_system_status',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect(typeof tools[0].description).toBe('string');
    expect(tools[0].description as string).toMatch(/read-only/i);
  });

  it('tools/call returns the pretty-printed status view (members busy/idle, quota %, reset time)', async () => {
    const mcp = createTeamStatusMcp({ readSnapshot: async () => snapshotFixture(), now: () => NOW + 7_000 });
    const res = await callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME, arguments: {} });
    const result = (res as { result: { content: Array<{ type: string; text: string }>; isError?: boolean } }).result;
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const view = JSON.parse(result.content[0].text);
    expect(view).toEqual({
      version: 1,
      generatedAt: NOW,
      ageSeconds: 7,
      stale: false,
      teams: [
        {
          name: '小明的团队',
          members: [
            { name: '小克同学', state: 'busy', queued: 0 },
            { name: 'Deepseek 二号', state: 'busy', queued: 4 },
            { name: '一号', state: 'idle', queued: 0 },
          ],
        },
      ],
      quota: [
        { name: '小克', window: '5h', windowMinutes: 300, usedPercent: 34.6, resetsAt: NOW + 90_001, resetInMinutes: 2 },
        { name: '小克', window: 'week', windowMinutes: 10080, usedPercent: 61, resetsAt: NOW + 3 * 24 * 3600_000, resetInMinutes: 4320 },
        { name: 'Deepseek 二号', window: '5h', windowMinutes: 300, usedPercent: 12.3, resetsAt: null, resetInMinutes: null },
        { name: '一号', window: 'other', windowMinutes: 60, usedPercent: 100, resetsAt: null, resetInMinutes: null },
      ],
    });
    expectNoLeaks(result.content[0].text);
  });

  it('marks a snapshot older than 120 seconds as stale', async () => {
    const mcp = createTeamStatusMcp({ readSnapshot: async () => snapshotFixture(), now: () => NOW + 600_000 });
    const res = await callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME });
    const text = (res as { result: { content: Array<{ text: string }> } }).result.content[0].text;
    expect(JSON.parse(text)).toMatchObject({ ageSeconds: 600, stale: true });
  });

  it('rejects extra arguments, unknown tools and malformed params without echoing them back', async () => {
    let reads = 0;
    const mcp = createTeamStatusMcp({
      readSnapshot: async () => {
        reads += 1;
        return snapshotFixture();
      },
      now: () => NOW,
    });
    const extra = await callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME, arguments: { path: 'C:\\secret\\file' } });
    expect(extra).toMatchObject({ error: { code: -32602 } });
    expect(JSON.stringify(extra)).not.toContain('secret');
    expect(reads).toBe(0);

    const unknown = await callMcp(mcp, 'tools/call', { name: 'team_write_status', arguments: {} });
    expect(unknown).toMatchObject({ error: { code: -32602 } });

    expect(await callMcp(mcp, 'tools/call', 'not-an-object')).toMatchObject({ error: { code: -32602 } });
    expect(await callMcp(mcp, 'tools/call', { arguments: {} })).toMatchObject({ error: { code: -32602 } });
    expect(await callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME, arguments: [] })).toMatchObject({ error: { code: -32602 } });
    expect(reads).toBe(0);
  });

  it('returns a static error result when the snapshot is missing, invalid or throws', async () => {
    for (const readSnapshot of [
      async () => null,
      async () => ({ version: 1, generatedAt: 'bad' }) as unknown as TeamStatusSnapshot,
      async () => Promise.reject(new Error('EACCES: C:\\secret\\path')),
    ]) {
      const mcp = createTeamStatusMcp({ readSnapshot, now: () => NOW });
      const res = await callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME });
      expect(res).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: TEAM_STATUS_UNAVAILABLE_TEXT }] } });
      expect(JSON.stringify(res)).not.toContain('EACCES');
      expect(JSON.stringify(res)).not.toContain('secret');
    }
  });

  it('answers invalid JSON / bad requests / unknown methods with the standard JSON-RPC errors', async () => {
    const mcp = createTeamStatusMcp({ readSnapshot: async () => snapshotFixture(), now: () => NOW });
    expect(await mcp.handle('{oops')).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    expect(await mcp.handle('')).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    expect(await mcp.handle(42)).toMatchObject({ error: { code: -32600 } });
    expect(await mcp.handle({ jsonrpc: '1.0', id: 1, method: 'ping' })).toMatchObject({ error: { code: -32600 } });
    expect(await mcp.handle({ jsonrpc: '2.0', id: 1 })).toMatchObject({ error: { code: -32600 } });
    expect(await mcp.handle({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' })).toMatchObject({ error: { code: -32600 } });
    expect(await callMcp(mcp, 'team/delete')).toMatchObject({ error: { code: -32601 } });
    // a parse error is also answered when the message is passed as a JSON string
    const ok = await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 'abc', method: 'ping' }));
    expect(ok).toEqual({ jsonrpc: '2.0', id: 'abc', result: {} });
  });

  it('handles concurrent calls in arrival order', async () => {
    let n = 0;
    const mcp = createTeamStatusMcp({
      readSnapshot: async () => {
        n += 1;
        await new Promise((r) => setTimeout(r, 5));
        return snapshotFixture();
      },
      now: () => NOW + n,
    });
    const responses = await Promise.all([
      callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME }, 1),
      callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME }, 2),
      callMcp(mcp, 'tools/call', { name: TEAM_STATUS_TOOL_NAME }, 3),
    ]);
    expect(responses.map((r) => (r as { id: number }).id)).toEqual([1, 2, 3]);
    expect(n).toBe(3);
  });

  it('rejects missing options', () => {
    expect(() => createTeamStatusMcp(null as unknown as { readSnapshot: () => Promise<null> })).toThrow(TypeError);
    expect(() => createTeamStatusMcp({} as unknown as { readSnapshot: () => Promise<null> })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// 6. Stdio framing and entry
// ---------------------------------------------------------------------------

function collectWriter(): { out: string[]; write(chunk: string): boolean } {
  const out: string[] = [];
  return { out, write: (chunk: string) => (out.push(String(chunk)), true) };
}

describe('S187 runTeamStatusMcpStdio', () => {
  it('parseTeamStatusEnv requires an absolute TELLURION_USERDATA', () => {
    expect(parseTeamStatusEnv({ [TEAM_STATUS_USERDATA_ENV]: 'C:\\Users\\me\\AppData\\Tellurion' })).toEqual({
      userDataPath: 'C:\\Users\\me\\AppData\\Tellurion',
    });
    expect(() => parseTeamStatusEnv({})).toThrow(/not set/);
    expect(() => parseTeamStatusEnv({ [TEAM_STATUS_USERDATA_ENV]: '   ' })).toThrow(/not set/);
    expect(() => parseTeamStatusEnv({ [TEAM_STATUS_USERDATA_ENV]: 'relative/dir' })).toThrow(/absolute/);
  });

  it('fails with exit code 1 and a stderr diagnostic (nothing on stdout) when env is missing', async () => {
    const out = collectWriter();
    const err = collectWriter();
    const input = new PassThrough();
    input.end();
    const code = await runTeamStatusMcpStdio({ env: {}, input, output: out, error: err });
    expect(code).toBe(1);
    expect(out.out).toEqual([]);
    expect(err.out.join('')).toContain(`${TEAM_STATUS_LABEL}:`);
    expect(err.out.join('')).toContain(TEAM_STATUS_USERDATA_ENV);
    expect(err.out.join('')).not.toContain('relative');
  });

  it('serves initialize / tools/list / tools/call as JSON lines and never writes to userData', async () => {
    const userData = await makeTemp('tellurion-team-status-data-');
    const store = createTeamStatusStore({ userDataPath: userData, now: () => NOW });
    await store.write(snapshotFixture());
    const before = await fsp.readdir(userData, { recursive: true });
    const bytesBefore = await fsp.readFile(store.file);

    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: TEAM_STATUS_TOOL_NAME, arguments: {} } },
    ];
    const input = new PassThrough();
    const out = collectWriter();
    const err = collectWriter();
    const run = runTeamStatusMcpStdio({
      env: { [TEAM_STATUS_USERDATA_ENV]: userData },
      input,
      output: out,
      error: err,
      now: () => NOW + 3_000,
    });
    for (const req of requests) input.write(JSON.stringify(req) + '\n');
    input.end();
    expect(await run).toBe(0);

    const lines = out.out.join('').split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(3); // the notification got no response
    const parsed = lines.map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
    expect(parsed.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(parsed[0].result.serverInfo).toEqual({ name: TEAM_STATUS_SERVER_INFO_NAME, version: TEAM_STATUS_SERVER_VERSION });
    expect((parsed[1].result.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([TEAM_STATUS_TOOL_NAME]);
    const view = JSON.parse((parsed[2].result.content as Array<{ text: string }>)[0].text);
    expect(view).toMatchObject({ version: 1, generatedAt: NOW, ageSeconds: 3, stale: false });
    expect(view.teams[0].members).toHaveLength(3);
    expect(err.out).toEqual([]);

    // read-only: snapshot bytes and the userData tree are unchanged
    expect(await fsp.readFile(store.file)).toEqual(bytesBefore);
    expect(await fsp.readdir(userData, { recursive: true })).toEqual(before);
  });

  it('reports an error result (not a crash) when the snapshot file is missing', async () => {
    const userData = await makeTemp('tellurion-team-status-empty-');
    const input = new PassThrough();
    const out = collectWriter();
    const run = runTeamStatusMcpStdio({ env: { [TEAM_STATUS_USERDATA_ENV]: userData }, input, output: out, error: collectWriter() });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: TEAM_STATUS_TOOL_NAME } }) + '\n');
    input.end();
    expect(await run).toBe(0);
    const res = JSON.parse(out.out.join('').trim());
    expect(res).toEqual({
      jsonrpc: '2.0',
      id: 9,
      result: { content: [{ type: 'text', text: TEAM_STATUS_UNAVAILABLE_TEXT }], isError: true },
    });
  });

  it('drops an oversized line with a stderr diagnostic and keeps serving the next one', async () => {
    const input = new PassThrough();
    const out = collectWriter();
    const err = collectWriter();
    const run = runTeamStatusMcpStdio({
      env: { [TEAM_STATUS_USERDATA_ENV]: 'C:\\nonexistent-userdata' },
      input,
      output: out,
      error: err,
      readSnapshot: async () => snapshotFixture(),
      now: () => NOW,
      maxLineBytes: 64,
    });
    input.write('x'.repeat(200) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }) + '\n');
    input.end();
    expect(await run).toBe(0);
    expect(err.out.join('')).toContain(`${TEAM_STATUS_LABEL}: dropped a request line larger than 64 bytes`);
    const responses = out.out
      .join('')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(responses).toEqual([
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request line exceeds 64 bytes' } },
      { jsonrpc: '2.0', id: 5, result: {} },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 7. Launch descriptor
// ---------------------------------------------------------------------------

describe('S187 teamStatusMcpLaunch', () => {
  const base = {
    userDataPath: 'C:\\Users\\me\\AppData\\Roaming\\Tellurion',
    isPackaged: false,
    execPath: 'C:\\Program Files\\Tellurion\\electron.exe',
    resourcesPath: '',
    appPath: 'C:\\apps\\tellurion\\app',
  };

  it('development: runs electron.exe with ELECTRON_RUN_AS_NODE=1 on out/main/teamStatusMcp.js', () => {
    const launch = teamStatusMcpLaunch(base);
    expect(launch).toEqual({
      command: base.execPath,
      args: [join(base.appPath, 'out', 'main', 'teamStatusMcp.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', TELLURION_USERDATA: base.userDataPath },
    });
    // exactly two env vars: no service token, no full process.env
    expect(Object.keys(launch.env).sort()).toEqual(['ELECTRON_RUN_AS_NODE', 'TELLURION_USERDATA']);
  });

  it('packaged: runs from resources/mcp/teamStatusMcp.js', () => {
    const packaged = {
      ...base,
      isPackaged: true,
      execPath: 'C:\\Program Files\\Tellurion\\Tellurion.exe',
      resourcesPath: 'C:\\Program Files\\Tellurion\\resources',
    };
    const launch = teamStatusMcpLaunch(packaged);
    expect(launch.command).toBe(packaged.execPath);
    expect(launch.args).toEqual([join(packaged.resourcesPath, 'mcp', 'teamStatusMcp.js')]);
    expect(launch.env).toEqual({ ELECTRON_RUN_AS_NODE: '1', TELLURION_USERDATA: base.userDataPath });
  });

  it('rejects missing or relative paths', () => {
    expect(() => teamStatusMcpLaunch({ ...base, userDataPath: '' })).toThrow(TypeError);
    expect(() => teamStatusMcpLaunch({ ...base, userDataPath: 'relative/path' })).toThrow(/absolute/);
    expect(() => teamStatusMcpLaunch({ ...base, execPath: '' })).toThrow(TypeError);
    expect(() => teamStatusMcpLaunch({ ...base, appPath: '' })).toThrow(TypeError);
    expect(() => teamStatusMcpLaunch({ ...base, isPackaged: true, resourcesPath: '' })).toThrow(TypeError);
    expect(() => teamStatusMcpLaunch(null as unknown as typeof base)).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// 8. Delivery through toolDelivery (second MCP server next to the knowledge one)
// ---------------------------------------------------------------------------

async function deliveryFixture(): Promise<{
  userData: string;
  cwd: string;
  options: {
    userDataPath: string;
    skillStore: ReturnType<typeof createSkillStore>;
    rootsStore: ReturnType<typeof createKnowledgeRoots>;
    isPackaged: boolean;
    execPath: string;
    resourcesPath: string;
    appPath: string;
    env: Record<string, string>;
  };
}> {
  const userData = await makeTemp('tellurion-team-status-delivery-data-');
  const cwd = await makeTemp('tellurion-team-status-delivery-cwd-');
  return {
    userData,
    cwd,
    options: {
      userDataPath: userData,
      skillStore: createSkillStore({ userDataPath: userData }),
      rootsStore: createKnowledgeRoots({ userDataPath: userData }),
      isPackaged: false,
      execPath: process.execPath,
      resourcesPath: '',
      appPath: 'C:\\apps\\tellurion',
      env: { [TOOL_DELIVERY_ENV]: '1' },
    },
  };
}

describe('S187 toolDelivery team status MCP', () => {
  it('delivers nothing extra before the snapshot exists', async () => {
    const f = await deliveryFixture();
    const tool = createToolDelivery(f.options);
    expect(await tool.prepareRun('claude', f.cwd)).toEqual({ args: [] });
    expect(await tool.prepareRun('codex', f.cwd)).toEqual({ args: [] });
    expect(await fsp.readdir(f.cwd)).toEqual([]);
  });

  it('claude: adds tellurion_team_status to the MCP config when the snapshot exists', async () => {
    const f = await deliveryFixture();
    const store = createTeamStatusStore({ userDataPath: f.userData, now: () => NOW });
    await store.write(snapshotFixture());
    const tool = createToolDelivery(f.options);
    const prepared = await tool.prepareRun('claude', f.cwd);
    const configPath = join(f.cwd, CLAUDE_MCP_CONFIG_FILE);
    expect(prepared).toEqual({ args: ['--mcp-config', configPath] });
    const config = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    expect(Object.keys(config.mcpServers)).toEqual([TEAM_STATUS_MCP_SERVER_NAME]);
    expect(config.mcpServers[TEAM_STATUS_MCP_SERVER_NAME]).toEqual(
      teamStatusMcpLaunch({
        userDataPath: f.userData,
        isPackaged: f.options.isPackaged,
        execPath: f.options.execPath,
        resourcesPath: f.options.resourcesPath,
        appPath: f.options.appPath,
      })
    );
    const raw = await fsp.readFile(configPath, 'utf8');
    // the launch config only names the executable, the script and the two env vars (like the knowledge MCP);
    // no service data, secrets or workspace paths sneak in
    for (const needle of ['sk-super-secret', 'secret-endpoint', 'secret-workspace', 'Bearer', 'apiKey', 'http://', '127.0.0.1', 'workspaceDir']) {
      expect(raw.includes(needle), `leaked: ${needle}`).toBe(false);
    }
    expect(Object.keys(config.mcpServers[TEAM_STATUS_MCP_SERVER_NAME].env).sort()).toEqual([
      'ELECTRON_RUN_AS_NODE',
      'TELLURION_USERDATA',
    ]);
  });

  it('codex: appends -c mcp_servers.tellurion_team_status.* arguments when the snapshot exists', async () => {
    const f = await deliveryFixture();
    const store = createTeamStatusStore({ userDataPath: f.userData, now: () => NOW });
    await store.write(snapshotFixture());
    const tool = createToolDelivery(f.options);
    const prepared = await tool.prepareRun('codex', f.cwd);
    const expected = codexTeamStatusMcpArgs(
      teamStatusMcpLaunch({
        userDataPath: f.userData,
        isPackaged: f.options.isPackaged,
        execPath: f.options.execPath,
        resourcesPath: f.options.resourcesPath,
        appPath: f.options.appPath,
      })
    );
    expect(prepared).toEqual({ args: expected });
    expect(prepared!.args).toContain('mcp_servers.tellurion_team_status.command=' + JSON.stringify(process.execPath));
    expect(prepared!.args).toContain('mcp_servers.tellurion_team_status.env.TELLURION_USERDATA=' + JSON.stringify(f.userData));
    expect(prepared!.args).toContain('mcp_servers.tellurion_team_status.env.ELECTRON_RUN_AS_NODE="1"');
    expect(prepared!.args.join(' ')).not.toContain('token');
  });

  it('keeps both servers when the knowledge roots and the snapshot exist, and matches the old format when only knowledge does', async () => {
    const f = await deliveryFixture();
    const docs = await makeTemp('tellurion-team-status-delivery-docs-');
    await fsp.writeFile(join(docs, 'a.md'), '# a\n', 'utf8');
    const added = await f.options.rootsStore.add(docs);
    expect(added.ok).toBe(true);
    const roots = added.ok ? [{ id: added.data.id, name: added.data.name, dir: added.data.dir }] : [];
    const knowledgeLaunch = knowledgeMcpLaunch({
      roots,
      userDataPath: f.options.userDataPath,
      isPackaged: f.options.isPackaged,
      execPath: f.options.execPath,
      resourcesPath: f.options.resourcesPath,
      appPath: f.options.appPath,
    });

    // knowledge only: the config body is byte-identical to the old single-server format
    const tool = createToolDelivery(f.options);
    const cwd1 = await makeTemp('tellurion-team-status-delivery-cwd-');
    await tool.prepareRun('claude', cwd1);
    const knowledgeOnly = await fsp.readFile(join(cwd1, CLAUDE_MCP_CONFIG_FILE), 'utf8');
    expect(knowledgeOnly).toBe(claudeMcpConfig(knowledgeLaunch));
    const codexOnly = await tool.prepareRun('codex', await makeTemp('tellurion-team-status-delivery-cwd-'));
    expect(codexOnly).toEqual({ args: codexMcpArgs(knowledgeLaunch) });

    // both: claude config has two servers; codex gets knowledge args followed by team status args
    const store = createTeamStatusStore({ userDataPath: f.userData, now: () => NOW });
    await store.write(snapshotFixture());
    const cwd2 = await makeTemp('tellurion-team-status-delivery-cwd-');
    await tool.prepareRun('claude', cwd2);
    const both = JSON.parse(await fsp.readFile(join(cwd2, CLAUDE_MCP_CONFIG_FILE), 'utf8'));
    expect(Object.keys(both.mcpServers)).toEqual([KNOWLEDGE_MCP_SERVER_NAME, TEAM_STATUS_MCP_SERVER_NAME]);
    expect(both.mcpServers[KNOWLEDGE_MCP_SERVER_NAME]).toEqual(knowledgeLaunch);
    const teamLaunch = teamStatusMcpLaunch({
      userDataPath: f.options.userDataPath,
      isPackaged: f.options.isPackaged,
      execPath: f.options.execPath,
      resourcesPath: f.options.resourcesPath,
      appPath: f.options.appPath,
    });
    expect(both.mcpServers[TEAM_STATUS_MCP_SERVER_NAME]).toEqual(teamLaunch);
    const codexBoth = await tool.prepareRun('codex', await makeTemp('tellurion-team-status-delivery-cwd-'));
    expect(codexBoth).toEqual({ args: [...codexMcpArgs(knowledgeLaunch), ...codexTeamStatusMcpArgs(teamLaunch)] });
  });
});
