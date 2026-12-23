// S160a (#16): an interrupted run keeps the part it already produced — neutral note（已中断 ·
// 以下是已输出的部分）, neutral marker（已中断）where there is no room for the note, the old
// sentence only when nothing was written, and a draft sent in comes back to an empty box.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge, type Result } from '@/lib/service';
import { resetDrafts, useServerDraft } from '@/lib/drafts';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import type { Event } from '../../protocol/index';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
const column = (name: string) => screen.getByRole('region', { name });

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
  setServiceBridge(svc);
});
afterEach(() => {
  cleanup();
  resetDrafts();
  setServiceBridge(undefined);
});

describe('drafts: restoreSent (S160a)', () => {
  it('hands the sent text back once, only while the box is empty, and saves it again', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    let id = '';
    await act(async () => {
      const res = await result.current.send('帮我写一个长网页', async () => ({
        ok: true,
        data: { kind: 'messageCreated', channelId: 'general', message: { id: 'm-sent-1' } },
      }) as unknown as Result<Event>);
      id = res.ok ? res.data.message!.id : '';
    });
    expect(id).toBe('m-sent-1');
    expect(result.current.text).toBe('');
    act(() => expect(result.current.restoreSent(id)).toBe(true));
    expect(result.current.text).toBe('帮我写一个长网页');
    await waitFor(() => expect(svc.drafts.get('general')?.text).toBe('帮我写一个长网页'));
    // the handed-back text is consumed: clearing the box by hand must not bring it back again
    act(() => result.current.setText(''));
    expect(result.current.restoreSent(id)).toBe(false);
    expect(result.current.text).toBe('');
  });

  it('never overwrites something typed into the box since the message was sent', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    let id = '';
    await act(async () => {
      const res = await result.current.send('第一版', async () => ({
        ok: true,
        data: { kind: 'messageCreated', channelId: 'general', message: { id: 'm-sent-2' } },
      }) as unknown as Result<Event>);
      id = res.ok ? res.data.message!.id : '';
    });
    act(() => result.current.setText('新的想法'));
    expect(result.current.restoreSent(id)).toBe(false);
    expect(result.current.text).toBe('新的想法');
    // the stale sent text was dropped, so clearing the box later does not resurrect it
    act(() => result.current.setText(''));
    expect(result.current.restoreSent(id)).toBe(false);
    expect(result.current.text).toBe('');
  });

  it('ignores message ids this box did not send', async () => {
    const { result } = renderHook(() => useServerDraft('general'));
    await waitFor(() => expect(result.current.savedRevision).toBe(0));
    expect(result.current.restoreSent('m-unknown')).toBe(false);
    expect(result.current.text).toBe('');
  });
});

describe('mock: interrupt keeps partial text (S160a)', () => {
  it('writes an interrupted reply from the partner when the run had produced text, and nothing when it had not', async () => {
    svc.partialTexts.set('run-claude', '前半段内容，后半段还没写完。');
    const res = await svc.interrupt('run-claude');
    expect(res.ok).toBe(true);
    const page = await svc.messages('d-tellurion-claude', null, 50);
    const last = page.data.items.at(-1)!;
    expect(last.text).toBe('前半段内容，后半段还没写完。');
    expect(last.interrupted).toBe(true);
    expect(last.kind ?? null).toBeNull();
    expect(last.authorId).toBe('claude');
    expect(svc.directActivities.get('d-tellurion-claude')?.phase).toBe('interrupted');

    // a run that produced a single character: setting '' / whitespace writes no reply either
    const before = (await svc.messages('d-tellurion-gemini', null, 50)).data.items.length;
    act(() => svc.setActivity('d-tellurion-gemini', { runId: 'run-g5', phase: 'running', busySince: Date.now() }));
    svc.partialTexts.set('run-g5', '   ');
    const r2 = await svc.interrupt('run-g5');
    expect(r2.ok).toBe(true);
    const after = (await svc.messages('d-tellurion-gemini', null, 50)).data.items.length;
    expect(after).toBe(before);
  });

  it('demo preview flag seeds an interrupted run that kept its partial reply', async () => {
    const demo = createDemoService(new Date(2026, 11, 17, 1, 30).getTime(), { interrupted: true });
    const page = await demo.messages('d-tellurion-claude', null, 50);
    const last = page.data.items.at(-1)!;
    expect(last.interrupted).toBe(true);
    expect(last.text).toContain('项目页写到一半');
    expect(demo.directActivities.get('d-tellurion-claude')?.phase).toBe('interrupted');
  });
});

describe('parallel view: interrupted partial reply (S160a)', () => {
  beforeEach(() => {
    svc.teamActivities.clear();
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
  });

  it('keeps the partial text with a neutral note and marker, not the old error-style line', async () => {
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    svc.partialTexts.set('run-claude', '前半段输出内容。');
    fireEvent.click(within(claude).getByRole('button', { name: '中断' }));
    expect(await within(within(claude).getByRole('log')).findByText('前半段输出内容。')).toBeTruthy();
    const note = within(claude).getByText('已中断 · 以下是已输出的部分');
    expect(note.className).toContain('interrupted-note');
    const badge = within(claude).getByText(/^已中断 · (你按了停止|原因不明)$/);
    expect(badge.className).toContain('interrupted-badge');
    expect(within(claude).queryByText('上一个任务被中断了')).toBeNull();
  });

  it('without any partial text shows the old sentence in a neutral style and no note', async () => {
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    fireEvent.click(within(claude).getByRole('button', { name: '中断' }));
    const line = await within(claude).findByText('上一个任务被中断了 · 原因不明');
    expect(line.className).toContain('pv-interrupted-note');
    expect(line.className).not.toContain('composer-error');
    expect(within(claude).queryByText('已中断 · 以下是已输出的部分')).toBeNull();
    expect(within(claude).queryByText(/^已中断 · (你按了停止|原因不明)$/)).toBeNull();
  });

  it('interrupting a run that started from the box hands the text back when the box is still empty', async () => {
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    await within(within(claude).getByRole('log')).findByText('把 Token 战绩页做出来，四个分页都要有。');
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '帮我写一个火箭发射模拟器' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await within(within(claude).getByRole('log')).findByText('帮我写一个火箭发射模拟器')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe(''));
    const sent = (await svc.messages('tellurion', null, 50)).data.items.at(-1)!;
    expect(sent.text).toBe('帮我写一个火箭发射模拟器');
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'completed', queued: 0, queue: [], runId: null, busySince: null });
      svc.setTeamActivity('tellurion', 'claude', { runId: 'run-claude-2', messageId: sent.id, phase: 'running', queued: 0, queue: [], busySince: Date.now() });
      svc.partialTexts.set('run-claude-2', '火箭已经升空，接下来画轨迹。');
    });
    const stop = await within(claude).findByRole('button', { name: '中断' });
    fireEvent.click(stop);
    expect(await within(within(claude).getByRole('log')).findByText('火箭已经升空，接下来画轨迹。')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe('帮我写一个火箭发射模拟器'));
    await waitFor(() => expect(svc.drafts.get('d-tellurion-claude')?.text).toBe('帮我写一个火箭发射模拟器'));
  });

  it('does not overwrite text typed into the box after sending', async () => {
    ui();
    const claude = await waitFor(() => column('Claude'));
    await within(claude).findByText('正在处理');
    await within(within(claude).getByRole('log')).findByText('把 Token 战绩页做出来，四个分页都要有。');
    const box = within(claude).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '第一版需求' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await within(within(claude).getByRole('log')).findByText('第一版需求')).toBeTruthy();
    await waitFor(() => expect(box.value).toBe(''));
    const sent = (await svc.messages('tellurion', null, 50)).data.items.at(-1)!;
    fireEvent.change(box, { target: { value: '先改一半' } });
    act(() => {
      svc.setActivity('d-tellurion-claude', { phase: 'completed', queued: 0, queue: [], runId: null, busySince: null });
      svc.setTeamActivity('tellurion', 'claude', { runId: 'run-claude-3', messageId: sent.id, phase: 'running', queued: 0, queue: [], busySince: Date.now() });
      svc.partialTexts.set('run-claude-3', '写到一半了。');
    });
    fireEvent.click(await within(claude).findByRole('button', { name: '中断' }));
    expect(await within(within(claude).getByRole('log')).findByText('写到一半了。')).toBeTruthy();
    expect(box.value).toBe('先改一半');
  });
});

describe('team room: interrupted reply and live row (S160a)', () => {
  it('shows the note above the partial reply and the neutral marker in the live row', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    let triggerId = '';
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-160', '请整理一下部署步骤', 'desktop');
      triggerId = trig.message!.id;
      svc.setTeamActivity('tellurion', 'claude', {
        runId: 'run-t160',
        messageId: triggerId,
        phase: 'interrupted',
        queued: 0,
        queue: [],
        busySince: null,
        thinkingSeconds: 0,
        steps: [],
      });
      svc.writeMessage('tellurion', 'int-160', '已经查了一半的资料', 'desktop', { id: 'claude', name: '小克' }, Date.now(), null, null, undefined, '', true);
    });
    expect(await screen.findByText('已中断 · 以下是已输出的部分')).toBeTruthy();
    expect(screen.getByText('已经查了一半的资料')).toBeTruthy();
    const row = document.querySelector('.team-live-row[data-partner="claude"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('已中断'));
    expect(row.textContent).not.toContain('上一个任务被中断了');
  });

  it('keeps the old sentence in the live row when the interrupted partner wrote nothing', async () => {
    ui();
    await waitFor(() => expect(document.querySelectorAll('.script-entry').length).toBeGreaterThan(0));
    act(() => {
      const trig = svc.writeMessage('tellurion', 'trig-161', '请整理一下部署步骤', 'desktop');
      svc.setTeamActivity('tellurion', 'claude', {
        runId: 'run-t161',
        messageId: trig.message!.id,
        phase: 'interrupted',
        queued: 0,
        queue: [],
        busySince: null,
        thinkingSeconds: 0,
        steps: [],
      });
    });
    const row = document.querySelector('.team-live-row[data-partner="claude"]') as HTMLElement;
    await waitFor(() => expect(row.textContent).toContain('上一个任务被中断了'));
    expect(screen.queryByText('已中断 · 以下是已输出的部分')).toBeNull();
  });
});
