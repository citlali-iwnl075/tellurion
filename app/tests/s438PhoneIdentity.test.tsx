import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import zhCN from '@/i18n/locales/zh-CN';
import * as devices from '@/lib/devices';
import { PhoneIdentity } from '@/components/PhoneIdentity';

const pin = 'a'.repeat(32);
const at = Date.UTC(2029, 11, 22, 12);
beforeEach(() => { localStorage.setItem('tellurion.locale', 'zh-CN'); });
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); cleanup(); });

async function show(status: devices.PhoneIdentityStatus, rebuild = vi.fn(), linked = false) {
  let notify = () => {};
  const phoneIdentity = vi.fn(async () => ({ ok: true, data: status }));
  vi.spyOn(devices, 'devicesBridge').mockReturnValue({
    phoneIdentity, rebuildPhoneIdentity: rebuild, onPhoneIdentity: (cb: () => void) => { notify = cb; return () => { notify = () => {}; }; },
  } as unknown as devices.DevicesBridge);
  const onChanged = vi.fn();
  await act(async () => { render(<I18nProvider><PhoneIdentity refreshKey={0} linked={linked} onChanged={onChanged} /></I18nProvider>); });
  return { rebuild, onChanged, phoneIdentity, notify: () => notify() };
}
const button = () => screen.queryByRole('button', { name: zhCN['phoneIdentity.rebuild'] });

it('stays out of the way before any phone was linked', async () => {
  await show({ state: 'missing' });
  expect(button()).toBeNull();
});

it('rebuilds only after the re-pairing warning, with the pin on screen', async () => {
  const rebuild = vi.fn(async () => ({ ok: true, data: { identity: { state: 'valid', pin: 'b'.repeat(32), expiresAt: at, rePairRequired: true }, listener: { enabled: false } } }));
  const { onChanged } = await show({ state: 'expired', pin, expiresAt: at, rePairRequired: true }, rebuild);
  expect(screen.getByRole('alert').textContent).toContain('2029');
  fireEvent.click(button()!);
  expect(rebuild).not.toHaveBeenCalled();
  expect(screen.getByText(zhCN['phoneIdentity.askDetail'])).toBeTruthy();
  await act(async () => { fireEvent.click(button()!); });
  expect(rebuild).toHaveBeenCalledWith(pin);
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(screen.getByText(zhCN['phoneIdentity.rePair'])).toBeTruthy();
  expect(screen.queryByText(zhCN['phoneIdentity.linkOff'])).toBeNull();
});

it('says so when the credential changed meanwhile', async () => {
  await show({ state: 'valid', pin, expiresAt: at, rePairRequired: false }, vi.fn(async () => ({ ok: false, code: 'REVISION_CONFLICT' })));
  fireEvent.click(button()!);
  await act(async () => { fireEvent.click(button()!); });
  expect(screen.getByText(zhCN['phoneIdentity.changed'])).toBeTruthy();
});

it('asks for the clock to be fixed instead of a rebuild', async () => {
  await show({ state: 'clock_error', pin, expiresAt: at, rePairRequired: false });
  expect(screen.getByRole('alert').textContent).toBe(zhCN['phoneIdentity.clock']);
  expect(button()).toBeNull();
});

it('says when phone access did not come back, and reads both again after a failure', async () => {
  const good: devices.PhoneIdentityStatus = { state: 'valid', pin, expiresAt: at, rePairRequired: false };
  await show(good, vi.fn(async () => ({ ok: true, data: { identity: good, listener: { enabled: false } } })), true);
  fireEvent.click(button()!);
  await act(async () => { fireEvent.click(button()!); });
  expect(screen.getByText(zhCN['phoneIdentity.linkOff'])).toBeTruthy();
  cleanup();
  const failed = await show(good, vi.fn(async () => ({ ok: false, code: 'OFFLINE' })), true);
  fireEvent.click(button()!);
  await act(async () => { fireEvent.click(button()!); });
  expect(failed.phoneIdentity).toHaveBeenCalledTimes(2);
  expect(failed.onChanged).toHaveBeenCalledTimes(1);
});

it('follows an automatic renewal', async () => {
  const seen = await show({ state: 'renewing', pin, expiresAt: at, rePairRequired: false });
  await act(async () => { seen.notify(); });
  expect(seen.phoneIdentity).toHaveBeenCalledTimes(2);
  expect(seen.onChanged).toHaveBeenCalledTimes(1);
});
