import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { HousematesImportCard } from '@/components/HousematesImport';
import { LegacyFolderNotice } from '@/components/LegacyFolderNotice';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY } from '@/lib/teams';
import { createDemoWorkspace, setWorkspaceBridge, type WorkspaceBridge } from '@/lib/workspace';
import { createDemoService, type MemoryService } from '@/mock/memoryService';

let svc: MemoryService;
const pick = vi.fn<NonNullable<WorkspaceBridge['pickTeamFolder']>>();
const old = 'D:/old/conversations/users/user/2026/12/claude-temp-123';
const current = () => svc.channelList.find(c => c.id === 'physics')!;
const button = () => screen.getByRole('button', { name: '选择文件夹' });

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(CURRENT_TEAM_KEY, 'physics');
  svc = createDemoService(Date.now());
  setServiceBridge(svc);
  pick.mockReset().mockResolvedValue({ ok: true, data: 'D:/Project' });
  setWorkspaceBridge({ ...createDemoWorkspace(), pickTeamFolder: pick });
});
afterEach(() => {
  cleanup();
  setWorkspaceBridge(null);
  setServiceBridge(undefined);
  localStorage.clear();
});

it('shows the active team warning and preserves existing grants after a busy retry', async () => {
  Object.assign(current(), { workspaceDir: old, filePolicy: 'auto-edit', workspaceExtraDirs: ['D:/Docs'] });
  svc.setTeamWorkspaceError = 'TEAM_BUSY';
  render(<I18nProvider locale="zh-CN"><TeamScreen /></I18nProvider>);
  await screen.findByText(/旧版的临时文件夹/);
  expect(pick).not.toHaveBeenCalled();
  fireEvent.click(button());
  expect(await screen.findByText(/还有伙伴正在工作/)).toBeTruthy();
  expect(current().workspaceDir).toBe(old);
  svc.setTeamWorkspaceError = null;
  fireEvent.click(button());
  await waitFor(() => expect(screen.queryByText(/旧版的临时文件夹/)).toBeNull());
  expect(pick).toHaveBeenCalledWith('physics', false);
  expect(svc.setTeamWorkspaceRequests[1]).toMatchObject({
    teamId: 'physics', dir: 'D:/Project', mode: 'auto-edit', extraDirs: ['D:/Docs'],
  });
});

it.each([null, 'D:/Project', 'D:/project/temp-42'])('ignores normal or absent folders (%s)', workspaceDir => {
  render(<I18nProvider locale="zh-CN"><LegacyFolderNotice team={{ ...current(), workspaceDir }} /></I18nProvider>);
  expect(screen.queryByText(/旧版的临时文件夹/)).toBeNull();
});

it('does not authorize canceled, duplicate or stale selections', async () => {
  Object.assign(current(), { workspaceDir: old, workspaceExtraDirs: ['D:/Docs'] });
  const team = { ...current() };
  render(<I18nProvider locale="zh-CN"><LegacyFolderNotice team={team} /></I18nProvider>);
  pick.mockResolvedValueOnce({ ok: true, data: null }).mockResolvedValueOnce({ ok: true, data: 'D:/Docs' });
  fireEvent.click(button());
  await waitFor(() => expect(button().hasAttribute('disabled')).toBe(false));
  fireEvent.click(button());
  await screen.findByText(/已经选过这个文件夹/);
  current().workspaceExtraDirs = [];
  fireEvent.click(button());
  await screen.findByText(/选择已失效/);
  expect(svc.setTeamWorkspaceRequests).toHaveLength(0);
});

it('limits the completion list to imported teams and updates only the chosen row', async () => {
  current().workspaceDir = old;
  const read = svc.channels.bind(svc);
  const initialized = new Set<string>();
  vi.spyOn(svc, 'channels').mockImplementation(async () => {
    for (const c of svc.channelList) {
      if (c.kind !== 'team' || !c.id.startsWith('hm-') || initialized.has(c.id)) continue;
      c.workspaceDir = old;
      initialized.add(c.id);
    }
    return read();
  });
  render(<I18nProvider locale="zh-CN"><HousematesImportCard /></I18nProvider>);
  fireEvent.click(screen.getByRole('button', { name: '选择资料库' }));
  fireEvent.click(await screen.findByRole('button', { name: '开始导入' }, { timeout: 4000 }));
  const rows = await screen.findAllByRole('listitem', undefined, { timeout: 4000 });
  expect(rows).toHaveLength(2);
  fireEvent.click(within(rows[1]!).getByRole('button', { name: '选择文件夹' }));
  await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
  expect(svc.setTeamWorkspaceRequests[0]).toMatchObject({ teamId: 'hm-1', mode: 'ask', dir: 'D:/Project' });
  expect(current().workspaceDir).toBe(old);
  expect(screen.getByText('产品官网改版')).toBeTruthy();
}, 12000);
