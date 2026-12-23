// S458: one switch opens a phone fully; partner pictures come over the paired link.
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PhoneLink } from '@/components/PhoneLink';
import { FaceSource, PhoneFace } from '@/mobile/PhoneFace';
import type { Device } from '@/lib/devices';
import type { ListenerState, PhoneAccess } from '../src/shared/phone/wire';

afterEach(() => { cleanup(); vi.useRealTimers(); });
const device = { id: 'device-1', generation: 3, name: '小米平板', fingerprint: 'f'.repeat(64) } as Device;

function open(full: string[] = []) {
  let state: ListenerState = { enabled: true, address: '100.70.1.3', pin: 'a'.repeat(32), full, rooms: [{ ref: 'b'.repeat(24), name: '甲队' }] };
  const run = vi.fn(async (op: 'read' | 'start' | 'stop' | PhoneAccess) => {
    if (typeof op === 'object' && 'all' in op) state = { ...state, full: op.allow ? [op.deviceId] : [] } as ListenerState;
    return { ok: true as const, data: state };
  });
  render(<PhoneLink locale="zh-CN" run={run as never} devices={[device]} />);
  return run;
}

it('opens everything with one switch, then hides the single rights', async () => {
  const run = open();
  const all = await screen.findByRole('switch', { name: '全部开放 · 小米平板' });
  await waitFor(() => expect(all).toHaveProperty('disabled', false));
  expect(all.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('只开放一部分')).toBeTruthy();
  await act(async () => { fireEvent.click(all); });
  expect(run).toHaveBeenLastCalledWith({ deviceId: 'device-1', generation: 3, all: true, allow: true });
  expect(all.getAttribute('aria-checked')).toBe('true');
  expect(screen.queryByText('只开放一部分')).toBeNull();
  expect(screen.queryByText('分享频道消息')).toBeNull();
  // Computer files stay a separate choice.
  expect(screen.getByText('单独分享文件')).toBeTruthy();
});

it('turns full access off again', async () => {
  const run = open(['device-1']);
  const all = await screen.findByRole('switch');
  await waitFor(() => expect(all.getAttribute('aria-checked')).toBe('true'));
  await act(async () => { fireEvent.click(all); });
  expect(run).toHaveBeenLastCalledWith({ deviceId: 'device-1', generation: 3, all: true, allow: false });
  expect(all.getAttribute('aria-checked')).toBe('false');
});

it('shows the mark first, then the picture, and asks again after a miss', async () => {
  vi.useFakeTimers();
  const read = vi.fn<(a: string) => Promise<string>>().mockRejectedValueOnce(Error('INVALID')).mockResolvedValue('data:image/png;base64,AAAA');
  const { container } = render(<FaceSource.Provider value={read}><PhoneFace face={{ name: '龙娘', mark: 'openai', avatar: 'c'.repeat(64) }} /></FaceSource.Provider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('svg')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,AAAA');
  expect(read).toHaveBeenCalledTimes(2);
});
