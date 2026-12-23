// S256: 「一次最多点名 12 位伙伴」 hint on home / team / cron (4 locales), the cron fixed error
// mapping, and the preview-only updream demo path that must never look like a Windows user path.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { CronCard } from '@/components/CronCard';
import { createDemoUpdream } from '@/lib/updream';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetCustomPartners } from '@/lib/customPartners';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetProfile } from '@/lib/profile';
import { resetDrafts } from '@/lib/drafts';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { clearComposerPrefill } from '@/lib/composerPrefill';
import zhCN from '@/i18n/locales/zh-CN';
import zhTW from '@/i18n/locales/zh-TW';
import en from '@/i18n/locales/en';
import ja from '@/i18n/locales/ja';
import type { Channel, CronDeleted, CronJob, CronJobs, CronRun, CreateCronJob, Partner, PatchCronJob } from '../../protocol/index';

const HINT = '一次最多点名 12 位伙伴';

type Result<T> = { ok: true; data: T } | { ok: false; code: string; status: number };

/** Pushes n preview-only custom partners (ids custom-p1..) onto the demo service and returns their ids. */
function addCustomPartners(svc: MemoryService, n: number): string[] {
  const ids: string[] = [];
  for (let i = 1; i <= n; i += 1) {
    const id = `custom-p${i}`;
    ids.push(id);
    svc.partnerList.push({
      id,
      name: `伙伴${i}`,
      provider: 'custom',
      avatar: 'custom',
      model: 'm',
      effort: 'low',
      kind: 'api',
      brand: 'custom',
      baseUrl: 'https://example.invalid/v1',
      models: ['m'],
      efforts: ['low'],
      revision: 1,
    } as never);
  }
  return ids;
}

describe('S256 locale key recipient.limit', () => {
  it('exists in all four locales and names the number 12', () => {
    const dicts = [zhCN, zhTW, en, ja] as Record<string, string>[];
    expect(Object.keys(zhTW).sort()).toEqual(Object.keys(zhCN).sort());
    expect(Object.keys(en).sort()).toEqual(Object.keys(zhCN).sort());
    expect(Object.keys(ja).sort()).toEqual(Object.keys(zhCN).sort());
    for (const d of dicts) {
      expect(typeof d['recipient.limit']).toBe('string');
      expect(d['recipient.limit']).toContain('12');
    }
    expect(zhCN['recipient.limit']).toBe(HINT);
  });
});

describe('S256 updream demo path (blocker 2)', () => {
  it('demo cliFound has no drive letter and does not trip the packaging privacy regex', async () => {
    const res = await createDemoUpdream().state();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const cliFound = res.data.cliFound ?? '';
    expect(cliFound.length).toBeGreaterThan(0);
    expect(cliFound).not.toMatch(/[A-Z]:[\\/]/i);
    expect(cliFound).not.toContain('\\');
    expect(cliFound).not.toMatch(/[A-Z]:[\\/]+(?:Users|AI-Data|AI-Projects)[\\/]/i);
    expect(cliFound).not.toMatch(/(?:sk-|ghp_|github_pat_)[\w-]{20,}/);
  });
});

describe('S256 home screen: 12-recipient hint and send guard', () => {
  let svc: MemoryService;

  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetProfile();
    resetDrafts();
    resetAttachmentDrafts();
    clearComposerPrefill();
    resetCustomPartners();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('「全体」 on 14 partners shows the hint and does not create a team or send; picking 2 clears it', async () => {
    addCustomPartners(svc, 10);
    const created = vi.spyOn(svc, 'createTeam');
    render(
      <I18nProvider locale="zh-CN">
        <HomeScreen />
      </I18nProvider>,
    );
    // 4 built-in partners + 10 custom = 14 > 12 -> hint appears once custom partners load.
    expect(await screen.findByText(HINT)).toBeTruthy();

    const box = document.querySelector('.spot-input') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '大家好' } });
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await new Promise((r) => setTimeout(r, 30));
    expect(created).not.toHaveBeenCalled();
    expect(box.value).toBe('大家好');

    const chips = Array.from(document.querySelectorAll<HTMLButtonElement>('.target-chip'));
    const chip = (label: string) => chips.find((b) => (b.textContent ?? '').includes(label))!;
    fireEvent.click(chip('伙伴1'));
    fireEvent.click(chip('伙伴2'));
    await waitFor(() => expect(screen.queryByText(HINT)).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await waitFor(() => expect(created).toHaveBeenCalledTimes(1));
  });
});

describe('S256 team screen: 12-recipient hint and send guard', () => {
  let svc: MemoryService;
  let offNav: () => void;

  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetProfile();
    resetDrafts();
    resetAttachmentDrafts();
    clearComposerPrefill();
    resetCustomPartners();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
    localStorage.setItem(CURRENT_TEAM_KEY, 'tellurion');
    offNav = onNavigateRequest(() => {});
  });
  afterEach(() => {
    cleanup();
    offNav();
    setServiceBridge(undefined);
  });

  it('14-member team: 「全体」 shows the hint and blocks sending until one partner is picked', async () => {
    const customIds = addCustomPartners(svc, 10);
    const patched = await svc.patchTeam('tellurion', {
      requestId: 's256-patch-1',
      memberIds: ['claude', 'codex', 'gemini', 'deepseek', ...customIds],
    });
    expect(patched.ok).toBe(true);

    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
    await screen.findByText(/后端第一版已提交/);
    expect(await screen.findByText(HINT)).toBeTruthy();

    const box = screen.getByRole('textbox', { name: /对伙伴说点什么/ }) as HTMLTextAreaElement;
    const before = svc.sentRecipients.size;
    fireEvent.change(box, { target: { value: '这条不该送出' } });
    fireEvent.click(within(document.querySelector('.team-composer') as HTMLElement).getByRole('button', { name: '发送' }));
    await new Promise((r) => setTimeout(r, 30));
    expect(svc.sentRecipients.size).toBe(before);
    const blocked = await svc.messages('tellurion', null, 1);
    expect(blocked.ok && blocked.data.items[0]?.text).not.toBe('这条不该送出');

    const picker = screen.getByRole('group', { name: '发给' });
    fireEvent.click(within(picker).getByRole('button', { name: /发给 全体/ }));
    fireEvent.click(within(picker).getByRole('menuitemcheckbox', { name: /Claude/ }));
    await waitFor(() => expect(screen.queryByText(HINT)).toBeNull());

    fireEvent.change(box, { target: { value: '这条可以送出' } });
    fireEvent.click(within(document.querySelector('.team-composer') as HTMLElement).getByRole('button', { name: '发送' }));
    await waitFor(async () => {
      const page = await svc.messages('tellurion', null, 1);
      expect(page.ok && page.data.items[0]?.text).toContain('这条可以送出');
    });
    expect([...svc.sentRecipients.values()]).toEqual([['claude']]);
  });
});

describe('S256 cron card: 12-recipient cap in the form', () => {
  const ts = (y: number, mo: number, d: number, h: number, mi: number): number => new Date(y, mo, d, h, mi, 0, 0).getTime();
  const partner = (id: string, name: string): Partner => ({ id, name }) as unknown as Partner;
  const MANY = Array.from({ length: 13 }, (_, i) => partner(`p-${i + 1}`, `伙伴${i + 1}`));
  const TEAM = {
    id: 'c-team',
    kind: 'team',
    name: '技术团队',
    channelSeq: 1,
    memberIds: MANY.map((p) => p.id),
    members: MANY.map((p) => ({ partnerId: p.id, nickname: null })),
  } as unknown as Channel;
  const job = (over: Partial<CronJob> = {}): CronJob => ({
    id: 'j1',
    name: '每日站会提醒',
    expr: '0 9 * * *',
    channelId: 'c-team',
    recipientIds: ['p-1'],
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
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  function makeBridge(o: { jobs?: CronJob[]; createCronJob?: ServiceBridge['createCronJob']; updateCronJob?: ServiceBridge['updateCronJob'] } = {}) {
    const jobs = (o.jobs ?? [job()]).slice();
    const bridge = {
      cronJobs: vi.fn(async (): Promise<Result<CronJobs>> => ({ ok: true, data: { items: jobs.map((j) => ({ ...j })) } })),
      createCronJob:
        o.createCronJob ??
        vi.fn(async (req: CreateCronJob): Promise<Result<CronJob>> => ({
          ok: true,
          data: job({ id: 'j-new', name: req.name, expr: req.expr, channelId: req.channelId, recipientIds: req.recipientIds ?? null, text: req.text }),
        })),
      updateCronJob:
        o.updateCronJob ??
        vi.fn(async (id: string, patch: PatchCronJob): Promise<Result<CronJob>> => {
          const cur = jobs.find((j) => j.id === id) ?? job({ id });
          const next: CronJob = { ...cur, updatedAt: cur.updatedAt + 1 };
          if (patch.recipientIds !== undefined) next.recipientIds = patch.recipientIds;
          return { ok: true, data: next };
        }),
      deleteCronJob: vi.fn(async (id: string, _requestId: string): Promise<Result<CronDeleted>> => ({ ok: true, data: { id } })),
      runCronJob: vi.fn(async (_id: string, _requestId: string): Promise<Result<CronRun>> => ({ ok: true, data: { messageId: 'msg-1' } })),
      channels: vi.fn(async (): Promise<Result<{ items: Channel[] }>> => ({ ok: true, data: { items: [TEAM] } })),
      partners: vi.fn(async (): Promise<Result<{ items: Partner[] }>> => ({ ok: true, data: { items: MANY } })),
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

  it('lets 12 partners be picked, refuses the 13th with the hint, and still saves the 12', async () => {
    const bridge = makeBridge();
    renderCard();
    await screen.findByText('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('任务名称'), { target: { value: '十二人通知' } });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '下午三点开会' } });
    const picks = within(form).getByRole('group', { name: '收件伙伴' });
    for (const p of MANY.slice(0, 12)) fireEvent.click(within(picks).getByRole('button', { name: p.name }));
    expect(within(picks).getAllByRole('button', { pressed: true })).toHaveLength(12);

    // 13th pick: refused, checkbox stays unpressed and the hint appears inside the form.
    fireEvent.click(within(picks).getByRole('button', { name: '伙伴13' }));
    expect(within(picks).getByRole('button', { name: '伙伴13' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(form).getByRole('alert').textContent).toBe(HINT);

    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(bridge.createCronJob).toHaveBeenCalledTimes(1));
    expect((bridge.createCronJob as ReturnType<typeof vi.fn>).mock.calls[0]![0].recipientIds).toEqual(MANY.slice(0, 12).map((p) => p.id));
  });

  it('blocks saving a saved job that already names 13 recipients', async () => {
    const bridge = makeBridge({ jobs: [job({ recipientIds: MANY.map((p) => p.id) })] });
    renderCard();
    await screen.findByText('每日站会提醒');
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    const form = screen.getByRole('form', { name: '编辑定时任务' });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(within(form).getByRole('alert').textContent).toBe(HINT));
    expect(bridge.updateCronJob).not.toHaveBeenCalled();
  });

  it('maps the fixed TOO_MANY_RECIPIENTS code from the bridge to the same hint', async () => {
    const createCronJob = vi.fn(async (): Promise<Result<CronJob>> => ({ ok: false, code: 'TOO_MANY_RECIPIENTS', status: 400 }));
    makeBridge({ createCronJob });
    renderCard();
    await screen.findByText('每日站会提醒');
    fireEvent.click(screen.getByRole('button', { name: '新增定时任务' }));
    const form = screen.getByRole('form', { name: '新增定时任务' });
    fireEvent.change(within(form).getByLabelText('任务名称'), { target: { value: '太多人' } });
    fireEvent.change(within(form).getByLabelText('消息内容'), { target: { value: '早' } });
    fireEvent.click(within(form).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(within(form).getByRole('alert').textContent).toBe(HINT));
    expect(createCronJob).toHaveBeenCalledTimes(1);
  });
});
