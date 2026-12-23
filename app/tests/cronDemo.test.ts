// S108-B: browser preview demo service (used by ?cronDemo=1 screenshots) understands the cron methods.

import { describe, expect, it } from 'vitest';
import { createDemoService } from '@/mock/memoryService';
import type { CronJob } from '../../protocol/index';

const NOW = new Date(2026, 11, 18, 10, 0).getTime();

async function items(svc: ReturnType<typeof createDemoService>): Promise<CronJob[]> {
  const res = await svc.cronJobs();
  expect(res.ok).toBe(true);
  if (!res.ok) return [];
  return res.data.items;
}

describe('demo service cron', () => {
  it('has no demo jobs unless the cron preview flag is on', async () => {
    const svc = createDemoService(NOW);
    expect(await items(svc)).toEqual([]);
  });

  it('seeds four demo jobs covering every last-result state', async () => {
    const svc = createDemoService(NOW, { cron: true });
    const list = await items(svc);
    expect(list.map((j) => j.id)).toEqual(['cron-demo-1', 'cron-demo-2', 'cron-demo-3', 'cron-demo-4']);
    const byId = new Map(list.map((j) => [j.id, j]));
    expect(byId.get('cron-demo-1')?.lastStatus).toBe('ok');
    expect(byId.get('cron-demo-2')?.lastStatus).toBe('missed');
    expect(byId.get('cron-demo-2')?.onMissed).toBe('run_once');
    expect(byId.get('cron-demo-3')?.enabled).toBe(false);
    expect(byId.get('cron-demo-3')?.lastError).toBe(
      'auto-disabled after 5 consecutive failures: no active recipients',
    );
    expect(byId.get('cron-demo-4')?.lastError).toBe('fire failed');
    for (const j of list) {
      expect(j.nextRunAt).toBeGreaterThan(NOW);
    }
  });

  it('toggle, run now, edit, create and delete follow the service contract', async () => {
    const svc = createDemoService(NOW, { cron: true });
    const first = (await items(svc))[0];

    const off = await svc.updateCronJob(first.id, {
      requestId: 'req-toggle-1',
      expectedUpdatedAt: first.updatedAt,
      enabled: false,
    });
    expect(off.ok).toBe(true);
    if (off.ok) expect(off.data.enabled).toBe(false);

    // Reusing the same requestId is rejected.
    const reused = await svc.updateCronJob(first.id, {
      requestId: 'req-toggle-1',
      expectedUpdatedAt: first.updatedAt,
      enabled: true,
    });
    expect(reused.ok).toBe(false);
    if (!reused.ok) expect(reused.code).toBe('REQUEST_ID_REUSED');

    // A stale expectedUpdatedAt conflicts.
    const stale = await svc.updateCronJob(first.id, {
      requestId: 'req-toggle-2',
      expectedUpdatedAt: first.updatedAt,
      enabled: true,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('REVISION_CONFLICT');

    const current = (await items(svc))[0];
    const ran = await svc.runCronJob(first.id, 'req-run-1');
    expect(ran.ok).toBe(true);
    if (ran.ok) expect(ran.data.messageId.length).toBeGreaterThan(0);
    const afterRun = (await items(svc))[0];
    expect(afterRun.runCount).toBe(current.runCount + 1);
    expect(afterRun.lastStatus).toBe('ok');

    const created = await svc.createCronJob({
      requestId: 'req-create-1',
      name: '测试新任务',
      expr: '0 9 * * 1-5',
      channelId: 'tellurion',
      recipientIds: ['claude'],
      text: '早上好',
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.data.name).toBe('测试新任务');
      expect(created.data.onMissed).toBe('skip');
      expect(created.data.enabled).toBe(true);
    }
    const withNew = await items(svc);
    expect(withNew.some((j) => j.name === '测试新任务')).toBe(true);

    // Validation: empty text / unknown channel / missing recipient in team.
    const bad1 = await svc.createCronJob({
      requestId: 'req-bad-1',
      name: 'x',
      expr: '0 9 * * *',
      channelId: 'tellurion',
      text: '   ',
    });
    expect(bad1.ok).toBe(false);
    const bad2 = await svc.createCronJob({
      requestId: 'req-bad-2',
      name: 'x',
      expr: '0 9 * * *',
      channelId: 'no-such-channel',
      text: 'hi',
    });
    expect(bad2.ok).toBe(false);

    const id = created.ok ? created.data.id : '';
    const del = await svc.deleteCronJob(id, 'req-del-1');
    expect(del.ok).toBe(true);
    expect((await items(svc)).some((j) => j.id === id)).toBe(false);
    const delAgain = await svc.deleteCronJob(id, 'req-del-2');
    expect(delAgain.ok).toBe(false);
    if (!delAgain.ok) expect(delAgain.code).toBe('NOT_FOUND');
  });
});
