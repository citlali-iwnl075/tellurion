// @vitest-environment node
// S224 (#137): main-process delivery + real loopback round-trip for `tellurion_team`.
// Locks: switch off → no config; team-channel context only; env carries only the three
// agreed keys; token iss the broker's; switch re-read after launch; cwd/token binding; dispose.
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTeamDispatchMcpDelivery,
  teamDispatchMcpEntryPath,
  type TeamDispatchLaunchContext,
  type TeamDispatchMcpDelivery,
} from '../../src/main/teamDispatch/mcpLaunch';
import { createTeamDispatchMcp, type TeamDispatchMcp } from '../../src/main/teamDispatch/mcpServer';
import {
  TEAM_DISPATCH_BROKER_ENV,
  TEAM_DISPATCH_MESSAGE_MAX,
  TEAM_DISPATCH_TOKEN_ENV,
  TEAM_DISPATCH_TOOL_SEND_MESSAGE,
  TEAM_DISPATCH_TOOL_TASK_CREATE,
  TEAM_DISPATCH_TOOL_TASK_LIST,
  TEAM_DISPATCH_TOOL_TASK_UPDATE,
  TEAM_DISPATCH_UNAVAILABLE_TEXT,
} from '../../src/shared/teamDispatch/tool';
import type { PartnerToolSwitches } from '../../src/shared/toolDelivery/types';
import type { TeamDispatchTasks } from '../../src/main/teamDispatch/broker';
import { ALL_ON, CHANNEL, CWD, RUN, okSend, okTasks, SAMPLE_TASK } from './harness';

const deliveries: TeamDispatchMcpDelivery[] = [];
afterEach(async () => {
  while (deliveries.length) await deliveries.pop()!.dispose().catch(() => undefined);
});

const CTX: TeamDispatchLaunchContext = { runId: RUN, channelId: CHANNEL, partnerId: 'claude' };

function switches(teamDispatch: boolean): PartnerToolSwitches {
  return { ...ALL_ON, teamDispatch };
}

function makeDelivery(
  opts: {
    switches?: () => PartnerToolSwitches;
    send?: ReturnType<typeof okSend>['send'];
    tasks?: TeamDispatchTasks;
    isPackaged?: boolean;
    entryPath?: string;
    command?: string;
  } = {},
) {
  const fake = okSend();
  const taskFake = okTasks({ list: [SAMPLE_TASK] });
  let current: PartnerToolSwitches = opts.switches ? opts.switches() : switches(true);
  const delivery = createTeamDispatchMcpDelivery({
    userDataPath: 'C:\\userdata',
    isPackaged: opts.isPackaged ?? false,
    appPath: 'C:\\apps\\tellurion\\app',
    resourcesPath: 'C:\\apps\\tellurion\\resources',
    execPath: 'C:\\apps\\tellurion\\Tellurion.exe',
    send: opts.send ?? fake.send,
    tasks: opts.tasks ?? taskFake.tasks,
    settings: {
      partner: async () => (opts.switches ? opts.switches() : current),
    },
    entryPath: opts.entryPath,
    command: opts.command,
  });
  deliveries.push(delivery);
  return {
    delivery,
    calls: fake.calls,
    taskCalls: taskFake.calls,
    setSwitch: (on: boolean) => {
      current = switches(on);
    },
  };
}

describe('createTeamDispatchMcpDelivery', () => {
  it('resolves entry paths for dev and packaged builds', () => {
    expect(
      teamDispatchMcpEntryPath({ isPackaged: false, appPath: 'C:\\apps\\tellurion\\app', resourcesPath: 'C:\\res' })
    ).toBe(join('C:\\apps\\tellurion\\app', 'out', 'main', 'teamDispatchMcp.js'));
    expect(teamDispatchMcpEntryPath({ isPackaged: true, appPath: 'C:\\apps', resourcesPath: 'C:\\res' })).toBe(
      join('C:\\res', 'mcp', 'teamDispatchMcp.js')
    );
  });

  it('requires options and send', () => {
    expect(() => createTeamDispatchMcpDelivery(undefined as never)).toThrow();
    expect(() =>
      createTeamDispatchMcpDelivery({
        userDataPath: 'x',
        isPackaged: false,
        appPath: 'x',
        resourcesPath: 'x',
        execPath: 'x',
        send: undefined as never,
      })
    ).toThrow();
  });

  it('launches with only the three env keys and the broker token bound to the run context', async () => {
    const { delivery, calls } = makeDelivery();
    const config = await delivery.launch(CWD, CTX);
    expect(config).not.toBeNull();
    expect(config!.command).toBe('C:\\apps\\tellurion\\Tellurion.exe');
    expect(config!.args).toEqual([join('C:\\apps\\tellurion\\app', 'out', 'main', 'teamDispatchMcp.js')]);
    expect(Object.keys(config!.env).sort()).toEqual(
      ['ELECTRON_RUN_AS_NODE', TEAM_DISPATCH_BROKER_ENV, TEAM_DISPATCH_TOKEN_ENV].sort()
    );
    expect(config!.env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(config!.env[TEAM_DISPATCH_BROKER_ENV]).toMatch(/^http:\/\/127\.0\.0\.1:\d{1,5}$/);
    expect(config!.env[TEAM_DISPATCH_TOKEN_ENV]).toMatch(/^\S{16,256}$/);
    expect(calls).toHaveLength(0);
  });

  it('honours packaged entryPath and command overrides', async () => {
    const { delivery } = makeDelivery({ isPackaged: true, command: 'C:\\electron\\electron.exe' });
    const config = await delivery.launch(CWD, CTX);
    expect(config!.command).toBe('C:\\electron\\electron.exe');
    expect(config!.args).toEqual([join('C:\\apps\\tellurion\\resources', 'mcp', 'teamDispatchMcp.js')]);
  });

  it('returns null when the switch is off, settings fail, cwd is blank or the context is incomplete', async () => {
    const { delivery, setSwitch } = makeDelivery();
    expect(await delivery.launch(CWD, CTX)).not.toBeNull();
    setSwitch(false);
    expect(await delivery.launch(CWD, CTX)).toBeNull();
    setSwitch(true);

    const failing = createTeamDispatchMcpDelivery({
      userDataPath: 'C:\\userdata',
      isPackaged: false,
      appPath: 'x',
      resourcesPath: 'x',
      execPath: 'x',
      send: okSend().send,
      settings: {
        partner: async () => {
          throw new Error('disk gone');
        },
      },
    });
    deliveries.push(failing);
    expect(await failing.launch(CWD, CTX)).toBeNull();

    const badContexts: unknown[] = [
      undefined,
      null,
      { ...CTX, runId: '' },
      { ...CTX, runId: 'has space' },
      { ...CTX, runId: 'x'.repeat(129) },
      { ...CTX, channelId: '' },
      { ...CTX, partnerId: '' },
      { runId: RUN, channelId: CHANNEL },
    ];
    for (const ctx of badContexts) {
      expect(await delivery.launch(CWD, ctx as never)).toBeNull();
    }
    expect(await delivery.launch('', CTX)).toBeNull();
    expect(await delivery.launch('   ', CTX)).toBeNull();
  });

  it('uses per-partner switches (claude on, codex off)', async () => {
    const send = okSend().send;
    const delivery = createTeamDispatchMcpDelivery({
      userDataPath: 'C:\\userdata',
      isPackaged: false,
      appPath: 'x',
      resourcesPath: 'x',
      execPath: 'x',
      send,
      settings: {
        partner: async (id) => (id === 'claude' ? switches(true) : switches(false)),
      },
    });
    deliveries.push(delivery);
    expect(await delivery.launch(CWD, { ...CTX, partnerId: 'claude' })).not.toBeNull();
    expect(await delivery.launch(CWD, { ...CTX, partnerId: 'codex' })).toBeNull();
  });

  it('round-trip over the real loopback broker: MCP call reaches send with token-bound identity', async () => {
    const { delivery, calls, setSwitch } = makeDelivery();
    const config = (await delivery.launch(CWD, CTX))!;
    const mcp: TeamDispatchMcp = createTeamDispatchMcp({
      brokerUrl: config.env[TEAM_DISPATCH_BROKER_ENV],
      token: config.env[TEAM_DISPATCH_TOKEN_ENV],
      cwd: CWD,
    });

    const res = await mcp.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: TEAM_DISPATCH_TOOL_SEND_MESSAGE, arguments: { to: 'auto', message: '  帮我看一下表  ' } },
    });
    const text = ((res as { result: { content: { text: string }[]; isError?: boolean } }).result).content[0].text;
    expect(text).toContain('已排队给二号');
    expect(calls).toEqual([
      { runId: RUN, channelId: CHANNEL, partnerId: 'claude', to: 'auto', message: '帮我看一下表' },
    ]);

    // A message at the 4000 character limit also passes the 64 KiB body cap.
    const long = await mcp.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: TEAM_DISPATCH_TOOL_SEND_MESSAGE,
        arguments: { to: 'auto', message: '字'.repeat(TEAM_DISPATCH_MESSAGE_MAX) },
      },
    });
    expect((long as { result: { isError?: boolean } }).result.isError).toBeUndefined();
    expect(calls).toHaveLength(2);

    // Switch turned off after launch: the same token now gets UNAVAILABLE.
    setSwitch(false);
    const off = await mcp.handle({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: TEAM_DISPATCH_TOOL_SEND_MESSAGE, arguments: { to: 'auto', message: '还在吗' } },
    });
    const offResult = (off as { result: { content: { text: string }[]; isError?: boolean } }).result;
    expect(offResult.isError).toBe(true);
    expect(offResult.content[0].text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    expect(calls).toHaveLength(2);
    setSwitch(true);

    // A child pointing at a different cwd is rejected by the token binding (FORBIDDEN).
    const spoofed = createTeamDispatchMcp({
      brokerUrl: config.env[TEAM_DISPATCH_BROKER_ENV],
      token: config.env[TEAM_DISPATCH_TOKEN_ENV],
      cwd: 'C:\\somewhere\\else',
    });
    const denied = await spoofed.handle({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: TEAM_DISPATCH_TOOL_SEND_MESSAGE, arguments: { to: 'auto', message: '冒名' } },
    });
    const deniedResult = (denied as { result: { content: { text: string }[]; isError?: boolean } }).result;
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult.content[0].text.startsWith('FORBIDDEN: ')).toBe(true);
    expect(calls).toHaveLength(2);

    // dispose closes the loopback broker: later calls are UNAVAILABLE.
    await delivery.dispose();
    const gone = await mcp.handle({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: TEAM_DISPATCH_TOOL_SEND_MESSAGE, arguments: { to: 'auto', message: '还在吗' } },
    });
    const goneResult = (gone as { result: { content: { text: string }[]; isError?: boolean } }).result;
    expect(goneResult.isError).toBe(true);
    expect(goneResult.content[0].text.startsWith('UNAVAILABLE: ')).toBe(true);
  });

  it('round-trip over the real loopback broker for task_list / task_create / task_update (S225)', async () => {
    const { delivery, calls, taskCalls, setSwitch } = makeDelivery();
    const config = (await delivery.launch(CWD, CTX))!;
    const mcp: TeamDispatchMcp = createTeamDispatchMcp({
      brokerUrl: config.env[TEAM_DISPATCH_BROKER_ENV],
      token: config.env[TEAM_DISPATCH_TOKEN_ENV],
      cwd: CWD,
    });
    const callTask = async (name: string, args: unknown) => {
      const res = await mcp.handle({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      const result = (res as { result: { content: { text: string }[]; isError?: boolean } }).result;
      return { text: result.content[0].text, isError: result.isError === true };
    };

    const listed = await callTask(TEAM_DISPATCH_TOOL_TASK_LIST, {});
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain('id=task-1');
    expect(taskCalls[0]).toEqual({ runId: RUN, channelId: CHANNEL, partnerId: 'claude', op: 'list' });

    const created = await callTask(TEAM_DISPATCH_TOOL_TASK_CREATE, { title: '修好登录', owner: '二号' });
    expect(created.isError).toBe(false);
    expect(created.text).toContain('已建卡：修好登录');
    expect(taskCalls[1]).toEqual({
      runId: RUN,
      channelId: CHANNEL,
      partnerId: 'claude',
      op: 'create',
      title: '修好登录',
      owner: '二号',
    });

    const updated = await callTask(TEAM_DISPATCH_TOOL_TASK_UPDATE, {
      id: 'task-1',
      expectedUpdatedAt: SAMPLE_TASK.updatedAt,
      status: 'in_progress',
    });
    expect(updated.isError).toBe(false);
    expect(updated.text).toContain('已更新卡片');

    // Identity is bound to the token: the send seam is never touched by task tools, and the
    // body cannot smuggle runId / channelId / partnerId (broker rejects unknown keys).
    expect(calls).toHaveLength(0);

    // Switch turned off after launch: task tools answer UNAVAILABLE too.
    setSwitch(false);
    const off = await callTask(TEAM_DISPATCH_TOOL_TASK_LIST, {});
    expect(off.isError).toBe(true);
    expect(off.text).toBe(`UNAVAILABLE: ${TEAM_DISPATCH_UNAVAILABLE_TEXT}`);
    setSwitch(true);

    // A child pointing at a different cwd is rejected (FORBIDDEN) for task tools as well.
    const spoofed = createTeamDispatchMcp({
      brokerUrl: config.env[TEAM_DISPATCH_BROKER_ENV],
      token: config.env[TEAM_DISPATCH_TOKEN_ENV],
      cwd: 'C:\\somewhere\\else',
    });
    const denied = await spoofed.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: TEAM_DISPATCH_TOOL_TASK_CREATE, arguments: { title: '冒名' } },
    });
    const deniedResult = (denied as { result: { content: { text: string }[]; isError?: boolean } }).result;
    expect(deniedResult.isError).toBe(true);
    expect(deniedResult.content[0].text.startsWith('FORBIDDEN: ')).toBe(true);
    expect(taskCalls).toHaveLength(3);
  });

  it('two launches for different runs keep separate tokens and identity', async () => {
    const { delivery, calls } = makeDelivery();
    const a = (await delivery.launch('C:\\work\\a', { runId: 'run-a', channelId: 'ch-a', partnerId: 'claude' }))!;
    const b = (await delivery.launch('C:\\work\\b', { runId: 'run-b', channelId: 'ch-b', partnerId: 'codex' }))!;
    expect(a.env[TEAM_DISPATCH_TOKEN_ENV]).not.toBe(b.env[TEAM_DISPATCH_TOKEN_ENV]);
    const mcpB = createTeamDispatchMcp({
      brokerUrl: b.env[TEAM_DISPATCH_BROKER_ENV],
      token: b.env[TEAM_DISPATCH_TOKEN_ENV],
      cwd: 'C:\\work\\b',
    });
    await mcpB.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: TEAM_DISPATCH_TOOL_SEND_MESSAGE, arguments: { to: 'all', message: 'hi' } },
    });
    expect(calls).toEqual([
      { runId: 'run-b', channelId: 'ch-b', partnerId: 'codex', to: 'all', message: 'hi' },
    ]);
  });
});
