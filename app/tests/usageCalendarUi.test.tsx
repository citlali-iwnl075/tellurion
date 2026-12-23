// S139 (#68) — usage calendar: day / week / month / year periods and the day drill-down.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { UsageScreen } from '@/screens/UsageScreen';
import { dayKey } from '@/lib/usage';
import { addDays, mondayOf, weekDays } from '@/lib/usageCalendar';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><UsageScreen /></I18nProvider>);
const today = dayKey(new Date());
const monday = mondayOf(today);
const lastWeekMonday = addDays(monday, -7);

type RowOpts = {
  partnerId?: string;
  model?: string;
  day?: string;
  teamId?: string | null;
  input?: number;
  output?: number;
  cacheRead?: number;
};
const serviceRow = (o: RowOpts = {}) => ({
  partnerId: o.partnerId ?? 'claude',
  model: o.model ?? (o.partnerId === 'codex' ? 'gpt-6-luna' : 'claude-opus-5-5'),
  teamId: o.teamId ?? null,
  channelId: '',
  channelKind: 'team' as const,
  day: o.day ?? today,
  billing: 'subscription',
  input: o.input ?? 0,
  output: o.output ?? 0,
  cacheRead: o.cacheRead ?? 0,
  runs: 1,
});

const openCalendar = async () => {
  ui();
  fireEvent.click(await screen.findByRole('tab', { name: '日历' }));
};
const periodGroup = () => screen.getByRole('radiogroup', { name: '周期' });
const periodRadio = (name: string) => within(periodGroup()).getByRole('radio', { name });
const checkedPeriod = () =>
  within(periodGroup())
    .getAllByRole('radio')
    .find((r) => r.getAttribute('aria-checked') === 'true')?.textContent;
const nav = () => document.querySelector('.cal-nav') as HTMLElement;
const navButton = (name: string) => within(nav()).getByRole('button', { name });
const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;
const detail = () => document.querySelector('.cal-detail') as HTMLElement;
const grid = () => document.querySelector('.cal-grid') as HTMLElement;
const rangeFmt = new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric' });
const rangeLabel = (from: string, to: string) =>
  `${rangeFmt.format(new Date(`${from}T00:00:00`))} – ${rangeFmt.format(new Date(`${to}T00:00:00`))}`;

const seed = () => {
  svc.usageRows = [
    // today: 小克 in the physics team 3.0M + 龙娘 without a project 1.0M = 4.0M
    serviceRow({ partnerId: 'claude', teamId: 'physics', input: 3_000_000 }),
    serviceRow({ partnerId: 'codex', input: 1_000_000 }),
    // Monday of last week: 小克 500K, no project
    serviceRow({ partnerId: 'claude', day: lastWeekMonday, input: 500_000 }),
  ];
};

describe('S139 usage calendar periods', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('keeps the anchor, header, day prices and week prices together across a month boundary', async () => {
    const first = today.slice(0, 7) + '-01';
    const last = addDays(first, -1);
    const previousWeek = addDays(last, -7);
    const before = addDays(last, -14);
    const inWeek = weekDays(last).filter(d => d < last).at(-1) ?? last;
    svc.usageRows = [
      serviceRow({ day: first, model: 'unknown', input: 30_000 }),
      serviceRow({ day: last, partnerId: 'deepseek', model: 'deepseek-flash', input: 123_000 }),
      serviceRow({ day: inWeek, model: 'unknown', input: 9_000 }),
      serviceRow({ day: previousWeek, model: 'unknown', input: 91_000 }),
      serviceRow({ day: before, model: 'unknown', input: 80_000 }),
    ];
    await openCalendar();
    fireEvent.click(within(grid()).getAllByRole('button')[0]!);
    fireEvent.click(periodRadio('日'));
    fireEvent.click(navButton('前一天'));
    const title = () => document.querySelector('.month-label')!.textContent;
    const label = (day: string) => new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(day + 'T00:00:00'));
    expect(title()).toBe(label(last));
    expect(screen.getByText(/有 1 笔 DeepSeek/)).toBeTruthy();
    expect(!!screen.queryByText(/查不到模型价格/)).toBe(inWeek === last);
    expect(within(detail()).getByText('DeepSeek')).toBeTruthy();
    fireEvent.click(periodRadio('周'));
    const span = weekDays(last);
    expect(title()).toBe(label(span[0]!) + ' – ' + label(span[6]!));
    expect(screen.getByText(new RegExp('有 ' + (span.includes(first) ? 2 : 1) + ' 笔用量查不到'))).toBeTruthy();
    expect(screen.getByText(/有 1 笔 DeepSeek/)).toBeTruthy();
    fireEvent.click(navButton('上一周'));
    expect(screen.queryByText(/笔 DeepSeek/)).toBeNull();
    expect(screen.getByText(/有 1 笔用量查不到/)).toBeTruthy();
    fireEvent.click(periodRadio('月'));
    expect(grid().querySelector('.cal-cell.selected .cal-day')?.textContent).toBe(String(Number(previousWeek.slice(8))));
    expect(screen.getByText(/有 3 笔用量查不到/)).toBeTruthy();
    expect(within(detail()).getByText(/91\.0K Token/)).toBeTruthy();
    fireEvent.click(periodRadio('日'));
    expect(title()).toBe(label(previousWeek));
    fireEvent.click(periodRadio('周'));
    fireEvent.click(within(grid()).getAllByRole('button')[2]!);
    fireEvent.click(periodRadio('日'));
    expect(title()).toBe(label(weekDays(previousWeek)[2]!));
  });

  it('shows only the viewed year’s pricing notes and brings the month back on exit', async () => {
    const prev = Number(today.slice(0, 4)) - 1;
    svc.usageRows = [
      serviceRow({ day: today, model: 'unknown', input: 101 }),
      serviceRow({ day: prev + '-03-14', model: 'unknown', input: 102 }),
      serviceRow({ day: prev + '-08-21', model: 'unknown', input: 103 }),
    ];
    await openCalendar();
    fireEvent.click(periodRadio('年'));
    fireEvent.click(navButton('上一年'));
    expect(document.querySelector('.month-label')?.textContent).toBe(prev + '年');
    expect(screen.getByText(/有 2 笔用量查不到/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '总览' }));
    expect(screen.getByText(/有 1 笔用量查不到/)).toBeTruthy();
  });

  it('keeps the cache rate but hides today on a historical overview and dates the actual trend', async () => {
    const last = addDays(today.slice(0, 7) + '-01', -1);
    svc.usageRows = [
      serviceRow({ day: today, input: 1000 }),
      serviceRow({ day: last, input: 1000, cacheRead: 1000 }),
    ];
    ui();
    const prev = await screen.findByRole('button', { name: '上个月' });
    expect(screen.getByText(/今天 .*缓存命中/)).toBeTruthy();
    fireEvent.click(prev);
    expect(screen.queryByText(/今天/)).toBeNull();
    expect(screen.getByText(/缓存命中/)).toBeTruthy();
    expect(screen.getByText(rangeLabel(addDays(last, -9), last))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下个月' }));
    expect(screen.getByText(/今天 .*缓存命中/)).toBeTruthy();
  });

  it('moves from December into a partial January week without selecting a future day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2027, 0, 4, 12));
      svc.usageRows = [
        serviceRow({ day: '2026-12-31', model: 'unknown', input: 18_000 }),
        serviceRow({ day: '2027-01-04', input: 11_000 }),
      ];
      await openCalendar();
      fireEvent.click(periodRadio('周'));
      fireEvent.click(navButton('上一周'));
      expect(document.querySelector('.month-label')?.textContent).toBe('2026年12月28日 – 2027年1月3日');
      fireEvent.click(within(grid()).getAllByRole('button')[3]!);
      fireEvent.click(periodRadio('月'));
      expect(document.querySelector('.month-label')?.textContent).toBe('2026年12月');
      expect(grid().querySelector('.cal-cell.selected .cal-day')?.textContent).toBe('31');
      fireEvent.click(periodRadio('周'));
      fireEvent.click(navButton('下一周'));
      fireEvent.click(periodRadio('日'));
      expect(document.querySelector('.month-label')?.textContent).toBe('2027年1月4日');
      expect(screen.queryByText(/查不到模型价格/)).toBeNull();
      expect(isDisabled(navButton('后一天'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens on the month view and adds a period switch with a fixed toolbar row', async () => {
    seed();
    await openCalendar();

    for (const name of ['日', '周', '月', '年']) expect(periodRadio(name)).toBeTruthy();
    expect(checkedPeriod()).toBe('月');

    // The nav slot sits to the right of the period switch in every view; in month view it is
    // empty because the page top bar has the month arrows.
    const toolbar = document.querySelector('.cal-toolbar') as HTMLElement;
    expect(toolbar.children).toHaveLength(2);
    expect(toolbar.children[0].classList.contains('cal-period')).toBe(true);
    expect(toolbar.children[1].classList.contains('cal-nav')).toBe(true);
    expect(within(nav()).queryAllByRole('button')).toHaveLength(0);

    // The month grid still selects today by default and keeps the old day-total wording.
    const todayCell = await screen.findByRole('button', { name: /4\.0M Token$/ });
    expect(todayCell.getAttribute('aria-pressed')).toBe('true');
    expect(todayCell.classList.contains('cal-cell')).toBe(true);

    // Day detail: total + partners + input/output/cache split + projects.
    const d = detail();
    expect(within(d).getByText(/4\.0M Token/)).toBeTruthy();
    expect(await within(d).findByText('旅行计划')).toBeTruthy();
    expect(within(d).getByText('未分项目')).toBeTruthy();
    expect(within(d).getByText('输入')).toBeTruthy();
    expect(within(d).getByText('输出')).toBeTruthy();
    expect(within(d).getByText('缓存读取')).toBeTruthy();
    expect(within(d).getByText('项目')).toBeTruthy();
    // 3.0M shows twice (partner 小克 and project 旅行计划), 1.0M twice (龙娘 and 未分项目).
    expect(within(d).getAllByText('3.0M')).toHaveLength(2);
    expect(within(d).getAllByText('1.0M')).toHaveLength(2);
  });

  it('week view: Monday-first 7 days, week range, week nav and clicking a day to see its detail', async () => {
    seed();
    await openCalendar();
    fireEvent.click(periodRadio('周'));
    expect(checkedPeriod()).toBe('周');

    const week = weekDays(today);
    expect(within(grid()).getAllByRole('button')).toHaveLength(7);
    expect(document.querySelector('.cal-range')?.textContent).toBe(rangeLabel(week[0]!, week[6]!));
    expect(navButton('上一周')).toBeTruthy();
    expect(navButton('下一周')).toBeTruthy();
    expect(isDisabled(navButton('下一周'))).toBe(true); // the current week cannot move forward
    expect(isDisabled(navButton('上一周'))).toBe(false);

    // Today is the anchor and selected; the number matches the month view's 4.0M.
    const todayCell = within(grid()).getByRole('button', { name: /4\.0M Token$/ });
    expect(todayCell.getAttribute('aria-pressed')).toBe('true');
    expect(within(detail()).getByText(/4\.0M Token/)).toBeTruthy();

    // Go back one week: the range label changes, last Monday carries 500K and is the only way in.
    fireEvent.click(navButton('上一周'));
    const prevWeek = weekDays(lastWeekMonday);
    expect(document.querySelector('.cal-range')?.textContent).toBe(rangeLabel(prevWeek[0]!, prevWeek[6]!));
    expect(isDisabled(navButton('上一周'))).toBe(true); // earliest day is that Monday
    expect(isDisabled(navButton('下一周'))).toBe(false);

    // The anchor moved back 7 days, whose weekday may have no usage at all; clicking last
    // Monday shows its own detail (drill-down from the week cells).
    fireEvent.click(within(grid()).getByRole('button', { name: /500K Token$/ }));
    const mondayCell = within(grid()).getByRole('button', { name: /500K Token$/ });
    expect(mondayCell.getAttribute('aria-pressed')).toBe('true');
    const d = detail();
    expect(within(d).getByText(/500K Token/)).toBeTruthy();
    expect(within(d).getByText('未分项目')).toBeTruthy();

    // Tuesday of that week has no usage: the detail says so without leaving the week.
    fireEvent.click(within(grid()).getAllByRole('button')[1]!);
    expect(within(detail()).getByText('这天没有用量')).toBeTruthy();

    // Switching to 日 keeps that picked day (anchor) and shows the same detail full-card.
    fireEvent.click(periodRadio('日'));
    expect(checkedPeriod()).toBe('日');
    expect(within(detail()).getByText('这天没有用量')).toBeTruthy();
    expect(document.querySelector('.cal-grid')).toBeNull();
  });

  it('day view: split + projects, and previous/next stay inside earliest…today', async () => {
    seed();
    await openCalendar();
    fireEvent.click(periodRadio('周'));
    // Pick today from the week, then look at it in the day view.
    fireEvent.click(within(grid()).getByRole('button', { name: /4\.0M Token$/ }));
    fireEvent.click(periodRadio('日'));

    const d = detail();
    expect(within(d).getByText(/4\.0M Token/)).toBeTruthy();
    expect(await within(d).findByText('旅行计划')).toBeTruthy();
    expect(within(d).getByText('未分项目')).toBeTruthy();
    expect(within(d).getByText('输入')).toBeTruthy();
    expect(within(d).getByText('输出')).toBeTruthy();
    expect(within(d).getByText('缓存读取')).toBeTruthy();
    expect(isDisabled(navButton('后一天'))).toBe(true); // today is the last day
    expect(isDisabled(navButton('前一天'))).toBe(false);

    // Yesterday has no usage; the day total text switches to the empty wording.
    fireEvent.click(navButton('前一天'));
    expect(within(detail()).getByText('这天没有用量')).toBeTruthy();
    expect(isDisabled(navButton('后一天'))).toBe(false);
    fireEvent.click(navButton('后一天'));
    expect(within(detail()).getByText(/4\.0M Token/)).toBeTruthy();

    // Jump to last week's Monday via the week view: it is the earliest day, so 前一天 is off.
    fireEvent.click(periodRadio('周'));
    fireEvent.click(navButton('上一周'));
    fireEvent.click(within(grid()).getByRole('button', { name: /500K Token$/ }));
    fireEvent.click(periodRadio('日'));
    expect(within(detail()).getByText(/500K Token/)).toBeTruthy();
    expect(isDisabled(navButton('前一天'))).toBe(true);
    expect(isDisabled(navButton('后一天'))).toBe(false);
  });

  it('year view: 12 month cells, year nav, and clicking a month opens it in the month view', async () => {
    const thisYear = Number(today.slice(0, 4));
    const curMonth = Number(today.slice(5, 7)); // 1..12
    const prevYear = thisYear - 1;
    // A month strictly before today in this year (or November of last year in January).
    const targetYear = curMonth >= 2 ? thisYear : prevYear;
    const targetIdx = curMonth >= 2 ? curMonth - 2 : 10; // 0-based month index
    const targetDay = `${targetYear}-${String(targetIdx + 1).padStart(2, '0')}-15`;
    svc.usageRows = [
      serviceRow({ partnerId: 'claude', teamId: 'physics', input: 3_000_000 }),
      serviceRow({ partnerId: 'claude', day: targetDay, input: 2_000_000 }),
      serviceRow({ partnerId: 'codex', day: `${prevYear}-12-31`, input: 200_000 }),
    ];

    await openCalendar();
    fireEvent.click(periodRadio('年'));
    expect(checkedPeriod()).toBe('年');
    const yearGrid = () => document.querySelector('.cal-year-grid') as HTMLElement;
    const yearFmt = new Intl.DateTimeFormat('zh-CN', { year: 'numeric' });
    const monthLabelFmt = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long' });
    const yearCells = () => within(yearGrid()).getAllByRole('button');
    expect(yearCells()).toHaveLength(12);
    expect(document.querySelector('.cal-range')?.textContent).toBe(yearFmt.format(new Date(thisYear, 0, 1)));

    // This year by default: the selected month is the page month; later months are disabled.
    expect(yearCells()[curMonth - 1]!.getAttribute('aria-pressed')).toBe('true');
    expect(isDisabled(yearCells()[11]!)).toBe(curMonth < 12);
    expect(isDisabled(yearCells()[curMonth - 1]!)).toBe(false);
    expect(isDisabled(navButton('下一年'))).toBe(true);
    expect(isDisabled(navButton('上一年'))).toBe(false);
    // Year detail: the year's total + partner split.
    expect(within(detail()).getByText(/全年 .* Token/)).toBeTruthy();
    expect(await within(detail()).findByText('Claude')).toBeTruthy();

    // Previous year: only the 200K row on Dec 31 exists there, and 上一年 is now off.
    fireEvent.click(navButton('上一年'));
    expect(document.querySelector('.cal-range')?.textContent).toBe(yearFmt.format(new Date(prevYear, 0, 1)));
    expect(within(yearGrid()).getByRole('button', { name: /200K Token$/ })).toBeTruthy();
    expect(isDisabled(navButton('上一年'))).toBe(true);
    expect(isDisabled(navButton('下一年'))).toBe(false);

    // Back to this year and click the 2.0M month: it opens the month view with the top bar label changed.
    fireEvent.click(navButton('下一年'));
    fireEvent.click(within(yearGrid()).getByRole('button', { name: /2\.0M Token$/ }));
    expect(checkedPeriod()).toBe('月');
    expect(within(nav()).queryAllByRole('button')).toHaveLength(0);
    expect(document.querySelector('.month-label')?.textContent).toBe(
      monthLabelFmt.format(new Date(targetYear, targetIdx, 1)),
    );
    // The month grid now shows that month: its 15th is the 2.0M day.
    expect(await screen.findByRole('button', { name: /2\.0M Token$/ })).toBeTruthy();
    expect(document.querySelector('.cal-grid')?.classList.contains('cal-year-grid')).toBe(false);
  });

  it('S427 日历格子的 aria-label 走四语，不是写死的 Token 拼接', async () => {
    seed();
    render(<I18nProvider locale="en"><UsageScreen /></I18nProvider>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Calendar' }));
    const enToday = Array.from(document.querySelectorAll<HTMLElement>('.cal-cell')).find((c) =>
      c.classList.contains('today'),
    )!;
    expect(enToday.getAttribute('aria-label')).toMatch(/4\.0M tokens$/);

    cleanup();
    render(<I18nProvider locale="ja"><UsageScreen /></I18nProvider>);
    fireEvent.click(await screen.findByRole('tab', { name: 'カレンダー' }));
    const jaToday = Array.from(document.querySelectorAll<HTMLElement>('.cal-cell')).find((c) =>
      c.classList.contains('today'),
    )!;
    expect(jaToday.getAttribute('aria-label')).toMatch(/4\.0M トークン$/);
  });
});
