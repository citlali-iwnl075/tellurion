// @vitest-environment node
import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createWorkspace, type Workspace } from '../src/main/workspace';
import { checkTeamFolders, pinnedDirectory, rememberTeamPick } from '../src/main/workspaceGrants';

let temp: string, main: string, other: string, ws: Workspace, window: object;
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), 'tellurion-grants-')));
  main = join(temp, '工作目录');
  other = join(temp, 'more files');
  await Promise.all([mkdir(main), mkdir(other)]);
  ws = createWorkspace({isPackaged:false, execPath:process.execPath, home:temp,
    userData:join(temp,'private'), documents:join(temp, 'docs')});
  window = {};
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(temp, {recursive:true, force:true, maxRetries:3});
});

it('accepts native choices only for their window, team, purpose and identical save retry', () => {
  const save = (id: string, sender = window, team: string | null = 'a') =>
    checkTeamFolders(ws,sender,team,id,main,[other]);
  expect(() => save('edit')).toThrow('WORKSPACE_RESELECT');
  rememberTeamPick(window,'a',false,main);
  rememberTeamPick(window,'a',false,other);
  expect(() => save('edit')).toThrow('WORKSPACE_RESELECT');
  rememberTeamPick(window,'a',true,other);
  expect(() => save('edit',{})).toThrow('WORKSPACE_RESELECT');
  expect(() => save('edit',window,'b')).toThrow('WORKSPACE_RESELECT');
  expect(() => save('edit',window,null)).toThrow('WORKSPACE_RESELECT');
  expect(save('edit')).toEqual({dir:main,extraDirs:[other]});
  expect(save('edit')).toEqual({dir:main,extraDirs:[other]});
  expect(() => save('restore')).toThrow('WORKSPACE_RESELECT');
});

it('keeps current grants, removes just one, and will not silently promote an extra to the primary folder', () => {
  const current = {workspaceDir:main,workspaceExtraDirs:[other]};
  const change = (dir: string | null, dirs: unknown) => checkTeamFolders(ws,window,'a','edit',dir,dirs,current);
  expect(change(main,[other]).extraDirs).toEqual([other]);
  expect(change(main,[]).extraDirs).toEqual([]);
  expect(change(null,[]).dir).toBeNull();
  expect(() => change(other,[])).toThrow('WORKSPACE_RESELECT');
  expect(() => change(null,[other])).toThrow('INVALID_DIR');
  expect(() => change(main,[main])).toThrow('WORKSPACE_DUPLICATE');
  expect(() => change(main,[other,other])).toThrow('WORKSPACE_DUPLICATE');
  expect(() => change(main,Array(9).fill(other))).toThrow('INVALID_DIR');
  expect(() => change(main,'x')).toThrow('INVALID_DIR');
});

it('rejects expired picks and missing folders, roots, home, app data, hidden controls and junctions', async () => {
  vi.useFakeTimers({toFake:['Date']});
  rememberTeamPick(window,null,false,main);
  vi.setSystemTime(Date.now()+31*60_000);
  expect(() => checkTeamFolders(ws,window,null,'create',main,[])).toThrow('WORKSPACE_RESELECT');
  const alias = join(temp,'alias');
  await symlink(other,alias,process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(join(temp,'private'));
  for (const value of [parse(temp).root,temp,alias,join(temp,'private'),join(temp,'missing'),main+'\u202e','../foo']) {
    expect(pinnedDirectory(ws,value).ok).toBe(false);
  }
  expect(() => checkTeamFolders(ws,window,'team','id',main,[alias],
    {workspaceDir:main,workspaceExtraDirs:[alias]})).toThrow('INVALID_DIR');
});
