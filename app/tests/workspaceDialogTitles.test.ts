// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => ({
  dialog: { showOpenDialog: vi.fn() },
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  uiLocale: null as string | null,
}));

vi.mock('electron', () => ({
  dialog: saved.dialog,
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      saved.handlers.set(channel, fn);
    },
    removeHandler: (channel: string) => saved.handlers.delete(channel),
  },
}));
vi.mock('../src/main/ipcGuard', () => ({
  senderIs: (event: unknown, win: unknown) => event === win && win !== null && win !== undefined,
}));
vi.mock('../src/main/service', () => ({
  mainWorkspace: () => ({ info: () => ({}) }),
}));
vi.mock('../src/main/workspaceGrants', () => ({
  pinnedDirectory: (_ws: unknown, dir: string) => ({ ok: true, path: dir }),
  rememberTeamPick: () => {},
}));
vi.mock('../src/main/notify/runNotify', () => ({
  currentUiLocale: () => saved.uiLocale,
}));

import { registerWorkspaceIpc, workspaceDialogTitles } from '../src/main/workspaceIpc';

describe('workspace dialog titles follow the UI language', () => {
  beforeEach(() => {
    saved.handlers.clear();
    saved.dialog.showOpenDialog.mockReset();
    saved.uiLocale = null;
  });

  it('has all four languages and falls back to English when the UI language is unknown', () => {
    expect(workspaceDialogTitles('zh-CN').folder).toBe('选择工作文件夹');
    expect(workspaceDialogTitles('zh-TW').folder).toBe('選擇工作資料夾');
    expect(workspaceDialogTitles('en').folder).toBe('Choose workspace folder');
    expect(workspaceDialogTitles('ja').folder).toBe('作業フォルダーを選択');
    expect(workspaceDialogTitles(null)).toEqual(workspaceDialogTitles('en'));
    expect(workspaceDialogTitles()).toEqual(workspaceDialogTitles('en'));
  });

  it('pickFolder uses the title for the language the renderer reported', async () => {
    const win = { id: 1 } as never;
    registerWorkspaceIpc(() => win);
    const pickFolder = saved.handlers.get('workspace:pickFolder');
    expect(pickFolder).toBeTypeOf('function');
    saved.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\work'] });

    // Before the renderer reports a language: English.
    await expect(pickFolder!(win)).resolves.toEqual({ ok: true, data: 'C:\\work' });
    expect(saved.dialog.showOpenDialog.mock.calls[0][1]).toMatchObject({ title: 'Choose workspace folder' });

    saved.uiLocale = 'ja';
    await pickFolder!(win);
    expect(saved.dialog.showOpenDialog.mock.calls[1][1]).toMatchObject({ title: '作業フォルダーを選択' });

    saved.uiLocale = 'zh-TW';
    await pickFolder!(win);
    expect(saved.dialog.showOpenDialog.mock.calls[2][1]).toMatchObject({ title: '選擇工作資料夾' });
  });

  it('pickTeamFolder uses the extra / team titles for the current language', async () => {
    const win = { id: 1 } as never;
    saved.uiLocale = 'zh-CN';
    registerWorkspaceIpc(() => win);
    const pickTeamFolder = saved.handlers.get('workspace:pickTeamFolder');
    expect(pickTeamFolder).toBeTypeOf('function');
    saved.dialog.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['C:\\team'] });

    await expect(pickTeamFolder!(win, null, true)).resolves.toEqual({ ok: true, data: 'C:\\team' });
    expect(saved.dialog.showOpenDialog.mock.calls[0][1]).toMatchObject({ title: '选择额外允许的文件夹' });

    await expect(pickTeamFolder!(win, null, false)).resolves.toEqual({ ok: true, data: 'C:\\team' });
    expect(saved.dialog.showOpenDialog.mock.calls[1][1]).toMatchObject({ title: '选择团队工作文件夹' });
  });
});
