// S75: 「附件」 sits in the right-hand button group of the composer — before 转写音档, the mic and send —
// in TeamScreen, HomeScreen and ParallelView alike.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { setServiceBridge } from '@/lib/service';
import { resetDrafts } from '@/lib/drafts';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { createDemoAttachments, setAttachmentBridge } from '@/lib/attachments';
import { createDemoStt, setSttBridge } from '@/lib/stt';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;

/** Visible buttons inside a container, in DOM order, labelled the way a user reads them. */
function buttonLabels(selector: string): string[] {
  const root = document.querySelector(selector);
  if (!root) throw new Error(`missing container ${selector}`);
  return Array.from(root.querySelectorAll('button'))
    .filter((b) => !b.closest('[aria-hidden="true"]'))
    .map((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim());
}

/** Only the buttons that belong to the composer's right-hand group (never the whole screen). */
const teamRightGroup = () => buttonLabels('.team-composer .spot-tools');
// S86: in HomeScreen the helper tools moved to the left group (with the effort chip); 发到 + 开始协作 stay right.
const homeLeftGroup = () => buttonLabels('.spotlight-box .spot-tools');
const homeRightGroup = () => buttonLabels('.spotlight-box .spot-send');
const parallelRightGroup = () => buttonLabels('.pv-input');

describe('composer button order (S75)', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(new Date(2026, 11, 17, 1, 30).getTime());
    setServiceBridge(svc);
    setAttachmentBridge(createDemoAttachments());
    setSttBridge(createDemoStt());
  });

  afterEach(() => {
    cleanup();
    setAttachmentBridge(null);
    setSttBridge(null);
    setServiceBridge(undefined);
  });

  it('TeamScreen: 附件 comes before 转写音档 → mic → 发送, all in the right-hand group', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );

    await waitFor(() => expect(teamRightGroup()).toContain('附件'));
    // S103b:「请伙伴总结」 joined the same right-hand group, between the mic and 发送.
    expect(teamRightGroup()).toEqual(['附件', '转写音频文件', '语音输入', '请伙伴总结', '发送']);
  });

  it('HomeScreen: helper tools sit on the left (after the effort chip); 发到 + 开始协作 are the right-hand group', async () => {
    render(
      <I18nProvider locale="zh-CN">
        <HomeScreen />
      </I18nProvider>,
    );

    await waitFor(() => expect(homeLeftGroup()).toContain('附件'));
    const left = homeLeftGroup();
    // effort chip first, then 附件 → 转写音档 → mic in the same order as the team composer.
    expect(left.slice(-3)).toEqual(['附件', '转写音频文件', '语音输入']);
    expect(homeRightGroup()).toEqual(['开始协作 ↑']);
    // 发到 stays inside the right-hand group, right before the main button.
    const send = document.querySelector('.spotlight-box .spot-send') as HTMLElement;
    expect(within(send).getByText('发到')).toBeTruthy();
    expect(send.lastElementChild?.textContent).toContain('开始协作');
  });

  it('ParallelView: 附件 sits next to 发送 in the column input, right before it', async () => {
    localStorage.setItem('tellurion.currentTeam', 'tellurion');
    localStorage.setItem('tellurion.teamView.tellurion', 'parallel');
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen />
      </I18nProvider>,
    );

    await waitFor(() => screen.getAllByRole('region', { name: 'Claude' }));
    await waitFor(() => expect(parallelRightGroup()).toContain('附件'));
    const labels = parallelRightGroup();
    const attach = labels.indexOf('附件');
    expect(labels[attach + 1]).toBe('发送');
    expect(labels[labels.length - 1]).toBe('发送');
  });
});
