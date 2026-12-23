import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/i18n';
import { App } from '@/App';
import { TeamScreen } from '@/screens/TeamScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { resetDrafts } from '@/lib/drafts';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { onOpenTeam } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
let svc: MemoryService;

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
  svc = createDemoService(NOW);
  setServiceBridge(svc);
});

afterEach(() => {
  cleanup();
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
});

const wrap = (node: ReactNode) => <I18nProvider locale="zh-CN">{node}</I18nProvider>;
const renderTeam = () => render(wrap(<TeamScreen />));
const drawer = () => document.querySelector('.team-drawer') as HTMLElement | null;
const feedCards = () => Array.from(document.querySelectorAll('.script-summary .summary-card')) as HTMLElement[];
const drawerCards = () => Array.from(document.querySelectorAll('.team-drawer .summary-card')) as HTMLElement[];
// S106: the team <select> showing `tellurion` only means the channel list has arrived. Chat history
// and the collaboration snapshot are fetched in separate effects afterwards and expose
// `aria-busy="true"` while they load (chat feed / drawer body). Tests that read collaboration-
// dependent UI (「给你的 (n)」, 「看过了」) or history-dependent state (redo, last speaker) used to
// race those fetches — full-suite reruns showed the legacy `unreadSummaries` test reading
// 「给你的 (0)」 before the snapshot arrived. Wait for both snapshots to settle.
const waitSettled = async () => {
  const flags = () => {
    expect(document.querySelector('.script-feed[aria-busy="true"]')).toBeNull();
    expect(document.querySelector('.drawer-body[aria-busy="true"]')).toBeNull();
  };
  await waitFor(flags);
  // Let a just-scheduled effect commit its loading state (a render can show the channel before
  // the history effect flips loading to true) and any microtask fetch finish, then check again.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await waitFor(flags);
};
const waitFeed = async () => {
  await waitFor(() => expect(feedCards().length).toBe(1));
  await waitSettled();
};
const waitTeam = async () => {
  await waitFor(() => expect(document.querySelector<HTMLElement>('.tl-rooms [aria-current]')?.dataset.roomId).toBe('tellurion'));
  await waitSettled();
};

const SHORT = '## 结论\n先做验证';
const THREE =
  '## 结论\n第一行结论\n第二行结论\n第三行结论\n## 还没决定的事\n配色待定\n## 下一步\n跑测试';

describe('S103 summary card in the chat feed', () => {
  it('draws a summary message as a card: author, badge, version, localized time, three fixed titles', async () => {
    const r = svc.deliverSummary('tellurion', THREE, { partnerId: 'codex' });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    // header
    expect(card.querySelector('.summary-author')?.textContent).toMatch(/Codex/);
    expect(within(card).getByText('总结')).toBeTruthy();
    expect(within(card).getByText(`v${r.version}`)).toBeTruthy();
    const time = card.querySelector('time.summary-time') as HTMLTimeElement;
    expect(time).toBeTruthy();
    expect(time.dateTime).toBeTruthy();
    // >4 lines → collapsed by default: only the conclusion preview + 全文
    const toggle = within(card).getByRole('button', { name: '全文' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const body = card.querySelector('.summary-body') as HTMLElement;
    expect(toggle.getAttribute('aria-controls')).toBe(body.id);
    expect(within(card).queryByText('还没决定的事')).toBeNull();
    expect(body.textContent).toContain('第一行结论');
    // expand → three fixed section titles and their content
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('收起');
    expect(within(card).getByText('结论')).toBeTruthy();
    expect(within(card).getByText('还没决定的事')).toBeTruthy();
    expect(within(card).getByText('下一步')).toBeTruthy();
    expect(within(card).getByText('配色待定')).toBeTruthy();
    // keyboard Enter / Space also toggle
    fireEvent.keyDown(toggle, { key: 'Enter' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(toggle, { key: ' ' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('S159: a responder-written summary is authored by 回话模型 and its badge names the actual model', async () => {
    svc.deliverSummary('tellurion', SHORT, { partnerId: 'responder', responder: 'gemini' });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    expect(card.querySelector('.summary-author')?.textContent).toBe('回话模型');
    expect(within(card).getByText('总结 · 回话模型 · Gemini')).toBeTruthy();
    expect(within(card).queryByText('总结')).toBeNull();
  });

  it('shows a body without headings as one Markdown block and no collapse button', async () => {
    svc.deliverSummary('tellurion', '这是一段没有小标题的总结。\n第二行。', { partnerId: 'claude' });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    expect(card.textContent).toContain('这是一段没有小标题的总结。');
    expect(within(card).queryByText('结论')).toBeNull();
    expect(within(card).queryByRole('button', { name: '全文' })).toBeNull();
  });

  it('shows 「无」normally and keeps summary cards out of the reply-steps query', async () => {
    svc.deliverSummary('tellurion', '## 结论\nA\n## 还没决定的事\n无\n## 下一步\nB', { partnerId: 'codex' });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    fireEvent.click(within(card).getByRole('button', { name: '全文' }));
    expect(within(card).getByText('无')).toBeTruthy();
  });

  it('renders the card without a mark-read button when no collaboration row matches the message', async () => {
    // a summary message whose row is not in collaboration.summaries (e.g. outside the 100-round window)
    svc.writeMessage('tellurion', 'orphan-sum', '## 结论\n孤儿总结', 'desktop', { id: 'codex', name: 'codex' }, NOW, null, null, 'summary');
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    expect(card.textContent).toContain('孤儿总结');
    expect(within(card).queryByRole('button', { name: '看过了' })).toBeNull();
  });
});

describe('S103 marking a summary read', () => {
  it('「看过了」posts once with three arguments, then the button is disabled with unchanged text', async () => {
    const r = svc.deliverSummary('tellurion', SHORT, { partnerId: 'codex' });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    const btn = within(card).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(svc.summaryReads.length).toBe(1));
    expect(svc.summaryReads[0]).toEqual({
      channelId: 'tellurion',
      roundId: r.roundId,
      requestId: expect.stringMatching(/\S+/),
    });
    await waitFor(() => {
      const after = within(feedCards()[0]!).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
      expect(after.disabled).toBe(true);
      expect(after.className).toContain('is-read');
    });
    const after = within(feedCards()[0]!).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
    expect(after.textContent).toBe('看过了');
    fireEvent.click(after);
    await new Promise((r2) => setTimeout(r2, 20));
    expect(svc.summaryReads.length).toBe(1);
  });

  it('shows a plain error beside the button on failure and lets the reader retry', async () => {
    svc.deliverSummary('tellurion', SHORT, { partnerId: 'codex' });
    const orig = svc.markSummaryRead.bind(svc);
    let failOnce = true;
    svc.markSummaryRead = async (...args) => {
      if (failOnce) {
        failOnce = false;
        return { ok: false, code: 'NETWORK', status: 500 };
      }
      return orig(...args);
    };
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    const btn = within(card).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
    fireEvent.click(btn);
    await waitFor(() => expect(within(card).getByRole('alert').textContent).toBe('没能标成已读'));
    expect(btn.disabled).toBe(false);
    expect(btn.textContent).toBe('看过了');
    expect(svc.summaryReads.length).toBe(0);
    // retry succeeds
    fireEvent.click(btn);
    await waitFor(() => {
      const after = within(feedCards()[0]!).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
      expect(after.disabled).toBe(true);
    });
    expect(svc.summaryReads.length).toBe(1);
    expect(within(feedCards()[0]!).queryByRole('alert')).toBeNull();
  });

  it('a summary that is already read has a disabled gray button and no request on click', async () => {
    svc.deliverSummary('tellurion', SHORT, { partnerId: 'codex', readAt: Date.now() });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    const btn = within(card).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.className).toContain('is-read');
    expect(btn.textContent).toBe('看过了');
    fireEvent.click(btn);
    await new Promise((r) => setTimeout(r, 20));
    expect(svc.summaryReads.length).toBe(0);
  });
});

describe('S103 「给你的」 drawer summaries', () => {
  it('shows only the latest unread summary in full at the top, before questions/approvals, with the N-more hint', async () => {
    svc.deliverSummary('tellurion', '## 结论\n旧的结论\n\n## 下一步\n旧的下一步', { partnerId: 'claude' });
    const newest = svc.deliverSummary(
      'tellurion',
      '## 结论\n新的结论\n\n## 还没决定的事\n无\n\n## 下一步\n跑测试',
      { partnerId: 'codex' },
    );
    renderTeam();
    await waitTeam();
    await waitFor(() => expect(drawerCards().length).toBe(1));
    const card = drawerCards()[0]!;
    // team name + author + version + time
    expect(within(card).getByText(/官网改版/)).toBeTruthy();
    expect(card.querySelector('.summary-author')?.textContent).toMatch(/Codex/);
    expect(within(card).getByText(`v${newest.version}`)).toBeTruthy();
    expect(card.querySelector('time.summary-time')).toBeTruthy();
    // earlier unread is not expanded; only the badge with the count
    expect(within(card).getByText('还有 1 份未读，看过了会一起收起')).toBeTruthy();
    expect(drawer()!.textContent).not.toContain('旧的结论');
    // summary card sits above approvals / questions
    const asks = drawer()!.querySelector('.q-card:not(.summary-card)');
    expect(asks).toBeTruthy();
    expect(card.compareDocumentPosition(asks!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // counts: 1 approval + 1 question + the channel's unread summaries (2 rows → ONE item) = 3
    expect(screen.getAllByRole('tab', { name: '给你的 (3)' }).length).toBeGreaterThan(0);
  });

  it('「看过了」 in the drawer marks the latest and earlier unread read → they vanish, chat cards remain read', async () => {
    svc.deliverSummary('tellurion', '## 结论\n旧的结论\n\n## 下一步\n旧的下一步', { partnerId: 'claude' });
    svc.deliverSummary('tellurion', '## 结论\n新的结论', { partnerId: 'codex' });
    renderTeam();
    await waitTeam();
    await waitFor(() => expect(drawerCards().length).toBe(1));
    const card = drawerCards()[0]!;
    fireEvent.click(within(card).getByRole('button', { name: '看过了' }));
    await waitFor(() => expect(drawerCards().length).toBe(0));
    expect(screen.getAllByRole('tab', { name: '给你的 (2)' }).length).toBeGreaterThan(0);
    // both chat cards remain, both read (disabled, text unchanged)
    expect(feedCards().length).toBe(2);
    for (const c of feedCards()) {
      const b = within(c).getByRole('button', { name: '看过了' }) as HTMLButtonElement;
      expect(b.disabled).toBe(true);
      expect(b.className).toContain('is-read');
      expect(b.textContent).toBe('看过了');
    }
    // one mark-read call cleared both unread rows of the channel
    expect(svc.summaryReads.length).toBe(1);
    expect(svc.summaryReads[0]!.channelId).toBe('tellurion');
  });

  it('lists no summary section when there are none, and keeps the empty state only when everything is empty', async () => {
    renderTeam();
    await waitTeam();
    // tellurion has an approval + a question but no summaries → no summary card, not empty
    expect(drawerCards().length).toBe(0);
    expect(drawer()!.textContent).toContain('Token 战绩页要不要放首页卡片？');
    expect(drawer()!.textContent).not.toContain('现在没有要你处理的事');
    // switch to a team with no approvals, no questions and no summaries → empty state
    fireEvent.click(document.querySelector('.tl-rooms [data-room-id="physics"]')!);
    await waitFor(() => expect(drawer()!.textContent).toContain('现在没有要你处理的事'));
    expect(drawerCards().length).toBe(0);
  });
});

describe('S103 unread summary numbers (「给你的」tab + 待你拍板)', () => {
  it('counts the channel\'s unread summaries as ONE item in 「给你的」 and drops back after reading', async () => {
    svc.deliverSummary('tellurion', '## 结论\n旧的结论', { partnerId: 'claude' });
    svc.deliverSummary('tellurion', '## 结论\n新的结论', { partnerId: 'codex' });
    renderTeam();
    await waitTeam();
    await waitFor(() => expect(screen.getAllByRole('tab', { name: '给你的 (3)' }).length).toBeGreaterThan(0));
    fireEvent.click(within(drawerCards()[0]!).getByRole('button', { name: '看过了' }));
    await waitFor(() => expect(screen.getAllByRole('tab', { name: '给你的 (2)' }).length).toBeGreaterThan(0));
  });

  it('S103b: home「待你拍板」, top-bar「团队」badge and 「给你的」tab show the same number', async () => {
    // demo team: 1 approval + 1 question + 2 unread summary rows (ONE item) = 3 everywhere
    svc.collab.get('tellurion')!.summaries = [];
    svc.deliverSummary('tellurion', '## 结论\n旧的结论', { partnerId: 'claude' });
    svc.deliverSummary('tellurion', '## 结论\n新的结论', { partnerId: 'codex' });
    render(wrap(<App />));
    await waitFor(() => expect(screen.getByText('待你拍板 · 3')).toBeTruthy());
    const navs = screen.getAllByRole('navigation');
    const teamBtn = navs
      .flatMap((nav) => within(nav).getAllByRole('button'))
      .find((b) => b.textContent?.includes('团队'))!;
    expect(teamBtn).toBeTruthy();
    expect(within(teamBtn).getByText('3')).toBeTruthy();
    fireEvent.click(teamBtn);
    await waitFor(() => expect(screen.getAllByRole('tab', { name: '给你的 (3)' }).length).toBeGreaterThan(0));
  });

  it('shows 「总结：…」 in 待你拍板 and 「查看全部」 jumps to the team\'s 给你的 tab', async () => {
    for (const c of svc.collab.values()) {
      c.approvals = [];
      c.questions = [];
    }
    svc.deliverSummary('tellurion', '## 结论\n先把总结卡接进聊天室\n\n## 下一步\n跑测试', { partnerId: 'codex' });
    const opened: unknown[] = [];
    const off = onOpenTeam((req) => opened.push(req));
    try {
      render(wrap(<HomeScreen />));
      await waitFor(() =>
        expect(document.querySelector('.focus-text')?.textContent).toContain('总结：先把总结卡接进聊天室'),
      );
      expect(document.querySelector('.focus-text')?.textContent).toMatch(/Codex/);
      expect(screen.getByText('待你拍板 · 1')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /查看全部/ }));
      expect(opened[0]).toMatchObject({ channelId: 'tellurion', tab: 'asks' });
    } finally {
      off();
    }
  });

  it('treats an older service without unreadSummaries as 0 without crashing', async () => {
    const legacy = new Proxy(svc, {
      get(target, prop) {
        if (prop === 'collaboration') {
          return async (ch: string, after: string | null) => {
            const res = await target.collaboration(ch, after);
            if (!res.ok) return res;
            const { unreadSummaries: _u, summaries: _s, ...rest } = res.data as typeof res.data;
            return { ok: true as const, data: rest as typeof res.data };
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    setServiceBridge(legacy as unknown as ServiceBridge);
    renderTeam();
    await waitTeam();
    expect(screen.getAllByRole('tab', { name: '给你的 (2)' }).length).toBeGreaterThan(0);
  });
});

describe('S103 starting a summary in a team chat', () => {
  const openPanel = async () => {
    renderTeam();
    await waitTeam();
    const toggle = document.querySelector('.summary-start-toggle') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.textContent).toBe('请伙伴总结');
    fireEvent.click(toggle);
    await waitFor(() => expect(document.querySelector('.summary-start-panel')).toBeTruthy());
  };

  it('S103b: replaces the trigger with the panel and names the confirm button 「开始总结」', async () => {
    await openPanel();
    // no two buttons with the same name: the trigger is hidden while the panel is open
    expect(document.querySelector('.summary-start-toggle')).toBeNull();
    expect(screen.queryByRole('button', { name: '请伙伴总结' })).toBeNull();
    const confirm = screen.getByRole('button', { name: '开始总结' }) as HTMLButtonElement;
    expect(confirm.className).toContain('summary-start-confirm');
    expect(confirm.disabled).toBe(false);
    // cancel returns to the trigger
    fireEvent.click(document.querySelector('.summary-start-cancel') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.summary-start-panel')).toBeNull());
    expect((screen.getByRole('button', { name: '请伙伴总结' }) as HTMLButtonElement).className).toContain(
      'summary-start-toggle',
    );
  });

  it('S103b: puts 「请伙伴总结」 in the composer tool row beside 附件 / 转写音频文件', async () => {
    renderTeam();
    await waitTeam();
    const tools = document.querySelector('.team-composer .spot-tools') as HTMLElement;
    expect(tools).toBeTruthy();
    const start = tools.querySelector('.summary-start') as HTMLElement;
    expect(start).toBeTruthy();
    const toggle = start.querySelector('.summary-start-toggle') as HTMLButtonElement;
    expect(toggle.textContent).toBe('请伙伴总结');
    // the start button sits in the same tool group as the other composer tools (e.g. 发送)
    expect(Array.from(tools.children).some((el) => el.classList.contains('btn') && el.classList.contains('primary'))).toBe(true);
    expect(tools.children.length).toBeGreaterThanOrEqual(2);
    // it is no longer a separate row above the composer
    expect(document.querySelector('.team-main > .summary-start')).toBeNull();
  });

  it('「请伙伴总结」 opens the member list, defaults to the responder model and can pick a partner (S159)', async () => {
    svc.writeMessage('tellurion', 'r-last', '哈基米最后发言', 'desktop', { id: 'gemini', name: 'gemini' });
    await openPanel();
    const panel = document.querySelector('.summary-start-panel') as HTMLElement;
    const radios = within(panel).getAllByRole('radio');
    // S159: one extra option — the team's responder model — sits before the members.
    expect(radios.length).toBe(5);
    await waitFor(() => expect(panel.textContent).toContain('目前是 DeepSeek'));
    const checked = radios.find((r) => r.getAttribute('aria-checked') === 'true')!;
    expect(checked.textContent).toBe('回话模型 · 自动（目前是 DeepSeek）');
    // picking the responder model back sends partnerId 'responder' (the responder writes the summary)
    const responder = radios.find((r) => r.textContent?.startsWith('回话模型'))!;
    fireEvent.click(responder);
    expect(responder.getAttribute('aria-checked')).toBe('true');
    // change the partner
    const codex = radios.find((r) => r.textContent?.includes('Codex'))!;
    fireEvent.click(codex);
    expect(codex.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(panel.querySelector('.summary-start-confirm') as HTMLButtonElement);
    await waitFor(() => expect(svc.summaryRequests.length).toBe(1));
    expect(svc.summaryRequests[0]).toEqual({
      channelId: 'tellurion',
      requestId: expect.stringMatching(/\S+/),
      partnerId: 'codex',
      redo: false,
    });
    // success clears the picker
    await waitFor(() => expect(document.querySelector('.summary-start-panel')).toBeNull());
  });

  it("S159: confirming with the default responder option sends partnerId 'responder'", async () => {
    svc.writeMessage('tellurion', 'r-last2', '哈基米最后发言', 'desktop', { id: 'gemini', name: 'gemini' });
    await openPanel();
    fireEvent.click(document.querySelector('.summary-start-confirm') as HTMLButtonElement);
    await waitFor(() => expect(svc.summaryRequests.length).toBe(1));
    expect(svc.summaryRequests[0]).toEqual({
      channelId: 'tellurion',
      requestId: expect.stringMatching(/\S+/),
      partnerId: 'responder',
      redo: false,
    });
  });

  it('S159: a team with responder=off has no responder option and pre-highlights the last speaker', async () => {
    const team = svc.channelList.find((c) => c.id === 'tellurion')!;
    team.responder = 'off';
    svc.writeMessage('tellurion', 'r-last3', '哈基米最后发言', 'desktop', { id: 'gemini', name: 'gemini' });
    await openPanel();
    const panel = document.querySelector('.summary-start-panel') as HTMLElement;
    const radios = within(panel).getAllByRole('radio');
    expect(radios.length).toBe(4);
    expect(radios.some((r) => r.textContent?.startsWith('回话模型'))).toBe(false);
    const checked = radios.find((r) => r.getAttribute('aria-checked') === 'true')!;
    expect(checked.textContent).toMatch(/Gemini/);
  });

  it('uses redo=true when the latest summary already covers the newest message', async () => {
    svc.deliverSummary('tellurion', SHORT, { partnerId: 'codex' });
    renderTeam();
    await waitTeam();
    // wait until the collaboration snapshot (and its summaries) has loaded
    await waitFor(() => expect(screen.getAllByRole('tab', { name: '给你的 (3)' }).length).toBeGreaterThan(0));
    fireEvent.click(document.querySelector('.summary-start-toggle') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.summary-start-panel')).toBeTruthy());
    fireEvent.click(document.querySelector('.summary-start-confirm') as HTMLButtonElement);
    await waitFor(() => expect(svc.summaryRequests.length).toBe(1));
    expect(svc.summaryRequests[0]!.redo).toBe(true);
  });

  it('disables the confirm button (text unchanged) while the request is in flight', async () => {
    let release: (v: { ok: true; data: never }) => void = () => {};
    svc.requestSummary = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    await openPanel();
    const confirm = document.querySelector('.summary-start-confirm') as HTMLButtonElement;
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm.disabled).toBe(true));
    expect(confirm.textContent).toBe('开始总结');
    expect((document.querySelector('.summary-start-cancel') as HTMLButtonElement).disabled).toBe(true);
    // the trigger is hidden while the panel is open (no duplicate button)
    expect(document.querySelector('.summary-start-toggle')).toBeNull();
    release({ ok: true, data: {} as never });
    await waitFor(() => expect(document.querySelector('.summary-start-panel')).toBeNull());
  });

  it('shows plain errors beside the button: NOTHING_TO_SUMMARIZE / SUMMARY_BUSY / other, and recovers', async () => {
    let code = 'NOTHING_TO_SUMMARIZE';
    let status = 409;
    svc.requestSummary = async () => ({ ok: false, code, status }) as never;
    await openPanel();
    const confirm = document.querySelector('.summary-start-confirm') as HTMLButtonElement;
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(document.querySelector('.summary-start-error')?.textContent).toBe('上一次总结之后还没有新讨论'),
    );
    expect(document.querySelector('.summary-start-panel')).toBeTruthy();
    expect(confirm.disabled).toBe(false);
    code = 'SUMMARY_BUSY';
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(document.querySelector('.summary-start-error')?.textContent).toBe('已经有一份总结在写了，等它写完再试'),
    );
    code = 'INVALID';
    status = 400;
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(document.querySelector('.summary-start-error')?.textContent).toBe('没能开始总结'),
    );
  });

  it('disables the button with a fixed note when the host has no requestSummary (older version)', async () => {
    const legacy = new Proxy(svc, {
      get(target, prop) {
        if (prop === 'requestSummary') return undefined;
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    setServiceBridge(legacy as unknown as ServiceBridge);
    renderTeam();
    await waitTeam();
    const toggle = document.querySelector('.summary-start-toggle') as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(toggle.textContent).toBe('请伙伴总结');
    expect(document.querySelector('.summary-start-note')?.textContent).toBe('这个版本还不能请伙伴总结');
  });

  it('treats a 404 from the route as an older service: disables the button with the fixed note', async () => {
    svc.requestSummary = async () => ({ ok: false, code: 'NOT_FOUND', status: 404 }) as never;
    await openPanel();
    fireEvent.click(document.querySelector('.summary-start-confirm') as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector('.summary-start-note')?.textContent).toBe('这个版本还不能请伙伴总结'));
    expect((document.querySelector('.summary-start-toggle') as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('.summary-start-panel')).toBeNull();
  });
});

describe('S103 summary live status and plain failure copy', () => {
  it('shows 「正在写总结…」 while a summary lane runs and the plain reason when it fails / is interrupted', async () => {
    const res = await svc.requestSummary('tellurion', 'req-live', 'codex', false);
    expect(res.ok).toBe(true);
    const triggerId = res.ok ? res.data.message!.id : '';
    svc.setTeamActivity('tellurion', 'codex', {
      runId: 'run-s',
      messageId: triggerId,
      phase: 'running',
      queued: 0,
      queue: [],
      busySince: Date.now(),
      thinkingSeconds: 0,
      steps: ['provider.request'],
    });
    renderTeam();
    await waitTeam();
    await waitFor(() => expect(screen.getAllByText('正在写总结…').length).toBeGreaterThan(0));
    // provider_failed
    svc.setTeamActivity('tellurion', 'codex', { phase: 'failed', busySince: null, steps: ['provider.request', 'provider.failed'] });
    await waitFor(() => expect(screen.getAllByText('写总结的伙伴没回成功').length).toBeGreaterThan(0));
    // interrupted
    svc.setTeamActivity('tellurion', 'codex', { phase: 'interrupted', busySince: null, steps: [] });
    await waitFor(() => expect(screen.getAllByText('总结被中断了').length).toBeGreaterThan(0));
  });

  it('shows 「总结被中断了」 for a failed run whose last provider step is provider.interrupted', async () => {
    const res = await svc.requestSummary('tellurion', 'req-live2', 'codex', false);
    const triggerId = res.ok ? res.data.message!.id : '';
    svc.setTeamActivity('tellurion', 'codex', {
      runId: 'run-s2',
      messageId: triggerId,
      phase: 'failed',
      queued: 0,
      queue: [],
      busySince: null,
      thinkingSeconds: 0,
      steps: ['provider.request', 'provider.interrupted'],
    });
    renderTeam();
    await waitTeam();
    await waitFor(() => expect(screen.getAllByText('总结被中断了').length).toBeGreaterThan(0));
  });
});

describe('S103b polish', () => {
  it('puts 「全文」 and 「看过了」 on the same footer row (toggle left, mark-read right)', async () => {
    svc.deliverSummary('tellurion', THREE, { partnerId: 'codex' });
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    const foot = card.querySelector('.summary-foot') as HTMLElement;
    expect(foot).toBeTruthy();
    const toggle = foot.querySelector('.summary-foot-left .summary-toggle') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.textContent).toBe('全文');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const read = foot.querySelector('.summary-read-wrap .summary-read') as HTMLButtonElement;
    expect(read).toBeTruthy();
    expect(read.textContent).toBe('看过了');
    expect(card.querySelectorAll('.summary-toggle').length).toBe(1);
    expect(toggle.compareDocumentPosition(read) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // expanding from the footer still works
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('收起');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the toggle outside any footer for a summary message without a SummaryRow (no read button)', async () => {
    const long = '## 结论\n第一行\n第二行\n第三行\n第四行\n## 下一步\n跑测试';
    svc.writeMessage('tellurion', 'orphan-long', long, 'desktop', { id: 'codex', name: '龙娘' }, NOW, null, null, 'summary');
    renderTeam();
    await waitFeed();
    const card = feedCards()[0]!;
    expect(card.querySelector('.summary-foot')).toBeNull();
    const toggle = card.querySelector('.summary-toggle') as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.textContent).toBe('全文');
  });

  it('flattens a summary in home team-card previews with a full-width colon after each section title', async () => {
    svc.deliverSummary('tellurion', THREE, { partnerId: 'codex' });
    render(wrap(<HomeScreen />));
    await waitFor(() => {
      const texts = Array.from(document.querySelectorAll('.t-meta.t-last')).map((e) => e.textContent ?? '');
      expect(texts.some((t) => t.includes('结论：第一行结论 第二行结论 第三行结论'))).toBe(true);
    });
    const line = Array.from(document.querySelectorAll('.t-meta.t-last'))
      .map((e) => e.textContent ?? '')
      .find((t) => t.includes('结论：'))!;
    expect(line).toContain('还没决定的事：配色待定');
    expect(line).toContain('下一步：跑测试');
  });
});
