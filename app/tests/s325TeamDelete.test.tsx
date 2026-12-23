// S325: 团队设置 → 归档或删除, and restoring archived teams from the home sidebar.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, setTeamArchived, useArchivedTeams } from '@/lib/teams';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';
import { TeamDangerZone } from '@/components/TeamDangerZone';

let svc: MemoryService;
const teams = () => svc.channelList.filter((c) => c.kind === 'team');

function ArchivedProbe() {
  const list = useArchivedTeams();
  return <div data-testid="archived">{list.map((c) => c.name).join(',')}</div>;
}

describe('S325 archive and delete a team', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
  });
  afterEach(() => {
    cleanup();
    setServiceBridge(undefined);
  });

  it('deletes only after the confirm step and reports what was removed', async () => {
    const target = teams()[0]!;
    let closed = 0;
    render(
      <I18nProvider locale="zh-CN">
        <TeamDangerZone team={target} onClose={() => closed++} allowDelete />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    expect(svc.deleteTeamRequests).toHaveLength(0);
    expect(await screen.findByText(`删除「${target.name}」？`)).toBeTruthy();
    expect(screen.getByText(/不能恢复。工作文件夹里的文件和伙伴都会保留/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    await screen.findByText(new RegExp(`已删除「${target.name}」`));
    expect(svc.deleteTeamRequests).toHaveLength(1);
    expect(svc.deleteTeamRequests[0]).toMatchObject({ teamId: target.teamId, expectedRevision: target.revision ?? 1 });
    expect(teams().some((c) => c.teamId === target.teamId)).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(closed).toBe(1);
  });

  it('cancel leaves the team alone; a busy team explains why it was not deleted', async () => {
    const target = teams()[0]!;
    svc.busyTeams.add(target.teamId);
    render(
      <I18nProvider locale="zh-CN">
        <TeamDangerZone team={target} onClose={() => {}} allowDelete />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    expect(svc.deleteTeamRequests).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    await screen.findByText(`删除「${target.name}」？`);
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/还有工作没结束/);
    expect(teams().some((c) => c.teamId === target.teamId)).toBe(true);
  });

  it('pins the version when the confirm opens; a change meanwhile asks to confirm again', async () => {
    const target = teams()[0]!;
    render(
      <I18nProvider locale="zh-CN">
        <TeamDangerZone team={target} onClose={() => {}} allowDelete />
      </I18nProvider>,
    );
    // A change before the confirm opens is picked up by the re-read …
    let i = svc.channelList.findIndex((c) => c.teamId === target.teamId && c.kind === 'team');
    svc.channelList[i] = { ...svc.channelList[i]!, revision: (target.revision ?? 1) + 5 };
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    await screen.findByText(`删除「${target.name}」？`);
    // … a change after it opened makes the delete ask again.
    i = svc.channelList.findIndex((c) => c.teamId === target.teamId && c.kind === 'team');
    target.revision = (target.revision ?? 1) + 5;
    svc.channelList[i] = { ...svc.channelList[i]!, revision: (target.revision ?? 1) + 1 };
    fireEvent.click(screen.getByRole('button', { name: '删除团队' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/团队刚有变动/);
    expect(svc.deleteTeamRequests[0]).toMatchObject({ expectedRevision: target.revision ?? 1 });
    expect(screen.queryByText(`删除「${target.name}」？`)).toBeNull();
    expect(teams().some((c) => c.teamId === target.teamId)).toBe(true);
  });

  it('shows delete by default since S325b, and nothing for the seed team', () => {
    const target = teams()[0]!;
    const { unmount } = render(
      <I18nProvider locale="zh-CN">
        <TeamDangerZone team={target} onClose={() => {}} />
      </I18nProvider>,
    );
    expect(screen.getByRole('button', { name: '删除团队' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '归档团队' })).toBeTruthy();
    expect(screen.getByText(/定时任务和简报也会暂停/)).toBeTruthy();
    unmount();
    const { container } = render(
      <I18nProvider locale="zh-CN">
        <TeamDangerZone team={{ ...target, teamId: 'home' }} onClose={() => {}} allowDelete />
      </I18nProvider>,
    );
    expect(container.textContent).toBe('');
  });

  it.each([false,true])('archiving removes a team from the active picker and restoring brings it back (phone=%s)', async (isPhone) => {
    const target = teams()[0]!;
    localStorage.setItem(CURRENT_TEAM_KEY, target.id);
    render(
      <I18nProvider locale="zh-CN">
        <TeamScreen isPhone={isPhone} />
        <ArchivedProbe />
      </I18nProvider>,
    );
    const entry = () => isPhone
      ? screen.queryByRole('option', { name: target.name })
      : within(screen.getByRole('complementary', {name:'选择团队'})).queryByText(target.name)?.closest('button') ?? null;
    await waitFor(() => expect(entry()).not.toBeNull());
    const res = await setTeamArchived(target.teamId, 'req-archive', true);
    expect(res.ok).toBe(true);
    await waitFor(() => expect(entry()).toBeNull());
    await waitFor(() => expect(screen.getByTestId('archived').textContent).toBe(target.name));
    const back = await setTeamArchived(target.teamId, 'req-restore', false);
    expect(back.ok).toBe(true);
    await waitFor(() => expect(entry()).not.toBeNull());
    await waitFor(() => expect(screen.getByTestId('archived').textContent).toBe(''));
  });
});
