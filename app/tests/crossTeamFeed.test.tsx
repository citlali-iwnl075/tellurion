import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { resetDrafts } from '@/lib/drafts';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { setServiceBridge } from '@/lib/service';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { crossTeamInfo, parseCrossTeam, type CrossTeamInfo } from '@/lib/crossTeam';

const NOW = new Date(2026, 11, 17, 1, 30).getTime();
let svc: MemoryService;

beforeEach(() => {
  localStorage.clear();
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
  svc = createDemoService(NOW);
  setServiceBridge(svc);
});

afterEach(() => {
  cleanup();
  resetPartnerSettings();
  resetDrafts();
  resetAttachmentDrafts();
});

const wrap = (node: ReactNode) => <I18nProvider locale="zh-CN">{node}</I18nProvider>;
const renderTeam = () => render(wrap(<TeamScreen />));
const cards = () => Array.from(document.querySelectorAll('.cross-team-card')) as HTMLElement[];

const SNAPSHOT: CrossTeamInfo = {
  sourceTeamId: 'physics',
  sourceTeamName: '示例团队',
  sourcePartnerId: 'ext-1',
  sourcePartnerName: '示例助手',
  targetPartnerId: 'codex',
};

/** A cross-team fixture message: kind 'cross_team' plus the optional crossTeam snapshot. */
const writeCrossTeam = (id: string, text: string, crossTeam: unknown, author = { id: 'ext-1', name: '示例助手' }) => {
  const e = svc.writeMessage('tellurion', id, text, 'desktop', author, NOW, null, null, 'cross_team');
  (e.message as unknown as { crossTeam?: unknown }).crossTeam = crossTeam;
  return e.message!;
};

const waitFeed = async () => {
  await waitFor(() => {
    expect(document.querySelector('.script-feed[aria-busy="true"]')).toBeNull();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('S213 parseCrossTeam / crossTeamInfo type guard', () => {
  it('accepts the documented snapshot and normalizes a missing / blank target to null', () => {
    expect(parseCrossTeam(SNAPSHOT)).toEqual(SNAPSHOT);
    expect(parseCrossTeam({ ...SNAPSHOT, targetPartnerId: undefined })).toEqual({ ...SNAPSHOT, targetPartnerId: null });
    expect(parseCrossTeam({ ...SNAPSHOT, targetPartnerId: null })).toEqual({ ...SNAPSHOT, targetPartnerId: null });
    expect(parseCrossTeam({ ...SNAPSHOT, targetPartnerId: '   ' })).toEqual({ ...SNAPSHOT, targetPartnerId: null });
  });

  it('rejects every malformed shape instead of throwing', () => {
    const bad: unknown[] = [
      undefined,
      null,
      'oops',
      42,
      [],
      {},
      { sourceTeamId: 'physics' },
      { ...SNAPSHOT, sourceTeamId: '' },
      { ...SNAPSHOT, sourceTeamName: 42 },
      { ...SNAPSHOT, sourcePartnerId: '  ' },
      { ...SNAPSHOT, sourcePartnerName: null },
      { ...SNAPSHOT, targetPartnerId: 7 },
      { ...SNAPSHOT, targetPartnerId: {} },
    ];
    for (const raw of bad) expect(parseCrossTeam(raw)).toBeNull();
  });

  it('only reads the snapshot from a message whose kind is cross_team', () => {
    expect(crossTeamInfo({ kind: 'cross_team', crossTeam: SNAPSHOT })).toEqual(SNAPSHOT);
    expect(crossTeamInfo({ kind: 'summary', crossTeam: SNAPSHOT })).toBeNull();
    expect(crossTeamInfo({ kind: 'chat', crossTeam: SNAPSHOT })).toBeNull();
    expect(crossTeamInfo({ kind: undefined, crossTeam: SNAPSHOT })).toBeNull();
    expect(crossTeamInfo({ kind: 'cross_team', crossTeam: { sourceTeamId: 'x' } })).toBeNull();
    expect(crossTeamInfo({ kind: 'cross_team' })).toBeNull();
  });
});

describe('S213 cross-team message card in the chat feed', () => {
  it('draws a card with the badge, source snapshot, mention target and the body (keeping line breaks)', async () => {
    writeCrossTeam('ct-1', '第一行\n第二行', SNAPSHOT);
    renderTeam();
    await waitFor(() => expect(cards().length).toBe(1));
    await waitFeed();
    const card = cards()[0]!;
    expect(card.getAttribute('role')).toBe('note');
    expect(card.querySelector('.cross-team-badge')?.textContent).toBe('跨团队消息');
    expect(card.querySelector('.cross-team-from')?.textContent).toBe('来自团队「示例团队」的伙伴 示例助手');
    expect(card.querySelector('.cross-team-to')?.textContent).toBe('→ 给 Codex');
    const body = card.querySelector('.cross-team-text') as HTMLElement;
    expect(body.textContent).toBe('第一行\n第二行');
    // Sits in the chat feed, but is neither a user message nor a partner reply row.
    expect(card.closest('.script-feed')).toBeTruthy();
    expect(card.closest('.script-entry')).toBeNull();
    expect(card.closest('.script-summary')).toBeNull();
    expect(card.closest('.feed-responder')).toBeNull();
    // Nothing about the cross-team text leaked into an ordinary partner / user row.
    const inEntry = Array.from(document.querySelectorAll('.script-entry')).some((r) => r.textContent?.includes('第一行'));
    expect(inEntry).toBe(false);
  });

  it('hangs a leading full-width opening bracket so the first body line shares the left edge', async () => {
    writeCrossTeam('ct-bracket', '「第 3 题」的受力图\n第二行', SNAPSHOT);
    writeCrossTeam('ct-plain', '普通开头\n第二行', SNAPSHOT);
    renderTeam();
    await waitFor(() => expect(cards().length).toBe(2));
    await waitFeed();
    const bodies = cards().map((c) => c.querySelector('.cross-team-text') as HTMLElement);
    expect(bodies[0]!.classList.contains('cross-team-hang')).toBe(true);
    expect(bodies[1]!.classList.contains('cross-team-hang')).toBe(false);
    expect(bodies[0]!.textContent).toBe('「第 3 题」的受力图\n第二行');
  });

  it('omits the 「→ 给」 part when no partner was woken or the id is not a known partner', async () => {
    writeCrossTeam('ct-no-target', '仅留言', { ...SNAPSHOT, targetPartnerId: undefined });
    writeCrossTeam('ct-unknown-target', '点名查无此人', { ...SNAPSHOT, targetPartnerId: 'nobody-here' });
    renderTeam();
    await waitFor(() => expect(cards().length).toBe(2));
    await waitFeed();
    for (const card of cards()) {
      expect(card.querySelector('.cross-team-badge')?.textContent).toBe('跨团队消息');
      expect(card.querySelector('.cross-team-from')?.textContent).toBe('来自团队「示例团队」的伙伴 示例助手');
      expect(card.querySelector('.cross-team-to')).toBeNull();
    }
    expect(cards().map((c) => c.querySelector('.cross-team-text')?.textContent)).toEqual(['仅留言', '点名查无此人']);
  });

  it('falls back to an ordinary message (no card, no crash) when crossTeam is missing or malformed', async () => {
    const bad: unknown[] = [
      undefined,
      null,
      'oops',
      [],
      { sourceTeamId: 'physics' },
      { ...SNAPSHOT, sourceTeamName: 42 },
      { ...SNAPSHOT, sourceTeamId: '   ' },
      { ...SNAPSHOT, targetPartnerId: 7 },
    ];
    bad.forEach((raw, i) => writeCrossTeam(`ct-bad-${i}`, `退回一般讯息 ${i}`, raw));
    writeCrossTeam('ct-good', '正常的跨团队消息', SNAPSHOT);
    renderTeam();
    await waitFor(() => expect(cards().length).toBe(1));
    await waitFeed();
    expect(cards()[0]!.querySelector('.cross-team-text')?.textContent).toBe('正常的跨团队消息');
    // Each malformed message still shows as an ordinary partner row with its text and author snapshot.
    const rows = Array.from(document.querySelectorAll('.script-entry')) as HTMLElement[];
    for (let i = 0; i < bad.length; i++) {
      const row = rows.find((r) => r.textContent?.includes(`退回一般讯息 ${i}`));
      expect(row).toBeTruthy();
      expect(row!.textContent).toContain('示例助手');
    }
    // No malformed message ended up as a card.
    expect(cards().length).toBe(1);
    expect(cards()[0]!.textContent).not.toContain('退回一般讯息');
  });

  it('keeps cross-team messages out of the reply-steps query (replyIds)', async () => {
    const ct = writeCrossTeam('ct-reply', '跨团队消息不进回覆串', SNAPSHOT);
    const normal = svc.writeMessage('tellurion', 'p-reply', '伙伴的一般讯息', 'desktop', { id: 'codex', name: '龙娘' }, NOW + 1).message!;
    const seen: string[][] = [];
    const orig = svc.runSteps.bind(svc);
    svc.runSteps = async (ch: string, ids: string[]) => {
      seen.push([...ids]);
      return orig(ch, ids);
    };
    renderTeam();
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    await waitFeed();
    const asked = seen.flat();
    expect(asked).toContain(normal.id);
    expect(asked).not.toContain(ct.id);
  });
});
