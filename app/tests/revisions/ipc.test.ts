// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { startLocal } from '../../../protocol/local.mjs';
import { createWorkspace } from '../../src/main/workspace';
import { join, dirname, basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { makeDocx } from '../knowledge/fixtures';
import { makePptx, makeXlsx } from './fixtures';
import { createRevisionQueue } from '../../src/main/revisions/queue';
import { createRevisionStore } from '../../src/main/revisions/store';
import { MAX_FILE_BYTES } from '../../src/main/knowledge/extract';
import { registerRevisionIpc } from '../../src/main/revisions/revisionIpc';
import type { RevisionContext } from '../../src/main/revisions/office';
import type { RevisionBridge } from '../../src/shared/revisions/types';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<any>>(),
  confirm: vi.fn(), pick: vi.fn(), sender: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getLocale: () => 'zh-CN' },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<any>) => fake.handlers.set(name, handler) },
  dialog: { showMessageBox: fake.confirm, showOpenDialog: fake.pick },
}));
vi.mock('../../src/main/ipcGuard', () => ({ senderIs: fake.sender }));

const channel = 'team-a';
const name = '资料/计划.docx';
const original = makeDocx(['第一版']);
const changed = makeDocx(['第二版']);
let dir: string, root: string, data: string, target: string;
let state: { kind: string; workspaceDir: string; filePolicy: string; teamId: string };
let offline = false;
let connected = true;
const request = vi.fn(async (endpoint: string) => {
  if (endpoint !== '/v1/channels') throw Error('wrong endpoint');
  return { items: [channel,'team-b'].map(id => ({id,...state})) };
});
const client = { request } as unknown as NonNullable<ReturnType<RevisionContext['client']>>;
const call = (method: keyof RevisionBridge, ...args: unknown[]) => fake.handlers.get('revisions:' + method)!({}, ...args);
const failure = (code:string) => ({ok:false,code});
const save = async () => {
  const res = await call('snapshot',channel,name);
  expect(res).toMatchObject({ok:true,data:{entry:{source:'user'}}});
  return res.data.entry.id as string;
};

beforeEach(async () => {
  vi.clearAllMocks();
  fake.handlers.clear();
  fake.sender.mockReturnValue(true);
  fake.confirm.mockResolvedValue({response:0});
  fake.pick.mockResolvedValue({canceled:true,filePaths:[]});
  dir = await fs.mkdtemp(join(tmpdir(),'tellurion-office-'));
  root = join(dir,'workspace');
  data = join(dir,'profile');
  target = join(root,name);
  await fs.mkdir(dirname(target), {recursive:true});
  await fs.writeFile(target,original);
  offline = false;
  connected = true;
  state = {kind:'team',workspaceDir:root,filePolicy:'ask',teamId:'alpha'};
  const win = {} as never;
  registerRevisionIpc(()=>connected ? win : null, {
    userDataPath:data, client:()=>offline ? null : client,
    workspace:()=>({validateDir:value=>value===root || value===data
      ? {ok:true,path:String(value)} : {ok:false,code:'INVALID_DIR'}}),
  });
});

afterEach(async () => {
  if (dirname(dir)===tmpdir() && basename(dir).startsWith('tellurion-office-')) {
    await fs.rm(dir,{recursive:true,force:true});
  }
});

it('gates every verb on the main window and validates arity and opaque IDs before lookup',async()=>{
  expect(fake.handlers.size).toBe(6);
  fake.sender.mockReturnValue(false);
  for (const handler of fake.handlers.values()) expect(await handler({})).toEqual(failure('FORBIDDEN'));
  fake.sender.mockReturnValue(true);
  expect(await call('pick',channel,'extra')).toEqual(failure('INVALID_INPUT'));
  expect(await call('files','../../a')).toEqual(failure('INVALID_INPUT'));
  expect(await call('diff',channel,name,randomUUID(),undefined)).toEqual(failure('INVALID_INPUT'));
  expect(await call('restore',channel,name,'../id')).toEqual(failure('INVALID_INPUT'));
  for (const p of [target,'/root.docx','../a.docx','dir\\..\\a.xlsx','//machine/other.pptx',
    'A.xlsx:ads.docx','A?.docx','lpt1.docx','x /a.docx','z/../file.docx','file.txt',
    'draft.docm','~$editing.docx','a\u202eb.docx','dir/a\u0000.docx',null,123]) {
    expect(await call('snapshot',channel,p)).toEqual(failure('INVALID_PATH'));
  }
  expect(request).not.toHaveBeenCalled();
  expect(fake.confirm).not.toHaveBeenCalled();
  expect(fake.pick).not.toHaveBeenCalled();
});

it('never accepts an offline, unknown, private, unconfigured or disallowed workspace',async()=>{
  offline=true;
  expect(await call('files',channel)).toEqual(failure('OFFLINE'));
  offline=false;
  expect(await call('files','unknown')).toEqual(failure('NO_WORKSPACE'));
  const valid=state;
  for (const change of [{kind:'dm'},{workspaceDir:''},{filePolicy:'none'},{workspaceDir:data},{workspaceDir:dir}]) {
    state={...valid,...change};
    expect(await call('pick',channel)).toEqual(failure('NO_WORKSPACE'));
  }
  expect(fake.pick).not.toHaveBeenCalled();
  request.mockRejectedValueOnce(Error('sensitive user path '+root));
  expect(await call('files',channel)).toEqual(failure('STORAGE'));
});

it('picks a single in-scope relative Office file and rechecks the window and workspace on return',async()=>{
  expect(await call('pick',channel)).toEqual({ok:true,data:null});
  expect(fake.pick.mock.calls[0][1]).toMatchObject({defaultPath:root,filters:[{extensions:['docx','xlsx','pptx']}]});
  fake.pick.mockResolvedValueOnce({canceled:false,filePaths:[join(dir,'other.xlsx')]});
  expect(await call('pick',channel)).toEqual(failure('INVALID_PATH'));
  fake.pick.mockResolvedValueOnce({canceled:false,filePaths:[target]});
  expect(await call('pick',channel)).toEqual({ok:true,data:name});
  fake.pick.mockImplementationOnce(async()=>{connected=false;return {canceled:false,filePaths:[target]};});
  expect(await call('pick',channel)).toEqual(failure('CHANGED'));
});

it('isolates channels sharing a folder and compares saved and live text without creating revisions',async()=>{
  const a=await save();
  expect((await call('snapshot',channel,name.replace('/','\\'))).data.created).toBe(false);
  const result=await call('files',channel);
  expect(result.data).toEqual([{relativePath:name,count:1,latest:expect.objectContaining({id:a})}]);
  expect(JSON.stringify(result)).not.toContain('workspace');
  expect(await call('files','team-b')).toEqual({ok:true,data:[]});
  expect(await call('list','team-b',name)).toEqual({ok:true,data:[]});
  expect(await call('restore','team-b',name,a)).toEqual(failure('NOT_FOUND'));
  await fs.writeFile(target,changed);
  const live=await call('diff',channel,name,a,null);
  expect(live.data).toContainEqual(expect.objectContaining({type:'del',text:'第一版'}));
  expect(live.data).toContainEqual(expect.objectContaining({type:'add',text:'第二版'}));
  expect((await call('list',channel,name)).data).toHaveLength(1);
  const b=await save();
  expect(await call('diff',channel,name,a,b)).toEqual(live);
  await fs.unlink(target);
  expect((await call('list',channel,name)).data.map((e:{id:string})=>e.id)).toEqual([b,a]);
  expect(await call('diff',channel,name,a,b)).toEqual(live);
  expect(await call('diff',channel,name,a,null)).toEqual(failure('NOT_FOUND'));
  expect(await call('restore',channel,name,b)).toEqual(failure('NOT_FOUND'));
  expect(fake.confirm).not.toHaveBeenCalled();
});

it.each([
  ['table.XLSX',makeXlsx([{name:'数量',rows:[['一']]}]),makeXlsx([{name:'数量',rows:[['二']]}])],
  ['preview.pptx',makePptx([['一']]),makePptx([['二']])],
] as const)('uses the existing structured extractor for %s',async(file,one,two)=>{
  state.filePolicy='auto-edit';
  await fs.writeFile(join(root,file),one);
  const id=(await call('snapshot',channel,file)).data.entry.id;
  await fs.writeFile(join(root,file),two);
  const result=await call('diff',channel,file,id,null);
  expect(result.ok).toBe(true);
  expect(result.data).toContainEqual(expect.objectContaining({type:'add',section:expect.any(Object)}));
});

it('defaults to cancel, then protects current bytes before an explicit native restore',async()=>{
  const id=await save();
  await fs.writeFile(target,changed);
  expect(await call('restore',channel,name,id)).toEqual(failure('CANCELLED'));
  expect(fake.confirm.mock.calls[0][1]).toMatchObject({defaultId:0,cancelId:0,detail:expect.stringContaining(target)});
  expect(await fs.readFile(target)).toEqual(changed);
  expect((await call('list',channel,name)).data).toHaveLength(1);
  fake.confirm.mockResolvedValueOnce({response:1});
  const restored=await call('restore',channel,name,id);
  expect(restored).toMatchObject({ok:true,data:{before:{source:'user'},restored:{source:'restore'}}});
  expect(await fs.readFile(target)).toEqual(original);
  expect((await call('list',channel,name)).data).toHaveLength(3);
  fake.confirm.mockResolvedValueOnce({response:1});
  expect((await call('restore',channel,name,restored.data.before.id)).ok).toBe(true);
  expect(await fs.readFile(target)).toEqual(changed);
});

it.each(['contents','policy','team','window','service','folder'])('aborts a restore when %s changes inside the native prompt',async(reason)=>{
  const id=await save();
  await fs.writeFile(target,changed);
  const concurrent=makeDocx(['外部保存']);
  fake.confirm.mockImplementationOnce(async()=>{
    if (reason==='contents') await fs.writeFile(target,concurrent);
    if (reason==='policy') state.filePolicy='auto-edit';
    if (reason==='team') state.teamId='other';
    if (reason==='window') connected=false;
    if (reason==='service') offline=true;
    if (reason==='folder') state.workspaceDir='';
    return {response:1};
  });
  expect(await call('restore',channel,name,id)).toEqual(failure('CHANGED'));
  expect(await fs.readFile(target)).toEqual(reason==='contents' ? concurrent : changed);
});

it('prevents simultaneous native prompts even across channels',async()=>{
  const pending=call('pick',channel);
  expect(await call('pick','team-b')).toEqual(failure('BUSY'));
  await pending;
  expect(await call('pick','team-b')).toEqual({ok:true,data:null});
});

it('rejects hard links, directory junctions, oversized files and substituted history folders',async()=>{
  await fs.link(target,join(root,'alias.docx'));
  expect(await call('snapshot',channel,name)).toEqual(failure('INVALID_PATH'));
  await fs.unlink(join(root,'alias.docx'));
  const link = join(root,'also');
  await fs.symlink(dirname(target),link,'junction');
  expect(await call('snapshot',channel,'also/计划.docx')).toEqual(failure('INVALID_PATH'));
  await fs.unlink(link);
  const large = join(root,'large.docx');
  await fs.writeFile(large,'');
  await fs.truncate(large,MAX_FILE_BYTES+1);
  expect(await call('snapshot',channel,'large.docx')).toEqual(failure('TOO_LARGE'));
  await fs.mkdir(data);
  const privateLink=join(data,'revisions');
  await fs.symlink(root,privateLink,'junction');
  expect(await call('snapshot',channel,name)).toEqual(failure('INVALID_PATH'));
  await fs.unlink(privateLink);
  expect(await fs.readdir(root)).toEqual(expect.arrayContaining(['large.docx','资料']));
});

it('does not return unrecognized private metadata or restore corrupted bytes',async()=>{
  const id=await save();
  const folder=join(data,'revisions');
  const project=join(folder,(await fs.readdir(folder))[0]);
  const doc=join(project,(await fs.readdir(project))[0]);
  const file=join(doc,'meta.json');
  const meta=JSON.parse(await fs.readFile(file,'utf8'));
  await fs.writeFile(file,JSON.stringify({...meta,entries:[{...meta.entries[0],extra:'unexpected'}]}));
  expect(await call('list',channel,name)).toEqual(failure('CORRUPT'));
  await fs.writeFile(file,JSON.stringify(meta));
  await fs.writeFile(join(doc,meta.entries[0].sha256),Buffer.alloc(original.length));
  expect(await call('snapshot',channel,name)).toEqual(failure('CORRUPT'));
  await fs.writeFile(target,changed);
  fake.confirm.mockResolvedValueOnce({response:1});
  expect(await call('restore',channel,name,id)).toEqual(failure('CORRUPT'));
  expect(await fs.readFile(target)).toEqual(changed);
});

const serviceExe=resolve('../service/target/debug/tellurion-service.exe');
it.skipIf(process.platform!=='win32'||!existsSync(serviceExe))('uses a real local team folder, including withdrawal and reattachment, without a model',async()=>{
  const c=await startLocal(serviceExe,join(dir,'service'),{demo:true,providers:{}});
  try {
    const workspace=createWorkspace({isPackaged:false,execPath:serviceExe,home:dir,userData:data,documents:join(dir,'documents')});
    const win={} as never;
    registerRevisionIpc(()=>win,{userDataPath:data,client:()=>c,workspace:()=>workspace});
    const {team}=await c.request('/v1/teams','POST',{
      requestId:randomUUID(),name:'修订测试',memberIds:['codex','claude'],firstMessage:null,nicknames:null,
    });
    const assign = (p:string|null) => c.request(`/v1/teams/${team.teamId}/workspace`,'PUT',{
      requestId:randomUUID(),dir:p,mode:'ask',
    });
    expect(await call('files',team.id)).toEqual(failure('NO_WORKSPACE'));
    await assign(root);
    const version=await call('snapshot',team.id,name);
    expect(version).toMatchObject({ok:true,data:{created:true}});
    await fs.writeFile(target,changed);
    await assign(null);
    expect(await call('restore',team.id,name,version.data.entry.id)).toEqual(failure('NO_WORKSPACE'));
    expect(fake.confirm).not.toHaveBeenCalled();
    expect(await fs.readFile(target)).toEqual(changed);
    await assign(root);
    fake.confirm.mockResolvedValueOnce({response:1});
    expect((await call('restore',team.id,name,version.data.entry.id)).ok).toBe(true);
    expect(await fs.readFile(target)).toEqual(original);
  } finally {await c.stop();}
},10000);

it('serializes writes across channels that share the same file while keeping separate histories', async()=>{
  const queue=createRevisionQueue();
  const a=createRevisionStore({userDataPath:data,channelId:channel,queue});
  const b=createRevisionStore({userDataPath:data,channelId:'team-b',queue});
  const snapshot=await a.snapshot(root,name,'agent');
  if (!snapshot.ok) throw Error(snapshot.code);
  await fs.writeFile(target,changed);
  let enter!: ()=>void, resume!: ()=>void;
  const waiting=new Promise<void>(resolve=>{enter=resolve;});
  const pause=new Promise<void>(resolve=>{resume=resolve;});
  const restore=a.restore(root,name,snapshot.data.entry.id,async()=>{enter();await pause;return true;});
  await waiting;
  const scheduled=vi.spyOn(queue,'run');
  const concurrent=b.snapshot(root,name,'agent');
  try {
    await vi.waitFor(()=>expect(scheduled).toHaveBeenCalled(),{interval:5});
    // Only the outer physical-file lock has been requested, not the inner history lock.
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(await b.files(root)).toEqual({ok:true,data:[]});
  } finally {resume();}
  const [restored,saved]=await Promise.all([restore,concurrent]);
  expect(restored.ok).toBe(true);
  expect(saved).toMatchObject({ok:true,data:{entry:{sha256:snapshot.data.entry.sha256}}});
  expect((await b.list(root,name))).toMatchObject({ok:true,data:[{source:'agent'}]});
});
