// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Channel } from '../../protocol/index';
import { PHONE_FILE_BYTES, PHONE_FILE_COUNT, phoneFileName, validPhoneFile } from '../src/shared/phone/files';
import { prepareSelection, readSelected, sameWorkspace, teamRoot } from '../src/main/phone/files';
import { readPhoneFile, type PhoneBridge } from '@/mobile/link';

let dir:string;
let root:string;
let ch:Channel;
const ctx = () => ({userData:join(dir,'profile'),validate:()=>({ok:true as const,path:root})});
const prepare = (paths:string[])=>prepareSelection(ch,ctx(),paths);
beforeEach(async()=>{
  dir=await realpath(await mkdtemp(join(tmpdir(),'phone-files-')));
  root=join(dir,'work');
  await mkdir(root);
  ch={ id:'one',name:'团队',teamId:'team1',kind:'team',channelSeq:2,workspaceDir:root,filePolicy:'ask' };
});
afterEach(async()=>{ await rm(dir,{recursive:true,force:true,maxRetries:4}); });

it.each(['.env.txt','..','token.json','用户:盘.txt','run.cmd','foo\\a.txt','aaa/x.txt',
  'id_rsa.txt','a\u202e.txt','b?.pdf','LPT2.txt','~$doc.docx','index.html','test.txt.','中'.repeat(90)+'.txt'])(
  'does not accept an unsafe download name %s', name=>{ expect(phoneFileName(name)).toBe(false); }
);

it('checks the channel, team, policy, canonical workspace and application data',()=>{
  expect(teamRoot(ch,ctx())).toBe(root);
  for (const change of [{kind:'direct' as const},{workspaceDir:null},{teamId:''},{filePolicy:'other'},{workspaceDir:dir}]) {
    expect(()=>teamRoot({...ch,...change},ctx())).toThrow();
  }
  expect(()=>teamRoot(ch,{...ctx(),userData:join(root,'local')})).toThrow();
  expect(()=>teamRoot(ch,{...ctx(),userData:root})).toThrow();
  expect(()=>teamRoot(ch,{...ctx(),validate:()=>({ok:false,code:'SYSTEM_DIR'})})).toThrow();
});

it('exports a chosen version without exposing the path, hash, or sibling files in the listing', async()=>{
  const folder=join(root,'drafts');
  await mkdir(folder);
  const file=join(folder,'报告 1.md');
  const body=Buffer.from('中文\n# a <b> <img src=x>');
  await writeFile(file,body);
  await writeFile(join(root,'other.txt'),'private');
  const share=await prepare([file]);
  expect(sameWorkspace(share,ch)).toBe(true);
  for(const change of [{id:'two'},{teamId:'other'},{kind:'direct' as const},{filePolicy:'auto-edit'},{workspaceDir:dir}])
    expect(sameWorkspace(share,{...ch,...change})).toBe(false);
  const shown=share.entries[0].public;
  expect(shown).toEqual({ref:expect.stringMatching(/^[a-f0-9]{32}$/),name:'报告 1.md',bytes:body.length});
  expect(validPhoneFile(shown)).toBe(true);
  expect(validPhoneFile({...shown,path:file} as typeof shown)).toBe(false);
  const again=await prepare([file]);
  expect(again.entries[0].public.ref).not.toBe(shown.ref);
  await expect(readSelected(again,shown.ref)).rejects.toThrow();
  expect((await readSelected(share,shown.ref)).content).toEqual(body.toString('base64'));
  await writeFile(file,Buffer.alloc(body.length,4));
  await expect(readSelected(share,shown.ref)).rejects.toThrow();
  const changed=await prepare([file]);
  await rename(file,file+'.old');
  await writeFile(file,body);
  await expect(readSelected(changed,changed.entries[0].public.ref)).rejects.toThrow();
});

it('never promotes a mixed selection, a link, a hidden directory or a duplicate name',async()=>{
  const first=join(root,'note.txt'),outside=join(dir,'other.txt');
  for(const path of [join(root,'.shadow'),join(root,'more')]) await mkdir(path);
  for(const path of [first,outside,join(root,'.shadow','hidden.md'),join(root,'more','NOTE.txt')]) await writeFile(path,'x');
  await link(outside,join(root,'hard.txt'));
  await symlink(join(root,'more'),join(root,'alias'),process.platform==='win32'?'junction':'dir');
  for(const item of [outside,root,join(root,'missing.md'),join(root,'hard.txt'),join(root,'.shadow','hidden.md'),
    join(root,'more','NOTE.txt'),join(root,'alias','NOTE.txt'),'note.txt',first]) {
    await expect(prepare([first,item])).rejects.toThrow();
  }
  await expect(prepare([])).rejects.toThrow();
  await expect(prepare(Array(PHONE_FILE_COUNT+1).fill(first))).rejects.toThrow();
});

it('keeps the 4 MiB single-reply limit while hashing larger files for the negotiated chunk protocol',async()=>{
  const paths=[0,PHONE_FILE_BYTES,PHONE_FILE_BYTES+1].map(n=>join(root,n+'.pdf'));
  for(const [i,size] of [0,PHONE_FILE_BYTES,PHONE_FILE_BYTES+1].entries()) {
    await writeFile(paths[i],'');
    await truncate(paths[i],size);
  }
  const share=await prepare(paths);
  const [empty,full,oversize]=share.entries;
  expect((await readSelected(share,empty.public.ref)).content).toBe('');
  const body=await readSelected(share,full.public.ref);
  expect(Buffer.from(body.content,'base64')).toHaveLength(PHONE_FILE_BYTES);
  expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(6*1024*1024);
  expect(oversize.digest).toHaveLength(64); // Available only over the chunk protocol.
  await expect(readSelected(share,oversize.public.ref)).rejects.toThrow();
});

it('checks binding, exact response, content and size before returning data to the save picker',async()=>{
  const deviceId='device-01234567-89ab-cdef-0123-456789abcdef';
  const target={ deviceId,generation:1,fingerprint:'f'.repeat(64),pin:'a'.repeat(32),address:'100.70.3.4' };
  const proof={deviceId,generation:1,nonce:'0'.repeat(64),expiresAt:Date.now()+60000};
  const file={ref:'b'.repeat(32),name:'x.txt',bytes:1};
  const room='e'.repeat(24);
  const ok={room,ref:file.ref,digest:'2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',content:'eA=='};
  let reply=ok;
  const calls:string[]=[];
  const bridge:PhoneBridge={key:async()=>{throw Error('UNEXPECTED');},sign:async()=>({signature:'signed'}),exchange:async({body}:{body:string})=>{
    const request=JSON.parse(body);
    calls.push(request.op);
    expect([request.room,request.ref]).toEqual([room,file.ref]);
    return {body:JSON.stringify(request.op==='fileChallenge'?proof:reply)};
  }};
  const download=()=>readPhoneFile(bridge,target,room,file,()=>true);
  for (const bad of [{bytes:PHONE_FILE_BYTES+1},{name:'../readme.txt'},{ref:'x'}]) {
    await expect(readPhoneFile(bridge,target,room,{...file,...bad},()=>true)).rejects.toThrow();
  }
  expect(calls).toEqual([]);
  expect((await download()).data[0]).toBe(120);
  expect(calls).toEqual(['fileChallenge','file']);
  for(const invalid of [{room:'1'.repeat(24)},{ref:'2'.repeat(32)},{digest:'0'.repeat(64)},{content:'QQ=='},{content:'!!!'},{content:'eHk='}]) {
    reply={...ok,...invalid};await expect(download()).rejects.toThrow();
  }
});

it('requires the OS picker plus a separate confirmation and does not pass paths to the dialog text',async()=>{
  const file=join(root,'说明.txt');
  await writeFile(file,'手机正文');
  const choose=vi.fn(async()=>({canceled:false,filePaths:[file]}));
  const confirm=vi.fn(async(_host:unknown,_settings:{detail:string;cancelId:number;defaultId:number})=>({response:0}));
  vi.doMock('electron',()=>({
    app:{getPath:()=>ctx().userData,getLocale:()=>'zh-CN'},
    dialog:{showOpenDialog:choose,showMessageBox:confirm},
  }));
  try {
    const {pickTeamFiles}=await import('../src/main/phone/pickFiles');
    type Args=Parameters<typeof pickTeamFiles>;
    const pick=()=>pickTeamFiles({isDestroyed:()=>false} as Args[0],ch,
      {name:'测试平板',fingerprint:'a'.repeat(64)} as Args[2],'b'.repeat(24),{validateDir:ctx().validate});
    choose.mockResolvedValueOnce({canceled:true,filePaths:[]});
    expect(await pick()).toBeNull();
    choose.mockResolvedValueOnce({canceled:false,filePaths:[join(dir,'other.md')]});
    await expect(pick()).rejects.toThrow();
    expect(confirm).not.toHaveBeenCalled();
    expect(await pick()).toBeNull();
    const settings=confirm.mock.calls[0][1];
    expect(settings.defaultId).toBe(settings.cancelId);
    expect(settings.detail).toContain('测试平板');
    expect(settings.detail).toContain('#bbbbbb');
    expect(settings.detail).toContain('说明.txt');
    expect(settings.detail).not.toContain(dir);
    expect(settings.detail).not.toContain('手机正文');
    confirm.mockResolvedValueOnce({response:1});
    expect((await pick())?.entries[0].public.name).toBe('说明.txt');
  } finally {vi.doUnmock('electron');}
});
