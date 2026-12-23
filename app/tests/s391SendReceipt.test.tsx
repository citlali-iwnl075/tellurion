// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
  localStorage.setItem('tellurion.currentTeam', 'tellurion');
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(Date.now());
  svc.teamActivities.clear();
  setServiceBridge(svc);
});
afterEach(() => { cleanup(); resetDrafts(); setServiceBridge(undefined); vi.restoreAllMocks(); });

async function open(parallel = false) {
  if (parallel) localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
  render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
  const sel = parallel ? '.pv-col textarea' : '.team-composer textarea';
  return waitFor(() => {
    const box = document.querySelector<HTMLTextAreaElement>(sel);
    expect(box).toBeTruthy();
    return box!;
  });
}
function send(box: HTMLTextAreaElement) {
  fireEvent.change(box, { target: { value: '请整理会议记录' } });
  fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
}

it('keeps the actionable error visible under the compact composer rules', async () => {
  // jsdom does not evaluate media queries. Apply just the compact rule set.
  const css = readFileSync(resolve(__dirname, '../src/renderer/src/styles/calm.css'), 'utf8');
  const compact = css.match(/@media \(max-width: 1280px\) \{([\s\S]*?)\n\}/)?.[1];
  expect(compact).toBeTruthy();
  const style = document.createElement('style');
  style.textContent = compact!;
  document.head.appendChild(style);
  try {
    vi.spyOn(svc, 'send').mockResolvedValueOnce({ ok: false, code: 'OFFLINE' } as never);
    const box = await open();
    send(box);
    const error = await screen.findByText('没连上服务，连接恢复后再发。');
    expect(getComputedStyle(error.closest('.composer-hint')!).display).not.toBe('none');
  } finally {
    style.remove();
  }
});

for (const parallel of [false, true]) {
  const view = parallel ? 'parallel column' : 'chat';
  for (const [code, hint] of [['OFFLINE', '没连上服务，连接恢复后再发。'], ['NOT_FOUND', '有伙伴停用或移除了，请重新选收件人。']] as const) {
    it(view + ' distinguishes ' + code + ' and keeps the draft', async () => {
      const post = vi.spyOn(svc, 'send').mockResolvedValueOnce({ ok: false, code } as never);
      const get = vi.spyOn(svc, 'sentMessage');
      const box = await open(parallel);
      send(box);
      await screen.findByText(hint);
      expect(box.value).toBe('请整理会议记录');
      expect(post).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
    });
  }

  it(view + ' checks the original id on reconnect without another send', async () => {
    const listeners = new Set<() => void>();
    vi.spyOn(svc as ServiceBridge, 'onStatus').mockImplementation(cb => {
      const ready = () => cb({state:'ready'});
      listeners.add(ready);
      return () => listeners.delete(ready);
    });
    const deliver = svc.send.bind(svc);
    const post = vi.spyOn(svc, 'send').mockImplementationOnce(async (...args) => {
      await deliver(...args);
      return {ok:false, code:'SEND_UNKNOWN'} as never;
    });
    const get = vi.spyOn(svc,'sentMessage').mockResolvedValueOnce({ok:false,code:'OFFLINE'});
    const box = await open(parallel);
    send(box);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    listeners.forEach(ready => ready());
    await waitFor(() => expect(box.value).toBe(''));
    expect(get).toHaveBeenLastCalledWith('tellurion', post.mock.calls[0]![1]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it(view + ' recovers an acknowledged write automatically, without a second POST', async () => {
    const deliver = svc.send.bind(svc);
    const post = vi.spyOn(svc, 'send').mockImplementationOnce(async (...args) => {
      await deliver(...args);
      return { ok: false, code: 'NETWORK' } as never;
    });
    const get = vi.spyOn(svc, 'sentMessage');
    const box = await open(parallel);
    send(box);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(box.value).toBe(''));
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('不确定是否已发出，请先核对。')).toBeNull();
  });

  it(view + ' checks the room receipt after a lost response, even after a reload', async () => {
    const deliver = svc.send.bind(svc);
    const post = vi.spyOn(svc, 'send').mockImplementationOnce(async (...args) => {
      await deliver(...args);
      throw new Error('lost response');
    });
    const get = vi.spyOn(svc, 'sentMessage').mockResolvedValueOnce({ ok: false, code: 'OFFLINE' });
    const box = await open(parallel);
    send(box);
    await screen.findByText('不确定是否已发出，请先核对。');
    const key = post.mock.calls[0]![1];
    expect(get).toHaveBeenCalledWith('tellurion', key);
    expect(box.value).toBe('请整理会议记录');
    cleanup();
    resetDrafts();
    const again = await open(parallel);
    expect(again.value).toBe('请整理会议记录');
    fireEvent.click(await screen.findByRole('button', { name: '核对' }));
    await waitFor(() => expect(again.value).toBe(''));
    expect(get.mock.calls).toEqual([['tellurion', key], ['tellurion', key]]);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it(view + ' needs a separate user action after a confirmed miss and keeps the original key', async () => {
    const post = vi.spyOn(svc, 'send').mockResolvedValueOnce({ ok: false, code: 'TIMEOUT' } as never);
    const get = vi.spyOn(svc, 'sentMessage').mockRejectedValueOnce(new Error('lost lookup'));
    const box = await open(parallel);
    send(box);
    await screen.findByText('不确定是否已发出，请先核对。');
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await screen.findByText('已确认没发出，可以重试。');
    expect(get).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(1);
    expect(box.value).toBe('请整理会议记录');
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(box.value).toBe(''));
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]![1]).toBe(post.mock.calls[0]![1]);
  });

  it(view + ' unlocks the box when the original channel no longer exists', async () => {
    vi.spyOn(svc, 'send').mockResolvedValueOnce({ ok: false, code: 'TIMEOUT' } as never);
    vi.spyOn(svc, 'sentMessage').mockResolvedValue({ ok: false, code: 'NOT_FOUND' });
    const box = await open(parallel);
    send(box);
    await screen.findByText('有伙伴停用或移除了，请重新选收件人。');
    expect(box.value).toBe('请整理会议记录');
    expect(box.readOnly).toBe(false);
  });
}
