import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PhoneCompose, PhoneQuota, type PhonePost, type Progress } from '@/mobile/PhoneCompose';

afterEach(cleanup);

function at(hour: number, minute = 0) {
  return new Date(2026, 11, 20, hour, minute, 0).getTime();
}

function makeData(over: Partial<Progress> = {}): Progress {
  return {
    truncated: false,
    partners: [
      {
        id: 'p1',
        name: '小明',
        windows: [
          { windowMinutes: 300, usedPercent: 34, resetsAt: at(22), fresh: true },
          { windowMinutes: 10080, usedPercent: 52, resetsAt: null, fresh: true },
        ],
      },
      {
        id: 'p2',
        name: '龙娘',
        windows: [{ windowMinutes: 120, usedPercent: 80, resetsAt: null, fresh: false }],
      },
      {
        id: 'p3',
        name: '小克',
        windows: [{ windowMinutes: 4320, usedPercent: 10, resetsAt: at(9, 5), fresh: true }],
      },
      { id: 'p4', name: '空空', windows: [] },
    ],
    compose: { createVersion: 'v-new', dispatchEnabled: true },
    teams: [
      {
        name: '甲队',
        tasks: [],
        chat: {
          channelId: 'ch-team-a',
          version: 'v-a',
          members: [
            { id: 'm1', name: '甲' },
            { id: 'm2', name: '乙' },
          ],
        },
      },
      { name: '乙队', tasks: [] },
    ],
    ...over,
  };
}

function expectQuotaText(name: string, text: string) {
  const row = screen.getByText(name).closest('li');
  expect(row).toBeTruthy();
  expect(row!.textContent).toContain(text);
}

// S457: the box is always open on the home page.
function openNewChat() {
  expect(screen.getByRole('region', { name: '新会话' })).toBeTruthy();
}

/** Pick a row in the 「发到」 sheet; row 0 is a new team. */
function sendTo(row: number) {
  fireEvent.click(screen.getByRole('button', { name: /^发到/ }));
  fireEvent.click(document.querySelectorAll('.pt-sheet .pt-entry')[row]!);
}

describe('PhoneCompose quota', () => {
  it('shows partner windows in hours/days with used percent and reset time', () => {
    render(<PhoneQuota partners={(makeData()).partners ?? []} locale="zh-CN" />);
    expect(screen.getByRole('heading', { name: '额度' })).toBeTruthy();
    expectQuotaText('小明', '5 小时 已用 34% · 22:00 重置');
    expectQuotaText('小明', '7 天 已用 52%');
    expectQuotaText('小克', '3 天 已用 10% · 09:05 重置');
    expectQuotaText('空空', '还没有额度资料');
    // no reset time when resetsAt is null
    expectQuotaText('小明', '7 天 已用 52%');
    expect(screen.getByText('小明').closest('li')!.textContent).not.toContain('7 天 已用 52% ·');
  });

  it('marks stale windows and never treats missing windows as 100% left', () => {
    render(<PhoneQuota partners={(makeData()).partners ?? []} locale="zh-CN" />);
    expectQuotaText('龙娘', '2 小时 已用 80% · 资料较旧');
    expectQuotaText('空空', '还没有额度资料');
    expect(screen.queryByText(/已用 0%|100%/)).toBeNull();
  });

  it('shows remaining = 100 - used and clamps anything below 0 to 0', () => {
    const data = makeData({
      partners: [
        { id: 'x1', name: '超用', windows: [{ windowMinutes: 300, usedPercent: 150, resetsAt: null, fresh: true }] },
        { id: 'x2', name: '刚好', windows: [{ windowMinutes: 10080, usedPercent: 100, resetsAt: null, fresh: false }] },
      ],
    });
    render(<PhoneQuota partners={(data).partners ?? []} locale="zh-CN" />);
    expectQuotaText('超用', '5 小时 已用 100%');
    expectQuotaText('刚好', '7 天 已用 100% · 资料较旧');
    expect(screen.getByText('超用').closest('li')!.textContent).not.toContain('-');
  });

  it('shows balance and checked time after the name only when balance exists', () => {
    const data = makeData({
      partners: [
        {
          id: 'b1',
          name: 'DeepSeek',
          windows: [{ windowMinutes: 300, usedPercent: 34, resetsAt: null, fresh: true }],
          balance: { text: '¥12.30', checkedAt: Date.now() - 5 * 60000 },
        },
        { id: 'b2', name: '小明', windows: [] },
      ],
    });
    render(<PhoneQuota partners={(data).partners ?? []} locale="zh-CN" />);
    const row = screen.getByText('DeepSeek').closest('li')!;
    expect(row.textContent).toContain('余额 ¥12.30');
    expect(row.textContent).toContain('5 分钟前');
    const text = row.textContent!;
    expect(text.indexOf('DeepSeek')).toBeLessThan(text.indexOf('余额 ¥12.30'));
    expect(text.indexOf('余额 ¥12.30')).toBeLessThan(text.indexOf('5 分钟前'));
    expect(screen.getByText('小明').closest('li')!.textContent).not.toContain('余额');
  });

  it('S341: a pay-as-you-go partner with only a balance does not also say there is no quota data', () => {
    const data = makeData({
      partners: [{ id: 'b1', name: 'DeepSeek', windows: [], balance: { text: '¥429.00', checkedAt: Date.now() } }],
    });
    render(<PhoneQuota partners={(data).partners ?? []} locale="zh-CN" />);
    const row = screen.getByText('DeepSeek').closest('li')!;
    expect(row.textContent).toContain('余额 ¥429.00');
    expect(row.textContent).not.toContain('还没有额度资料');
  });

  it('still opens the new conversation box when partners is missing, without a quota block', () => {
    const data = makeData();
    delete data.partners;
    render(<PhoneCompose data={data} locale="zh-CN" disabled={false} submit={vi.fn(async () => true)} />);
    expect(screen.queryByRole('heading', { name: '额度' })).toBeNull();
    openNewChat();
  });

  it('uses zh-TW wording in the Taiwan locale', () => {
    render(<PhoneQuota partners={(makeData()).partners ?? []} locale="zh-TW" />);
    expect(screen.getByRole('heading', { name: '額度' })).toBeTruthy();
    expect(screen.getByText('龙娘').closest('li')!.textContent).toContain('資料較舊');
  });
});

describe('PhoneCompose new conversation', () => {
  it('is ready to write in at once, and a suggestion only fills the box', () => {
    const submit = vi.fn(async () => true);
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    const text = screen.getByPlaceholderText('想让伙伴做什么？') as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: '帮我把今天要做的事排个顺序' }));
    expect(text.value).toBe('帮我把今天要做的事排个顺序');
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '全体' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^发到/ }));
    const labels = Array.from(document.querySelectorAll('.pt-sheet .pt-name')).map((o) => o.textContent);
    expect(labels).toEqual(['新团队', '甲队']);
  });

  it('sends a new team post with channelId=null and compose.createVersion', async () => {
    const submit = vi.fn(async (_input: PhonePost) => true);
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    fireEvent.click(screen.getByRole('button', { name: '小明' }));
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '帮我看看报表' } });
    const send = screen.getByRole('button', { name: '发送' });
    expect((send as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith({
      channelId: null,
      version: 'v-new',
      recipientIds: ['p1'],
      text: '帮我看看报表',
    });
  });

  it('sends to an existing team with that chat channelId and version', async () => {
    const submit = vi.fn(async (_input: PhonePost) => true);
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    sendTo(1);
    fireEvent.click(screen.getByRole('button', { name: '全体' }));
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '开会' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith({
      channelId: 'ch-team-a',
      version: 'v-a',
      recipientIds: ['m1', 'm2'],
      text: '开会',
    });
  });

  it('expands 全体 into all current member ids', async () => {
    const submit = vi.fn(async (_input: PhonePost) => true);
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    fireEvent.click(screen.getByRole('button', { name: '全体' }));
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '大家好' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0][0].recipientIds).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('blocks sending when more than 12 recipients are picked', () => {
    const partners = Array.from({ length: 13 }, (_, i) => ({
      id: `p${i + 1}`,
      name: `伙伴${i + 1}`,
      windows: [],
    }));
    const data = makeData({ partners });
    const submit = vi.fn(async () => true);
    render(<PhoneCompose data={data} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    fireEvent.click(screen.getByRole('button', { name: '全体' }));
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '一起' } });
    expect(screen.getByText('一次最多点名 12 位伙伴')).toBeTruthy();
    const send = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(send);
    expect(submit).not.toHaveBeenCalled();
  });

  it('disables 发送 when nobody is picked', () => {
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={vi.fn(async () => true)} />);
    openNewChat();
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '有人吗' } });
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the too-long hint when validTask fails', () => {
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={vi.fn(async () => true)} />);
    openNewChat();
    fireEvent.click(screen.getByRole('button', { name: '小明' }));
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '字'.repeat(300) } });
    expect(screen.getByText('太长了，中文最多约 250 字。')).toBeTruthy();
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('clears the draft and picks after a successful submit', async () => {
    const submit = vi.fn(async (_input: PhonePost) => true);
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    const pick = screen.getByRole('button', { name: '小明' });
    fireEvent.click(pick);
    const textarea = screen.getByPlaceholderText('想让伙伴做什么？') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '帮我看看' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(textarea.value).toBe(''));
    expect(pick.getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps the draft and shows no error after a failed submit', async () => {
    const submit = vi.fn(async (_input: PhonePost) => false);
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    const pick = screen.getByRole('button', { name: '小明' });
    fireEvent.click(pick);
    const textarea = screen.getByPlaceholderText('想让伙伴做什么？') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '帮我看看' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(textarea.value).toBe('帮我看看');
    expect(pick.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('disables buttons while submitting without changing the label', async () => {
    let resolve!: (ok: boolean) => void;
    const submit = vi.fn(
      () =>
        new Promise<boolean>((res) => {
          resolve = res;
        }),
    );
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={submit} />);
    openNewChat();
    fireEvent.click(screen.getByRole('button', { name: '小明' }));
    fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), { target: { value: '等等' } });
    const send = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    fireEvent.click(send);
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(send.disabled).toBe(true);
    expect(send.getAttribute('aria-label')).toBe('发送');
    expect((screen.getByRole('button', { name: '小明' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /^发到/ }) as HTMLButtonElement).disabled).toBe(true);
    resolve(false);
    await waitFor(() => expect(send.disabled).toBe(false));
  });

  it('does not show the composer when compose is missing', () => {
    const data = makeData();
    delete data.compose;
    render(<PhoneCompose data={data} locale="zh-CN" disabled={false} submit={vi.fn(async () => true)} />);
    expect(screen.queryByRole('button', { name: '新会话' })).toBeNull();
    expect(screen.queryByPlaceholderText('想让伙伴做什么？')).toBeNull();
  });

  it('shows the dispatch-off note when dispatchEnabled is false', () => {
    const data = makeData({ compose: { createVersion: 'v-new', dispatchEnabled: false } });
    render(<PhoneCompose data={data} locale="zh-CN" disabled={false} submit={vi.fn(async () => true)} />);
    openNewChat();
    expect(screen.getByText('电脑上的伙伴调用关着，消息会送到，伙伴不会开工。')).toBeTruthy();
  });

  it('does not show the dispatch-off note when dispatchEnabled is true', () => {
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={false} submit={vi.fn(async () => true)} />);
    openNewChat();
    expect(screen.queryByText('电脑上的伙伴调用关着，消息会送到，伙伴不会开工。')).toBeNull();
  });

  it('disables every button when disabled=true', () => {
    render(<PhoneCompose data={makeData()} locale="zh-CN" disabled={true} submit={vi.fn(async () => true)} />);
    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

describe('PhoneCompose with a team', () => {
  it('renders only that team message box', async () => {
    const data = makeData();
    const submit = vi.fn(async (_input: PhonePost) => true);
    render(
      <PhoneCompose data={data} locale="zh-CN" disabled={false} team={data.teams[0]} submit={submit} />,
    );
    expect(screen.getByPlaceholderText(/发消息/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '额度' })).toBeNull();
    expect(screen.queryByRole('button', { name: '新会话' })).toBeNull();
    const picker = screen.getByRole('button', { name: '全体' }).parentElement!;
    expect(within(picker).getByRole('button', { name: '甲' })).toBeTruthy();
    expect(within(picker).getByRole('button', { name: '乙' })).toBeTruthy();
    expect(within(picker).queryByText('小明')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '全体' }));
    fireEvent.change(screen.getByPlaceholderText(/发消息/), { target: { value: '开工了' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit).toHaveBeenCalledWith({
      channelId: 'ch-team-a',
      version: 'v-a',
      recipientIds: ['m1', 'm2'],
      text: '开工了',
    });
  });

  it('renders nothing when the team has no chat', () => {
    const data = makeData();
    const { container } = render(
      <PhoneCompose data={data} locale="zh-CN" disabled={false} team={data.teams[1]} submit={vi.fn(async () => true)} />,
    );
    expect(container.textContent).toBe('');
  });

  it('renders nothing when compose is missing even if the team has a chat', () => {
    const data = makeData();
    delete data.compose;
    const { container } = render(
      <PhoneCompose data={data} locale="zh-CN" disabled={false} team={data.teams[0]} submit={vi.fn(async () => true)} />,
    );
    expect(container.textContent).toBe('');
  });

  it('shows the dispatch-off note in the team box too', () => {
    const data = makeData({ compose: { createVersion: 'v-new', dispatchEnabled: false } });
    render(
      <PhoneCompose data={data} locale="zh-CN" disabled={false} team={data.teams[0]} submit={vi.fn(async () => true)} />,
    );
    expect(screen.getByText('电脑上的伙伴调用关着，消息会送到，伙伴不会开工。')).toBeTruthy();
  });
});

it('pins the destination across order changes and needs a new selection if the roster or permission changes', async () => {
  const submit = vi.fn(async (_input: PhonePost) => false);
  const data = makeData();
  const a = data.teams[0];
  const b = {...a, chat:{...a.chat!,channelId:'ch-team-b',version:'v-b'}};
  const box = (teams: Progress['teams'], dispatchEnabled=true) =>
    <PhoneCompose data={{...data, teams, compose:{...data.compose!, dispatchEnabled}}} locale="zh-CN" disabled={false} submit={submit} />;
  const view = render(box([a,b]));
  openNewChat();
  sendTo(1);
  fireEvent.click(screen.getByRole('button',{name:'全体'}));
  fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), {target:{value:'只给甲队'}});
  const send = screen.getByRole('button',{name:'发送'}) as HTMLButtonElement;
  view.rerender(box([b,a]));
  fireEvent.click(send);
  await waitFor(()=>expect(send.disabled).toBe(false));
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({channelId:'ch-team-a', recipientIds:['m1','m2']}));
  view.rerender(box([b,a],false));
  expect(send.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button',{name:'全体'}));
  expect(send.disabled).toBe(false);
  view.rerender(box([b,{...a,chat:{...a.chat!,version:'new-list'}}],false));
  expect(send.disabled).toBe(true);
  view.rerender(box([b,a],false));
  expect(send.disabled).toBe(true);
  view.rerender(box([b],false));
  expect(send.disabled).toBe(true);
  expect(screen.getByDisplayValue('只给甲队')).toBeTruthy();
  fireEvent.click(send);
  expect(submit).toHaveBeenCalledTimes(1);
});
