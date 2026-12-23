import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import {
  attachmentToRef,
  createDemoAttachments,
  demoFileForToken,
  formatSize,
  setAttachmentBridge,
} from '@/lib/attachments';
import { quoteFromMessage } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import type { Attachment } from '../../protocol/index';

const att = (id: string, name: string, bytes: number, kind: Attachment['kind'] = 'file'): Attachment => ({
  id,
  name,
  mime: kind === 'image' ? 'image/png' : 'application/octet-stream',
  bytes,
  kind,
});

const teamUi = () => render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);

let svc: MemoryService;

describe('Attachments in messages (S68)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    svc.teamActivities.clear(); // nobody busy: a send goes straight out, not to the draft box (S482)
    setAttachmentBridge(null);
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    setServiceBridge(undefined);
    vi.restoreAllMocks();
  });

  it('TeamScreen: a message with attachments shows read-only chips with name and size, no remove button', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const doc = att('a1', '季度报告.docx', 48_200);
    const img = att('a2', '首页设计.png', 2_310_000, 'image');
    const e = svc.writeMessage('tellurion', 'req-att-1', '请看附件', 'desktop', { id: 'owner', name: '你' }, Date.now(), null, [doc, img]);
    teamUi();

    const row = await waitFor(() => {
      const el = document.querySelector(`.script-feed [data-seq="${e.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(await within(row).findByText('请看附件')).toBeTruthy();
    const names = Array.from(row.querySelectorAll<HTMLElement>('.att-chip .att-chip-name')).map((el) => el.textContent);
    expect(names).toEqual(['季度报告.docx', '首页设计.png']);
    const sizes = Array.from(row.querySelectorAll<HTMLElement>('.att-chip .att-chip-size')).map((el) => el.textContent);
    expect(sizes).toEqual([formatSize(48_200), formatSize(2_310_000)]);
    const chips = row.querySelectorAll('.att-chip');
    expect(chips[0]!.getAttribute('data-kind')).toBe('office');
    expect(chips[1]!.getAttribute('data-kind')).toBe('image');
    // Read-only: no remove button anywhere in the list, and the list is marked read-only.
    expect(within(row.querySelector('.att-chips') as HTMLElement).queryByRole('button')).toBeNull();
    expect(row.querySelector('.att-chips')!.className).toContain('att-chips-readonly');
    // Text and chips live under the same body.
    expect(row.querySelector('.script-body .script-text')).toBeTruthy();
  });

  it('TeamScreen: an attachments-only message has no empty text block', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const e = svc.writeMessage('tellurion', 'req-att-2', '', 'desktop', { id: 'owner', name: '你' }, Date.now(), null, [
      att('a1', '只有附件.pdf', 1_048_576),
    ]);
    teamUi();

    const row = await waitFor(() => {
      const el = document.querySelector(`.script-feed [data-seq="${e.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => expect(row.querySelector('.att-chip-name')?.textContent).toBe('只有附件.pdf'));
    expect(row.querySelector('.script-text')).toBeNull();
    expect(row.querySelector('.script-body .att-chips')).toBeTruthy();
  });

  it('TeamScreen: quoting a message with attachments shows "N 个附件" in the QuoteBar', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    const e = svc.writeMessage('tellurion', 'req-att-3', '带两个附件的讯息', 'desktop', { id: 'owner', name: '你' }, Date.now(), null, [
      att('a1', '一.docx', 2_048),
      att('a2', '二.xlsx', 4_096),
    ]);
    teamUi();

    const row = await waitFor(() => {
      const el = document.querySelector(`.script-feed [data-seq="${e.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    fireEvent.click(within(row).getByRole('button', { name: '引用' }));
    const bar = await waitFor(() => {
      const el = document.querySelector('.quote-bar') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(bar.textContent).toContain('带两个附件的讯息');
    expect(bar.textContent).toContain('2 个附件');
  });

  it('quoteFromMessage: carries attachmentCount only when the quoted message has attachments', () => {
    const base = { id: 'm1', channelSeq: 3, authorId: 'owner', authorName: '你', text: '原文' };
    expect(quoteFromMessage({ ...base })).not.toHaveProperty('attachmentCount');
    const quoted = quoteFromMessage({ ...base, attachments: [att('a1', '一.txt', 10), att('a2', '二.txt', 20)] });
    expect(quoted.attachmentCount).toBe(2);
    expect(quoted.text).toBe('原文');
  });

  it('attachmentToRef: converts a server Attachment to the chip shape (id -> token, ext from name)', () => {
    expect(attachmentToRef(att('a1', '表格.XLSX', 2_048))).toEqual({ token: 'a1', name: '表格.XLSX', ext: 'xlsx', size: 2_048, kind: 'office' });
    expect(attachmentToRef(att('a2', '照片.jpeg', 1_000, 'image'))).toEqual({ token: 'a2', name: '照片.jpeg', ext: 'jpeg', size: 1_000, kind: 'image' });
    expect(attachmentToRef(att('a3', 'readme', 12))).toEqual({ token: 'a3', name: 'readme', ext: '', size: 12, kind: 'text' });
  });

  it('demo flow: picking and sending from the team composer puts fake attachments on the message and the chips appear', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    setAttachmentBridge(createDemoAttachments());
    teamUi();

    fireEvent.click(await screen.findByRole('button', { name: '附件' }));
    await waitFor(() => expect(document.querySelectorAll('.team-composer .att-chip')).toHaveLength(1));
    expect(document.querySelector('.team-composer .att-chip-name')!.textContent).toBe('会议记录 2026-12-17.docx');

    // Attachments-only send (no text typed).
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    const demo = demoFileForToken('demo-1');
    await waitFor(() => {
      const feedChip = document.querySelector('.script-feed .att-chip-name');
      expect(feedChip?.textContent).toBe(demo.name);
    });
    expect(document.querySelector('.team-composer .att-chip')).toBeNull();
    const rows = document.querySelectorAll('.script-feed [data-seq]');
    const last = rows[rows.length - 1] as HTMLElement;
    expect(last.querySelector('.script-text')).toBeNull();
    expect(last.querySelector('.script-body .att-chip-size')!.textContent).toBe(formatSize(demo.size));

    // The stored demo message carries fake attachment data.
    const stored = svc.store.get('tellurion')!.at(-1)!;
    expect(stored.text).toBe('');
    expect(stored.attachments).toHaveLength(1);
    expect(stored.attachments![0]!.name).toBe('会议记录 2026-12-17.docx');
    expect(stored.attachments![0]!.kind).toBe('file');
    expect(stored.attachments![0]!.bytes).toBe(48_320);

    // Quoting that attachment-only message shows the count (and the no-text marker) in the QuoteBar.
    fireEvent.click(within(last).getByRole('button', { name: '引用' }));
    const bar = await waitFor(() => {
      const el = document.querySelector('.quote-bar') as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    expect(bar.textContent).toContain('1 个附件');
    expect(bar.textContent).toContain('（没有文字）');
  });

  it('mock service send: attachmentTokens become fake attachments named after the demo token files', async () => {
    const res = await svc.send('tellurion', 'req-demo-send-1', '有附件', null, null, null, ['demo-2', 'demo-3']);
    expect(res.ok).toBe(true);
    const stored = svc.store.get('tellurion')!.at(-1)!;
    expect(stored.text).toBe('有附件');
    expect(stored.attachments).toHaveLength(2);
    expect(stored.attachments![0]).toMatchObject({
      id: 'demo-2',
      name: '第三季预算表.xlsx',
      kind: 'file',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      bytes: 1_572_864,
    });
    expect(stored.attachments![1]).toMatchObject({
      id: 'demo-3',
      name: '设计稿 首页.png',
      kind: 'image',
      mime: 'image/png',
      bytes: 2_310_000,
    });
    // A plain send still has no attachments field at all.
    const plain = await svc.send('tellurion', 'req-demo-send-2', '没有附件', null, null, null, null);
    expect(plain.ok).toBe(true);
    expect(svc.store.get('tellurion')!.at(-1)).not.toHaveProperty('attachments');
  });

  it('parallel view: messages with attachments show read-only chips, and an attachments-only line has no empty text block', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    const withText = svc.writeMessage('d-tellurion-codex', 'req-pv-att-1', '看这两个附件', 'desktop', { id: 'owner', name: '你' }, Date.now(), null, [
      att('p1', '规格.docx', 20_480),
      att('p2', '截图.png', 512_000, 'image'),
    ]);
    const onlyAtt = svc.writeMessage('d-tellurion-codex', 'req-pv-att-2', '', 'desktop', { id: 'owner', name: '你' }, Date.now(), null, [
      att('p3', '只有这个.xlsx', 8_192),
    ]);
    teamUi();

    const codex = await waitFor(() => screen.getByRole('region', { name: 'Codex' }));
    const row1 = await waitFor(() => {
      const el = codex.querySelector(`[data-seq="${withText.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => {
      const names = Array.from(row1.querySelectorAll<HTMLElement>('.att-chip .att-chip-name')).map((el) => el.textContent);
      expect(names).toEqual(['规格.docx', '截图.png']);
    });
    const sizes = Array.from(row1.querySelectorAll<HTMLElement>('.att-chip .att-chip-size')).map((el) => el.textContent);
    expect(sizes).toEqual([formatSize(20_480), formatSize(512_000)]);
    expect(within(row1.querySelector('.att-chips') as HTMLElement).queryByRole('button')).toBeNull();
    expect(row1.querySelector('.pv-line > .msg-attachments')).toBeTruthy();

    const row2 = await waitFor(() => {
      const el = codex.querySelector(`[data-seq="${onlyAtt.channelSeq}"]`) as HTMLElement | null;
      expect(el).toBeTruthy();
      return el!;
    });
    await waitFor(() => expect(row2.querySelector('.att-chip-name')?.textContent).toBe('只有这个.xlsx'));
    expect(row2.querySelector('.pv-text')).toBeNull();
    expect(row2.querySelector('.pv-line > .msg-attachments')).toBeTruthy();
  });
});
