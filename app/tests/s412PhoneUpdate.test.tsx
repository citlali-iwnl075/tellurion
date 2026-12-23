import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PhoneUpdate } from '@/mobile/PhoneUpdate';

const repo = { owner: 'example', repo: 'app' };
const reply = (tag: string) => new Response(JSON.stringify({ tag_name: tag, draft: false, prerelease: false }));
const request = vi.fn<typeof fetch>();
const ui = (current = '1.0.0') => render(<PhoneUpdate locale="zh-CN" repo={repo} current={current} />);

beforeEach(() => {
  localStorage.clear();
  request.mockReset().mockImplementation(async () => reply('v1.2.0'));
  vi.stubGlobal('fetch', request);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('does nothing without a repository or a valid version', () => {
  render(<PhoneUpdate locale="en" repo={null} current="1.0.0" />);
  ui('dev');
  expect(request).not.toHaveBeenCalled();
  expect(localStorage).toHaveLength(0);
});

it('links to the release page and remembers the result without asking again', async () => {
  ui();
  expect((await screen.findByRole('link')).getAttribute('href')).toBe('https://github.com/example/app/releases/tag/v1.2.0');
  cleanup();
  ui();
  expect(screen.getByText('有新版本 1.2.0')).toBeTruthy();
  expect(request).toHaveBeenCalledOnce();
  cleanup();
  ui('1.2.0');
  expect(screen.queryByRole('status')).toBeNull();
});

it('skips only that version, and checks again on return after six hours', async () => {
  ui();
  fireEvent.click(await screen.findByRole('button', { name: '跳过这一版' }));
  expect(screen.queryByRole('status')).toBeNull();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(request).toHaveBeenCalledOnce();
  const later = Date.now() + 6 * 60 * 60 * 1000 + 1;
  vi.spyOn(Date, 'now').mockReturnValue(later);
  request.mockImplementation(async () => reply('1.10.0'));
  document.dispatchEvent(new Event('visibilitychange'));
  expect(await screen.findByText('有新版本 1.10.0')).toBeTruthy();
  vi.restoreAllMocks();
});

it('stays quiet when offline and waits for the next turn', async () => {
  request.mockRejectedValue(new TypeError('offline'));
  ui();
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  document.dispatchEvent(new Event('visibilitychange'));
  expect(request).toHaveBeenCalledOnce();
  expect(screen.queryByRole('status')).toBeNull();
});

it('ignores a tampered stored release', () => {
  localStorage.setItem('tellurion.phone.update', JSON.stringify({ at: Date.now(), found: { version: '9.0.0', tag: 'v9.0.0/../../evil' } }));
  ui();
  expect(screen.queryByRole('link')).toBeNull();
});
