// @vitest-environment node
// S206 (#123) B3: toolDelivery-facing delivery (broker + launch config + settings gate).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCrossTeamMcpDelivery,
  crossTeamMcpEntryPath,
  type CrossTeamMcpDelivery,
} from '../../src/main/crossTeam/mcpLaunch';
import { createCrossTeamMcp, type CrossTeamFetch } from '../../src/main/crossTeam/mcpServer';
import type { CrossTeamTeamCandidate } from '../../src/main/crossTeam/broker';
import type { PartnerToolSwitches } from '../../src/shared/toolDelivery/types';
import {
  CROSS_TEAM_BROKER_ENV,
  CROSS_TEAM_ERROR_TEXTS,
  CROSS_TEAM_TOKEN_ENV,
  CROSS_TEAM_TOOL_LIST_TEAMS,
  CROSS_TEAM_TOOL_SEND_MESSAGE,
} from '../../src/shared/crossTeam/tool';

const TEAM_A = '11111111-1111-4111-8111-111111111111';
const TEAM_B = '22222222-2222-4222-8222-222222222222';
const CH_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CH_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CWD = 'C:\\work\\run-1';
const CTX = { runId: 'run-1', channelId: CH_A, partnerId: 'claude' };

const ALL_ON: PartnerToolSwitches = {
  skills: true,
  knowledge: true,
  teamStatus: true,
  imageGen: true,
  crossTeam: true,
  teamDispatch: true,
  appTools: false,
};

function switches(crossTeam: boolean) {
  return { ...ALL_ON, crossTeam };
}

const deliveries: CrossTeamMcpDelivery[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  while (deliveries.length) {
    const d = deliveries.pop();
    if (d) await d.dispose();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeDelivery(
  opts: {
    crossTeam?: boolean;
    settingsFail?: boolean;
    teams?: CrossTeamTeamCandidate[];
    send?: Parameters<typeof createCrossTeamMcpDelivery>[0]['send'];
    settings?: Parameters<typeof createCrossTeamMcpDelivery>[0]['settings'];
  } = {}
) {
  const settings =
    opts.settings ??
    ({
      partner: async (_partnerId: string) => {
        if (opts.settingsFail) throw new Error('disk gone');
        return switches(opts.crossTeam ?? true);
      },
    } as Parameters<typeof createCrossTeamMcpDelivery>[0]['settings']);
  const delivery = createCrossTeamMcpDelivery({
    userDataPath: 'C:\\userdata',
    isPackaged: false,
    appPath: 'C:\\app',
    resourcesPath: 'C:\\app\\resources',
    execPath: 'C:\\app\\Tellurion.exe',
    listTeams: async () => opts.teams ?? [
      { id: TEAM_A, name: 'Alpha', channelId: CH_A },
      { id: TEAM_B, name: 'Beta', channelId: CH_B },
    ],
    send: opts.send,
    settings,
  });
  deliveries.push(delivery);
  return delivery;
}

describe('crossTeamMcpEntryPath', () => {
  it('uses out/main in development and resources/mcp when packaged', () => {
    expect(
      crossTeamMcpEntryPath({ isPackaged: false, appPath: 'C:\\app', resourcesPath: 'C:\\app\\resources' })
    ).toBe(join('C:\\app', 'out', 'main', 'crossTeamMcp.js'));
    expect(
      crossTeamMcpEntryPath({ isPackaged: true, appPath: 'C:\\app', resourcesPath: 'C:\\res' })
    ).toBe(join('C:\\res', 'mcp', 'crossTeamMcp.js'));
  });
});

describe('createCrossTeamMcpDelivery.launch', () => {
  it('returns null when the crossTeam switch is off, unreadable or the context is incomplete', async () => {
    const off = makeDelivery({ crossTeam: false });
    expect(await off.launch(CWD, CTX)).toBeNull();
    expect(await makeDelivery({ settingsFail: true }).launch(CWD, CTX)).toBeNull();
    const on = makeDelivery();
    expect(await on.launch('', CTX)).toBeNull();
    expect(await on.launch('relative/cwd', CTX)).toBeNull();
    expect(await on.launch(CWD, { ...CTX, runId: '' })).toBeNull();
    expect(await on.launch(CWD, { ...CTX, channelId: '' })).toBeNull();
    expect(await on.launch(CWD, { ...CTX, partnerId: '' })).toBeNull();
    expect(await on.launch(CWD, undefined as never)).toBeNull();
    expect(await on.launch(CWD, null as never)).toBeNull();
  });

  it('defaults to off with a fresh userData directory (real settings store)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ct-settings-'));
    tempDirs.push(dir);
    const delivery = createCrossTeamMcpDelivery({
      userDataPath: dir,
      isPackaged: false,
      appPath: 'C:\\app',
      resourcesPath: 'C:\\res',
      execPath: 'C:\\app\\Tellurion.exe',
      listTeams: async () => [],
    });
    deliveries.push(delivery);
    expect(await delivery.launch(CWD, CTX)).toBeNull();
  });

  it('returns a launch config with only the three allowed env keys when on', async () => {
    const delivery = makeDelivery();
    const config = await delivery.launch(CWD, CTX);
    expect(config).not.toBeNull();
    expect(config!.command).toBe('C:\\app\\Tellurion.exe');
    expect(config!.args).toEqual([join('C:\\app', 'out', 'main', 'crossTeamMcp.js')]);
    expect(Object.keys(config!.env).sort()).toEqual(['ELECTRON_RUN_AS_NODE', CROSS_TEAM_BROKER_ENV, CROSS_TEAM_TOKEN_ENV]);
    expect(config!.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(config!.env[CROSS_TEAM_BROKER_ENV]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(config!.env[CROSS_TEAM_TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(config)).not.toContain('C:\\userdata');
  });

  it('mints a new token per launch and revokes the previous token for the same cwd', async () => {
    const delivery = makeDelivery();
    const first = await delivery.launch(CWD, CTX);
    const second = await delivery.launch(CWD, CTX);
    expect(first!.env[CROSS_TEAM_TOKEN_ENV]).not.toBe(second!.env[CROSS_TEAM_TOKEN_ENV]);
    const brokerUrl = second!.env[CROSS_TEAM_BROKER_ENV];
    const stale = await fetch(`${brokerUrl}/v1/list-teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${first!.env[CROSS_TEAM_TOKEN_ENV]}` },
      body: JSON.stringify({ cwd: CWD }),
    });
    expect(stale.status).toBe(401);
    const fresh = await fetch(`${brokerUrl}/v1/list-teams`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${second!.env[CROSS_TEAM_TOKEN_ENV]}` },
      body: JSON.stringify({ cwd: CWD }),
    });
    expect(fresh.status).toBe(200);
  });

  it('uses the injected command and entryPath overrides', async () => {
    const delivery = createCrossTeamMcpDelivery({
      userDataPath: 'C:\\u',
      isPackaged: true,
      appPath: 'C:\\app',
      resourcesPath: 'C:\\res',
      execPath: 'C:\\app\\electron.exe',
      command: 'node',
      entryPath: 'X:\\entry.js',
      listTeams: async () => [],
      settings: { partner: async () => switches(true) },
    });
    deliveries.push(delivery);
    const config = await delivery.launch(CWD, CTX);
    expect(config!.command).toBe('node');
    expect(config!.args).toEqual(['X:\\entry.js']);
  });

  it('dispose stops the broker and is idempotent', async () => {
    const delivery = makeDelivery();
    const config = await delivery.launch(CWD, CTX);
    const brokerUrl = config!.env[CROSS_TEAM_BROKER_ENV];
    await delivery.dispose();
    await delivery.dispose();
    await expect(
      fetch(`${brokerUrl}/v1/list-teams`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config!.env[CROSS_TEAM_TOKEN_ENV]}` },
        body: JSON.stringify({ cwd: CWD }),
      })
    ).rejects.toThrow();
  });
});

describe('end-to-end: delivery + real broker + MCP server (loopback)', () => {
  async function mcpFor(config: NonNullable<Awaited<ReturnType<CrossTeamMcpDelivery['launch']>>>) {
    return createCrossTeamMcp({
      brokerUrl: config.env[CROSS_TEAM_BROKER_ENV],
      token: config.env[CROSS_TEAM_TOKEN_ENV],
      cwd: CWD,
      fetch: globalThis.fetch as unknown as CrossTeamFetch,
    });
  }

  async function callTool(mcp: ReturnType<typeof createCrossTeamMcp>, name: string, args?: unknown) {
    const res = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return (res as { result: { content: { text: string }[]; isError?: true } }).result;
  }

  it('list_teams hides the caller team and send_team_message reaches the injected send', async () => {
    const sent: unknown[] = [];
    const delivery = makeDelivery({
      send: async (input) => {
        sent.push(input);
        return {
          ok: true,
          data: { teamId: input.targetTeamId, teamName: 'Beta', woke: true, wokePartner: '小克' },
        };
      },
    });
    const config = (await delivery.launch(CWD, CTX))!;
    const mcp = await mcpFor(config);

    const list = await callTool(mcp, CROSS_TEAM_TOOL_LIST_TEAMS, {});
    expect(list.isError).toBeUndefined();
    expect(JSON.parse(list.content[0].text)).toEqual({ teams: [{ id: TEAM_B, name: 'Beta' }] });

    const send = await callTool(mcp, CROSS_TEAM_TOOL_SEND_MESSAGE, {
      team_id: TEAM_B,
      message: ' hello ',
      to_partner: ' 小克 ',
    });
    expect(send.isError).toBeUndefined();
    expect(JSON.parse(send.content[0].text)).toEqual({
      ok: true,
      teamId: TEAM_B,
      teamName: 'Beta',
      woke: true,
      wokePartner: '小克',
    });
    expect(sent).toEqual([
      {
        runId: 'run-1',
        channelId: CH_A,
        partnerId: 'claude',
        targetTeamId: TEAM_B,
        message: 'hello',
        toPartnerName: '小克',
      },
    ]);
  });

  it('send defaults to the explicit NOT_IMPLEMENTED error until B2', async () => {
    const delivery = makeDelivery();
    const config = (await delivery.launch(CWD, CTX))!;
    const mcp = await mcpFor(config);
    const send = await callTool(mcp, CROSS_TEAM_TOOL_SEND_MESSAGE, { team_id: TEAM_B, message: 'hello' });
    expect(send.isError).toBe(true);
    expect(send.content[0].text).toBe(`NOT_IMPLEMENTED: ${CROSS_TEAM_ERROR_TEXTS.NOT_IMPLEMENTED}`);
  });

  it('re-reads the switch per call: turning crossTeam off makes the next call UNAVAILABLE', async () => {
    let on = true;
    const delivery = makeDelivery({ settings: { partner: async () => switches(on) } });
    const config = (await delivery.launch(CWD, CTX))!;
    const mcp = await mcpFor(config);
    expect((await callTool(mcp, CROSS_TEAM_TOOL_LIST_TEAMS, {})).isError).toBeUndefined();
    on = false;
    const off = await callTool(mcp, CROSS_TEAM_TOOL_LIST_TEAMS, {});
    expect(off.isError).toBe(true);
    expect(off.content[0].text).toBe(`UNAVAILABLE: ${CROSS_TEAM_ERROR_TEXTS.UNAVAILABLE}`);
  });

  it('rejects a token used from a different cwd with UNAVAILABLE', async () => {
    const delivery = makeDelivery();
    const config = (await delivery.launch(CWD, CTX))!;
    const mcp = createCrossTeamMcp({
      brokerUrl: config.env[CROSS_TEAM_BROKER_ENV],
      token: config.env[CROSS_TEAM_TOKEN_ENV],
      cwd: 'C:\\some\\other',
      fetch: globalThis.fetch as unknown as CrossTeamFetch,
    });
    const res = await callTool(mcp, CROSS_TEAM_TOOL_LIST_TEAMS, {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text.startsWith('UNAVAILABLE:')).toBe(true);
  });
});
