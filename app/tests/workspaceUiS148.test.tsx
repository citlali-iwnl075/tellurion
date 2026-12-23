import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { SettingsScreen } from '@/screens/SettingsScreen';
import { TeamScreen } from '@/screens/TeamScreen';
import { setServiceBridge } from '@/lib/service';
import { CURRENT_TEAM_KEY, onNavigateRequest } from '@/lib/teams';
import {
  autoFolderPath,
  isWorkspaceErrorCode,
  setWorkspaceBridge,
  teamFilePolicy,
  workspaceErrorKey,
  type WorkspaceBridge,
  type WorkspaceRootInfo,
} from '@/lib/workspace';
import { createDemoService, type MemoryService } from '@/mock/memoryService';
import { resetPartnerSettings } from '@/lib/partnerSettings';
import { resetDrafts } from '@/lib/drafts';

interface FakeWorkspace extends WorkspaceBridge {
  calls: { pick: number; roots: (string | null)[] };
  setPick(dir: string | null): void;
  setFail(act: 'pick' | 'setRoot', code: string | null): void;
  patch(info: Partial<WorkspaceRootInfo>): void;
}

function fakeWorkspace(initial: Partial<WorkspaceRootInfo> = {}): FakeWorkspace {
  let info: WorkspaceRootInfo = {
    path: 'D:\\Tellurion 工作区',
    defaultPath: 'D:\\Tellurion 工作区',
    custom: false,
    fallback: false,
    ...initial,
  };
  let pick: string | null = null;
  let pickFail: string | null = null;
  let rootFail: string | null = null;
  const calls = { pick: 0, roots: [] as (string | null)[] };
  return {
    calls,
    setPick(dir) {
      pick = dir;
    },
    setFail(act, code) {
      if (act === 'pick') pickFail = code;
      else rootFail = code;
    },
    patch(patch) {
      info = { ...info, ...patch };
    },
    info: async () => ({ ok: true, data: { ...info } }),
    pickFolder: async () => {
      calls.pick++;
      return pickFail ? { ok: false, code: pickFail } : { ok: true, data: pick };
    },
    setRoot: async (dir) => {
      calls.roots.push(dir);
      if (rootFail) return { ok: false, code: rootFail };
      info =
        dir === null
          ? { ...info, path: info.defaultPath, custom: false, fallback: false }
          : { ...info, path: dir, custom: true, fallback: false };
      return { ok: true, data: { ...info } };
    },
  };
}

const hostStub = {
  platform: 'win32',
  isDesktop: true,
  onNavigate: () => () => {},
  pet: { resize: () => {}, drag: () => {}, open: () => {}, setVisible: () => {}, isVisible: () => Promise.resolve(true), onVisibility: () => () => {} },
} as unknown as NonNullable<Window['tellurion']>;

const settings = () => {
  render(
    <I18nProvider locale="zh-CN">
      <SettingsScreen />
    </I18nProvider>,
  );
  fireEvent.click(document.querySelector('[data-settings-category="computer"]')!);
};
const teamScreen = () =>
  render(
    <I18nProvider locale="zh-CN">
      <TeamScreen />
    </I18nProvider>,
  );

let svc: MemoryService;
let navigations: string[];
let offNav: () => void;
let ws: FakeWorkspace;

describe('S148 workspace helpers', () => {
  it('autoFolderPath joins the root and the team name, dropping a trailing slash', () => {
    expect(autoFolderPath('D:\\Tellurion 工作区', '小克小队')).toBe('D:\\Tellurion 工作区\\小克小队');
    expect(autoFolderPath('D:\\Tellurion 工作区\\', '小克小队')).toBe('D:\\Tellurion 工作区\\小克小队');
    expect(autoFolderPath('D:/root', 'team')).toBe('D:/root\\team');
    expect(autoFolderPath('/Users/me/Tellurion/', 'team')).toBe('/Users/me/Tellurion/team');
  });

  it('teamFilePolicy defaults to ask for older services', () => {
    expect(teamFilePolicy({ filePolicy: 'auto-edit' })).toBe('auto-edit');
    expect(teamFilePolicy({ filePolicy: 'ask' })).toBe('ask');
    expect(teamFilePolicy({})).toBe('ask');
    expect(teamFilePolicy(null)).toBe('ask');
  });

  it('maps folder failures to one short line each', () => {
    expect(workspaceErrorKey('SYSTEM_DIR')).toBe('workspace.error.systemDir');
    expect(workspaceErrorKey('NOT_WRITABLE')).toBe('workspace.error.notWritable');
    expect(workspaceErrorKey('NOT_DIR')).toBe('workspace.error.notDir');
    expect(workspaceErrorKey('NOT_FOUND')).toBe('workspace.error.notFound');
    expect(workspaceErrorKey('INVALID_DIR')).toBe('workspace.error.invalid');
    expect(workspaceErrorKey('STORAGE')).toBe('workspace.error.storage');
    expect(workspaceErrorKey('HTTP 500')).toBe('workspace.error.failed');
    expect(isWorkspaceErrorCode('SYSTEM_DIR')).toBe(true);
    expect(isWorkspaceErrorCode('HTTP 500')).toBe(false);
  });
});

describe('S148 settings「工作目录」card', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    window.tellurion = hostStub;
  });
  afterEach(() => {
    cleanup();
    setWorkspaceBridge(null);
    delete window.tellurion;
  });

  const card = () => screen.getByRole('region', { name: '工作目录' });

  it('shows the folder in effect; 更换 picks and saves a folder, 恢复默认 goes back', async () => {
    ws = fakeWorkspace();
    setWorkspaceBridge(ws);
    settings();
    await within(await screen.findByRole('region', { name: '工作目录' })).findByText('D:\\Tellurion 工作区');
    expect((within(card()).getByRole('button', { name: '恢复默认' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(card()).queryByText('安装位置不能写入，改用这个文件夹')).toBeNull();

    ws.setPick('D:\\team-files');
    fireEvent.click(within(card()).getByRole('button', { name: '更换' }));
    await within(card()).findByText('D:\\team-files');
    expect(ws.calls.roots).toEqual(['D:\\team-files']);
    expect((within(card()).getByRole('button', { name: '恢复默认' }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(within(card()).getByRole('button', { name: '恢复默认' }));
    await within(card()).findByText('D:\\Tellurion 工作区');
    expect(ws.calls.roots).toEqual(['D:\\team-files', null]);
    expect((within(card()).getByRole('button', { name: '恢复默认' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a cancelled pick leaves the folder as it was', async () => {
    ws = fakeWorkspace();
    setWorkspaceBridge(ws);
    settings();
    await within(await screen.findByRole('region', { name: '工作目录' })).findByText('D:\\Tellurion 工作区');
    ws.setPick(null);
    fireEvent.click(within(card()).getByRole('button', { name: '更换' }));
    await waitFor(() => expect(ws.calls.pick).toBe(1));
    expect(ws.calls.roots).toEqual([]);
    expect(within(card()).getByText('D:\\Tellurion 工作区')).toBeTruthy();
  });

  it('a fallback folder says why the default could not be used', async () => {
    ws = fakeWorkspace({ path: 'C:\\Users\\me\\Documents\\Tellurion 工作区', fallback: true });
    setWorkspaceBridge(ws);
    settings();
    await within(await screen.findByRole('region', { name: '工作目录' })).findByText('C:\\Users\\me\\Documents\\Tellurion 工作区');
    expect(within(card()).getByText('安装位置不能写入，改用这个文件夹')).toBeTruthy();
    expect((within(card()).getByRole('button', { name: '恢复默认' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a refused folder shows one short line and keeps the old path', async () => {
    ws = fakeWorkspace();
    ws.setFail('setRoot', 'SYSTEM_DIR');
    ws.setPick('C:\\Windows');
    setWorkspaceBridge(ws);
    settings();
    await within(await screen.findByRole('region', { name: '工作目录' })).findByText('D:\\Tellurion 工作区');
    fireEvent.click(within(card()).getByRole('button', { name: '更换' }));
    expect((await within(card()).findByRole('alert')).textContent).toBe('不能选系统文件夹');
    expect(within(card()).getByText('D:\\Tellurion 工作区')).toBeTruthy();

    ws.setFail('setRoot', null);
    fireEvent.click(within(card()).getByRole('button', { name: '更换' }));
    await within(card()).findByText('C:\\Windows');
    expect(within(card()).queryByRole('alert')).toBeNull();
  });

  it('settings search finds the 工作目录 card', async () => {
    setWorkspaceBridge(fakeWorkspace());
    settings();
    await screen.findByText('工作目录');
    fireEvent.change(screen.getByRole('searchbox', { name: /搜索设置项/ }), { target: { value: '工作目录' } });
    expect(screen.getByText('工作目录')).toBeTruthy();
    expect(screen.queryByText('设置助手')).toBeNull();
  });
});

describe('S148 team dialog: working folder and 「伙伴改文件」', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
    resetDrafts();
    svc = createDemoService(Date.now());
    setServiceBridge(svc);
    navigations = [];
    offNav = onNavigateRequest((s) => navigations.push(s));
    ws = fakeWorkspace();
    setWorkspaceBridge(ws);
  });
  afterEach(() => {
    cleanup();
    offNav();
    setServiceBridge(undefined);
    setWorkspaceBridge(null);
  });

  const openCreate = async (name: string) => {
    teamScreen();
    await screen.findByText(/后端第一版已提交/);
    fireEvent.click(screen.getByRole('button', { name: '新建团队' }));
    const dialog = screen.getByRole('dialog', { name: '新建团队' });
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: name } });
    return dialog;
  };

  const openEdit = async () => {
    localStorage.setItem(CURRENT_TEAM_KEY, 'physics');
    teamScreen();
    await screen.findByText(/会议的要点/);
    fireEvent.click(screen.getByRole('button', { name: '团队设置' }));
    return screen.getByRole('dialog', { name: '团队设置' });
  };

  it('create: shows where the folder will be made, 先问我 is the default, and both are sent', async () => {
    const dialog = await openCreate('网站改版');
    expect(await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\网站改版')).toBeTruthy();
    const ask = within(dialog).getByRole('radio', { name: '先问我' });
    const auto = within(dialog).getByRole('radio', { name: '直接改，跑命令仍会问' });
    expect(ask.getAttribute('aria-checked')).toBe('true');
    expect(auto.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
    expect(svc.createTeamRequests[0]).toMatchObject({ name: '网站改版', workspaceDir: null, filePolicy: 'ask' });
    const created = svc.channelList.find((c) => c.name === '网站改版')!;
    expect(created).toMatchObject({ workspaceDir: null, filePolicy: 'ask' });
  });

  it('create: picking a folder offers 改用默认; 直接改 is sent with the picked folder', async () => {
    const dialog = await openCreate('网站改版');
    await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\网站改版');
    ws.setPick('D:\\team-files');
    fireEvent.click(within(dialog).getByRole('button', { name: '选择文件夹' }));
    expect(await within(dialog).findByText('D:\\team-files')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '改用默认' })).toBeTruthy();

    // 改用默认 goes back to the auto-created folder hint.
    fireEvent.click(within(dialog).getByRole('button', { name: '改用默认' }));
    expect(await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\网站改版')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: '改用默认' })).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: '选择文件夹' }));
    expect(await within(dialog).findByText('D:\\team-files')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('radio', { name: '直接改，跑命令仍会问' }));
    expect(within(dialog).getByRole('radio', { name: '直接改，跑命令仍会问' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    await waitFor(() => expect(svc.createTeamRequests).toHaveLength(1));
    expect(svc.createTeamRequests[0]).toMatchObject({ workspaceDir: 'D:\\team-files', filePolicy: 'auto-edit' });
    const created = svc.channelList.find((c) => c.name === '网站改版')!;
    expect(created).toMatchObject({ workspaceDir: 'D:\\team-files', filePolicy: 'auto-edit' });
  });

  it('create: a cancelled pick changes nothing; a folder main refuses keeps the dialog with one short line', async () => {
    const dialog = await openCreate('网站改版');
    await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\网站改版');
    ws.setPick(null);
    fireEvent.click(within(dialog).getByRole('button', { name: '选择文件夹' }));
    await waitFor(() => expect(ws.calls.pick).toBe(1));
    expect(within(dialog).getByText('没选时会自动建在 D:\\Tellurion 工作区\\网站改版')).toBeTruthy();

    ws.setPick('C:\\Windows');
    fireEvent.click(within(dialog).getByRole('button', { name: '选择文件夹' }));
    expect(await within(dialog).findByText('C:\\Windows')).toBeTruthy();
    svc.createTeamWorkspaceError = 'SYSTEM_DIR';
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('不能选系统文件夹');
    expect(screen.getByRole('dialog', { name: '新建团队' })).toBeTruthy();
    expect(svc.channelList.some((c) => c.name === '网站改版')).toBe(false);

    svc.createTeamWorkspaceError = null;
    fireEvent.click(within(dialog).getByRole('button', { name: '新建团队' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.channelList.some((c) => c.name === '网站改版')).toBe(true);
    expect(svc.createTeamRequests).toHaveLength(2);
    // Retrying the same content reuses the request id.
    expect(svc.createTeamRequests[1]!.requestId).toBe(svc.createTeamRequests[0]!.requestId);
  });

  it.each(['physics', 'legacy-id'])('edit: changing only the policy saves on team %s', async teamId => {
    svc.channelList = svc.channelList.map(c => c.teamId === 'physics' ? { ...c, teamId } : c);
    const dialog = await openEdit();
    expect(await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\旅行计划')).toBeTruthy();
    const save = within(dialog).getByRole('button', { name: '保存' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(within(dialog).getByRole('radio', { name: '先问我' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(dialog).getByRole('radio', { name: '直接改，跑命令仍会问' }));
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.patchTeamRequests).toHaveLength(0);
    expect(svc.setTeamWorkspaceRequests).toHaveLength(1);
    expect(svc.setTeamWorkspaceRequests[0]).toMatchObject({ teamId, dir: null, mode: 'auto-edit' });
    expect(svc.channelList.find((c) => c.id === 'physics')!.filePolicy).toBe('auto-edit');
  });

  it('S346: shows a legacy temporary directory and saves only the chosen team paths', async () => {
    const team = svc.channelList.find(c => c.id === 'physics')!;
    team.workspaceDir = 'D:\\old\\conversations\\users\\user\\2026\\12\\claude-temp-123';
    team.workspaceExtraDirs = ['D:\\Docs', 'E:\\Old'];
    const picks: [string | null, boolean][] = [];
    ws.pickTeamFolder = async (id, extra) => {
      picks.push([id, extra]);
      return { ok:true, data:extra ? 'D:\\More' : 'D:\\Project' };
    };
    const dialog = within(await openEdit());
    expect(dialog.getByText('这个团队的工作文件夹还是旧版的临时文件夹，请重新选择。')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button',{ name:'选择文件夹' }));
    await dialog.findByText('D:\\Project');
    expect(dialog.queryByText(/旧版的临时文件夹/)).toBeNull();
    fireEvent.click(dialog.getByRole('button',{name:'移除 E:\\Old 的授权'}));
    expect(dialog.queryByText('E:\\Old')).toBeNull();
    fireEvent.click(dialog.getByRole('button',{name:'添加文件夹'}));
    await dialog.findByText('D:\\More');
    expect(picks).toEqual([[team.teamId,false],[team.teamId,true]]);
    fireEvent.click(dialog.getByRole('button',{name:'保存'}));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.setTeamWorkspaceRequests[0]).toMatchObject({dir:'D:\\Project',extraDirs:['D:\\Docs','D:\\More']});
  });

  it('S346: an empty list revokes the last grant and a busy team leaves the edit open', async () => {
    const team = svc.channelList.find(c => c.id === 'physics')!;
    team.workspaceDir = 'D:\\Project';
    team.workspaceExtraDirs = ['E:\\Old'];
    svc.setTeamWorkspaceError = 'TEAM_BUSY';
    const dialog = within(await openEdit());
    fireEvent.click(dialog.getByRole('button',{name:'移除 E:\\Old 的授权'}));
    fireEvent.click(dialog.getByRole('button',{name:'保存'}));
    expect((await dialog.findByRole('alert')).textContent).toMatch(/伙伴正在工作/);
    expect(svc.setTeamWorkspaceRequests[0]?.extraDirs).toEqual([]);
    expect(team.workspaceExtraDirs).toEqual(['E:\\Old']);
  });

  it('edit: 改用默认 + 先问我 clears the old folder; a rename goes first', async () => {
    const channel = svc.channelList.find((c) => c.id === 'physics')!;
    channel.workspaceDir = 'D:\\old-team';
    channel.filePolicy = 'auto-edit';
    const dialog = await openEdit();
    expect(await within(dialog).findByText('D:\\old-team')).toBeTruthy();
    expect(within(dialog).getByRole('radio', { name: '直接改，跑命令仍会问' }).getAttribute('aria-checked')).toBe('true');

    fireEvent.click(within(dialog).getByRole('button', { name: '改用默认' }));
    expect(await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\旅行计划')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('radio', { name: '先问我' }));
    fireEvent.change(within(dialog).getByLabelText('团队名称'), { target: { value: '示例团队' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.patchTeamRequests).toHaveLength(1);
    expect(svc.patchTeamRequests[0]!.req).toMatchObject({ name: '示例团队' });
    expect(svc.setTeamWorkspaceRequests[0]).toMatchObject({ teamId: 'physics', dir: null, mode: 'ask' });
    const updated = svc.channelList.find((c) => c.id === 'physics')!;
    expect(updated).toMatchObject({ name: '示例团队', workspaceDir: null, filePolicy: 'ask' });
  });

  it('edit: a failed workspace save keeps the dialog and retries the same request', async () => {
    const dialog = await openEdit();
    await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\旅行计划');
    fireEvent.click(within(dialog).getByRole('radio', { name: '直接改，跑命令仍会问' }));
    svc.setTeamWorkspaceFails = true;
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('没保存成功');
    expect(screen.getByRole('dialog', { name: '团队设置' })).toBeTruthy();

    svc.setTeamWorkspaceFails = false;
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const reqs = svc.setTeamWorkspaceRequests;
    expect(reqs).toHaveLength(2);
    expect(reqs[1]!.requestId).toBe(reqs[0]!.requestId);
    expect(svc.channelList.find((c) => c.id === 'physics')!.filePolicy).toBe('auto-edit');
  });

  it('edit: a folder main refuses shows one short line by the folder picker and stays open', async () => {
    const dialog = await openEdit();
    await within(dialog).findByText('没选时会自动建在 D:\\Tellurion 工作区\\旅行计划');
    ws.setPick('C:\\Windows');
    fireEvent.click(within(dialog).getByRole('button', { name: '选择文件夹' }));
    expect(await within(dialog).findByText('C:\\Windows')).toBeTruthy();
    svc.setTeamWorkspaceError = 'SYSTEM_DIR';
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('不能选系统文件夹');
    expect(screen.getByRole('dialog', { name: '团队设置' })).toBeTruthy();
    expect(svc.channelList.find((c) => c.id === 'physics')!.workspaceDir ?? null).toBeNull();

    svc.setTeamWorkspaceError = null;
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(svc.channelList.find((c) => c.id === 'physics')!.workspaceDir).toBe('C:\\Windows');
    expect(svc.setTeamWorkspaceRequests).toHaveLength(2);
    expect(svc.setTeamWorkspaceRequests[1]!.requestId).toBe(svc.setTeamWorkspaceRequests[0]!.requestId);
  });
});
