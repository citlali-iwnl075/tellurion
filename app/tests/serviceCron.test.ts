// @vitest-environment node
// S104: cron IPC handlers in the main process (svc:cronJobs, svc:createCronJob,
// svc:updateCronJob, svc:deleteCronJob, svc:runCronJob): sender check, argument validation
// and forwarding to the service. Uses a fake LocalClient.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

const win = { webContents: { send: vi.fn() }, isDestroyed: () => false };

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

it('rejects pairing creation in the main process without a running phone listener', async () => {
  await expect(callSvc('svc:createPairing')).resolves.toMatchObject({ ok: false, code: 'OFFLINE' });
  expect(fake.calls).toEqual([]);
  await expect(callSvc('svc:phoneLink', 'read')).resolves.toEqual({ ok: true, data: { enabled: false } });
});

describe('packaged preview guard', () => {
  it('rejects execution before message writes, queueing or uploads, while retaining read-only access', async () => {
    const { app } = await import('electron');
    const runtime = app as { isPackaged: boolean };
    runtime.isPackaged = true;
    try {
      const denied = { ok: false, code: 'DISPATCH_OFF' };
      await expect(callSvc('svc:send', 'general', 'req1', '进度如何？', null, ['codex'])).resolves.toMatchObject(denied);
      await expect(callSvc('svc:createTeam', { requestId: 'req2', name: null, memberIds: ['codex'], firstMessage: { text: 'run' } })).resolves.toMatchObject(denied);
      await expect(callSvc('svc:phoneLink', { deviceId: 'abc', generation: 1, allow: true })).resolves.toMatchObject({ ok: false, code: 'OFFLINE' });
      await expect(callSvc('svc:requestSummary', 'general', 'req3', 'responder', false)).resolves.toMatchObject(denied);
      await expect(callSvc('svc:patchChannelGoal', 'general', { autopilot: true })).resolves.toMatchObject(denied);
      await expect(callSvc('svc:runCronJob', 'job-1', 'req4')).resolves.toMatchObject(denied);
      expect(fake.calls).toEqual([]);
      for (const room of [undefined, null, '', '../bad', 'f'.repeat(25)]) {
        await expect(callSvc('svc:phoneLink', { deviceId:'abc', generation:1, allow:true, room })).resolves.toMatchObject({ ok:false, code:'INVALID' });
      }
      const grant = { deviceId:'abc',generation:1,allow:true,files:true,room:'a'.repeat(24) };
      for (const bad of [{room:null},{room:'../bad'},{files:false},{files:1},{path:'mine.txt'},{paths:['x.md']},{ref:'0'.repeat(32)}]) {
        await expect(callSvc('svc:phoneLink',{...grant,...bad})).resolves.toMatchObject({ ok:false,code:'INVALID' });
      }
      await expect(callSvc('svc:phoneLink',grant)).resolves.toMatchObject({ ok:false,code:'OFFLINE' });
      await expect(callSvc('svc:phoneLink', 'read')).resolves.toEqual({ ok: true, data: { enabled: false } });
      await expect(callSvc('svc:cronJobs')).resolves.toMatchObject({ ok: true });
      expect(fake.calls).toEqual([['/v1/cron/jobs']]);
    } finally {
      runtime.isPackaged = false;
    }
  });
});

const validCreate = { requestId: 'req-1', name: '早安', expr: '0 9 * * *', channelId: 'general', text: '早上好' };

describe('partner skill draft review IPC', () => {
  it('rejects non-main frames and malformed calls without touching the service', async () => {
    for (const channel of ['skills:pendingDraft', 'skills:dismissDraft']) {
      expect(await fake.handlers.get(channel)!({}, 'id')).toEqual({ ok: false, code: 'FORBIDDEN' });
    }
    await expect(callSvc('skills:pendingDraft', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(callSvc('skills:dismissDraft', '../name')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(callSvc('skills:pendingDraft')).resolves.toEqual({ ok: true, data: null });
    await expect(callSvc('skills:dismissDraft', 'stale')).resolves.toEqual({ ok: true, data: false });
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:cronJobs', () => {
  it('reads the list with no arguments', async () => {
    await expect(callSvc('svc:cronJobs')).resolves.toEqual({ ok: true, data: { id: 'e1', kind: 'channelsChanged' } });
    expect(fake.calls).toEqual([['/v1/cron/jobs']]);
  });

  it('rejects extra arguments without calling the service', async () => {
    await expect(callSvc('svc:cronJobs', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:createCronJob', () => {
  it('forwards the minimal body via POST /v1/cron/jobs', async () => {
    await expect(callSvc('svc:createCronJob', validCreate)).resolves.toEqual({
      ok: true,
      data: { id: 'e1', kind: 'channelsChanged' },
    });
    expect(fake.calls).toEqual([['/v1/cron/jobs', 'POST', validCreate]]);
  });

  it('trims name and expr and forwards the optional fields', async () => {
    await callSvc('svc:createCronJob', {
      ...validCreate,
      requestId: 'req-2',
      name: '  早安  ',
      expr: ' 0 9 * * * ',
      recipientIds: ['codex', 'claude'],
      enabled: false,
      onMissed: 'run_once',
    });
    expect(fake.calls).toEqual([
      [
        '/v1/cron/jobs',
        'POST',
        {
          requestId: 'req-2',
          name: '早安',
          expr: '0 9 * * *',
          channelId: 'general',
          recipientIds: ['codex', 'claude'],
          text: '早上好',
          enabled: false,
          onMissed: 'run_once',
        },
      ],
    ]);
  });

  it('rejects invalid bodies without calling the service', async () => {
    const bads: unknown[] = [
      undefined,
      null,
      { ...validCreate, requestId: 'bad id!' },
      { ...validCreate, name: '   ' },
      { ...validCreate, name: '字'.repeat(81) },
      { ...validCreate, name: 'a\nb' },
      { ...validCreate, expr: '   ' },
      { ...validCreate, expr: '*'.repeat(129) },
      { ...validCreate, channelId: 'bad id' },
      { ...validCreate, text: '   ' },
      { ...validCreate, text: 'a\u0000b' },
      { ...validCreate, text: 'x'.repeat(64 * 1024 + 1) },
      { ...validCreate, recipientIds: ['codex', 'codex'] },
      { ...validCreate, recipientIds: ['bad id'] },
      { ...validCreate, recipientIds: 'codex' },
      { ...validCreate, enabled: 'yes' },
      { ...validCreate, onMissed: 'ask' },
    ];
    for (const body of bads) {
      await expect(callSvc('svc:createCronJob', body)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('forwards an empty recipientIds list for 全体 (S113)', async () => {
    await callSvc('svc:createCronJob', { ...validCreate, recipientIds: [] });
    expect(fake.calls).toEqual([['/v1/cron/jobs', 'POST', { ...validCreate, recipientIds: [] }]]);
  });

  it('caps first-round recipients at 12 (S256): 12 accepted, 13 refused with TOO_MANY_RECIPIENTS and no service call', async () => {
    const twelve = Array.from({ length: 12 }, (_, i) => 'p' + i);
    await callSvc('svc:createCronJob', { ...validCreate, recipientIds: twelve });
    expect(fake.calls).toEqual([['/v1/cron/jobs', 'POST', { ...validCreate, recipientIds: twelve }]]);

    fake.reset();
    const thirteen = Array.from({ length: 13 }, (_, i) => 'p' + i);
    await expect(callSvc('svc:createCronJob', { ...validCreate, recipientIds: thirteen })).resolves.toEqual({
      ok: false,
      code: 'TOO_MANY_RECIPIENTS',
    });
    // Retrying the same requestId returns the same fixed code and still touches nothing.
    await expect(callSvc('svc:createCronJob', { ...validCreate, recipientIds: thirteen })).resolves.toEqual({
      ok: false,
      code: 'TOO_MANY_RECIPIENTS',
    });
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:updateCronJob', () => {
  it('forwards id, expectedUpdatedAt and only the provided fields via PATCH', async () => {
    await callSvc('svc:updateCronJob', 'job-1', {
      requestId: 'req-2',
      expectedUpdatedAt: 1700000000000,
      name: ' 新名字 ',
    });
    expect(fake.calls).toEqual([
      [
        '/v1/cron/jobs/job-1',
        'PATCH',
        { requestId: 'req-2', expectedUpdatedAt: 1700000000000, name: '新名字' },
      ],
    ]);
  });

  it('accepts every patchable field including enabled=false and onMissed', async () => {
    const body = {
      requestId: 'req-3',
      expectedUpdatedAt: 5,
      name: 'N',
      expr: '*/5 * * * *',
      channelId: 'general',
      recipientIds: ['codex'],
      text: 't',
      enabled: false,
      onMissed: 'run_once',
    };
    await callSvc('svc:updateCronJob', 'job-1', body);
    expect(fake.calls).toEqual([['/v1/cron/jobs/job-1', 'PATCH', { ...body }]]);
  });

  it('rejects bad ids, bad revisions and empty patches without calling the service', async () => {
    const good = { requestId: 'req-4', expectedUpdatedAt: 1, name: 'N' };
    const bads: unknown[][] = [
      ['bad id', good],
      ['job-1', undefined],
      ['job-1', { ...good, requestId: 'bad id!' }],
      ['job-1', { requestId: 'req-4', name: 'N' }],
      ['job-1', { ...good, expectedUpdatedAt: -1 }],
      ['job-1', { ...good, expectedUpdatedAt: 1.5 }],
      ['job-1', { requestId: 'req-4', expectedUpdatedAt: 1 }],
      ['job-1', { ...good, name: '   ' }],
      ['job-1', { ...good, name: '字'.repeat(81) }],
      ['job-1', { ...good, expr: ' ' }],
      ['job-1', { ...good, channelId: 'bad id' }],
      ['job-1', { ...good, text: '   ' }],
      ['job-1', { ...good, enabled: 1 }],
      ['job-1', { ...good, onMissed: 'ask' }],
    ];
    for (const args of bads) {
      await expect(callSvc('svc:updateCronJob', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });

  it('forwards recipientIds: [] so a job can switch back to 全体 (S113)', async () => {
    const body = { requestId: 'req-6', expectedUpdatedAt: 1, recipientIds: [] };
    await callSvc('svc:updateCronJob', 'job-1', body);
    expect(fake.calls).toEqual([['/v1/cron/jobs/job-1', 'PATCH', { ...body }]]);
  });

  it('caps recipientIds at 12 on update too (S256): 12 accepted, 13 refused with TOO_MANY_RECIPIENTS', async () => {
    const twelve = Array.from({ length: 12 }, (_, i) => 'p' + i);
    const okBody = { requestId: 'req-7', expectedUpdatedAt: 1, recipientIds: twelve };
    await callSvc('svc:updateCronJob', 'job-1', okBody);
    expect(fake.calls).toEqual([['/v1/cron/jobs/job-1', 'PATCH', okBody]]);
    fake.reset();
    const thirteen = Array.from({ length: 13 }, (_, i) => 'p' + i);
    const bad = { requestId: 'req-8', expectedUpdatedAt: 1, recipientIds: thirteen };
    await expect(callSvc('svc:updateCronJob', 'job-1', bad)).resolves.toEqual({
      ok: false,
      code: 'TOO_MANY_RECIPIENTS',
    });
    await expect(callSvc('svc:updateCronJob', 'job-1', bad)).resolves.toEqual({
      ok: false,
      code: 'TOO_MANY_RECIPIENTS',
    });
    expect(fake.calls).toEqual([]);
  });

  it('passes service errors back as { ok: false, code, status }', async () => {
    fake.client.request.mockRejectedValueOnce(Object.assign(new Error('REVISION_CONFLICT'), { status: 409 }));
    await expect(
      callSvc('svc:updateCronJob', 'job-1', { requestId: 'r', expectedUpdatedAt: 1, name: 'N' }),
    ).resolves.toEqual({ ok: false, code: 'REVISION_CONFLICT', status: 409 });
  });
});

describe('svc:deleteCronJob', () => {
  it('forwards id and requestId via DELETE', async () => {
    await callSvc('svc:deleteCronJob', 'job-1', 'req-5');
    expect(fake.calls).toEqual([['/v1/cron/jobs/job-1', 'DELETE', { requestId: 'req-5' }]]);
  });

  it('rejects bad ids and missing request ids without calling the service', async () => {
    const bads: unknown[][] = [
      ['bad id', 'req-5'],
      ['job-1', undefined],
      ['job-1', 'bad id!'],
      [undefined, 'req-5'],
    ];
    for (const args of bads) {
      await expect(callSvc('svc:deleteCronJob', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('svc:runCronJob', () => {
  it('forwards id and requestId via POST /v1/cron/jobs/{id}/run', async () => {
    await callSvc('svc:runCronJob', 'job-1', 'req-6');
    expect(fake.calls).toEqual([['/v1/cron/jobs/job-1/run', 'POST', { requestId: 'req-6' }]]);
  });

  it('rejects bad ids and missing request ids without calling the service', async () => {
    const bads: unknown[][] = [
      ['bad id', 'req-6'],
      ['job-1', undefined],
      ['job-1', 42],
      [undefined, 'req-6'],
    ];
    for (const args of bads) {
      await expect(callSvc('svc:runCronJob', ...args)).resolves.toEqual({ ok: false, code: 'INVALID' });
    }
    expect(fake.calls).toEqual([]);
  });
});

it('S279 only permits the desktop to configure briefs, without exposing claim or finish',async()=>{
  const b={channelId:'lab',time:'09:00',template:'进展',enabled:true,revision:null,remove:false};
  for (const key of ['svc:briefs','svc:saveBrief']) {
    expect(await fake.handlers.get(key)!({},b)).toMatchObject({code:'FORBIDDEN'});
  }
  for(const patch of [{time:'24:00'},{template:'a'.repeat(1001)},{template:'\0'},{revision:'bad'},
    {channelId:'../x'},{remove:true},{claimId:'bad'},{legacy:{}}]){
    await expect(callSvc('svc:saveBrief',{...b,...patch})).resolves.toMatchObject({code:'INVALID'});
  }
  expect(fake.calls).toEqual([]);
  await callSvc('svc:briefs');
  await callSvc('svc:saveBrief',b);
  expect(fake.calls).toEqual([['/v1/cron/briefs'],['/v1/cron/briefs','POST',b]]);
});


it('S437 limits phone identity management to the main window and exact pins', async () => {
  const pin = 'a'.repeat(32);
  await expect(fake.handlers.get('svc:phoneIdentity')!({})).resolves.toEqual({ok:false,code:'FORBIDDEN'});
  await expect(fake.handlers.get('svc:rebuildPhoneIdentity')!({},pin)).resolves.toEqual({ok:false,code:'FORBIDDEN'});
  await expect(callSvc('svc:phoneIdentity',true)).resolves.toEqual({ok:false,code:'INVALID'});
  for (const bad of [null, '', {}, 'a'.repeat(31), 'g'.repeat(32), pin+'a']) {
    await expect(callSvc('svc:rebuildPhoneIdentity',bad)).resolves.toEqual({ok:false,code:'INVALID'});
  }
});
