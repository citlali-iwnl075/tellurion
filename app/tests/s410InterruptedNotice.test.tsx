import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { InterruptedNotice } from '@/components/InterruptedNotice';
import { interruptReason } from '@/lib/activity';
import { rememberUserStopped } from '@/lib/interruptedResend';
import type { DirectActivity, Message } from '../../protocol/index';

const run = (partnerId: string, reason: string | null, more: Partial<DirectActivity> = {}): DirectActivity => ({
  seq: 5, channelId: 'c', partnerId, phase: 'interrupted', runId: 'run-' + partnerId, messageId: 'm1',
  queued: 0, thinkingSeconds: 3, steps: ['provider.request', ...(reason ? ['interrupted.' + reason] : [])], queue: [], ...more,
} as DirectActivity);
const messages = [{ id: 'm1', channelId: 'c', channelSeq: 1, text: '写报告' }] as unknown as Message[];
const send = vi.fn();
const ui = (activities: DirectActivity[], resend: { dismiss(): void } | null = null) => render(
  <I18nProvider locale="zh-CN">
    <InterruptedNotice activities={activities} messages={messages} hidden={false} nameOf={(id) => id.toUpperCase()} send={send} resend={resend} onPutBack={() => {}} />
  </I18nProvider>,
);
beforeEach(() => { localStorage.clear(); send.mockReset().mockResolvedValue({ ok: true, data: {} }); });
afterEach(cleanup);

it('reads the last interruption code and never guesses', () => {
  expect(interruptReason(run('a', 'restart'))).toBe('restart');
  expect(interruptReason(run('a', null))).toBe('unknown');
  expect(interruptReason(run('a', 'something-new'))).toBe('unknown');
});

it.each(['user', 'team', 'chain', 'removed'])('does not offer to continue work a person ended (%s)', (reason) => {
  ui([run('a', reason)]);
  expect(screen.queryByRole('status')).toBeNull();
});

it('continues everyone a restart cut off with one message, then stays closed', async () => {
  ui([run('a', 'restart'), run('b', 'restart'), run('c', null, { phase: 'running' })]);
  expect(screen.getByRole('status').textContent).toContain('A, B 的工作中断了：App 重新启动过。');
  fireEvent.click(screen.getByRole('button', { name: '接着做' }));
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0].slice(2)).toEqual([['a', 'b'], 'm1']);
  cleanup();
  ui([run('a', 'restart')]);
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps one request id when the send fails', async () => {
  send.mockResolvedValueOnce({ ok: false, code: 'NETWORK' });
  ui([run('a', 'connection')]);
  fireEvent.click(screen.getByRole('button', { name: '接着做' }));
  expect((await screen.findByRole('alert')).textContent).toContain('没送出去');
  fireEvent.click(screen.getByRole('button', { name: '接着做' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1][1]).toBe(send.mock.calls[0][1]);
});

it('lists each reason when they differ and stays quiet once new work is queued', () => {
  ui([run('a', 'restart'), run('b', null)]);
  expect(screen.getByRole('status').textContent).toContain('A 的工作中断了：App 重新启动过。 B 的工作中断了：原因不明。');
  cleanup();
  ui([run('a', 'restart', { queued: 1 })]);
  expect(screen.queryByRole('status')).toBeNull();
});

it('an older run without a code counts as stopped when this app stopped it', () => {
  rememberUserStopped(['m1']);
  ui([run('a', null)]);
  expect(screen.queryByRole('status')).toBeNull();
});

it('falls back to putting the text back', () => {
  ui([], { dismiss: vi.fn() });
  expect(screen.getByRole('button', { name: '放回输入框' })).toBeTruthy();
});

it('offers queued work the service dropped while the partner is busy with something else', () => {
  const dropped = { runId: 'old', messageId: 'm1', steps: ['interrupted.restart'] };
  ui([run('a', null, { phase: 'running', runId: 'now', interruptions: [dropped, { ...dropped, runId: 'mine', steps: ['interrupted.team'] }] })]);
  expect(screen.getByRole('status').textContent).toContain('A 的工作中断了：App 重新启动过。');
});
