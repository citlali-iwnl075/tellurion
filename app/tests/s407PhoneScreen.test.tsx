import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhoneScreen } from '@/mobile/PhoneScreen';
import type { ScreenLink, WatchState } from '@/mobile/screenLink';
import { validScreen } from '../src/shared/phone/screen';
import { SCREEN_IDLE_MS, screens } from '../src/main/phone/screen';

afterEach(() => { cleanup(); vi.useRealTimers(); });

function fake() {
  let state: WatchState = { phase: 'idle', control: 'none' };
  const listeners = new Set<() => void>();
  const link = {
    state: () => state,
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    start: vi.fn(), stop: vi.fn(), want: vi.fn(), control: vi.fn(), back: vi.fn(), pad: vi.fn(),
  } satisfies ScreenLink;
  return { link, set: (next: WatchState) => act(() => { state = next; listeners.forEach(l => l()); }) };
}
const picture = { seq: 1, image: '/9j/AAAA', width: 640, height: 400 };

describe('S407 phone screen page', () => {
  it('asks once when opened, shows the wait, the picture and the enlarged view, and stops when closed', () => {
    const { link, set } = fake();
    const close = vi.fn();
    const view = render(<PhoneScreen link={link} locale="zh-CN" onClose={close} />);
    expect(link.start).toHaveBeenCalledTimes(1);
    set({ phase: 'asking', control: 'none', deadline: Date.now() + 20_000 });
    expect(screen.getByRole('status').textContent).toMatch(/等你在电脑上允许\s*20 秒/);
    set({ phase: 'viewing', control: 'none', picture });
    expect(screen.getByRole('img', { name: '电脑画面' }).getAttribute('src')).toBe('data:image/jpeg;base64,/9j/AAAA');
    fireEvent.click(screen.getByRole('button', { name: '放大' }));
    expect(screen.getByRole('img').style.width).toBe('240%');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(close).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(link.stop).toHaveBeenCalledTimes(1);
  });

  it('says why it ended, drops the last picture and only asks again on request', () => {
    const { link, set } = fake();
    render(<PhoneScreen link={link} locale="zh-CN" onClose={() => {}} />);
    for (const [end, text] of [['denied', '电脑上拒绝了'], ['expired', '电脑上没有回应'], ['stopped', '电脑上停止了'], ['lost', '连接断了']] as const) {
      set({ phase: 'ended', control: 'none', end });
      expect(screen.getByRole('status').textContent).toContain(text);
      expect(screen.queryByRole('img')).toBeNull();
    }
    expect(link.start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    expect(link.start).toHaveBeenCalledTimes(2);
  });

  it('accepts only JPEG pictures that belong to a running view', () => {
    const state = { phase: 'viewing', control: 'none' };
    expect(validScreen({ state, picture })).toBe(true);
    expect(validScreen({ state: { ...state, phase: 'asking', left: 5 } })).toBe(true);
    for (const bad of [null, {}, { state: { ...state, phase: 'x' } }, { state: { ...state, phase: 'ended' }, picture },
      { state, picture: { ...picture, image: 'PHN2Zz4=' } }, { state, picture: { ...picture, image: '/9j/"><b>' } }, { state, picture: { ...picture, width: 9999 } }]) {
      expect(validScreen(bad)).toBe(false);
    }
  });
});

describe('S407 permission upkeep', () => {
  const gate = { device: 'd', generation: 1, peer: 'p', check: async () => true };
  const service = (ask: () => unknown = () => ({})) => {
    const calls: string[] = [];
    let n = 0;
    return { calls, c: { request: vi.fn(async (path: string) => {
      calls.push(path.replace('/v1/internal/remote/connections', ''));
      if (path.endsWith('/connections')) return `c${++n}`;
      if (path.endsWith('/ask')) return ask();
      if (path.endsWith('/state')) return { asking: 'view', usedView: true, usedControl: false, sessionId: null, control: false };
      return null;
    }) } as never };
  };

  it('ends a view the phone stopped asking for, and waits for the old one to be cleaned up before asking again', async () => {
    vi.useFakeTimers();
    let refuse = 2;
    const { c, calls } = service(() => { if (refuse-- > 0) throw Object.assign(Error('REVISION_CONFLICT'), { status: 409 }); return {}; });
    const s = screens(c, { capture: async () => null });
    const opening = s.begin(gate);
    await vi.advanceTimersByTimeAsync(1000);
    const { token } = await opening;
    expect(calls).toEqual(['', '/c1/ask', '/c1/ask', '/c1/ask']);
    const next = { token, act: 'next', after: 0, width: 900 };
    expect((await s.step(next, 'p', () => true)).state.phase).toBe('asking');
    await expect(s.step(next, 'other', () => true)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(SCREEN_IDLE_MS + 1100);
    expect(calls.at(-1)).toBe('/c1/close');
    await expect(s.step(next, 'p', () => true)).rejects.toThrow();
    await s.close();
  });

  it('closes the connection when the card cannot be shown or the phone lost its pairing', async () => {
    const busy = service(() => { throw Object.assign(Error('BUSY'), { status: 503 }); });
    const a = screens(busy.c, { capture: async () => null });
    await expect(a.begin(gate)).rejects.toThrow();
    expect(busy.calls.at(-1)).toBe('/c1/close');
    await a.close();
    const ok = service();
    let paired = true;
    const b = screens(ok.c, { capture: async () => null });
    const { token } = await b.begin({ ...gate, check: async () => paired });
    paired = false;
    await expect(b.step({ token, act: 'next', after: 0, width: 900 }, 'p', () => true)).rejects.toThrow();
    expect(ok.calls.at(-1)).toBe('/c1/close');
    await b.close();
  });
});

describe('S408 control from the phone', () => {
  const viewing = { phase: 'viewing', pointer: true, picture } as const;
  it('asks separately, shows the pad only while allowed, and says why it ended', () => {
    const { link, set } = fake();
    render(<PhoneScreen link={link} locale="zh-CN" onClose={() => {}} />);
    set({ phase: 'viewing', control: 'none', picture });
    expect(screen.queryByRole('button', { name: '申请控制' })).toBeNull();
    set({ ...viewing, control: 'none' });
    fireEvent.click(screen.getByRole('button', { name: '申请控制' }));
    expect(link.control).toHaveBeenCalledTimes(1);
    set({ ...viewing, control: 'asking', deadline: Date.now() + 20_000 });
    expect(screen.getByRole('status').textContent).toMatch(/等你在电脑上允许控制\s*20 秒/);
    expect(screen.queryByRole('group')).toBeNull();
    set({ ...viewing, control: 'on' });
    const pad = screen.getByRole('group', { name: '触控板' });
    const at = (x: number) => [{ identifier: 1, clientX: x, clientY: 10, target: pad }] as never;
    fireEvent.touchStart(pad, { targetTouches: at(10) });
    fireEvent.touchMove(pad, { targetTouches: at(60) });
    fireEvent.touchEnd(pad, { targetTouches: [] });
    expect(link.pad.mock.calls[0][0]).toMatchObject({ t: 'move', dy: 0 });
    fireEvent.click(screen.getByRole('button', { name: '右键' }));
    expect(link.pad).toHaveBeenLastCalledWith({ t: 'click', b: 'right', n: 1 });
    fireEvent.click(screen.getByRole('button', { name: '交还控制' }));
    expect(link.back).toHaveBeenCalledTimes(1);
    set({ ...viewing, control: 'spent', note: 'takenBack' });
    expect(screen.queryByRole('group')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('电脑上收回了控制');
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    expect(link.stop).toHaveBeenCalledTimes(1);
    expect(link.start).toHaveBeenCalledTimes(2);
  });
});
