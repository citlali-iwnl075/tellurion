import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { RemoteViewer } from '@/components/RemoteViewer';
import { ASK_MS, createDemoLink, type DemoOptions } from '@/lib/remoteView';

const ANSWER = 1000;
function open(options: DemoOptions = {}) {
  const link = createDemoLink({ answerMs: ANSWER, ...options });
  const onClose = vi.fn();
  render(
    <I18nProvider locale="zh-CN">
      <RemoteViewer link={link} hostName="示例笔电" onClose={onClose} />
    </I18nProvider>,
  );
  return { link, onClose };
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe('手机遥控页 (第 6 批, phone side, pretend computer)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // One frame per flush of the touchpad sender.
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => setTimeout(() => run(0), 16));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('asks to view first, then control separately; the touchpad only appears in control and moves the pointer', () => {
    const { link } = open();
    expect(screen.queryByRole('application')).toBeNull();
    click('看电脑画面');
    expect(screen.getByText('等电脑那边允许看屏')).toBeTruthy();
    wait(ANSWER);
    expect(screen.getByText('只看画面')).toBeTruthy();
    expect(screen.queryByRole('application')).toBeNull();

    click('申请控制');
    expect(screen.getByText('等电脑那边允许控制')).toBeTruthy();
    wait(ANSWER);
    expect(screen.getByText('控制中')).toBeTruthy();

    const pad = screen.getByRole('application', { name: '触控板' });
    fireEvent.pointerDown(pad, { pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(pad, { pointerId: 1, clientX: 160, clientY: 100 });
    fireEvent.pointerUp(pad, { pointerId: 1, clientX: 160, clientY: 100 });
    wait(20);
    expect(link.received.flat().some((e) => (e as { t: string }).t === 'move')).toBe(true);
    expect(link.state().cursor.x).toBeGreaterThan(0.5);

    // The key strip under the pad, for one-handed clicks.
    click('右键');
    wait(20);
    expect(link.received.flat()).toContainEqual({ t: 'click', b: 'right', n: 1 });
  });

  it('an allowed view does not run out when the request time would have passed', () => {
    open();
    click('看电脑画面');
    wait(ASK_MS + ANSWER);
    expect(screen.getByText('只看画面')).toBeTruthy();
  });

  it('a declined view ends the connection, and reconnecting asks again from the start', () => {
    open({ view: 'deny' });
    click('看电脑画面');
    wait(ANSWER);
    expect(screen.getByText('电脑那边拒绝了')).toBeTruthy();
    click('重新连接');
    expect(screen.getByText('等电脑那边允许看屏')).toBeTruthy();
  });

  it('when the computer takes control back, the pad goes away and this connection cannot ask again', () => {
    const { link } = open();
    click('看电脑画面');
    wait(ANSWER);
    click('申请控制');
    wait(ANSWER);
    act(() => link.owner.takeBack());
    expect(screen.queryByRole('application')).toBeNull();
    expect(screen.getByText(/电脑那边收回了控制。要再控制，先断开再重新连接。/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '申请控制' })).toBeNull();
    // Still watching.
    expect(screen.getByText('只看画面')).toBeTruthy();
  });

  it('an unanswered control request runs out and keeps the view', () => {
    open({ control: 'silent' });
    click('看电脑画面');
    wait(ANSWER);
    click('申请控制');
    wait(ASK_MS);
    expect(screen.getByText(/控制请求没有回应。/)).toBeTruthy();
    expect(screen.getByText('只看画面')).toBeTruthy();
  });

  it('pad input after control ends reaches nothing; closing disconnects', () => {
    const { link, onClose } = open();
    click('看电脑画面');
    wait(ANSWER);
    click('申请控制');
    wait(ANSWER);
    click('交还控制');
    link.sendPad(JSON.stringify([{ t: 'move', dx: 50, dy: 0 }]));
    expect(link.received).toHaveLength(0);
    click('关闭');
    expect(link.state().phase).toBe('idle');
    expect(onClose).toHaveBeenCalled();
  });
});
