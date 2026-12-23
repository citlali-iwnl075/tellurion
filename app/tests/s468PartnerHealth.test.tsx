import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PartnerReportNotice, GOOD_NEWS_MS } from '@/components/PartnerReportNotice';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { setPartnerHealthBridge } from '@/lib/partnerHealth';
import { createDemoPartnerHealth, demoReports } from '@/mock/partnerHealth';
import type { PartnerHealth, PartnerReport } from '../src/shared/notify/partnerHealth';

let report: (r: PartnerReport) => void = () => {};
let change: (h: PartnerHealth | null) => void = () => {};
const offReport = vi.fn();
const good = demoReports.finished!;
const bad = demoReports.trouble!;

beforeEach(() => {
  offReport.mockClear();
  setPartnerHealthBridge({
    ...createDemoPartnerHealth('states'),
    onChange: cb => { change = cb; return () => {}; },
    onReport: cb => { report = cb; return offReport; },
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); setPartnerHealthBridge(null); localStorage.clear(); });
const show = (node: React.ReactNode) => render(<I18nProvider locale="zh-CN">{node}</I18nProvider>);

it('lets good news leave by itself and keeps trouble until it is read', () => {
  vi.useFakeTimers();
  show(<PartnerReportNotice />);
  act(() => report(good));
  expect(screen.getByRole('status').textContent).toBe(good.text);
  act(() => vi.advanceTimersByTime(GOOD_NEWS_MS));
  expect(screen.queryByRole('status')).toBeNull();
  act(() => report(bad));
  act(() => vi.advanceTimersByTime(GOOD_NEWS_MS * 10));
  expect(screen.getByRole('status').textContent).toBe(bad.text);
  expect(screen.getByRole('button', { name: '看伙伴设置' })).toBeTruthy();
});

it('shows each report once, one after another', () => {
  show(<PartnerReportNotice />);
  act(() => { report(bad); report(good); report(bad); });
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(screen.getByRole('status').textContent).toBe(good.text);
  fireEvent.click(screen.getByRole('button', { name: '看对话' }));
  expect(Object.values({ ...localStorage })).toContain('demo');
  act(() => report(bad));
  expect(screen.queryByRole('status')).toBeNull();
});

it('waits while the pointer rests on it, and stops listening on unmount', () => {
  vi.useFakeTimers();
  const view = show(<PartnerReportNotice />);
  act(() => report(good));
  const card = screen.getByRole('status').parentElement!;
  fireEvent.pointerEnter(card);
  act(() => vi.advanceTimersByTime(GOOD_NEWS_MS * 3));
  expect(screen.queryByRole('status')).toBeTruthy();
  fireEvent.pointerLeave(card);
  act(() => vi.advanceTimersByTime(GOOD_NEWS_MS));
  expect(screen.queryByRole('status')).toBeNull();
  view.unmount();
  expect(offReport).toHaveBeenCalledOnce();
});

it('labels partners from evidence, never treats unknown as connected, and clears when the service is gone', async () => {
  const { container } = show(<PartnerSettingsList />);
  const states = () => [...container.querySelectorAll('.ps-health')].map(e => e.textContent);
  await screen.findByText('连接正常');
  expect(states().sort()).toEqual(['连接正常', '额度用完', '没登录', '待确认'].sort());
  act(() => change(null));
  expect(states()).toEqual([]);
});
