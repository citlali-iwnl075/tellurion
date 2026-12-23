// @vitest-environment node
// S104: preload cron methods use exactly(n) so missing or extra arguments never reach main.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  exposed: null as unknown,
  invoke: vi.fn(),
  getPathForFile: vi.fn(),
}));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: unknown): void => {
      fake.exposed = api;
    },
  },
  ipcRenderer: { invoke: fake.invoke, on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: fake.getPathForFile },
}));

import '../src/preload/index';

interface ServiceBridge {
  briefs: (...args: unknown[]) => Promise<unknown>;
  saveBrief: (...args: unknown[]) => Promise<unknown>;
  cronJobs: (...args: unknown[]) => Promise<unknown>;
  createCronJob: (...args: unknown[]) => Promise<unknown>;
  updateCronJob: (...args: unknown[]) => Promise<unknown>;
  deleteCronJob: (...args: unknown[]) => Promise<unknown>;
  runCronJob: (...args: unknown[]) => Promise<unknown>;
}

const service = (): ServiceBridge => {
  const tellurion = fake.exposed as { service?: ServiceBridge } | null;
  expect(tellurion?.service, 'service bridge').toBeDefined();
  return tellurion!.service!;
};

beforeEach(() => {
  fake.invoke.mockReset();
  fake.invoke.mockResolvedValue({ ok: true, data: null });
});

describe('preload cron bridge', () => {
  it('exposes brief settings only with exact argument counts',async()=>{
    await expect(service().briefs({})).resolves.toMatchObject({code:'INVALID'});
    await expect(service().saveBrief()).resolves.toMatchObject({code:'INVALID'});
    await expect(service().saveBrief({},{})).resolves.toMatchObject({code:'INVALID'});
    await service().briefs();
    await service().saveBrief({});
    expect(fake.invoke.mock.calls).toEqual([['svc:briefs'],['svc:saveBrief',{}]]);
  });
  it('svc:cronJobs takes exactly zero arguments', async () => {
    await service().cronJobs();
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:cronJobs');
    await expect(service().cronJobs('extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('svc:createCronJob takes exactly one argument', async () => {
    const req = { requestId: 'r1', name: 'n', expr: '* * * * *', channelId: 'general', text: 't' };
    await service().createCronJob(req);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:createCronJob', req);
    await expect(service().createCronJob()).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().createCronJob(req, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('svc:updateCronJob takes exactly two arguments', async () => {
    const req = { requestId: 'r2', expectedUpdatedAt: 1, enabled: false };
    await service().updateCronJob('job-1', req);
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:updateCronJob', 'job-1', req);
    await expect(service().updateCronJob('job-1')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().updateCronJob('job-1', req, 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('svc:deleteCronJob takes exactly two arguments', async () => {
    await service().deleteCronJob('job-1', 'r3');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:deleteCronJob', 'job-1', 'r3');
    await expect(service().deleteCronJob('job-1')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().deleteCronJob('job-1', 'r3', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });

  it('svc:runCronJob takes exactly two arguments', async () => {
    await service().runCronJob('job-1', 'r4');
    expect(fake.invoke).toHaveBeenLastCalledWith('svc:runCronJob', 'job-1', 'r4');
    await expect(service().runCronJob('job-1')).resolves.toEqual({ ok: false, code: 'INVALID' });
    await expect(service().runCronJob('job-1', 'r4', 'extra')).resolves.toEqual({ ok: false, code: 'INVALID' });
    expect(fake.invoke).toHaveBeenCalledTimes(1);
  });
});
