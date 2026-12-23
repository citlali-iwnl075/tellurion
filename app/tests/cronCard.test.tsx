// S108-B: 设置页「定时任务」卡（列表、开关、立即执行、删除确认、新增/编辑表单、常见时间选项、状态与错误文案）。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { CronCard, cronBridgeOf } from '@/components/CronCard';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { AUTO_DISABLED_PREFIX } from '@/lib/cronExpr';
import type {
  Channel,
  CronDeleted,
  CronJob,
  CronJobs,
  CronRun,
  CreateCronJob,
  Partner,
  PatchCronJob,
} from '../../protocol/index';

configure({ asyncUtilTimeout: 3000 });

type Result<T> = { ok: true; data: T } | { ok: false; code: string; status: number };

const ts = (y: number, mo: number, d: number, h: number, mi: number): number => new Date(y, mo, d, h, mi, 0, 0).getTime();

function partner(id: string, name: string): Partner {
  return { id, name } as unknown as Partner;
}

function teamChannel(id: string, name: string, memberIds: string[], members?: { partnerId: string; nickname: string | null }[]): Channel {
  return { id, kind: 'team', name, channelSeq: 1, memberIds, ...(members ? { members } : {}) } as unknown as Channel;
}

function directChannel(id: string, partnerId: string, name: string): Channel {
  return { id, kind: 'direct', name, partnerId, channelSeq: 1 } as unknown as Channel;
}

const P_CLAUDE = partner('p-claude', '小克');
const P_BU = partner('p-bu', '小明');
const P_X = partner('p-x', '阿绿');

const TEAM = teamChannel('c-team', '技术团队', ['p-claude', 'p-bu'], [
  { partnerId: 'p-claude', nickname: null },
  { partnerId: 'p-bu', nickname: null },
]);
const DIRECT = directChannel('c-d1', 'p-x', '阿绿');

function job(over: Partial<CronJob> = {}): CronJob {
  return {
    id: 'j1',
    name: '每日站会提醒',
    expr: '0 9 * * *',
    channelId: 'c-team',
    recipientIds: ['p-claude'],
    text: '提醒大家今天站会',
    enabled: true,
    onMissed: 'skip',
    nextRunAt: ts(2026, 11, 19, 9, 0),
    lastRunAt: ts(2026, 11, 18, 9, 0),
    lastStatus: 'ok',
    lastError: '',
    lastRunId: 'run-1',
    runCount: 5,
    createdAt: ts(2026, 11, 1, 9, 0),
    updatedAt: ts(2026, 11, 18, 9, 0),
    ...over,
  };
}

type BridgeOpts = {
  jobs?: CronJob[];
  channels?: Channel[];
  partners?: Partner[];
  channelsFail?: boolean;
  cronJobs?: ServiceBridge['cronJobs'];
  createCronJob?: ServiceBridge['createCronJob'];
  updateCronJob?: ServiceBridge['updateCronJob'];
  deleteCronJob?: ServiceBridge['deleteCronJob'];
  runCronJob?: ServiceBridge['runCronJob'];
};

function makeBridge(o: BridgeOpts = {}) {
  const jobs = (o.jobs ?? [job()]).slice();
  const bridge = {
    cronJobs:
      o.cronJobs ??
      vi.fn(async (): Promise<Result<CronJobs>> => ({ ok: true, data: { items: jobs.map((j) => ({ ...j })) } })),
    createCronJob:
      o.createCronJob ??
      vi.fn(async (req: CreateCronJob): Promise<Result<CronJob>> => ({
        ok: true,
        data: job({
          id: 'j-new',
          name: req.name,
          expr: req.expr,
          channelId: req.channelId,
          recipientIds: req.recipientIds ?? null,
          text: req.text,
          onMissed: req.onMissed ?? 'skip',
          enabled: true,
          lastStatus: null,
          lastRunAt: null,
          nextRunAt: ts(2026, 11, 19, 9, 0),
          updatedAt: ts(2026, 11, 18, 10, 0),
        }),
      })),
    updateCronJob:
      o.updateCronJob ??
      vi.fn(async (id: string, patch: PatchCronJob): Promise<Result<CronJob>> => {
        const cur = jobs.find((j) => j.id === id) ?? job({ id });
        const next: CronJob = { ...cur, updatedAt: cur.updatedAt + 1 };
        if (patch.name != null) next.name = patch.name;
        if (patch.expr != null) next.expr = patch.expr;
        if (patch.channelId != null) next.channelId = patch.channelId;
        if (patch.recipientIds !== undefined) next.recipientIds = patch.recipientIds;
        if (patch.text != null) next.text = patch.text;
        if (patch.onMissed != null) next.onMissed = patch.onMissed;
        if (patch.enabled != null) next.enabled = patch.enabled;
        return { ok: true, data: next };
      }),
    deleteCronJob:
      o.deleteCronJob ??
      vi.fn(async (id: string, _requestId: string): Promise<Result<CronDeleted>> => ({ ok: true, data: { id } })),
    runCronJob:
      o.runCronJob ??
      vi.fn(async (_id: string, _requestId: string): Promise<Result<CronRun>> => ({
        ok: true,
        data: { messageId: 'msg-1' },
      })),
    channels: vi.fn(async (): Promise<Result<{ items: Channel[] }>> =>
      o.channelsFail ? { ok: false, code: 'OFFLINE', status: 0 } : { ok: true, data: { items: o.channels ?? [TEAM, DIRECT] } },
    ),
    partners: vi.fn(async (): Promise<Result<{ items: Partner[] }>> => ({
      ok: true,
      data: { items: o.partners ?? [P_CLAUDE, P_BU, P_X] },
    })),
  };
  setServiceBridge(bridge as unknown as ServiceBridge);
  return bridge;
}

function renderCard() {
  return render(
    <I18nProvider locale="zh-CN">
      <CronCard />
    </I18nProvider>,
  );
}

async function waitForRow(name: string): Promise<HTMLElement> {
  const label = await screen.findByText(name);
  const li = label.closest('li');
  expect(li).toBeTruthy();
  return li as HTMLElement;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  setServiceBridge(undefined);
  vi.restoreAllMocks();
});

describe('CronCard: list display', () => {
  it('returns null when the bridge has no cron methods', () => {
    setServiceBridge({} as unknown as ServiceBridge);
    expect(cronBridgeOf({} as unknown as ServiceBridge)).toBeNull();
    const { container } = renderCard();
    expect(container.textContent).toBe('');
  });

  it('shows target team/recipient, text, schedule in plain words + cron code, next run and last result', async () => {
    makeBridge({ jobs: [job()] });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    expect(within(row).getByText('提醒大家今天站会')).toBeTruthy();
    expect(row.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 小克');
    expect(row.querySelector('.cron-to')?.getAttribute('title')).toBe('团队「技术团队」· 小克');
    expect(row.querySelector('.cron-when-text')?.textContent).toBe('每天 09:00');
    // Common options never show the raw cron expression in the list.
    expect(row.querySelector('.cron-expr-code')).toBeNull();
    expect(row.querySelector('.cron-next')?.textContent).toBe('12/19 09:00');
    const state = row.querySelector('.cron-state') as HTMLElement;
    expect(state.className).toContain('is-ok');
    expect(within(state).getByText('上次成功')).toBeTruthy();
    expect(state.querySelector('.cron-state-at')?.textContent).toBe('12/18 09:00');
    const sw = within(row).getByRole('switch', { name: '开启或停用「每日站会提醒」' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('shows direct partner targets and falls back to memberIds when members are absent', async () => {
    const teamNoMembers = teamChannel('c-team', '技术团队', ['p-claude', 'p-bu']);
    makeBridge({
      channels: [teamNoMembers, DIRECT],
      jobs: [
        job(),
        job({
          id: 'j2',
          name: '晚间总结',
          expr: '0 20 * * 0',
          channelId: 'c-d1',
          recipientIds: null,
          text: '写日志啰',
          lastStatus: 'missed',
        }),
      ],
    });
    renderCard();
    const teamRow = await waitForRow('每日站会提醒');
    expect(teamRow.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 小克');
    const directRow = await waitForRow('晚间总结');
    expect(directRow.querySelector('.cron-to')?.textContent).toBe('伙伴「阿绿」');
    expect(directRow.querySelector('.cron-when-text')?.textContent).toBe('每周日 20:00');
    expect(directRow.querySelector('.cron-expr-code')).toBeNull();
    expect(within(directRow).getByText('上次错过（电脑没开）')).toBeTruthy();
    expect(directRow.querySelector('.cron-state')?.className).toContain('is-missed');
  });

  it('shows 全体 for a team job without explicit recipients, a missing target in plain words, and the cron code only for custom expressions', async () => {
    makeBridge({
      jobs: [
        job({ id: 'j1', name: '不存在的任务', channelId: 'c-gone' }),
        job({ id: 'j2', name: '全体收件的任务', recipientIds: [] }),
        job({ id: 'j3', name: '传 null 的任务', recipientIds: null }),
        job({ id: 'j4', name: '多位收件的任务', recipientIds: ['p-claude', 'p-bu'] }),
        job({ id: 'j5', name: '每月一号', expr: '0 9 1 * *', text: '月初提醒' }),
      ],
    });
    renderCard();
    const row1 = await waitForRow('不存在的任务');
    expect(row1.querySelector('.cron-to')?.textContent).toBe('（团队或伙伴已不存在）');
    const row2 = await waitForRow('全体收件的任务');
    expect(row2.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 全体');
    const row3 = await waitForRow('传 null 的任务');
    expect(row3.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 全体');
    const row4 = await waitForRow('多位收件的任务');
    expect(row4.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 小克、小明');
    // Only custom cron expressions print the raw expression in the list.
    const row5 = await waitForRow('每月一号');
    expect(row5.querySelector('.cron-when-text')?.textContent).toBe('自订');
    expect(row5.querySelector('.cron-expr-code')?.textContent).toBe('0 9 1 * *');
  });

  it('shows empty and loading states', async () => {
    makeBridge({ jobs: [] });
    renderCard();
    expect(await screen.findByText('还没有定时任务')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '定时任务' })).toBeTruthy();
    expect(screen.getByText('到了设置的时间，自动替你发一则消息给团队或伙伴。电脑要开着才会发。')).toBeTruthy();
  });

  it('shows loading text until cronJobs resolves', async () => {
    const d = deferred<Result<CronJobs>>();
    makeBridge({ cronJobs: vi.fn(() => d.promise) });
    renderCard();
    expect(screen.getByText('正在读取定时任务…')).toBeTruthy();
    d.resolve({ ok: true, data: { items: [] } });
    expect(await screen.findByText('还没有定时任务')).toBeTruthy();
  });
});

describe('CronCard: plain-language states', () => {
  it('renders ok / missed / error reasons in Chinese, never leaking the raw English last_error', async () => {
    makeBridge({
      jobs: [
        job({ id: 'j1', name: '成功任务', lastStatus: 'ok' }),
        job({ id: 'j2', name: '错过任务', lastStatus: 'missed' }),
        job({ id: 'j3', name: '发送失败任务', lastStatus: 'error', lastError: 'fire failed' }),
        job({ id: 'j4', name: '收件人没了任务', lastStatus: 'error', lastError: 'no active recipients' }),
        job({ id: 'j5', name: '未知错误任务', lastStatus: 'error', lastError: 'boom explosion' }),
      ],
    });
    renderCard();
    const j3 = await waitForRow('发送失败任务');
    expect(within(j3).getByText('上次出错：发送失败')).toBeTruthy();
    const j4 = await waitForRow('收件人没了任务');
    expect(within(j4).getByText('上次出错：收件伙伴现在都不在团队里了')).toBeTruthy();
    const j5 = await waitForRow('未知错误任务');
    expect(within(j5).getByText('上次出错：发送时出了问题')).toBeTruthy();
    expect(document.body.textContent).not.toContain('fire failed');
    expect(document.body.textContent).not.toContain('no active recipients');
    expect(document.body.textContent).not.toContain('boom explosion');
  });

  it('shows auto-disabled after 5 failures with a hint that it can be re-enabled', async () => {
    makeBridge({
      jobs: [
        job({
          id: 'j1',
          name: '自动停用的任务',
          enabled: false,
          lastStatus: 'error',
          lastError: AUTO_DISABLED_PREFIX + 'no active recipients',
        }),
      ],
    });
    renderCard();
    const row = await waitForRow('自动停用的任务');
    const state = row.querySelector('.cron-state') as HTMLElement;
    expect(state.className).toContain('is-autoDisabled');
    expect(within(state).getByText('连续失败 5 次，已自动停用')).toBeTruthy();
    expect(within(state).getByText('重新开启后会从头计算失败次数')).toBeTruthy();
    expect(row.querySelector('.cron-next')?.textContent).toBe('已停用');
    expect(row.className).toContain('is-off');
    const sw = within(row).getByRole('switch', { name: '开启或停用「自动停用的任务」' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(within(row).getByRole('button', { name: '立即执行' })).toBeTruthy();
  });

  it('shows never-run and disabled states', async () => {
    makeBridge({
      jobs: [
        job({ id: 'j1', name: '还没跑过的任务', lastStatus: null, lastRunAt: null }),
        job({ id: 'j2', name: '手动停用的任务', enabled: false, lastStatus: null, lastRunAt: null }),
      ],
    });
    renderCard();
    const j1 = await waitForRow('还没跑过的任务');
    expect(within(j1).getByText('还没执行过')).toBeTruthy();
    const j2 = await waitForRow('手动停用的任务');
    expect(within(j2).getAllByText('已停用').length).toBe(2);
  });
});

describe('CronCard: actions', () => {
  it('toggle calls updateCronJob with the flipped enabled flag and current updatedAt', async () => {
    const updated = job({ enabled: false, updatedAt: ts(2026, 11, 18, 10, 5) });
    const updateCronJob = vi.fn(async (_id: string, _patch: PatchCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: updated,
    }));
    makeBridge({ updateCronJob });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('switch', { name: '开启或停用「每日站会提醒」' }));
    await waitFor(() => expect(updateCronJob).toHaveBeenCalledTimes(1));
    const [id, patch] = updateCronJob.mock.calls[0];
    expect(id).toBe('j1');
    expect(patch.enabled).toBe(false);
    expect(patch.expectedUpdatedAt).toBe(ts(2026, 11, 18, 9, 0));
    expect(typeof patch.requestId).toBe('string');
    expect(patch.requestId.length).toBeGreaterThan(7);
    await waitFor(() => {
      const sw = screen.getByRole('switch', { name: '开启或停用「每日站会提醒」' });
      expect(sw.getAttribute('aria-checked')).toBe('false');
    });
    expect((screen.getByText('每日站会提醒').closest('li') as HTMLElement).className).toContain('is-off');
  });

  it('toggle failure shows a plain-language error and keeps the switch as it was', async () => {
    const updateCronJob = vi.fn(async (): Promise<Result<CronJob>> => ({
      ok: false,
      code: 'REVISION_CONFLICT',
      status: 409,
    }));
    makeBridge({ updateCronJob });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('switch', { name: '开启或停用「每日站会提醒」' }));
    expect(await screen.findByText('这个定时任务刚被改过，请重新加载')).toBeTruthy();
    const sw = screen.getByRole('switch', { name: '开启或停用「每日站会提醒」' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
  });

  it('run now calls runCronJob, shows a notice and reloads the list; buttons stay text-stable while busy', async () => {
    const d = deferred<Result<CronRun>>();
    const runCronJob = vi.fn((_id: string, _requestId: string) => d.promise);
    const cronJobs = vi.fn(async (): Promise<Result<CronJobs>> => ({ ok: true, data: { items: [job()] } }));
    makeBridge({ runCronJob, cronJobs });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    const runBtn = within(row).getByRole('button', { name: '立即执行' });
    fireEvent.click(runBtn);
    await waitFor(() => expect(runCronJob).toHaveBeenCalledTimes(1));
    expect(runCronJob.mock.calls[0][0]).toBe('j1');
    expect(typeof runCronJob.mock.calls[0][1]).toBe('string');
    // While busy the button text stays the same and only becomes disabled.
    expect(runBtn.textContent).toBe('立即执行');
    expect((runBtn as HTMLButtonElement).disabled).toBe(true);
    expect((within(row).getByRole('switch', { name: '开启或停用「每日站会提醒」' }) as HTMLButtonElement).disabled).toBe(true);
    const callsBefore = cronJobs.mock.calls.length;
    d.resolve({ ok: true, data: { messageId: 'msg-1' } });
    expect(await screen.findByText('已立即发送一次')).toBeTruthy();
    await waitFor(() => expect(cronJobs.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => expect((screen.getByRole('button', { name: '立即执行' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('run now failure shows the mapped bridge error', async () => {
    const runCronJob = vi.fn(async (): Promise<Result<CronRun>> => ({ ok: false, code: 'NOT_FOUND', status: 404 }));
    makeBridge({ runCronJob });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('button', { name: '立即执行' }));
    expect(await screen.findByText('这个定时任务已经不在了')).toBeTruthy();
  });

  it('delete asks for confirmation, cancel keeps the job, confirm deletes it', async () => {
    const deleteCronJob = vi.fn(async (id: string, _requestId: string): Promise<Result<CronDeleted>> => ({
      ok: true,
      data: { id },
    }));
    makeBridge({ deleteCronJob });
    renderCard();
    let row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('button', { name: '删除' }));
    let dialog = screen.getByRole('alertdialog', { name: '删除这个定时任务？' });
    expect(within(dialog).getByText('删除「每日站会提醒」？删除后不能恢复。')).toBeTruthy();
    expect(deleteCronJob).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(deleteCronJob).not.toHaveBeenCalled();
    expect(screen.getByText('每日站会提醒')).toBeTruthy();

    row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('button', { name: '删除' }));
    dialog = screen.getByRole('alertdialog', { name: '删除这个定时任务？' });
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(deleteCronJob).toHaveBeenCalledTimes(1));
    expect(deleteCronJob.mock.calls[0][0]).toBe('j1');
    expect(typeof deleteCronJob.mock.calls[0][1]).toBe('string');
    await waitFor(() => expect(screen.queryByText('每日站会提醒')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('还没有定时任务')).toBeTruthy();
  });

  it('delete failure keeps the job and shows the mapped error', async () => {
    const deleteCronJob = vi.fn(async (): Promise<Result<CronDeleted>> => ({ ok: false, code: 'OFFLINE', status: 0 }));
    makeBridge({ deleteCronJob });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('button', { name: '删除' }));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }));
    expect(await screen.findByText('现在连不上服务')).toBeTruthy();
    expect(screen.getByText('每日站会提醒')).toBeTruthy();
  });
});

describe('CronCard: create form', () => {
  it('common options build the right cron expression and preview (daily default)', async () => {
    makeBridge();
    renderCard();
    await waitForRow('每日站会提醒');
    expect(screen.queryByRole('form', { name: '新增定时任务' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });
    expect((within(form).getByLabelText('什么时候') as HTMLSelectElement).value).toBe('daily');
    expect((within(form).getByLabelText('时') as HTMLSelectElement).value).toBe('9');
    expect((within(form).getByLabelText('分') as HTMLSelectElement).value).toBe('0');
    expect(within(form).getByText('每天 09:00')).toBeTruthy();
    expect(within(form).queryByText(/实际设置/)).toBeNull();

    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'weekdays' } });
    expect(within(form).getByText('工作日 09:00')).toBeTruthy();
    expect(within(form).queryByText(/实际设置/)).toBeNull();

    fireEvent.change(within(form).getByLabelText('时'), { target: { value: '8' } });
    fireEvent.change(within(form).getByLabelText('分'), { target: { value: '30' } });
    expect(within(form).getByText('工作日 08:30')).toBeTruthy();
    expect(within(form).queryByText(/0 30|30 8/)).toBeNull();
  });

  it('weekly days, every N hours and custom cron options build the right expression', async () => {
    makeBridge();
    renderCard();
    await waitForRow('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });

    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'weekly' } });
    const mon = within(form).getByRole('button', { name: '周一' });
    expect(mon.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(form).getByRole('button', { name: '周三' }));
    fireEvent.click(within(form).getByRole('button', { name: '周五' }));
    expect(within(form).getByRole('button', { name: '周三' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(form).getByText('每周一、周三、周五 09:00')).toBeTruthy();
    expect(within(form).queryByText(/实际设置/)).toBeNull();

    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'everyHours' } });
    expect((within(form).getByLabelText('间隔小时数') as HTMLInputElement).value).toBe('2');
    expect(within(form).getByText('每隔 2 小时')).toBeTruthy();
    expect(within(form).queryByText(/实际设置/)).toBeNull();
    fireEvent.change(within(form).getByLabelText('间隔小时数'), { target: { value: '6' } });
    fireEvent.change(within(form).getByLabelText('分'), { target: { value: '15' } });
    expect(within(form).getByText('每隔 6 小时的第 15 分')).toBeTruthy();
    expect(within(form).queryByText(/实际设置/)).toBeNull();

    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'custom' } });
    const custom = within(form).getByLabelText('cron 表达式') as HTMLInputElement;
    expect(within(form).getByText('5 栏：分 时 日 月 周。例如 0 9 * * 1-5 是周一到周五 9:00。')).toBeTruthy();
    fireEvent.change(custom, { target: { value: '  */15 8-18 * * 1-5  ' } });
    expect(within(form).getByText('实际设置：*/15 8-18 * * 1-5（自订）')).toBeTruthy();
  });

  it('creates a team job: sends target, recipient, text, expr and missed handling (default off)', async () => {
    const createCronJob = vi.fn(async (req: CreateCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: job({
        id: 'j-new',
        name: req.name,
        expr: req.expr,
        channelId: req.channelId,
        recipientIds: req.recipientIds ?? null,
        text: req.text,
        onMissed: req.onMissed ?? 'skip',
        enabled: true,
        lastStatus: null,
        lastRunAt: null,
      }),
    }));
    makeBridge({ createCronJob });
    renderCard();
    await waitForRow('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });

    // Team is preselected and 「全体」 is the default recipient.
    expect((within(form).getByLabelText('发给') as HTMLSelectElement).value).toBe('c-team');
    const picks = within(form).getByRole('group', { name: '收件伙伴' });
    expect(within(picks).getByRole('button', { name: '全体' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(picks).getByRole('button', { name: '小克' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(picks).getByRole('button', { name: '小明' }).getAttribute('aria-pressed')).toBe('false');
    const missed = within(form).getByRole('switch', {
      name: '电脑没开时错过的，下次打开后补发一次（24 小时内）',
    });
    expect(missed.getAttribute('aria-checked')).toBe('false');
    expect(within(form).getByText('关掉的话，错过的就不补发，等下一次时间到再发。')).toBeTruthy();

    fireEvent.change(within(form).getByLabelText('任务名称'), { target: { value: '早会提醒' } });
    fireEvent.click(within(picks).getByRole('button', { name: '小明' }));
    expect(within(picks).getByRole('button', { name: '小明' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(picks).getByRole('button', { name: '全体' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '提醒大家开早会' } });
    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'weekdays' } });
    fireEvent.change(within(form).getByLabelText('时'), { target: { value: '8' } });
    fireEvent.change(within(form).getByLabelText('分'), { target: { value: '30' } });
    fireEvent.click(missed);
    expect(missed.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    await waitFor(() => expect(createCronJob).toHaveBeenCalledTimes(1));
    const req = createCronJob.mock.calls[0][0];
    expect(typeof req.requestId).toBe('string');
    expect(req.requestId.length).toBeGreaterThan(7);
    expect(req.name).toBe('早会提醒');
    expect(req.expr).toBe('30 8 * * 1-5');
    expect(req.channelId).toBe('c-team');
    expect(req.recipientIds).toEqual(['p-bu']);
    expect(req.text).toBe('提醒大家开早会');
    expect(req.onMissed).toBe('run_once');
    await waitFor(() => expect(screen.queryByRole('form', { name: '新增定时任务' })).toBeNull());
    await waitForRow('早会提醒');
  });

  it('sends an empty recipient list for 全体 and picked partners in member order', async () => {
    const createCronJob = vi.fn(async (req: CreateCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: job({
        id: `j-${createCronJob.mock.calls.length}`,
        name: req.name,
        recipientIds: req.recipientIds ?? null,
        text: req.text,
      }),
    }));
    makeBridge({ createCronJob });
    renderCard();
    await waitForRow('每日站会提醒');

    // S113: 「全体」 sends an empty list — the service resolves active members when the job fires.
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    let form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('任务名称'), { target: { value: '全员通知' } });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '下午三点开会' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createCronJob).toHaveBeenCalledTimes(1));
    expect(createCronJob.mock.calls[0][0].recipientIds).toEqual([]);

    // Multi-select: click 小明 then 小克 -> still sent in team member order.
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('任务名称'), { target: { value: '多人通知' } });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '只发两位' } });
    const picks = within(form).getByRole('group', { name: '收件伙伴' });
    fireEvent.click(within(picks).getByRole('button', { name: '小明' }));
    fireEvent.click(within(picks).getByRole('button', { name: '小克' }));
    expect(within(picks).getByRole('button', { name: '全体' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createCronJob).toHaveBeenCalledTimes(2));
    expect(createCronJob.mock.calls[1][0].recipientIds).toEqual(['p-claude', 'p-bu']);

    // Deselecting one leaves only the other.
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('任务名称'), { target: { value: '只发小克' } });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '只发一位' } });
    const picks2 = within(form).getByRole('group', { name: '收件伙伴' });
    fireEvent.click(within(picks2).getByRole('button', { name: '小明' }));
    fireEvent.click(within(picks2).getByRole('button', { name: '小克' }));
    fireEvent.click(within(picks2).getByRole('button', { name: '小明' }));
    expect(within(picks2).getByRole('button', { name: '小克' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createCronJob).toHaveBeenCalledTimes(3));
    expect(createCronJob.mock.calls[2][0].recipientIds).toEqual(['p-claude']);

    // Picking a partner then switching to a direct partner drops the team picks.
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.click(within(within(form).getByRole('group', { name: '收件伙伴' })).getByRole('button', { name: '小明' }));
    fireEvent.change(within(form).getByLabelText('发给'), { target: { value: 'c-d1' } });
    expect(within(form).queryByRole('group', { name: '收件伙伴' })).toBeNull();
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '给阿绿' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createCronJob).toHaveBeenCalledTimes(4));
    expect(createCronJob.mock.calls[3][0].recipientIds).toBeUndefined();
  });

  it('defaults the name from the message start and sends no recipientIds for a direct partner', async () => {
    const createCronJob = vi.fn(async (req: CreateCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: job({ id: 'j-new', name: req.name, expr: req.expr, channelId: req.channelId, recipientIds: null, text: req.text }),
    }));
    makeBridge({ createCronJob });
    renderCard();
    await waitForRow('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('发给'), { target: { value: 'c-d1' } });
    expect(within(form).queryByRole('group', { name: '收件伙伴' })).toBeNull();

    const longText = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十';
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: `  ${longText}  ` } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    await waitFor(() => expect(createCronJob).toHaveBeenCalledTimes(1));
    const req = createCronJob.mock.calls[0][0];
    expect(req.name).toBe('一二三四五六七八九十一二三四五六七八九十一二三四');
    expect(req.text).toBe(longText);
    expect(req.channelId).toBe('c-d1');
    expect(req.recipientIds).toBeUndefined();
    expect(req.expr).toBe('0 9 * * *');
    expect(req.onMissed).toBe('skip');
  });

  it('validates missing text, missing weekly days, bad hours and bad custom cron before calling the bridge', async () => {
    const createCronJob = vi.fn(async (_req: CreateCronJob): Promise<Result<CronJob>> => ({ ok: true, data: job() }));
    makeBridge({ createCronJob });
    renderCard();
    await waitForRow('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });
    const save = within(form).getByRole('button', { name: '保存' });

    fireEvent.click(save);
    expect((await within(form).findByRole('alert')).textContent).toBe('请填写消息内容');

    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '测试内容' } });
    // Fixing the field clears the stale validation message right away.
    expect(within(form).queryByRole('alert')).toBeNull();
    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'weekly' } });
    fireEvent.click(within(form).getByRole('button', { name: '周一' }));
    fireEvent.click(save);
    await waitFor(() => expect(within(form).getByRole('alert').textContent).toBe('请至少选一天'));

    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'everyHours' } });
    fireEvent.change(within(form).getByLabelText('间隔小时数'), { target: { value: '30' } });
    fireEvent.click(save);
    await waitFor(() => expect(within(form).getByRole('alert').textContent).toBe('间隔要填 1 到 23 小时'));

    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'custom' } });
    fireEvent.change(within(form).getByLabelText('cron 表达式'), { target: { value: '0 9 * *' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).toBe('cron 表达式要 5 栏（分 时 日 月 周），例如 0 9 * * 1-5'),
    );
    expect(createCronJob).not.toHaveBeenCalled();
  });

  it('bridge error on save is shown in plain language and the form stays open', async () => {
    const createCronJob = vi.fn(async (): Promise<Result<CronJob>> => ({ ok: false, code: 'INVALID', status: 400 }));
    makeBridge({ createCronJob });
    renderCard();
    await waitForRow('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '测试内容' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect((await within(form).findByRole('alert')).textContent).toBe('内容或时间设置不对');
    expect(screen.getByRole('form', { name: '新增定时任务' })).toBeTruthy();
  });

  it('cancel closes the form without saving', async () => {
    const createCronJob = vi.fn(async (_req: CreateCronJob): Promise<Result<CronJob>> => ({ ok: true, data: job() }));
    makeBridge({ createCronJob });
    renderCard();
    await waitForRow('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    expect(screen.getByRole('form', { name: '新增定时任务' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('form', { name: '新增定时任务' })).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('form', { name: '新增定时任务' })).toBeNull();
    expect(createCronJob).not.toHaveBeenCalled();
  });
});

describe('CronCard: edit form', () => {
  it('prefills common schedule options from the stored cron expression and saves a patch', async () => {
    const initial = job({
      id: 'j1',
      name: '工作日早会',
      expr: '0 9 * * 1-5',
      text: '提醒大家今天站会',
      recipientIds: ['p-claude'],
      onMissed: 'run_once',
      updatedAt: 123456,
    });
    const saved = { ...initial, text: '改成晚上提醒', expr: '30 20 * * *', onMissed: 'skip' as const, updatedAt: 123457 };
    const updateCronJob = vi.fn(async (_id: string, _patch: PatchCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: saved,
    }));
    makeBridge({ jobs: [initial], updateCronJob });
    renderCard();
    const row = await waitForRow('工作日早会');
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const form = screen.getByRole('form', { name: '编辑定时任务' });

    expect((within(form).getByLabelText('任务名称') as HTMLInputElement).value).toBe('工作日早会');
    expect((within(form).getByLabelText('发给') as HTMLSelectElement).value).toBe('c-team');
    const picks = within(form).getByRole('group', { name: '收件伙伴' });
    expect(within(picks).getByRole('button', { name: '小克' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(picks).getByRole('button', { name: '小明' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(picks).getByRole('button', { name: '全体' }).getAttribute('aria-pressed')).toBe('false');
    expect((within(form).getByLabelText('消息内容') as HTMLTextAreaElement).value).toBe('提醒大家今天站会');
    expect((within(form).getByLabelText('什么时候') as HTMLSelectElement).value).toBe('weekdays');
    expect((within(form).getByLabelText('时') as HTMLSelectElement).value).toBe('9');
    expect((within(form).getByLabelText('分') as HTMLSelectElement).value).toBe('0');
    const missed = within(form).getByRole('switch', {
      name: '电脑没开时错过的，下次打开后补发一次（24 小时内）',
    });
    expect(missed.getAttribute('aria-checked')).toBe('true');

    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '改成晚上提醒' } });
    fireEvent.change(within(form).getByLabelText('什么时候'), { target: { value: 'daily' } });
    fireEvent.change(within(form).getByLabelText('时'), { target: { value: '20' } });
    fireEvent.change(within(form).getByLabelText('分'), { target: { value: '30' } });
    fireEvent.click(missed);
    expect(missed.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));

    await waitFor(() => expect(updateCronJob).toHaveBeenCalledTimes(1));
    const [id, patch] = updateCronJob.mock.calls[0];
    expect(id).toBe('j1');
    expect(typeof patch.requestId).toBe('string');
    expect(patch.expectedUpdatedAt).toBe(123456);
    expect(patch.name).toBe('工作日早会');
    expect(patch.expr).toBe('30 20 * * *');
    expect(patch.channelId).toBe('c-team');
    expect(patch.recipientIds).toEqual(['p-claude']);
    expect(patch.text).toBe('改成晚上提醒');
    expect(patch.onMissed).toBe('skip');
    await waitFor(() => expect(screen.queryByRole('form', { name: '编辑定时任务' })).toBeNull());
    const updatedRow = await waitForRow('工作日早会');
    expect(updatedRow.querySelector('.cron-expr-code')).toBeNull();
    expect(updatedRow.querySelector('.cron-when-text')?.textContent).toBe('每天 20:30');
    expect(within(updatedRow).getByText('改成晚上提醒')).toBeTruthy();
  });

  it('prefills the custom cron option for expressions outside the common options', async () => {
    const initial = job({ id: 'j1', name: '每月一号', expr: '0 9 1 * *', text: '月初提醒' });
    const updateCronJob = vi.fn(async (_id: string, _patch: PatchCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: initial,
    }));
    makeBridge({ jobs: [initial], updateCronJob });
    renderCard();
    const row = await waitForRow('每月一号');
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const form = screen.getByRole('form', { name: '编辑定时任务' });
    expect((within(form).getByLabelText('什么时候') as HTMLSelectElement).value).toBe('custom');
    expect((within(form).getByLabelText('cron 表达式') as HTMLInputElement).value).toBe('0 9 1 * *');
    expect(within(form).getByText('实际设置：0 9 1 * *（自订）')).toBeTruthy();
  });

  it('shows 全体 for a job stored without explicit recipients and keeps it 全体 on save by sending an empty list', async () => {
    const initial = job({ id: 'j1', name: '全员通知', recipientIds: null, text: '下午三点开会', expr: '0 9 * * *' });
    const updateCronJob = vi.fn(async (_id: string, _patch: PatchCronJob): Promise<Result<CronJob>> => ({
      ok: true,
      data: { ...initial, recipientIds: _patch.recipientIds ?? null, updatedAt: 2 },
    }));
    makeBridge({ jobs: [initial], updateCronJob });
    renderCard();
    const row = await waitForRow('全员通知');
    expect(row.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 全体');
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const form = screen.getByRole('form', { name: '编辑定时任务' });
    const picks = within(form).getByRole('group', { name: '收件伙伴' });
    expect(within(picks).getByRole('button', { name: '全体' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(picks).getByRole('button', { name: '小克' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(updateCronJob).toHaveBeenCalledTimes(1));
    expect(updateCronJob.mock.calls[0][1].recipientIds).toEqual([]);
    const updatedRow = await waitForRow('全员通知');
    expect(updatedRow.querySelector('.cron-to')?.textContent).toBe('团队「技术团队」· 全体');
  });

  it('REVISION_CONFLICT on save is shown in plain language and the form stays open', async () => {
    const initial = job({ id: 'j1', name: '每日站会提醒' });
    const updateCronJob = vi.fn(async (): Promise<Result<CronJob>> => ({
      ok: false,
      code: 'REVISION_CONFLICT',
      status: 409,
    }));
    makeBridge({ jobs: [initial], updateCronJob });
    renderCard();
    const row = await waitForRow('每日站会提醒');
    fireEvent.click(within(row).getByRole('button', { name: '编辑' }));
    const form = screen.getByRole('form', { name: '编辑定时任务' });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '换个内容' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    expect((await within(form).findByRole('alert')).textContent).toBe('这个定时任务刚被改过，请重新加载');
    expect(screen.getByRole('form', { name: '编辑定时任务' })).toBeTruthy();
  });

  it('editing pins the channel list failure: add/edit disabled and a plain error is shown', async () => {
    makeBridge({ channelsFail: true });
    renderCard();
    await waitForRow('每日站会提醒');
    expect(await screen.findByText('读不到团队和伙伴清单，暂时不能新增或编辑')).toBeTruthy();
    expect((screen.getByRole('button', { name: '新增定时任务' }) as HTMLButtonElement).disabled).toBe(true);
    const row = await waitForRow('每日站会提醒');
    expect((within(row).getByRole('button', { name: '编辑' }) as HTMLButtonElement).disabled).toBe(true);
    // Run now and delete stay available.
    expect((within(row).getByRole('button', { name: '立即执行' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(row).getByRole('button', { name: '删除' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('CronCard: load failure', () => {
  it('shows a plain error with a reload button that recovers', async () => {
    const cronJobs = vi
      .fn<NonNullable<ServiceBridge['cronJobs']>>()
      .mockResolvedValueOnce({ ok: false, code: 'OFFLINE', status: 0 })
      .mockResolvedValueOnce({ ok: true, data: { items: [job()] } });
    makeBridge({ cronJobs });
    renderCard();
    expect(await screen.findByText('现在连不上服务')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    const row = await waitForRow('每日站会提醒');
    expect(within(row).getByText('提醒大家今天站会')).toBeTruthy();
    expect(screen.queryByText('现在连不上服务')).toBeNull();
  });
});
