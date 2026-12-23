import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ServiceNotice } from '@/components/ServiceNotice';
import { setServiceBridge, type ServiceBridge, type ServiceStatus } from '@/lib/service';
import { createDemoService } from '@/mock/memoryService';
import zhCN from '@/i18n/locales/zh-CN';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';

beforeEach(() => { localStorage.setItem('tellurion.locale', 'zh-CN'); });
afterEach(() => { localStorage.clear(); cleanup(); setServiceBridge(undefined); });

function live() {
  const listeners = new Set<(s: ServiceStatus) => void>();
  const svc: ServiceBridge = createDemoService(Date.now());
  svc.onStatus = (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
  svc.reconnect = vi.fn(async () => true);
  setServiceBridge(svc);
  return { svc, status: (s: ServiceStatus) => act(async () => { listeners.forEach((fn) => fn(s)); }) };
}

it('shows progress, then a retry button, and disappears once the service is back', async () => {
  const { svc, status } = live();
  render(<I18nProvider><ServiceNotice /></I18nProvider>);
  await status({ state: 'reconnecting', attempt: 1 });
  expect(screen.getByRole('status').textContent).toContain(zhCN['serviceNotice.reconnecting']);
  expect(screen.queryByRole('button')).toBeNull();
  await status({ state: 'reconnect_failed', reason: 'retry_limit' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zhCN['serviceNotice.retry'] })); });
  expect(svc.reconnect).toHaveBeenCalledTimes(1);
  await status({ state: 'ready' });
  expect(screen.queryByRole('complementary')).toBeNull();
});

it('offers no retry when the service program is missing', async () => {
  const { status } = live();
  render(<I18nProvider><ServiceNotice /></I18nProvider>);
  await status({ state: 'reconnect_failed', reason: 'missing' });
  expect(screen.getByRole('alert').textContent).toContain(zhCN['serviceNotice.missing']);
  expect(screen.queryByRole('button')).toBeNull();
});

it('keeps the conversation on screen while the service is away', async () => {
  const { status } = live();
  const view = render(<I18nProvider><TeamScreen /></I18nProvider>);
  await vi.waitFor(() => expect(view.container.querySelector('.team-composer')).not.toBeNull());
  await status({ state: 'reconnecting', attempt: 1 });
  expect(view.container.querySelector('.team-composer')).not.toBeNull();
});
