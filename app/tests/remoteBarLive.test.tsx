import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { RemoteBar } from '@/components/RemoteBar';
import { setServiceBridge } from '@/lib/service';
import { REMOTE_POLL_MS, resetRemote, type RemoteState } from '@/lib/remote';

// The service owns the state in the app; the strip only reads it and sends the owner's answers.
type Answer = { ok: true; data: RemoteState } | { ok: false; code: string; status?: number };
const EMPTY: RemoteState = { requests: [], session: null };

function fakeService(initial: RemoteState) {
  let server = initial;
  const svc = {
    set: (next: RemoteState) => (server = next),
    remote: vi.fn(async (): Promise<Answer> => ({ ok: true, data: server })),
    decideRemote: vi.fn(async (id: string, allow: boolean): Promise<Answer> => {
      const req = server.requests.find((r) => r.id === id);
      if (!req) return { ok: false, code: 'NOT_FOUND', status: 404 };
      server = allow
        ? { requests: [], session: { id: 'ses-1', deviceId: req.deviceId, deviceName: req.deviceName, startedAt: Date.now(), control: req.kind === 'control' } }
        : { ...server, requests: [] };
      return { ok: true, data: server };
    }),
    takeBackRemote: vi.fn(async (): Promise<Answer> => {
      server = server.session ? { ...server, session: { ...server.session, control: false } } : server;
      return { ok: true, data: server };
    }),
    stopRemote: vi.fn(async (): Promise<Answer> => {
      server = EMPTY;
      return { ok: true, data: server };
    }),
  };
  setServiceBridge(svc as never);
  return svc;
}

const ui = () => render(<I18nProvider locale="zh-CN"><RemoteBar /></I18nProvider>);
const flush = () => act(async () => void (await Promise.resolve()));
const tick = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const ask = (kind: 'view' | 'control') => ({ id: `req-${kind}`, deviceId: 'd1', deviceName: 'Pixel 8', kind, expiresAt: Date.now() + 30_000 });

describe('远程小条 with the service (第 6 批)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRemote();
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    resetRemote();
    vi.useRealTimers();
  });

  it('shows what the service holds and keeps reading it; an empty service shows nothing', async () => {
    const svc = fakeService(EMPTY);
    const { container } = ui();
    await flush();
    expect(container.textContent).toBe('');
    svc.set({ requests: [ask('view')], session: null });
    await tick(REMOTE_POLL_MS);
    expect(screen.getByRole('alertdialog').textContent).toContain('「Pixel 8」想看这台电脑的画面');
  });

  it('answers go to the service and its reply is what shows', async () => {
    const svc = fakeService({ requests: [ask('view')], session: null });
    ui();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '允许看屏' }));
    await flush();
    expect(svc.decideRemote).toHaveBeenCalledWith('req-view', true);
    expect(screen.getByRole('status').textContent).toContain('「Pixel 8」正在看这台电脑');
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await flush();
    expect(svc.stopRemote).toHaveBeenCalledWith('ses-1');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('Esc takes control back through the service', async () => {
    const svc = fakeService({ requests: [], session: { id: 'ses-1', deviceId: 'd1', deviceName: 'Pixel 8', startedAt: Date.now(), control: true } });
    ui();
    await flush();
    expect(screen.getByRole('status').textContent).toContain('正在控制');
    fireEvent.keyDown(window, { key: 'Escape' });
    await flush();
    expect(svc.takeBackRemote).toHaveBeenCalledWith('ses-1');
    expect(screen.getByRole('status').textContent).toContain('正在看');
  });

  it('a read that started before an answer does not bring the old card back', async () => {
    const svc = fakeService({ requests: [ask('view')], session: null });
    ui();
    await flush();
    // The next read is slow and returns the state from before the answer.
    let release: (a: Answer) => void = () => {};
    svc.remote.mockImplementationOnce(() => new Promise<Answer>((r) => (release = r)));
    await tick(REMOTE_POLL_MS);
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    await flush();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(async () => release({ ok: true, data: { requests: [ask('view')], session: null } }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a refused answer (gone or changed) only re-reads', async () => {
    const svc = fakeService({ requests: [ask('view')], session: null });
    ui();
    await flush();
    svc.decideRemote.mockResolvedValueOnce({ ok: false, code: 'CONFLICT', status: 409 });
    svc.set(EMPTY);
    const reads = svc.remote.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '允许看屏' }));
    await flush();
    await flush();
    expect(svc.remote.mock.calls.length).toBe(reads + 1);
    expect(svc.decideRemote).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

// Replies held back and released in any order (the reviewer's cases).
function heldService() {
  type Held = { kind: string; args: unknown[]; release: (a: Answer | Error) => void };
  const held: Held[] = [];
  const hold = (kind: string) => vi.fn((...args: unknown[]) =>
    new Promise<Answer>((resolve, reject) => held.push({ kind, args, release: (a) => (a instanceof Error ? reject(a) : resolve(a)) })));
  const svc = { remote: hold('read'), decideRemote: hold('decide'), takeBackRemote: hold('takeBack'), stopRemote: hold('stop') };
  setServiceBridge(svc as never);
  const take = (kind: string) => {
    const i = held.findIndex((h) => h.kind === kind);
    if (i < 0) throw new Error(`no held ${kind}`);
    return held.splice(i, 1)[0]!;
  };
  return { svc, held, take };
}
const SESSION: RemoteState = { requests: [], session: { id: 'ses-1', deviceId: 'd1', deviceName: 'Pixel 8', startedAt: Date.now(), control: false } };
const answer = async (h: { release: (a: Answer | Error) => void }, a: Answer | Error) => act(async () => h.release(a));

describe('远程小条 with the service: replies out of order', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetRemote();
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    resetRemote();
    vi.useRealTimers();
  });

  it('two reads answered in reverse order: the older one does not land', async () => {
    const { take } = heldService();
    ui();
    const first = take('read');
    await tick(REMOTE_POLL_MS);
    const second = take('read');
    await answer(second, { ok: true, data: EMPTY });
    await answer(first, { ok: true, data: SESSION });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stop is shown at once and a read sent before it cannot bring the session back', async () => {
    const { svc, take } = heldService();
    ui();
    await answer(take('read'), { ok: true, data: SESSION });
    await tick(REMOTE_POLL_MS);
    const stale = take('read');
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(svc.stopRemote).toHaveBeenCalledWith('ses-1');
    await answer(stale, { ok: true, data: SESSION });
    expect(screen.queryByRole('status')).toBeNull();
    // No polling while the answer is on the way; once it lands, one fresh read follows at once.
    await tick(REMOTE_POLL_MS * 2);
    expect(svc.remote).toHaveBeenCalledTimes(2);
    await answer(take('stop'), { ok: true, data: EMPTY });
    expect(svc.remote).toHaveBeenCalledTimes(3);
    await answer(take('read'), { ok: true, data: EMPTY });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('take back, then stop: a late take-back reply does not bring the session back', async () => {
    const { take } = heldService();
    ui();
    await answer(take('read'), { ok: true, data: { ...SESSION, session: { ...SESSION.session!, control: true } } });
    fireEvent.click(screen.getByRole('button', { name: '收回控制' }));
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await answer(take('stop'), { ok: true, data: EMPTY });
    await answer(take('takeBack'), { ok: true, data: SESSION });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('replies from before the strip was unmounted are dropped', async () => {
    const { take } = heldService();
    const first = ui();
    const old = take('read');
    first.unmount();
    ui();
    const fresh = take('read');
    await answer(fresh, { ok: true, data: EMPTY });
    await answer(old, { ok: true, data: SESSION });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a rejected IPC call counts as failed and re-reads', async () => {
    const { svc, take } = heldService();
    ui();
    await answer(take('read'), { ok: true, data: { requests: [ask('view')], session: null } });
    fireEvent.click(screen.getByRole('button', { name: '允许看屏' }));
    await answer(take('decide'), new Error('ipc gone'));
    expect(svc.remote).toHaveBeenCalledTimes(2);
    await answer(take('read'), { ok: true, data: EMPTY });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('Esc cancels a control request that is still waiting (the picture stays)', async () => {
    const { svc, take } = heldService();
    ui();
    await answer(take('read'), { ok: true, data: { ...SESSION, requests: [ask('control')] } });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(svc.takeBackRemote).toHaveBeenCalledWith('ses-1');
  });
});
