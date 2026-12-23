// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { symlinkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAction } from '../src/shared/appTools/tool';
import { createActions } from '../src/main/appTools/actions';
import { createAppToolsDelivery } from '../src/main/appTools/mcpLaunch';
import { createAppMcp } from '../src/main/appTools/mcpServer';
import { createApiTeamTools } from '../src/main/teamTools/apiTeamTools';
import { officeWriter } from '../src/main/office/save';

const outline = {kind:'docx',blocks:[{type:'paragraph',text:'hello'}]};
const args = {filename:'小结.docx',outline};
const action = parseAction('office_create',args)!;
const dirs:string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir,{recursive:true}); });

function setup(permission='ask') {
  const root = mkdtempSync(join(tmpdir(),'s452-'));
  dirs.push(root);
  const member = {partnerId:'codex',permission,permissionUntil:Date.now()+60000};
  const channel = {id:'here',kind:'team',workspaceDir:root,members:[member]};
  const client = () => service;
  const service = {request:vi.fn(async () => ({items:[channel]}))} as never;
  const ask = vi.fn(async ():Promise<'allowed'|'denied'> => 'allowed');
  const host = {client,offer:()=>false,office:officeWriter({client,pinned:r=>r===root,locale:()=> 'en',ask})};
  const ctx = {runId:'run',channelId:'here',teamChannel:true,partnerId:'codex',officeRoot:root};
  const authorized = vi.fn(async()=>true);
  return {ctx,host,authorized,root,ask,member,channel,run:createActions(host,ctx,authorized)};
}

it.each(['../file.docx','a/b.docx','a\\b.docx','C:evil.docx','NUL.docx','COM¹.docx','id.xlsx','.id.docx','x\u202e.docx',' device.docx','x .docx','noext','a.docx:stream'])('rejects %s',filename=>{
  expect(parseAction('office_create',{filename,outline})).toBeNull();
});

it('saves through a real loopback MCP call after previewing the exact destination and block count',async()=>{
  const {ctx,host,authorized,root,ask}=setup();
  const delivery=createAppToolsDelivery({...host,isPackaged:true,execPath:process.execPath,appPath:root,resourcesPath:root});
  try {
    const launch=await delivery.launch(root,ctx,authorized);
    const server=await createAppMcp(launch!.config.env,root);
    expect(await server.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'office_create',arguments:args}}))
      .toMatchObject({result:{isError:false}});
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({operation:'file_edit',desktopOnly:true,summary:expect.stringContaining(join(root,'小结.docx')+'\nWord · 1 block')}));
    expect(readFileSync(join(root,'小结.docx')).subarray(0,2).toString()).toBe('PK');
  } finally { delivery.dispose(); }
});

it.each(['auto-edit','full-auto'])('uses %s and supports spreadsheets and slides',async mode=>{
  const {run,ask,root}=setup(mode);
  for(const data of [{kind:'xlsx',sheets:[{name:'Sheet1',rows:[[1]]}]},{kind:'pptx',slides:[{title:'Hi'}]}]){
    expect(await run(parseAction('office_create',{filename:'小结.'+data.kind,outline:data})!)).toMatchObject({ok:true,data:{filename:'小结.'+data.kind}});
  }
  expect(ask).not.toHaveBeenCalled();
  expect(readdirSync(root)).toHaveLength(2);
});

it.each(['denied','revoked','moved','permission','abort','race'])('checks authorization through approval: %s',async reason=>{
  const {run,ask,authorized,channel,member,root}=setup('full-auto');
  member.permissionUntil=1;
  const controller=new AbortController();
  ask.mockImplementationOnce(async()=>{
    if(reason==='revoked') authorized.mockResolvedValue(false);
    if(reason==='moved') channel.workspaceDir=tmpdir();
    if(reason==='permission') member.permission='auto-edit';
    if(reason==='abort') controller.abort();
    if(reason==='race') writeFileSync(join(root,'小结.docx'),'other');
    return reason==='denied'?'denied':'allowed';
  });
  expect(await run(action,controller.signal)).toMatchObject({ok:false});
  expect(ask).toHaveBeenCalledOnce();
  if(reason==='race') expect(readFileSync(join(root,'小结.docx'),'utf8')).toBe('other');
  else expect(readdirSync(root)).toEqual([]);
});

it('accepts only the host team root over the API tool path',async()=>{
  const {root,member,ctx,host}=setup('auto-edit');
  member.partnerId='deepseek';
  const tools=createApiTeamTools({
    userDataPath:root,env:{TELLURION_TOOL_DELIVERY:'1'},listTeams:async()=>[],send:vi.fn(),
    teamDispatchSend:vi.fn(),teamDispatchTasks:vi.fn(),appTools:host,
    settings:{partner:async()=>({skills:false,knowledge:false,teamStatus:false,imageGen:false,crossTeam:false,teamDispatch:false,appTools:true})},
  });
  const job={runId:ctx.runId,channelId:ctx.channelId,partnerId:member.partnerId,teamChannel:true,kind:'reply',workspaceDir:root};
  const call=async (data:object,extra={})=>{
    const set=await tools.forRun({...job,...extra});
    return JSON.parse((await set!.run([{id:'1',function:{name:'office_create',arguments:JSON.stringify(data)}}]))[0]!.content);
  };
  expect(await call({...args,root:tmpdir()})).toMatchObject({error:{code:'INVALID_ARGS'}});
  expect(await call(args,{workspaceDir:null})).toMatchObject({error:{code:'WORKSPACE_REQUIRED'}});
  expect(await call(args,{crossTeam:true})).toMatchObject({error:{code:'FORBIDDEN'}});
  expect(await call(args)).toMatchObject({data:{filename:'小结.docx'}});
  expect(readdirSync(root)).toEqual(['小结.docx']);
});

it('rejects existing files without prompting or picking another name',async()=>{
  const {root,run,ask}=setup();
  const path=join(root,args.filename);
  writeFileSync(path,'original');
  expect(await run(action)).toEqual({ok:false,code:'FILE_EXISTS'});
  expect(readFileSync(path,'utf8')).toBe('original');
  expect(readdirSync(root)).toEqual([args.filename]);
  expect(ask).not.toHaveBeenCalled();
});

it('does not follow a directory link out of the team folder',async()=>{
  const {root,run}=setup('auto-edit');
  const outside=setup().root;
  symlinkSync(outside,join(root,args.filename),'junction');
  expect(await run(action)).toEqual({ok:false,code:'FILE_EXISTS'});
  expect(readdirSync(outside)).toEqual([]);
});

it('cleans up a failed write without publishing a partial document',async()=>{
  const {root,run}=setup('auto-edit');
  const flush=vi.spyOn(fs,'fsyncSync').mockImplementationOnce(()=>{throw Error('disk full')});
  try {
    expect(await run(action)).toEqual({ok:false,code:'UNAVAILABLE'});
    expect(flush).toHaveBeenCalledOnce();
    expect(readdirSync(root)).toEqual([]);
  } finally { flush.mockRestore(); }
});

it('rejects unbound, malformed and oversized requests before approval',async()=>{
  const {ctx,run,ask,root}=setup();
  for(const blocks of [[{type:'raw'}],[{type:'paragraph',text:'a'.repeat(524288)}]]){
    expect(await run(parseAction('office_create',{...args,outline:{...outline,blocks}})!)).toMatchObject({ok:false});
  }
  ctx.teamChannel=false;
  expect(await run(action)).toMatchObject({ok:false});
  expect(ask).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual([]);
});
