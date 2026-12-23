import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { readSendKey, shouldSend, writeSendKey, type SendKeyEvent } from '@/lib/sendKey';

const ev = (over: Partial<SendKeyEvent> = {}): SendKeyEvent => ({ key: 'Enter', ...over });

describe('shouldSend', () => {
  it('enter mode: Enter sends, Shift+Enter and Ctrl+Enter do not', () => {
    expect(shouldSend(ev(), 'enter')).toBe(true);
    expect(shouldSend(ev({ shiftKey: true }), 'enter')).toBe(false);
    expect(shouldSend(ev({ ctrlKey: true }), 'enter')).toBe(false);
    expect(shouldSend(ev({ metaKey: true }), 'enter')).toBe(false);
    expect(shouldSend(ev({ key: 'a' }), 'enter')).toBe(false);
  });

  it('ctrl-enter mode: Ctrl+Enter (or Cmd+Enter) sends, plain Enter and Shift+Enter do not', () => {
    expect(shouldSend(ev({ ctrlKey: true }), 'ctrl-enter')).toBe(true);
    expect(shouldSend(ev({ metaKey: true }), 'ctrl-enter')).toBe(true);
    expect(shouldSend(ev(), 'ctrl-enter')).toBe(false);
    expect(shouldSend(ev({ shiftKey: true, ctrlKey: true }), 'ctrl-enter')).toBe(false);
    expect(shouldSend(ev({ key: 'a', ctrlKey: true }), 'ctrl-enter')).toBe(false);
  });

  it('never sends while an input method is composing, in either mode', () => {
    expect(shouldSend(ev({ isComposing: true }), 'enter')).toBe(false);
    expect(shouldSend(ev({ nativeEvent: { isComposing: true } }), 'enter')).toBe(false);
    expect(shouldSend(ev({ ctrlKey: true, isComposing: true }), 'ctrl-enter')).toBe(false);
    expect(shouldSend(ev({ ctrlKey: true, nativeEvent: { isComposing: true } }), 'ctrl-enter')).toBe(false);
    expect(shouldSend(ev({ altKey: true }), 'enter')).toBe(false);
  });

  it('stores the preference in localStorage, defaulting to enter', () => {
    localStorage.clear();
    expect(readSendKey()).toBe('enter');
    writeSendKey('ctrl-enter');
    expect(localStorage.getItem('tellurion.sendKey')).toBe('ctrl-enter');
    expect(readSendKey()).toBe('ctrl-enter');
    writeSendKey('enter');
    expect(readSendKey()).toBe('enter');
    localStorage.setItem('tellurion.sendKey', 'bogus');
    expect(readSendKey()).toBe('enter');
  });
});

describe('TeamScreen send key preference', () => {
  let svc: MemoryService;
  const box = () => screen.getByRole('textbox', { name: /对伙伴说点什么/ }) as HTMLTextAreaElement;

  function renderTeam() {
    return render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );
  }

  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('default (Enter) mode shows the Enter hint and sends on Enter', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    expect(screen.getByText('Enter 发送，Shift+Enter 换行')).toBeTruthy();
    fireEvent.change(box(), { target: { value: '测试一下' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(box().value).toBe(''));
    expect(svc.sentRecipients.size).toBe(1);
  });

  it('ctrl-enter mode: Enter does not send, Ctrl+Enter does, and the hint follows the setting', async () => {
    localStorage.setItem('tellurion.sendKey', 'ctrl-enter');
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    expect(screen.getByText('Ctrl+Enter 发送，Enter 换行')).toBeTruthy();
    fireEvent.change(box(), { target: { value: '先别送出' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box().value).toBe('先别送出');
    expect(svc.sentRecipients.size).toBe(0);
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(box().value).toBe(''));
    expect(svc.sentRecipients.size).toBe(1);
  });

  it('does not send on Enter while composing', async () => {
    renderTeam();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(box(), { target: { value: '正在选字' } });
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true });
    expect(box().value).toBe('正在选字');
    expect(svc.sentRecipients.size).toBe(0);
  });
});
