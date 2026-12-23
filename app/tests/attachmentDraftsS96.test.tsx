import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { attachmentDraftFor, resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import {
  ATTACHMENT_TOKEN_TTL_MS,
  attachmentErrorKey,
  attachmentKindOf,
  attachmentRecordKey,
  createAttachmentDraftController,
  fileNameExt,
  setAttachmentBridge,
  type AttachmentBridge,
  type AttachmentRef,
} from '@/lib/attachments';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const ref = (token: string, name: string, size = 1024): AttachmentRef => ({
  token,
  name,
  ext: fileNameExt(name),
  size,
  kind: attachmentKindOf(name),
});

/** Fake attachment bridge: picks from a queue, addFile makes a token from the file name, discard is recorded. */
function fakeBridge(picks: AttachmentRef[][] = []) {
  const queue = [...picks];
  const discarded: string[] = [];
  const bridge: AttachmentBridge = {
    pick: vi.fn(async () => {
      const data = queue.shift();
      return data ? { ok: true as const, data } : { ok: false as const, code: 'CANCELLED' };
    }),
    addFile: vi.fn(async (file: File) => ({
      ok: true as const,
      data: ref(`tok-${file.name}`, file.name, file.size),
    })),
    discard: vi.fn(async (token: string) => {
      discarded.push(token);
      return { ok: true as const, data: { discarded: true } };
    }),
  };
  return { bridge, discarded, queue };
}

const teamUi = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const homeUi = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
const teamBox = () => document.querySelector('.team-composer textarea') as HTMLTextAreaElement;
const homeBox = () => document.querySelector('.spotlight-box textarea') as HTMLTextAreaElement;
/**
 * S269: `.spotlight-box` / `.team-composer` 里只有几个按钮，把同样的 role+name 查询限定在这两个小区域里只要几毫秒。
 * 对整页 TeamScreen（约 170 个按钮）或 HomeScreen 调 `getByRole(..., { name })`，jsdom 每次都要给每个按钮算
 * 无障碍名称与 computed style（一次约 0.1～0.5 秒）；一个测试里查好几次或在 waitFor 里轮询，全套并行负载下就会撞上 5 秒逾时。
 */
const teamComposer = () => document.querySelector<HTMLElement>('.team-composer');
const homeSpotlight = () => document.querySelector<HTMLElement>('.spotlight-box');
const homeSend = () => within(homeSpotlight()!).getByRole('button', { name: /开始协作/ }) as HTMLButtonElement;
const teamAttach = () => within(teamComposer()!).getByRole('button', { name: '附件' }) as HTMLButtonElement;
const teamSend = (name: string | RegExp = '发送') =>
  within(teamComposer()!).getByRole('button', { name }) as HTMLButtonElement;
const findTeamAttach = async () => {
  await waitFor(() => expect(teamComposer()).toBeTruthy());
  return within(teamComposer()!).findByRole('button', { name: '附件' });
};
const findHomeAttach = async () => {
  await waitFor(() => expect(homeSpotlight()).toBeTruthy());
  return within(homeSpotlight()!).findByRole('button', { name: '附件' });
};

const COMPOSER_CHIPS =
  '.team-composer .att-chip .att-chip-name, .pv-foot .att-chip .att-chip-name, .spotlight-box .att-chip .att-chip-name';
const chipNames = (scope: ParentNode = document) =>
  Array.from(scope.querySelectorAll<HTMLElement>(COMPOSER_CHIPS)).map((el) => el.textContent);

/** The stored records for one scope, parsed (or null when the key is absent). */
const storedRecords = (scope: string): Array<Record<string, unknown>> | null => {
  const raw = localStorage.getItem(attachmentRecordKey(scope));
  return raw === null ? null : (JSON.parse(raw) as Array<Record<string, unknown>>);
};

let svc: MemoryService;

describe('Attachment drafts across scopes, expiry and app restarts (S96)', () => {
  beforeEach(() => {
    resetAttachmentDrafts();
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  /* ---------------------------------------------------------------------- */
  /* 1. One shared list per scope: screen / view / team switches keep chips */
  /* ---------------------------------------------------------------------- */

  it('TeamScreen: chips survive leaving the screen and switching teams; another team and the home screen never see them', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge } = fakeBridge([[ref('tok-1', '设计稿.docx', 3_400)]]);
    setAttachmentBridge(bridge);
    const first = teamUi();

    fireEvent.click(await findTeamAttach());
    await waitFor(() => expect(chipNames()).toEqual(['设计稿.docx']));
    first.unmount();

    // Home has its own scope ('home') — the team's chip does not appear there.
    const home = homeUi();
    await waitFor(() => expect(homeSend()).toBeTruthy());
    expect(chipNames()).toEqual([]);
    home.unmount();

    // Another team has its own channel scope — no chips there either.
    localStorage.setItem('tellurion.currentTeam', 'physics');
    const other = teamUi();
    await findTeamAttach();
    expect(chipNames()).toEqual([]);
    other.unmount();

    // Back to the first team: the chip (and its token) is still there, and the token still sends.
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const calls: unknown[][] = [];
    const orig = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      calls.push(args);
      return orig(...args);
    });
    teamUi();
    fireEvent.click(await findTeamAttach());
    await waitFor(() => expect(teamAttach()).toBeTruthy());
    expect(chipNames()).toEqual(['设计稿.docx']);

    fireEvent.click(teamSend());
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]![6]).toEqual(['tok-1']);
    await waitFor(() => expect(chipNames()).toEqual([]));
  });

  it('TeamScreen: switching to the parallel view and back keeps the team channel chips; direct columns stay separate', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge } = fakeBridge([[ref('tok-team', '频道附件.docx')]]);
    setAttachmentBridge(bridge);
    const chat = teamUi();

    fireEvent.click(await findTeamAttach());
    await waitFor(() => expect(chipNames()).toEqual(['频道附件.docx']));
    chat.unmount();

    // Parallel view has no team-channel composer, only the direct threads (separate scopes).
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    const parallel = teamUi();
    const codex = await waitFor(() => screen.getByRole('region', { name: 'Codex' }));
    const claude = screen.getByRole('region', { name: 'Claude' });
    expect(chipNames(codex)).toEqual([]);
    expect(chipNames(claude)).toEqual([]);
    // The direct column has its own attach button for its own scope.
    bridge.pick = vi.fn(async () => ({ ok: true as const, data: [ref('tok-direct', '私聊附件.png')] }));
    fireEvent.click(within(codex).getAllByRole('button', { name: '附件' })[0]!);
    await waitFor(() => expect(chipNames(codex)).toEqual(['私聊附件.png']));
    expect(chipNames(claude)).toEqual([]);
    parallel.unmount();

    // Back to the chat view: the team channel chip is still there, the direct column's is not.
    localStorage.setItem('tellurion.teamView.tellurion', 'chat');
    teamUi();
    await findTeamAttach();
    expect(chipNames()).toEqual(['频道附件.docx']);
  });

  it('localStorage: records only { name, ext, size, kind } — no token, no path — and follow remove / send', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const { bridge, discarded } = fakeBridge([
      [ref('tok-1', '设计稿.docx', 3_400), ref('tok-2', '报价.xlsx', 12_000)],
    ]);
    setAttachmentBridge(bridge);
    teamUi();

    fireEvent.click(await findTeamAttach());
    await waitFor(() => expect(chipNames()).toEqual(['设计稿.docx', '报价.xlsx']));

    const key = attachmentRecordKey('ch-tellurion');
    const raw = localStorage.getItem(key)!;
    expect(raw).toBeTruthy();
    expect(raw).not.toContain('tok-1');
    expect(raw).not.toContain('token');
    expect(raw).not.toContain('path');
    expect(raw).not.toContain('\\\\');
    const records = storedRecords('ch-tellurion')!;
    expect(records).toEqual([
      { name: '设计稿.docx', ext: 'docx', size: 3_400, kind: 'office' },
      { name: '报价.xlsx', ext: 'xlsx', size: 12_000, kind: 'office' },
    ]);
    for (const record of records) expect(Object.keys(record).sort()).toEqual(['ext', 'kind', 'name', 'size']);

    // Removing a chip removes its record too.
    fireEvent.click(within(teamComposer()!).getByRole('button', { name: '移除 设计稿.docx' }));
    expect(discarded).toEqual(['tok-1']);
    expect(storedRecords('ch-tellurion')).toEqual([{ name: '报价.xlsx', ext: 'xlsx', size: 12_000, kind: 'office' }]);

    // A successful send clears the remaining record (and the store key).
    fireEvent.click(teamSend());
    await waitFor(() => expect(chipNames()).toEqual([]));
    expect(localStorage.getItem(key)).toBeNull();
    expect(discarded).toEqual(['tok-1']);
  });

  it('HomeScreen and TeamScreen scopes do not share a list, but each keeps its own across screens', async () => {
    const { bridge } = fakeBridge([[ref('tok-home', '首页附件.pdf', 5_000)], [ref('tok-team', '团队附件.docx')]]);
    setAttachmentBridge(bridge);
    localStorage.setItem('tellurion.currentTeam', 'tellurion');

    const home = homeUi();
    fireEvent.click(await findHomeAttach());
    await waitFor(() => expect(chipNames()).toEqual(['首页附件.pdf']));
    home.unmount();

    const team = teamUi();
    fireEvent.click(await findTeamAttach());
    await waitFor(() => expect(chipNames()).toEqual(['团队附件.docx']));
    team.unmount();

    homeUi();
    await waitFor(() => expect(homeSend()).toBeTruthy());
    expect(chipNames()).toEqual(['首页附件.pdf']);
    expect(storedRecords('home')).toEqual([{ name: '首页附件.pdf', ext: 'pdf', size: 5_000, kind: 'pdf' }]);
    expect(storedRecords('ch-tellurion')).toEqual([{ name: '团队附件.docx', ext: 'docx', size: 1024, kind: 'office' }]);
  });

  /* ---------------------------------------------------------------------- */
  /* 2. Token expiry                                                         */
  /* ---------------------------------------------------------------------- */

  it('controller: a token past the 30-minute TTL flips to expired, take() leaves it on screen and sends nothing', async () => {
    let clock = 1_000_000;
    const { bridge } = fakeBridge([[ref('tok-a', '旧附件.docx')]]);
    setAttachmentBridge(bridge);
    const att = createAttachmentDraftController({ scope: 'home', now: () => clock });
    await att.pick();
    expect(att.items).toHaveLength(1);
    expect(att.items[0]!.expired).toBe(false);

    clock += ATTACHMENT_TOKEN_TTL_MS - 1;
    att.refreshExpiry();
    expect(att.items[0]!.expired).toBe(false);

    clock += 1;
    att.refreshExpiry();
    expect(att.items[0]!.expired).toBe(true);
    expect(att.take()).toEqual([]);
    // The dead chip stays so the user sees 「已过期，重新选择」; it was not silently dropped.
    expect(att.items.map((i) => i.name)).toEqual(['旧附件.docx']);
    expect(att.items[0]!.expired).toBe(true);
    att.dispose();
  });

  it('controller: main refuses an expired token with UPLOAD_FAILED — handled as expiry; a fresh token keeps it a plain error', async () => {
    let clock = 1_000_000;
    const { bridge } = fakeBridge([[ref('tok-a', '旧附件.docx')], [ref('tok-b', '新附件.docx')]]);
    setAttachmentBridge(bridge);
    const att = createAttachmentDraftController({ scope: 'home', now: () => clock });
    await att.pick();
    // Fresh token: UPLOAD_FAILED is not expiry, the chip stays usable for a retry.
    expect(att.handleSendFailure('UPLOAD_FAILED')).toBe(false);
    expect(att.items[0]!.expired).toBe(false);
    expect(att.error).toBeNull();
    // Other error codes never flip anything either.
    expect(att.handleSendFailure('INTERNAL')).toBe(false);

    clock += ATTACHMENT_TOKEN_TTL_MS + 1;
    expect(att.handleSendFailure('UPLOAD_FAILED')).toBe(true);
    expect(att.items[0]!.expired).toBe(true);
    expect(att.error).toBe('EXPIRED');
    expect(attachmentErrorKey('EXPIRED')).toBe('attach.expired');
    att.dispose();
  });

  it('TeamScreen: when main says the token expired on send, the chip shows 已过期，重新选择 and clicking it re-opens the picker', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    let clock = 1_000_000;
    const att = attachmentDraftForTest('ch-tellurion', { now: () => clock });
    const { bridge } = fakeBridge([[ref('tok-old', '旧附件.docx')]]);
    setAttachmentBridge(bridge);
    await att.pick();
    vi.spyOn(svc, 'send').mockResolvedValue({ ok: false as const, code: 'UPLOAD_FAILED' } as never);
    teamUi();

    await findTeamAttach();
    expect(chipNames()).toEqual(['旧附件.docx']);
    fireEvent.change(teamBox(), { target: { value: '半小时前的附件' } });

    // 30 minutes pass, then the send is refused by main (UPLOAD_FAILED = token not in the stash any more).
    clock += ATTACHMENT_TOKEN_TTL_MS + 1;
    fireEvent.click(teamSend());

    const expiredChip = await waitFor(() => {
      const chip = document.querySelector('.team-composer .att-chip-expired');
      expect(chip).toBeTruthy();
      return chip as HTMLElement;
    });
    // The chip's size line is replaced by 「已过期，重新选择」 (it is the repick button).
    expect(within(expiredChip).getByRole('button', { name: '已过期，重新选择' })).toBeTruthy();
    expect(within(expiredChip).queryByText('1.0 KB')).toBeNull();
    // The composer error line says the same plainly instead of the generic send failure.
    expect(within(document.querySelector('.team-composer') as HTMLElement).getAllByText('已过期，重新选择').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('没发出去，字还在，可以再发一次')).toBeNull();

    // Draft is kept; the refused attempt did carry the token, but the next attempt leaves the expired token out.
    expect(teamBox().value).toBe('半小时前的附件');
    expect(vi.mocked(svc.send)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(svc.send).mock.calls[0]![6]).toEqual(['tok-old']);
    // After a failure the button reads 重新发送; the retry leaves the expired token out entirely.
    fireEvent.click(teamSend(/发送/));
    await waitFor(() => expect(vi.mocked(svc.send)).toHaveBeenCalledTimes(2));
    expect(vi.mocked(svc.send).mock.calls[1]![6] ?? null).toBeNull();
    expect(chipNames()).toEqual(['旧附件.docx']);

    // Clicking 「已过期，重新选择」 drops the dead token and opens the native picker (queue empty → CANCELLED).
    fireEvent.click(within(document.querySelector('.team-composer .att-chip-expired') as HTMLElement).getByRole('button', { name: '已过期，重新选择' }));
    await waitFor(() => expect(bridge.pick).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(chipNames()).toEqual([]));
  });

  /* ---------------------------------------------------------------------- */
  /* 3. App restart (plan B): notice + re-pick matching + dismiss            */
  /* ---------------------------------------------------------------------- */

  it('reopen: a stored record with no chip shows 「上次有 N 个附件没送出」 with 3 names + 还有 N 个, and opens no dialog', async () => {
    const files = [
      ref('tok-1', '报告.docx', 3_400),
      ref('tok-2', '表格.xlsx', 12_000),
      ref('tok-3', '设计稿.png', 8_000),
      ref('tok-4', '笔记.md', 640),
    ];
    const { bridge } = fakeBridge([files]);
    setAttachmentBridge(bridge);
    const first = homeUi();
    fireEvent.click(await findHomeAttach());
    await waitFor(() => expect(chipNames()).toHaveLength(4));
    expect(bridge.pick).toHaveBeenCalledTimes(1);
    first.unmount();

    // Close the app: the module store is gone, localStorage stays.
    resetAttachmentDrafts();
    expect(storedRecords('home')).toHaveLength(4);

    const reopened = homeUi();
    const notice = await waitFor(() => {
      const el = document.querySelector('.att-unsent');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(within(notice).getByText('上次有 4 个附件没送出')).toBeTruthy();
    expect(within(notice).queryByText('报告.docx')).toBeTruthy();
    expect(within(notice).queryByText('表格.xlsx')).toBeTruthy();
    expect(within(notice).queryByText('设计稿.png')).toBeTruthy();
    // Only three names are shown; the rest is 「还有 N 个」.
    expect(within(notice).queryByText('笔记.md')).toBeNull();
    expect(within(notice).getByText('还有 1 个')).toBeTruthy();
    // Fixed button labels.
    expect(within(notice).getByRole('button', { name: '重新选择' })).toBeTruthy();
    expect(within(notice).getByRole('button', { name: '不用了' })).toBeTruthy();
    // No auto-open: the picker was not called again just by opening the composer.
    expect(bridge.pick).toHaveBeenCalledTimes(1);
    expect(chipNames()).toEqual([]);
    expect(within(notice).queryByRole('button', { name: /移除/ })).toBeNull();
    reopened.unmount();
  });

  it('reopen: re-picking matches by name + size only — matched ones leave the notice, all matched → notice gone', async () => {
    const { bridge } = fakeBridge([
      [ref('tok-a', '报告.docx', 3_400), ref('tok-b', '表格.xlsx', 12_000)],
      // Same name, different size: must NOT count as the same file.
      [ref('tok-c', '报告.docx', 9_999)],
      // Real matches from the picker (new tokens, same name + size).
      [ref('tok-a2', '报告.docx', 3_400)],
      [ref('tok-b2', '表格.xlsx', 12_000)],
    ]);
    setAttachmentBridge(bridge);
    const first = homeUi();
    fireEvent.click(await findHomeAttach());
    await waitFor(() => expect(chipNames()).toEqual(['报告.docx', '表格.xlsx']));
    first.unmount();
    resetAttachmentDrafts();

    homeUi();
    const notice = () => document.querySelector('.att-unsent') as HTMLElement | null;
    await waitFor(() => expect(notice()).toBeTruthy());
    expect(within(notice()!).getByText('上次有 2 个附件没送出')).toBeTruthy();

    // 1) Wrong size: a chip is added, but the notice still counts both old records.
    fireEvent.click(within(notice()!).getByRole('button', { name: '重新选择' }));
    await waitFor(() => expect(chipNames()).toEqual(['报告.docx']));
    expect(within(notice()!).getByText('上次有 2 个附件没送出')).toBeTruthy();
    expect(within(notice()!).queryByText('表格.xlsx')).toBeTruthy();

    // 2) Matching 报告.docx (3_400) leaves the notice; only 表格.xlsx remains.
    fireEvent.click(within(notice()!).getByRole('button', { name: '重新选择' }));
    await waitFor(() => expect(chipNames()).toEqual(['报告.docx', '报告.docx']));
    await waitFor(() => expect(within(notice()!).getByText('上次有 1 个附件没送出')).toBeTruthy());
    expect(within(notice()!).queryByText('表格.xlsx')).toBeTruthy();
    expect(within(notice()!).queryByText('报告.docx')).toBeNull();

    // 3) Matching 表格.xlsx clears the last record — the notice disappears.
    fireEvent.click(within(notice()!).getByRole('button', { name: '重新选择' }));
    await waitFor(() => expect(chipNames()).toEqual(['报告.docx', '报告.docx', '表格.xlsx']));
    await waitFor(() => expect(notice()).toBeNull());
  });

  it('reopen: 「不用了」 clears the notice and its stored records; reopening again shows nothing', async () => {
    const { bridge, discarded } = fakeBridge([[ref('tok-a', '上次的.docx', 2_000)]]);
    setAttachmentBridge(bridge);
    const first = homeUi();
    fireEvent.click(await findHomeAttach());
    await waitFor(() => expect(chipNames()).toEqual(['上次的.docx']));
    first.unmount();
    resetAttachmentDrafts();

    const reopened = homeUi();
    const notice = await waitFor(() => {
      const el = document.querySelector('.att-unsent');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    fireEvent.click(within(notice).getByRole('button', { name: '不用了' }));
    expect(document.querySelector('.att-unsent')).toBeNull();
    expect(localStorage.getItem(attachmentRecordKey('home'))).toBeNull();
    expect(discarded).toEqual([]);
    expect(bridge.pick).toHaveBeenCalledTimes(1);
    reopened.unmount();

    resetAttachmentDrafts();
    homeUi();
    await waitFor(() => expect(homeSend()).toBeTruthy());
    expect(document.querySelector('.att-unsent')).toBeNull();
  });

  /* ---------------------------------------------------------------------- */
  /* 4. New team from home with attachments: two steps, retry never duplicates */
  /* ---------------------------------------------------------------------- */

  it('HomeScreen: team created but first message fails — says which step failed, keeps draft + attachments; retry reuses the team and the requestId', async () => {
    const { bridge, discarded } = fakeBridge([[ref('tok-home', '首页附件.docx')]]);
    setAttachmentBridge(bridge);
    const createCalls: Array<Record<string, unknown>> = [];
    const origCreate = svc.createTeam.bind(svc);
    vi.spyOn(svc, 'createTeam').mockImplementation((request) => {
      createCalls.push(request as unknown as Record<string, unknown>);
      return origCreate(request);
    });
    const sendCalls: Array<{ requestId: string; tokens: string[] | null | undefined }> = [];
    const origSend = svc.send.bind(svc);
    let failOnce = true;
    vi.spyOn(svc, 'send').mockImplementation((ch, requestId, text, rev, recips, replyToId, tokens) => {
      sendCalls.push({ requestId, tokens });
      if (failOnce) {
        failOnce = false;
        return Promise.resolve({ ok: false as const, code: 'INTERNAL' } as never);
      }
      return origSend(ch, requestId, text, rev, recips, replyToId, tokens);
    });
    const teamsBefore = svc.channelList.filter((c) => c.kind === 'team').length;

    homeUi();
    fireEvent.click(await findHomeAttach());
    await waitFor(() => expect(chipNames()).toEqual(['首页附件.docx']));
    fireEvent.change(homeBox(), { target: { value: '新团队第一则' } });
    fireEvent.click(homeSend());

    expect(await screen.findByText(/团队建好了，但第一则消息没送出/)).toBeTruthy();
    // The team exists now (one, not two), but the composer still holds the draft and the chip.
    expect(createCalls).toHaveLength(1);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]!.requestId).toBe(createCalls[0]!.requestId);
    expect(sendCalls[0]!.tokens).toEqual(['tok-home']);
    expect(svc.channelList.filter((c) => c.kind === 'team').length).toBe(teamsBefore + 1);
    expect(chipNames()).toEqual(['首页附件.docx']);
    expect(homeBox().value).toBe('新团队第一则');
    expect(discarded).toEqual([]);

    // Retry: the team created by the first attempt is reused (createTeam is not called again),
    // and the message goes out with the same requestId and the same token.
    fireEvent.click(homeSend());
    await waitFor(() => expect(sendCalls).toHaveLength(2));
    expect(createCalls).toHaveLength(1);
    expect(svc.channelList.filter((c) => c.kind === 'team').length).toBe(teamsBefore + 1);
    expect(sendCalls[1]!.requestId).toBe(sendCalls[0]!.requestId);
    expect(sendCalls[1]!.tokens).toEqual(['tok-home']);
    await waitFor(() => expect(chipNames()).toEqual([]));
  });

  it('HomeScreen: team creation step fails — says the team was not created, keeps draft + attachments, sends nothing, retry works', async () => {
    const { bridge } = fakeBridge([[ref('tok-home', '首页附件.docx')]]);
    setAttachmentBridge(bridge);
    const origCreate = svc.createTeam.bind(svc);
    let failOnce = true;
    const createSpy = vi.spyOn(svc, 'createTeam').mockImplementation((request) => {
      if (failOnce) {
        failOnce = false;
        return Promise.resolve({ ok: false as const, code: 'INTERNAL' } as never);
      }
      return origCreate(request);
    });
    const sendSpy = vi.spyOn(svc, 'send');
    const teamsBefore = svc.channelList.filter((c) => c.kind === 'team').length;

    homeUi();
    fireEvent.click(await findHomeAttach());
    await waitFor(() => expect(chipNames()).toEqual(['首页附件.docx']));
    fireEvent.change(homeBox(), { target: { value: '新团队第一则' } });
    fireEvent.click(homeSend());

    expect(await screen.findByText(/团队没建成/)).toBeTruthy();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(svc.channelList.filter((c) => c.kind === 'team').length).toBe(teamsBefore);
    expect(chipNames()).toEqual(['首页附件.docx']);
    expect(homeBox().value).toBe('新团队第一则');

    // Retry after the team step recovers: both steps happen now.
    fireEvent.click(homeSend());
    await waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1));
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(svc.channelList.filter((c) => c.kind === 'team').length).toBe(teamsBefore + 1);
    await waitFor(() => expect(chipNames()).toEqual([]));
  });
});

/** The shared per-scope controller for tests that need to control its clock. */
function attachmentDraftForTest(scope: string, options: { now: () => number }) {
  return attachmentDraftFor(scope, options);
}
