// @vitest-environment node
// S83: svc:createTeam nicknames + svc:setTeamNickname main-process handlers
// (sender check, argument validation, forward). Uses a fake LocalClient.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rememberTeamPick } from '../src/main/workspaceGrants';
import type { IpcMainInvokeEvent } from 'electron';
import type { ControlSettingsStore } from '../src/main/control/settingsStore';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const fake = vi.hoisted(() => {
  const calls: unknown[][] = [];
  const defaultRequest = async (...args: unknown[]) => {
    calls.push(args);
    return { id: 'e1', kind: 'channelsChanged' };
  };
  const client = {
    request: vi.fn(defaultRequest),
    subscribe: vi.fn(),
    stop: vi.fn(),
  };
  const startLocal = vi.fn(async () => client);
  const handlers = new Map<string, Handler>();
  const reset = () => {
    calls.length = 0;
    client.request.mockReset();
    client.request.mockImplementation(defaultRequest);
  };
  return { calls, client, startLocal, handlers, reset };
});

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/tellurion-user', getAppPath: () => '/tmp/tellurion-app' },
  BrowserWindow: class {},
  dialog: { showOpenDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, listener: Handler) => {
      fake.handlers.set(channel, listener);
    },
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: (p: unknown) => (String(p).includes('tellurion-service') ? true : actual.existsSync(p as string)) };
});

vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => win !== null && win !== undefined && event === win,
}));
vi.mock('../src/main/control/desktopRun', () => ({
  createDesktopRun: () => ({ stop: () => false, begin: () => undefined, send: vi.fn() }),
}));
vi.mock('../src/main/control/nativeDesktop', () => ({ nativeDesktop: () => ({}) }));
vi.mock('../src/main/providers', () => ({
  bindPartnerRegistry: vi.fn(),
  dispatchEnabled: () => false,
  providerStore: () => ({ providers: {} }),
  refreshPartnerKeys: vi.fn(),
}));
vi.mock('../src/main/petAsks', () => ({
  countAsks: () => 0,
  createPulse: () => ({ schedule: vi.fn(), stop: vi.fn() }),
  readRunning: () => [],
}));
vi.mock('../src/main/pet', () => ({ petWindow: () => null }));
vi.mock('../src/main/remoteCapture', () => ({ remoteCaptureCleanup: () => true }));
// Its first (empty) list would race with this file's one-shot replies.
vi.mock('../src/main/duty/dailyQuotaHoldSync', () => ({ createDailyQuotaHoldSync: () => ({ connect() {}, disconnect() {}, dispose() {} }) }));
vi.mock('../src/main/skills/skillStore', () => ({ createSkillStore: vi.fn() }));
vi.mock('../src/main/knowledge/rootsStore', () => ({ createKnowledgeRoots: vi.fn() }));
vi.mock('../src/main/toolDelivery', () => ({ createToolDelivery: vi.fn() }));
vi.mock('../../protocol/local.mjs', () => ({ startLocal: fake.startLocal }));
vi.mock('../src/main/attachments/attachmentIpc', () => ({ getAttachmentController: vi.fn(() => null) }));

const win = { sender: {}, webContents: { send: vi.fn() }, isDestroyed: () => false };

let registered = false;
async function loadService() {
  const service = await import('../src/main/service');
  if (!registered) {
    service.registerServiceIpc(() => win as never, {} as ControlSettingsStore);
    await service.startService();
    registered = true;
  }
  return service;
}

function callSvc(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = fake.handlers.get(channel);
  expect(handler, channel).toBeDefined();
  return Promise.resolve(handler!(win as unknown as IpcMainInvokeEvent, ...args)) as Promise<unknown>;
}

beforeAll(async () => {
  await loadService();
});
beforeEach(() => {
  fake.reset();
});

describe('svc:setTeamNickname', () => {
  it('forwards team, partner, request id and nickname via PUT', async () => {
    await expect(callSvc('svc:setTeamNickname', 'home', 'codex', 'req-1', ' 小码 ')).resolves.toEqual({
      ok: true,
      data: { id: 'e1', kind: 'channelsChanged' },
    });
    expect(fake.calls).toEqual([
      ['/v1/teams/home/members/codex/nickname', 'PUT', { requestId: 'req-1', nickname: ' 小码 ' }],
    ]);
  });

  it('forwards null and blank strings so the service clears the nickname', async () => {
    await callSvc('svc:setTeamNickname', 'home', 'codex', 'req-2', null);
    await callSvc('svc:setTeamNickname', 'home', 'codex', 'req-3', '   ');
    expect(fake.calls).toEqual([
      ['/v1/teams/home/members/codex/nickname', 'PUT', { requestId: 'req-2', nickname: null }],
      ['/v1/teams/home/members/codex/nickname', 'PUT', { requestId: 'req-3', nickname: '   ' }],
    ]);
  });

  it('accepts a 40-character nickname and rejects 41 or control characters', async () => {
    const forty = '字'.repeat(40);
    await callSvc('svc:setTeamNickname', 'home', 'codex', 'req-4', forty);
    expect(fake.calls).toHaveLength(1);
    fake.calls.length = 0;
    for (const bad of ['字'.repeat(41), '坏\u0007称呼', '行\n列', 42, undefined, ['小码']]) {
      await expect(callSvc('svc:setTeamNickname', 'home', 'codex', 'req-5', bad)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    for (const badIds of [
      ['bad/id', 'codex', 'req'],
      ['home', 'bad/id', 'req'],
      ['home', 'codex', 'bad/id'],
      ['home', 'codex', ''],
    ]) {
      await expect(callSvc('svc:setTeamNickname', ...badIds, '小码')).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('passes through service errors (non-member 404) and checks the sender', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('NOT_FOUND'), { status: 404 }));
    await expect(callSvc('svc:setTeamNickname', 'lab', 'claude', 'req-6', '小克')).resolves.toEqual({
      ok: false,
      code: 'NOT_FOUND',
      status: 404,
    });
    const handler = fake.handlers.get('svc:setTeamNickname')!;
    await expect(Promise.resolve(handler({}, 'home', 'codex', 'req-7', '小码'))).resolves.toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('svc:createTeam with nicknames', () => {
  const base = { requestId: 'ct1', name: '小组', memberIds: ['claude', 'gemini'], firstMessage: null };
  const nicks = [
    { partnerId: 'claude', nickname: ' 小克 ' },
    { partnerId: 'gemini', nickname: '小吉' },
  ];

  it('S394 forwards the first dispatch separately from the roster, rejecting malformed targets', async () => {
    const firstMessage = { text: '@小吉 试试', recipientIds: ['gemini'] };
    for (const recipientIds of [[], ['codex'], ['gemini', 'gemini'], 'gemini']) {
      await expect(callSvc('svc:createTeam', { ...base, firstMessage: { ...firstMessage, recipientIds } }))
        .resolves.toMatchObject({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
    fake.client.request.mockResolvedValueOnce({ team: { teamId: 't', workspaceDir: '/team' } } as never);
    await expect(callSvc('svc:createTeam', { ...base, firstMessage })).resolves.toMatchObject({ ok: true });
    expect(fake.client.request).toHaveBeenCalledWith('/v1/teams', 'POST', { ...base, firstMessage, nicknames: null });
  });

  it('S346: rejects typed grants and keeps a stable workspace receipt on a retried create', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'tellurion-team-create-')));
    try {
      const primary = join(root, 'project'), extra = join(root, 'extra');
      await mkdir(primary);
      await mkdir(extra);
      const request = { ...base, workspaceDir: primary, workspaceExtraDirs: [extra] };
      await expect(callSvc('svc:createTeam', request)).resolves.toMatchObject({ ok: false, code: 'WORKSPACE_RESELECT' });
      expect(fake.client.request).not.toHaveBeenCalled();
      rememberTeamPick(win.sender, null, false, primary);
      rememberTeamPick(win.sender, null, true, extra);
      for (let i = 0; i < 2; i++) {
        fake.client.request.mockResolvedValueOnce({ team: { teamId: 't', name: 'Lab' } } as never)
          .mockResolvedValueOnce({ team: { teamId: 't', workspaceDir: primary, workspaceExtraDirs: [extra] } } as never);
        await expect(callSvc('svc:createTeam', request)).resolves.toMatchObject({ ok: true });
      }
      const writes = fake.client.request.mock.calls.filter(call => call[1] === 'PUT');
      expect(writes).toHaveLength(2);
      expect(writes[0]).toEqual(['/v1/teams/t/workspace','PUT',{
        requestId: expect.stringMatching(/^[a-f0-9]{64}$/), dir: primary, extraDirs: [extra], mode: 'ask',
      }]);
      expect(writes[1]).toEqual(writes[0]);
    } finally {
      await rm(root, {recursive: true, force: true, maxRetries: 3});
    }
  });

  it('S346: a default-folder create retry leaves a later user selection alone', async () => {
    const live = { teamId: 't', kind: 'team', workspaceDir: '/later', workspaceExtraDirs: ['/more'] };
    fake.client.request.mockResolvedValueOnce({ team: { teamId: 't' } } as never)
      .mockResolvedValueOnce({ items: [live] } as never);
    await expect(callSvc('svc:createTeam',base)).resolves.toMatchObject({ ok:true, data:{team:live} });
    expect(fake.client.request).toHaveBeenCalledTimes(2);
    expect(fake.client.request.mock.calls[1]).toEqual(['/v1/channels']);
  });

  it('forwards nicknames when present and null when absent', async () => {
    await callSvc('svc:createTeam', { ...base, nicknames: nicks });
    await callSvc('svc:createTeam', { ...base, requestId: 'ct2' });
    expect(fake.calls).toEqual([
      ['/v1/teams', 'POST', { ...base, firstMessage: null, nicknames: nicks }],
      ['/v1/teams', 'POST', { ...base, requestId: 'ct2', firstMessage: null, nicknames: null }],
    ]);
  });

  it('rejects nicknames for non-members, duplicates, blank/long/control values and bad shapes', async () => {
    const bad: unknown[] = [
      [{ partnerId: 'codex', nickname: '路人' }],
      [{ partnerId: 'claude', nickname: '甲' }, { partnerId: 'claude', nickname: '乙' }],
      [{ partnerId: 'claude', nickname: '   ' }],
      [{ partnerId: 'claude', nickname: '字'.repeat(41) }],
      [{ partnerId: 'claude', nickname: '坏\u0001' }],
      [{ partnerId: 'bad/id', nickname: '小克' }],
      ['not-an-object'],
      Array.from({ length: 65 }, (_, i) => ({ partnerId: 'claude', nickname: 'n' + i })),
      'nope',
    ];
    for (const nicknames of bad) {
      await expect(callSvc('svc:createTeam', { ...base, nicknames })).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });
});
