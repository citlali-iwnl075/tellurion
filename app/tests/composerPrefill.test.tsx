import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import zhCN from '@/i18n/locales/zh-CN';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetProfile } from '@/lib/profile';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import {
  appendPromptToDraft,
  clearComposerPrefill,
  isTabularName,
  requestComposerPrefill,
  takeComposerPrefill,
} from '@/lib/composerPrefill';
import { attachmentKindOf, fileNameExt, setAttachmentBridge, type AttachmentBridge, type AttachmentRef } from '@/lib/attachments';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

const ref = (token: string, name: string, size = 1024): AttachmentRef => ({
  token,
  name,
  ext: fileNameExt(name),
  size,
  kind: attachmentKindOf(name),
});

function fakeBridge(picks: AttachmentRef[][] = []) {
  const queue = [...picks];
  const bridge: AttachmentBridge = {
    pick: vi.fn(async () => {
      const data = queue.shift();
      return data ? { ok: true as const, data } : { ok: false as const, code: 'CANCELLED' };
    }),
    addFile: vi.fn(async (file: File) => ({ ok: true as const, data: ref(`tok-${file.name}`, file.name, file.size) })),
    discard: vi.fn(async () => ({ ok: true as const, data: { discarded: true } })),
  };
  return bridge;
}

const chartFor = (name: string) => zhCN['transcribe.prompt.chart'].replace('{{file}}', name);
const homeBox = () => document.querySelector('.spot-input') as HTMLTextAreaElement;
const teamBox = () => document.querySelector('.team-composer textarea') as HTMLTextAreaElement;
const promptButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.att-prompt-btn'));
const waitt = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let svc: MemoryService;

describe('composerPrefill helpers (S125 #37)', () => {
  afterEach(() => clearComposerPrefill());

  it('appendPromptToDraft appends after typed text with one line break and never overwrites', () => {
    expect(appendPromptToDraft('', 'P')).toBe('P');
    expect(appendPromptToDraft('hi', 'P')).toBe('hi\nP');
    expect(appendPromptToDraft('hi\n', 'P')).toBe('hi\nP');
    expect(appendPromptToDraft('hi', '')).toBe('hi');
    expect(appendPromptToDraft('hi', 'P')).not.toBe('P');
  });

  it('isTabularName only accepts csv / tsv / xlsx / xls', () => {
    expect(isTabularName('报价.xlsx')).toBe(true);
    expect(isTabularName('数据.CSV')).toBe(true);
    expect(isTabularName('sheet.tsv')).toBe(true);
    expect(isTabularName('old.xls')).toBe(true);
    expect(isTabularName('设计稿.docx')).toBe(false);
    expect(isTabularName('笔记.md')).toBe(false);
    expect(isTabularName('没有副档名')).toBe(false);
  });

  it('pending prefill is keyed per channel and taken once', () => {
    requestComposerPrefill('a', 'first');
    requestComposerPrefill('a', 'second');
    requestComposerPrefill('b', 'other');
    expect(takeComposerPrefill('a')).toBe('first\nsecond');
    expect(takeComposerPrefill('a')).toBeNull();
    expect(takeComposerPrefill('b')).toBe('other');
    requestComposerPrefill('c', 'x');
    clearComposerPrefill();
    expect(takeComposerPrefill('c')).toBeNull();
  });
});

describe('Prompt prefill buttons on attachments (S125 #37)', () => {
  beforeEach(() => {
    resetAttachmentDrafts();
    localStorage.clear();
    resetPartnerSettings();
    resetProfile();
    resetDrafts();
    clearComposerPrefill();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    setServiceBridge(undefined);
    clearComposerPrefill();
    vi.restoreAllMocks();
  });

  it('TeamScreen: a spreadsheet attachment shows 「做成图表」; clicking it fills the prompt into the draft without sending', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    setAttachmentBridge(fakeBridge([[ref('tok-x', '报价.xlsx', 12_000), ref('tok-d', '设计稿.docx', 3_400)]]));
    const sendCalls = vi.fn();
    const orig = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      sendCalls(...args);
      return orig(...args);
    });
    render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: '附件' }));

    // Only the spreadsheet gets the button; the .docx does not.
    await waitFor(() => expect(promptButtons().map((b) => b.title)).toEqual(['报价.xlsx']));
    expect(promptButtons()[0]!.textContent).toBe('做成图表');

    fireEvent.click(promptButtons()[0]!);
    await waitFor(() => expect(teamBox().value).toBe(chartFor('报价.xlsx')));
    await waitt(80);
    expect(sendCalls).not.toHaveBeenCalled();
    expect(svc.store.get('tellurion')?.some((m) => m.text.includes('报价.xlsx')) ?? false).toBe(false);

    // Removing the spreadsheet removes the prompt button; the draft text stays as typed.
    fireEvent.click(screen.getByRole('button', { name: '移除 报价.xlsx' }));
    await waitFor(() => expect(promptButtons()).toEqual([]));
    expect(teamBox().value).toBe(chartFor('报价.xlsx'));
  }, 15000);

  it('HomeScreen: 「做成图表」 appends the prompt below what was already typed, without sending', async () => {
    setAttachmentBridge(fakeBridge([[ref('tok-c', '第三季预算.csv', 2048)]]));
    const sendCalls = vi.fn();
    const orig = svc.send.bind(svc);
    vi.spyOn(svc, 'send').mockImplementation((...args) => {
      sendCalls(...args);
      return orig(...args);
    });
    render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
    await screen.findByText(/后端第一版已提交/);
    fireEvent.change(homeBox(), { target: { value: '先帮我看一下' } });
    fireEvent.click(screen.getByRole('button', { name: '附件' }));

    await waitFor(() => expect(promptButtons().map((b) => b.title)).toEqual(['第三季预算.csv']));
    fireEvent.click(promptButtons()[0]!);
    await waitFor(() => expect(homeBox().value).toBe(`先帮我看一下\n${chartFor('第三季预算.csv')}`));
    await waitt(80);
    expect(sendCalls).not.toHaveBeenCalled();
  }, 15000);

  it('non-table attachments (docx / md / image) get no prompt button', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    setAttachmentBridge(fakeBridge([[ref('tok-1', '会议记录.docx'), ref('tok-2', '笔记.md'), ref('tok-3', '设计稿.png')]]));
    render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(document.querySelectorAll('.team-composer .att-chip').length).toBe(3));
    expect(promptButtons()).toEqual([]);
  }, 15000);
});
