import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HomeScreen } from '@/screens/HomeScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetProfile } from '@/lib/profile';
import { resetAttachmentDrafts } from '@/lib/attachmentScopes';
import { clearComposerPrefill, takeComposerPrefill } from '@/lib/composerPrefill';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import { PARTNERS } from '@/mock/data';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const ui = () => render(<I18nProvider locale="zh-CN"><HomeScreen /></I18nProvider>);
const homeBox = () => document.querySelector('.spot-input') as HTMLTextAreaElement;
const teamBox = () => document.querySelector('.team-composer textarea') as HTMLTextAreaElement;
const destSelect = () => document.querySelector('.dest-pick select') as HTMLSelectElement;
const preview = () => document.querySelector('.dest-preview') as HTMLElement | null;
const chooseDest = (id: string) => fireEvent.change(destSelect(), { target: { value: id } });
const openBtn = () => screen.getByRole('button', { name: '打开团队' });
const cards = () => Array.from(document.querySelectorAll<HTMLElement>('.t-card-btn'));
const cardTitles = () => cards().map((c) => c.querySelector('.t-title')!.textContent!);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function teamChannels() {
  const r = await svc.channels();
  if (!r.ok) throw new Error('channels failed');
  return r.data.items.filter((c) => c.kind === 'team');
}

describe('Home destination team preview (S125b #36)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetProfile();
    resetDrafts();
    resetAttachmentDrafts();
    clearComposerPrefill();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
  });

  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
    clearComposerPrefill();
    vi.restoreAllMocks();
  });

  it('shows the chosen team latest message preview, and 打开团队 carries typed text into that team draft (appended), sending nothing', async () => {
    const nav = vi.fn();
    const off = onNavigateRequest(nav);
    ui();
    await screen.findByText(/后端第一版已提交/);
    const teams = await teamChannels();
    const targetName = cardTitles()[0]!;
    const target = teams.find((c) => c.name === targetName)!;
    expect(target).toBeTruthy();
    // Default destination is 新团队: no preview row.
    expect(preview()).toBeNull();
    // The team already has a draft of its own; the carried text must go below it, not replace it.
    svc.externalDraft(target.id, '团队原本的草稿');
    fireEvent.change(homeBox(), { target: { value: '帮我整理这份预算' } });

    chooseDest(target.id);
    const row = preview();
    if (!row) throw new Error('destination preview did not appear');
    expect(within(row).getByText(targetName)).toBeTruthy();
    expect(within(row).getByRole('button', { name: '打开团队' })).toBeTruthy();
    const card = cards().find((c) => c.querySelector('.t-title')!.textContent === targetName)!;
    // Same latest line as the team card; the latest-message lookup resolves asynchronously.
    await waitFor(() => expect(row.querySelector('.dest-preview-last')!.textContent).toBe(card.querySelector('.t-last')!.textContent));
    expect(row.querySelector('.dest-preview-time')!.textContent).toBeTruthy();

    fireEvent.click(openBtn());
    expect(nav).toHaveBeenCalledWith('team');
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(target.id);
    // The home composer is cleared because the text moved over to the team.
    expect(homeBox().value).toBe('');

    // Entering the team chat: the existing draft stays and the carried text is appended below it.
    cleanup();
    render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
    await waitFor(() => expect(teamBox().value).toBe('团队原本的草稿\n帮我整理这份预算'));
    await wait(80);
    // Nothing was sent by the handoff.
    expect(svc.store.get(target.id)?.some((x) => x.text.includes('帮我整理这份预算')) ?? false).toBe(false);
    off();
  }, 15000);

  it('hides the preview for 新团队, and 开始协作 still sends into the chosen team without jumping', async () => {
    const nav = vi.fn();
    const off = onNavigateRequest(nav);
    ui();
    await screen.findByText(/后端第一版已提交/);
    const teams = await teamChannels();
    const targetName = cardTitles()[0]!;
    const target = teams.find((c) => c.name === targetName)!;
    fireEvent.change(homeBox(), { target: { value: '开会讨论' } });
    chooseDest(target.id);
    expect(preview()).toBeTruthy();
    await waitFor(() => expect(preview()!.querySelector('.dest-preview-last')!.textContent).not.toBe('还没有消息'));

    chooseDest('');
    expect(preview()).toBeNull();

    chooseDest(target.id);
    fireEvent.click(screen.getByRole('button', { name: /开始协作/ }));
    await waitFor(() => expect(svc.store.get(target.id)?.some((x) => x.text.includes('开会讨论'))).toBe(true));
    // 开始协作 behaves as before: it sends, enters the team, and stashes no carried draft.
    expect(nav).toHaveBeenCalledWith('team');
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(target.id);
    expect(takeComposerPrefill(target.id)).toBeNull();
    off();
  }, 15000);

  it('with an empty home composer 打开团队 just opens the team and leaves no pending text', async () => {
    const nav = vi.fn();
    const off = onNavigateRequest(nav);
    ui();
    await screen.findByText(/后端第一版已提交/);
    const teams = await teamChannels();
    const target = teams.find((c) => c.name === cardTitles()[1]!)!;

    chooseDest(target.id);
    fireEvent.click(openBtn());
    expect(nav).toHaveBeenCalledWith('team');
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(target.id);
    expect(takeComposerPrefill(target.id)).toBeNull();

    cleanup();
    render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
    await waitFor(() => expect(document.querySelector('.team-composer textarea')).toBeTruthy());
    await wait(80);
    expect(teamBox().value).toBe('');
    off();
  }, 15000);

  it('when the team remembers parallel view, the carried text targets the lead partner column', async () => {
    const nav = vi.fn();
    const off = onNavigateRequest(nav);
    ui();
    await screen.findByText(/后端第一版已提交/);
    const teams = await teamChannels();
    const targetName = cardTitles()[0]!;
    const target = teams.find((c) => c.name === targetName)!;
    const lead = PARTNERS.find((p) => target.memberIds?.includes(p.id))!;
    localStorage.setItem(`tellurion.teamView.${target.id}`, 'parallel');

    fireEvent.change(homeBox(), { target: { value: '分栏里继续写' } });
    chooseDest(target.id);
    fireEvent.click(openBtn());
    expect(localStorage.getItem(CURRENT_TEAM_KEY)).toBe(target.id);
    // The room composer did not get it; the lead partner's direct column did.
    expect(takeComposerPrefill(target.id)).toBeNull();
    expect(takeComposerPrefill(`d-${target.id}-${lead.id}`)).toBe('分栏里继续写');
    off();
  });
});
