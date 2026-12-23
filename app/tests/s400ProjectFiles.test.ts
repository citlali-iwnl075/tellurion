// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, linkSync, symlinkSync, readdirSync, rmSync, renameSync, existsSync } from 'node:fs';
import { startLocal, type LocalClient } from '../../protocol/local.mjs';
import type { ApprovalProposal } from '../../protocol/index';
import { createHash, randomUUID } from 'node:crypto';
import { delimiter, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApiTeamTools, type ApiTeamToolsOptions } from '../src/main/teamTools/apiTeamTools';
import { type ProjectAccess } from '../src/main/teamTools/apiProjectFiles';
import { createCliApprovals } from '../src/main/cliApprovals';
import { provide } from '../../protocol/providers.mjs';

const exe=resolve('../service/target/debug/tellurion-service.exe');
const temps: string[] = [];
afterEach(()=>{
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const d of temps.splice(0)) rmSync(d,{recursive:true,force:true,maxRetries:3});
});
const call = (name:string,args:unknown,id='t')=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const read = {path:'doc.txt'};
const edit = {...read,before:'a line',after:'changed'};
const src = 'a line\r\nsecond';
function fixture(custom=false) {
  const tmp=mkdtempSync(join(tmpdir(),'s400-test-'));
  temps.push(tmp);
  const root=join(tmp,'Project');
  const userDataPath=join(tmp,'TestData');
  mkdirSync(root);
  const file=join(root,'doc.txt');
  writeFileSync(file,src);
  const partner = {id:custom?'custom-test':'deepseek',baseUrl:custom?'http://127.0.0.1:35555/v1':'https://api.deepseek.com',
    kind:'api',models:['M'],efforts:['low'],model:'M',effort:'low'};
  const member={partnerId:partner.id,permission:'ask',permissionUntil:null as null|number};
  const job={partnerId:partner.id,workspaceDir:root,kind:'reply',channelId:'chan',teamId:'team',runId:'run-1',
    text:'demo',teamChannel:true,history:[]};
  const room={id:'chan',teamId:'team',workspaceDir:root,kind:'team',partnerId:partner.id,filePolicy:'ask',revision:1,
    incarnation:'a',members:[member],archived:false};
  const log:unknown[]=[];
  const opt={conflict:false,enabled:true,failRecord:false};
  const client={request:vi.fn(async (route:string,_method?:string,body?:unknown)=>{
    if(route==='/v1/channels')return {items:[room]};
    if(route==='/v1/partners')return {items:[partner]};
    if(route==='/v1/internal/file-edits/check')return {conflicts:opt.conflict?[{}]:[]};
    if(route==='/v1/internal/file-edits' && !opt.failRecord){log.push(body);return {recorded:1};}
    throw Error('unexpected path');
  })};
  const ask=vi.fn<ProjectAccess['ask']>(async()=>'allowed');
  const checkpoint=vi.fn<ProjectAccess['checkpoint']>(async()=>'unchanged');
  const project:ProjectAccess={userDataPath,runner:exe,locale:()=>'zh-CN',client:()=>client as unknown as ReturnType<ProjectAccess['client']>,
    pinned:dir=>dir===root,enabled:()=>opt.enabled,ask,checkpoint};
  const config={project,userDataPath,env:{TELLURION_TOOL_DELIVERY:'1'},settings:{partner:async()=>({
    teamStatus:false,teamDispatch:false,crossTeam:false})}} as unknown as ApiTeamToolsOptions;
  const controller=new AbortController();
  const tools=async()=>createApiTeamTools(config).forRun(job,controller.signal);
  const start=async()=>{
    const session=(await tools())!;
    await session.beforeRequest!(partner.baseUrl);
    return {session,async run(name:string,args:unknown){
      const [r] = await session.run([call('project_'+name,args)]);
      return JSON.parse(r.content);
    }};
  };
  return {root,tmp,userDataPath,job,room,member,partner,file,project,opt,controller,tools,config,start,ask,checkpoint,log};
}

describe('S400 main process file tools',()=>{
  it.each([true,false])('lists, searches, reads and edits in order (custom %s)',async custom=>{
    const f=fixture(custom);
    const {session,run}=await f.start();
    expect(session.tools().map(x=>(x.function as {name:string}).name)).toEqual(
      ['project_command','project_list','project_read','project_search','project_edit']);
    expect((await run('list',{path:'.'})).data.matches).toEqual([{path:'doc.txt',directory:false}]);
    expect((await run('search',{path:'.',query:'line'})).data.matches).toEqual([{path:'doc.txt',line:1}]);
    expect((await run('read',read)).data.content).toBe(src);
    expect((await run('edit',edit)).data).toEqual({edited:true,recorded:true});
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(f.ask.mock.calls[0][0]).toMatchObject({operation:'other',desktopOnly:true,runId:'run-1'});
    expect(f.ask.mock.calls[0][0].summary).toContain(new URL(f.partner.baseUrl).origin);
    expect(f.ask.mock.calls[0][0].summary).toContain(f.root);
    expect(f.ask.mock.calls[1][0].summary).toContain('+ "changed"');
    expect(f.checkpoint).toHaveBeenCalledWith(expect.objectContaining({channelId:'chan',runId:'run-1',cwd:f.root}));
    expect(f.log).toEqual([{runId:'run-1',paths:['doc.txt']}]);
    expect(readFileSync(f.file,'utf8')).toBe('changed\r\nsecond');
    const backups = readdirSync(f.userDataPath,{recursive:true,encoding:'utf8'}).filter(x=>x.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(f.userDataPath,backups[0]),'utf8')).toBe(src);
    expect((await run('edit',edit)).error).toBeTruthy();
  });

  it('only active team replies qualify, with no team tools in a direct column',async()=>{
    for(const invalid of [{partnerId:'gemini'},{partnerId:'acp-qwen'},{kind:'summary'},{messages:[]},{workspaceDir:undefined},
      {teamId:'other'},{runId:''},{crossTeam:{}},{peer:{kind:'report'}},{channelId:'fake'},{requestId:'desktopTask_test'}]){
      const f=fixture();
      Object.assign(f.job,invalid);
      expect(await f.tools()).toBeNull();
    }
    const f=fixture();
    f.job.teamChannel=false;
    f.room.kind='direct';
    f.config.settings!.partner=vi.fn(async()=>({teamDispatch:true,crossTeam:true})) as never;
    expect((await f.tools())!.tools()).toHaveLength(5);
    f.room.partnerId='someone-else';
    expect(await f.tools()).toBeNull();
    f.room.partnerId=f.partner.id;
    f.config.env={TELLURION_TOOL_DELIVERY:'0'};
    expect(await f.tools()).toBeNull();
  });

  it.each(['auto-edit','full-auto'])('requires permission to share, even in %s, then checkpoints before editing',async mode=>{
    const f=fixture();
    f.member.permission=mode;
    const {run}=await f.start();
    await run('read',read);
    expect((await run('edit',edit)).data.edited).toBe(true);
    expect(f.ask).toHaveBeenCalledOnce();
    expect(f.checkpoint).toHaveBeenCalledOnce();
  });

  it('binds the API origin and route, denies repeat prompts and does not allow a phone override',async()=>{
    const f=fixture(true);
    const t=(await f.tools())!;
    await expect(t.beforeRequest!('http://127.0.0.1:35555/other')).rejects.toThrow();
    expect(JSON.parse((await t.run([call('project_read',read)]))[0].content).error).toBeTruthy();
    expect(f.ask).not.toHaveBeenCalled();
    const {run}=await f.start();
    f.ask.mockResolvedValueOnce('denied');
    expect((await run('read',read)).error).toBeTruthy();
    expect((await run('list',{path:'.'})).error).toBeTruthy();
    expect(f.ask).toHaveBeenCalledOnce();
    const cli=createCliApprovals({send:async()=>true});
    const result=cli.ask({...f.ask.mock.calls[0][0],callId:'c'});
    expect(cli.forPhone('run-1',{id:'c'} as never)).toBeUndefined();
    expect(cli.decided('c',false)).toBe(true);
    expect(await result).toBe('denied');
    cli.dispose();
  });

  it('filters credential names, content, binary files, links and spoofed parameters from all results',async()=>{
    const f=fixture();
    f.member.permission='full-auto';
    const files=['.env','id_rsa.txt','my-secret.md','credentials.json','apiKey.ts','账号密码.txt','auth.json','nested.key','service-account.json'];
    for(const path of files) writeFileSync(join(f.root,path),'PRIVATE_VALUE');
    writeFileSync(join(f.root,'main.ts'),'const apiKey = "PRIVATE_VALUE"');
    writeFileSync(join(f.root,'db.txt'),'PRIVATE_VALUE\u0000');
    writeFileSync(join(f.root,'large.txt'),'x'.repeat(16385));
    writeFileSync(join(f.tmp,'outside.txt'),'PRIVATE_VALUE');
    linkSync(join(f.tmp,'outside.txt'),join(f.root,'alias.txt'));
    symlinkSync(f.tmp,join(f.root,'alias'),process.platform==='win32'?'junction':'dir');
    const {run}=await f.start();
    for(const path of [...files,'main.ts','db.txt','large.txt','alias.txt','alias/outside.txt','../outside.txt','D:/other.txt',
      '/etc/passwd','dir\\doc.txt','doc.txt:stream','\\\\server\\x.txt','Doc~1.txt','com1.txt']){
      const result=await run('read',{path});
      expect(result.error,path).toBeTruthy();
      expect(JSON.stringify(result)).not.toContain('PRIVATE_VALUE');
    }
    expect((await run('read',{...read,runId:'hijack'})).error).toBeTruthy();
    const listed=JSON.stringify(await run('list',{path:'.'}));
    for(const name of [...files,'large.txt','alias']) expect(listed).not.toContain(name);
    expect((await run('search',{path:'.',query:'PRIVATE_VALUE'})).data.matches).toEqual([]);
    expect((await run('edit',{...edit,path:'main.ts'})).error).toBeTruthy();
    expect(f.log).toHaveLength(0);
  });

  it('charges new reads once, allows history replay, and bounds search',async()=>{
    const f=fixture();
    writeFileSync(f.file,'x'.repeat(15000));
    const {run,session}=await f.start();
    for(let i=0;i<4;i++) expect((await run('read',read)).data.content.length).toBe(15000);
    expect((await run('read',read)).error.code).toBe('PROJECT_LIMIT');
    await session.beforeRequest!(f.partner.baseUrl);
    await expect(session.beforeRequest!(f.partner.baseUrl)).resolves.toBeUndefined();
    for(let i=0;i<4;i++) writeFileSync(join(f.root,i+'.txt'),'needle'+'x'.repeat(10000));
    const other=await f.start();
    expect((await other.run('search',{path:'.',query:'needle'})).data.partial).toBe(true);
  });

  it.each(['conflict','expired'])('asks about edits despite full-auto on %s',async why=>{
    const f=fixture();
    f.member.permission='full-auto';
    f.member.permissionUntil=why==='expired'?1:null;
    f.opt.conflict=why==='conflict';
    const {run}=await f.start();
    await run('read',read);
    f.ask.mockResolvedValueOnce('denied');
    expect((await run('edit',edit)).error).toBeTruthy();
    expect(f.ask).toHaveBeenCalledTimes(2);
    expect(readFileSync(f.file,'utf8')).toBe(src);
    expect(f.checkpoint).not.toHaveBeenCalled();
  });

  it.each(['cancel','off','member','workspace','endpoint','folder-swap','archive','expiry'])('revalidates after consent and before returning data on %s',async reason=>{
    const f=fixture(true);
    if(reason==='expiry') f.member.permission='full-auto';
    const {run}=await f.start();
    f.ask.mockImplementationOnce(async()=>{
      if(reason==='cancel') f.controller.abort();
      if(reason==='off') f.opt.enabled=false;
      if(reason==='member') f.room.members=[];
      if(reason==='workspace') f.room.workspaceDir=f.tmp;
      if(reason==='endpoint') f.partner.baseUrl+='2';
      if(reason==='folder-swap') {renameSync(f.root,f.root+'-old');mkdirSync(f.root);writeFileSync(f.file,'unexpected');}
      if(reason==='archive') f.room.archived=true;
      if(reason==='expiry') f.member.permissionUntil=1;
      return 'allowed';
    });
    expect((await run('read',read)).error).toBeTruthy();
  });

  it('keeps the confirmed scope across message and approval revisions',async()=>{
    const f=fixture(true);
    const {run,session}=await f.start();
    expect((await run('read',read)).data.content).toBe(src);
    f.room.revision++;
    await session.beforeRequest!(f.partner.baseUrl);
    expect((await run('edit',edit)).data.edited).toBe(true);
  });

  it.each(['destination','membership','incarnation','stop'])('blocks a replay after %s changes',async cause=>{
    const f=fixture(true);
    const {run,session}=await f.start();
    const original=f.partner.baseUrl;
    expect((await run('read',read)).data.content).toBe(src);
    if(cause==='destination')f.partner.baseUrl+='/moved';
    if(cause==='membership')f.room.members=[];
    if(cause==='incarnation')f.room.incarnation='next';
    if(cause==='stop')session.stop();
    await expect(session.beforeRequest!(original)).rejects.toThrow();
  });

  it.each(['cancel','changed','blocked','new-conflict','revoked','backup'])('does not overwrite when preconditions change at checkpoint (%s)',async reason=>{
    const f=fixture();
    f.member.permission='auto-edit';
    const {run}=await f.start();
    await run('read',read);
    f.checkpoint.mockImplementationOnce(async()=>{
      if(reason==='cancel') f.controller.abort();
      if(reason==='changed') writeFileSync(f.file,'another version');
      if(reason==='new-conflict') f.opt.conflict=true;
      if(reason==='revoked') f.member.permission='ask';
      if(reason==='backup') writeFileSync(f.userDataPath,'not a folder');
      return reason==='blocked'?'blocked':'unchanged';
    });
    expect((await run('edit',edit)).error).toBeTruthy();
    expect(readFileSync(f.file,'utf8')).toBe(reason==='changed'?'another version':src);
    expect(f.log).toHaveLength(0);
  });

  it('does not retry an already committed change if the ledger becomes unavailable',async()=>{
    const f=fixture();
    const {run}=await f.start();
    await run('read',read);
    f.opt.failRecord=true;
    expect((await run('edit',edit)).data).toEqual({edited:true,recorded:false});
    expect((await run('edit',edit)).error).toBeTruthy();
    expect(readFileSync(f.file,'utf8')).toBe('changed\r\nsecond');
  });


  const gitStatus={program:'git',args:['status']};
  const npmTest={program:'npm',args:['test']};
  const ready=process.platform!=='win32' || existsSync(exe);
  const init=(f:ReturnType<typeof fixture>)=>{
    execFileSync('git',['init','--quiet','--template='],{cwd:f.root,windowsHide:true,
      env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(f.tmp,'empty-config')}});
  };

  it.skipIf(!ready)('keeps S418 app tools and project commands separately authorized in one API run',async()=>{
    const f=fixture();
    init(f);
    let on=true;
    f.config.settings={partner:async()=>({teamStatus:false,teamDispatch:false,crossTeam:false,
      skills:false,knowledge:false,imageGen:false,appTools:on})};
    const request=vi.fn(async()=>({items:[]}));
    const client={request};
    f.config.appTools={client:()=>client as never,offer:vi.fn()};
    const {run,session}=await f.start();
    expect(session.tools().map(t=>(t.function as {name:string}).name)).toEqual(
      expect.arrayContaining(['project_command','cron_list','team_draft','skill_draft']));
    const cron=async()=>JSON.parse((await session.run([call('cron_list',{})]))[0].content);
    expect(await cron()).toEqual({ok:true,data:[]});
    expect(f.ask).not.toHaveBeenCalled();
    on=false;
    expect((await cron()).error).toBeTruthy();
    expect((await run('command',gitStatus)).data.stdout).toContain('doc.txt');
    expect(f.ask.mock.calls.map(([q])=>q.operation)).toEqual(['other','command']);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('refuses arbitrary arguments, paths and overrides before prompting',async()=>{
    const f=fixture();
    const {run}=await f.start();
    for (const input of [
      {program:'git',args:'status'}, {program:'git',args:['status','--help']},
      {program:'git',args:['diff','../other']}, {program:'git',args:['-c','x=y','log']},
      {program:'git',args:['log','--all']}, {...npmTest,env:{}}, {...npmTest,cwd:f.tmp},
      {program:'npm.cmd',args:['test']}, {program:'npm',args:['test','--','extra']},
      {program:'pytest',args:['-c','file']}, {program:'cargo',args:['run']},
      {program:'./git',args:['status']}, {program:'sh',args:['-c','git status']},
    ]) expect((await run('command',input)).error.code).toBe('PROJECT_UNAVAILABLE');
    expect(f.ask).not.toHaveBeenCalled();
  });

  it.each(['cargo','pytest'])('shows the exact %s arguments for one approval even under full auto',async program=>{
    const f=fixture();
    f.member.permission='full-auto';
    // Planning only. It is never necessary to install or execute pytest or Cargo.
    const name=program+(process.platform==='win32'?'.exe':'');
    writeFileSync(join(f.root,name),'project-local placeholder');
    writeFileSync(join(f.tmp,name),'outside placeholder');
    writeFileSync(join(f.root,'Cargo.toml'),'');
    f.project.runner=process.execPath;
    f.ask.mockResolvedValueOnce('allowed').mockResolvedValueOnce('denied');
    vi.stubEnv('PATH',[f.root,f.tmp].join(delimiter));
    try {
      const {run}=await f.start();
      const args=program==='cargo'?['test']:[];
      expect((await run('command',{program,args})).error.code).toBe('PROJECT_UNAVAILABLE');
      expect(f.ask).toHaveBeenCalledTimes(2);
      const [card,until]=f.ask.mock.calls[1];
      expect(card.desktopOnly).toBe(true);
      expect(card.scope).toBeUndefined();
      expect(until).toBe(0);
      expect(card.summary).toContain(program==='cargo'?'["test","--offline"]':'["--rootdir=.","--confcutdir=."]');
      expect(card.summary).not.toContain(join(f.root,name));
    } finally { vi.unstubAllEnvs(); }
  });

  it.skipIf(!ready)('shares one destination and permits only exact Git queries under a desktop run grant',async()=>{
    const f=fixture(true);
    init(f);
    writeFileSync(join(f.root,'package.json'),JSON.stringify({scripts:{test:'node check.cjs'}}));
    writeFileSync(join(f.root,'check.cjs'),"console.log('isolated case passed')");
    const cards:ApprovalProposal[]=[];
    const record=vi.fn(async()=>true);
    const approvals=createCliApprovals({
      pinned:f.project.pinned,record,
      send:async(_path,_method,data)=>{
        const p=data as ApprovalProposal;
        cards.push(p);
        const summaryHash=createHash('sha256').update(JSON.stringify([p.operation,p.summary])).digest('hex');
        if(p.operation!=='command' && p.operation!=='other') throw Error('Unexpected approval kind');
        expect(approvals.forPhone(p.runId,{id:p.callId,operation:p.operation,summaryHash,
          expiresAt:p.expiresAt,resourceVersion:p.resourceVersion,hint:'command'})).toBeUndefined();
        const grant=approvals.grantAfterDecision(p.callId,p.resourceVersion);
        if(grant) {
          expect(p.summary).toContain('git status');
          expect(grant()).toBe(true);
        } else approvals.decided(p.callId,true);
      },
    });
    f.project.ask=approvals.ask;
    try {
      const {run}=await f.start();
      expect((await run('command',gitStatus)).data.stdout).toContain('doc.txt');
      expect((await run('command',{program:'git',args:['diff']})).data.exitCode).toBe(0);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({command:'git diff',partnerId:f.partner.id}));
      for(let i=0;i<2;i++) expect((await run('command',npmTest)).data.stdout).toContain('isolated case passed');
      expect(record).toHaveBeenCalledTimes(1);
      expect(cards.map(c=>c.operation)).toEqual(['other','command','command','command']);
      for(const c of cards) {
        expect(c.summary).toContain(f.root);
        expect(c.summary).toContain(new URL(f.partner.baseUrl).origin);
      }
      for(const c of cards.slice(-2)) {
        expect(c.summary).toContain('npm test');
        expect(c.summary).toContain('npm-cli.js');
        expect(c.summary).toContain('"test"]');
        expect(c.summary).toContain('联网');
      }
    } finally { approvals.dispose(); }
  },20000);

  it.skipIf(!ready)('does not give tests an automatic approval even under full auto, or send output to a changed origin',async()=>{
    const f=fixture(true);
    f.member.permission='full-auto';
    writeFileSync(join(f.root,'package.json'),JSON.stringify({scripts:{test:'node check.cjs'}}));
    const marker=join(f.root,'ran');
    writeFileSync(join(f.root,'check.cjs'),"require('node:fs').writeFileSync('ran','yes')");
    f.ask.mockResolvedValueOnce('allowed').mockResolvedValueOnce('denied').mockImplementationOnce(async()=>{
      f.partner.baseUrl='https://changed.invalid';
      return 'allowed';
    });
    const {run,session}=await f.start();
    for(let i=0;i<2;i++) expect((await run('command',npmTest)).error.code).toBe('PROJECT_UNAVAILABLE');
    expect(f.ask).toHaveBeenCalledTimes(3);
    for(const [q,until] of f.ask.mock.calls.slice(1)){
      expect(q.desktopOnly).toBe(true);
      expect(q.scope).toBeUndefined();
      expect(until).toBe(0);
    }
    expect(existsSync(marker)).toBe(false);
    await expect(session.beforeRequest!(f.partner.baseUrl)).rejects.toThrow();
  });

  it.skipIf(!ready)('keeps the API loop alive after blocking unsafe test output and counts command bytes with reads',async()=>{
    const f=fixture(true);
    writeFileSync(join(f.root,'package.json'),JSON.stringify({scripts:{test:'node check.cjs'}}));
    writeFileSync(join(f.root,'check.cjs'),"console.log('api_key=synthetic-test-only')");
    const {requests,results}=await loopback(f,[
      [call('project_command',npmTest,'c1')],[call('project_read',read,'r1')],
    ]);
    expect(results[0].error.code).toBe('PROJECT_OUTPUT_BLOCKED');
    expect(JSON.stringify(requests)).not.toContain('synthetic-test-only');
    expect(results[1].data.content).toBe(src);
    const {run}=await f.start();
    writeFileSync(f.file,'x'.repeat(16384));
    for(let i=0;i<3;i++) expect((await run('read',read)).error.code).toBe('PROJECT_LIMIT');
    writeFileSync(join(f.root,'check.cjs'),"console.log('x'.repeat(17000))");
    expect((await run('command',npmTest)).data).toMatchObject({partial:true,truncated:'head'});
    const count=f.ask.mock.calls.length;
    expect((await run('command',npmTest)).error.code).toBe('PROJECT_LIMIT');
    expect(f.ask).toHaveBeenCalledTimes(count);
  },20000);

  it.skipIf(!existsSync(exe))('dispatches through an isolated service, three desktop approval cards, and the real collision ledger',async()=>{
    const f=fixture(true);
    init(f);
    let client: LocalClient | null=null;
    const summaries:string[]=[];
    const requests:any[]=[];
    const server=createServer(async(req,res)=>{
      let text='';
      for await(const chunk of req) text+=chunk;
      requests.push(JSON.parse(text));
      const tool=[call('project_read',read,'step-a'),call('project_edit',edit,'step-b'),call('project_command',gitStatus,'step-c'),
        call('project_command',{program:'git',args:['diff','--name-only']},'step-d')][requests.length-1];
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify({model:'M',choices:[{finish_reason:tool?'tool_calls':'stop',
        message:{role:'assistant',content:tool?null:'done',...(tool?{tool_calls:[tool]}:{})}}]}));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const approvals=createCliApprovals({
      pinned:f.project.pinned,
      record:input=>client!.request('/v1/internal/approvals/record','POST',input),
      send:async(path,method,data)=>{
        const body=data as ApprovalProposal;
        const result=await client!.request(path as '/v1/internal/approvals/propose',method,body);
        if (path.endsWith('/propose')) {
          summaries.push(body.summary);
          const grant=approvals.grantAfterDecision(body.callId,body.resourceVersion);
          await client!.request(`/v1/approvals/${body.callId}/decision`,'POST',
            {requestId:randomUUID(),allowed:true,resourceVersion:body.resourceVersion});
          if(grant) expect(grant()).toBe(true);
          else approvals.decided(body.callId,true);
        }
        return result;
      },
    });
    try {
      const project={...f.project,ask:approvals.ask,client:()=>client};
      const tools=createApiTeamTools({...f.config,project});
      client=await startLocal(exe,join(f.tmp,'demo'),{demo:true,providers:{
        apiTeamTools:(job,signal)=>tools.forRun(job,signal),
        onWork:()=>{},
      }});
      const baseUrl='http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1';
      const p=await client.request('/v1/partners','POST',{requestId:randomUUID(),name:'Test',brand:'moonshot',
        baseUrl,models:['M'],defaultModel:'M',efforts:['low'],defaultEffort:'low'});
      const {team}=await client.request('/v1/teams','POST',{requestId:randomUUID(),name:'Test',
        memberIds:[p.id],firstMessage:null});
      await client.request(`/v1/teams/${team.teamId}/workspace`,'PUT',{requestId:randomUUID(),dir:f.root,mode:'ask'});
      const room=`/v1/channels/${team.id}/messages` as const;
      await client.request(room,'POST',{requestId:randomUUID(),text:'test',recipientIds:[p.id],draftRevision:null});
      await vi.waitFor(async()=>{
        const page=await client!.request(room);
        expect(page.items.some(m=>m.text==='done')).toBe(true);
      },{timeout:10000,interval:50});
      expect(summaries).toHaveLength(3);
      expect(summaries[2]).toContain('git status');
      expect(summaries[0]).toContain(f.root);
      expect(summaries[0]).toContain(new URL(baseUrl).origin);
      const records=await client.request(`/v1/channels/${team.id}/command-records`);
      expect(records).toEqual([expect.objectContaining({partnerId:p.id,command:'git diff --name-only'})]);
      const results=requests.at(-1).messages.filter((m:{role:string})=>m.role==='tool')
        .map((m:{content:string})=>JSON.parse(m.content).data);
      expect(results[1]).toEqual({edited:true,recorded:true});
      expect(results[2].stdout).toContain('doc.txt');
      expect(results[3].exitCode).toBe(0);
      expect(readFileSync(f.file,'utf8')).toBe('changed\r\nsecond');
    } finally {
      approvals.dispose();
      await client?.stop();
      server.closeAllConnections();
      server.close();
    }
  },20000);

  type ApiRequest = {
    tools:{function:{name:string}}[];
    messages:{role:string;content:string}[];
    stream:boolean;
    stream_options?:{include_usage:boolean};
  };
  async function loopback(f:ReturnType<typeof fixture>, rounds:ReturnType<typeof call>[][],
    options:{rejectStreamOptions?:boolean;interject?:boolean}={}) {
    const requests:ApiRequest[]=[];
    let round=0, pending:string[]=[];
    const server=createServer(async(req,res)=>{
      let text='';
      for await(const chunk of req) text+=chunk;
      const body:ApiRequest=JSON.parse(text);
      requests.push(body);
      res.setHeader('content-type','application/json');
      // Retry after file content has already entered the conversation.
      if(options.rejectStreamOptions && round===1 && body.stream_options) {
        res.writeHead(400);
        res.end('{"error":{"message":"unknown stream_options"}}');
        return;
      }
      const batch=rounds[round++];
      if(options.interject && round===rounds.length+1) pending.push('one more question');
      res.end(JSON.stringify({model:'M',choices:[{finish_reason:batch?'tool_calls':'stop',
        message:{role:'assistant',content:batch?null:'done',...(batch?{tool_calls:batch}:{})}}]}));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    try {
      const address=server.address() as {port:number};
      f.partner.baseUrl='http://127.0.0.1:'+address.port+'/v1';
      const tools=(await f.tools())!;
      const check=vi.spyOn(tools,'beforeRequest');
      const cfg={partner:f.partner,onPartial:options.rejectStreamOptions?()=>{}:undefined,
        steer:options.interject?{drain:()=>pending.splice(0),accepting:false}:undefined};
      const result=await provide(f.job,cfg as never,f.userDataPath,f.controller.signal,tools);
      expect(result.text).toBe(options.interject?'done\n\ndone':'done');
      expect(check).toHaveBeenCalledTimes(requests.length);
      const results=requests.at(-1)!.messages.filter(m=>m.role==='tool').map(m=>JSON.parse(m.content));
      return {requests,results};
    }finally{
      server.closeAllConnections();
      server.close();
    }
  }

  it('executes a complete tool loop against a loopback API without exposing absolute paths or a shell',async()=>{
    const f=fixture(true);
    const {requests}=await loopback(f,[[call('project_read',read,'r1')],[call('project_edit',edit,'r2')]]);
    expect(requests).toHaveLength(3);
    expect(requests[0].tools.map(t=>t.function.name)).toEqual(
      ['project_command','project_list','project_read','project_search','project_edit']);
    expect(JSON.stringify(requests)).not.toContain('s400-test-');
    expect(JSON.stringify(requests[1])).toContain('a line');
    expect(readFileSync(f.file,'utf8')).toBe('changed\r\nsecond');
    expect(f.log).toHaveLength(1);
  });

  it('finishes seven tool rounds and an edit with a 10 KiB file in the history',async()=>{
    const f=fixture(true);
    const content='a line'.padEnd(10*1024,'x');
    writeFileSync(f.file,content);
    const {requests,results}=await loopback(f,[
      [call('project_read',read,'read')],[call('project_edit',edit,'edit')],
      [call('project_read',read,'check')],
      ...Array.from({length:4},(_,i)=>[call('project_list',{path:'.'},'list-'+i)]),
    ]);
    expect(requests).toHaveLength(8);
    expect(results).toHaveLength(7);
    expect(results.every(r=>r.data)).toBe(true);
    expect(results[0].data.content).toBe(content);
    expect(results[1].data).toEqual({edited:true,recorded:true});
    expect(results[2].data.content).toBe(content.replace('a line','changed'));
    expect(readFileSync(f.file,'utf8')).toBe(results[2].data.content);
    expect(f.log).toHaveLength(1);
  });

  it('reports PROJECT_LIMIT without editing and still answers a late interjection',async()=>{
    const f=fixture(true);
    // Leave four bytes for the whole run, too little for even a short edit receipt.
    const reads=Array.from({length:4},(_,i)=>{
      const path=i===0?read.path:i+'.txt';
      const overhead=Buffer.byteLength(JSON.stringify(JSON.stringify({ok:true,data:{path,content:''}})));
      writeFileSync(join(f.root,path),'a line'.padEnd(16*1024-overhead-1,'x'));
      return call('project_read',{path},'r'+i);
    });
    const original=readFileSync(f.file,'utf8');
    const {requests,results}=await loopback(f,[reads,[call('project_edit',edit,'edit'),call('project_read',read,'extra')]],
      {interject:true});
    expect(results.slice(0,4).every(r=>r.data.content.startsWith('a line'))).toBe(true);
    expect(results.slice(4).map(r=>r.error.code)).toEqual(['PROJECT_LIMIT','PROJECT_LIMIT']);
    expect(requests.at(-1)!.messages.at(-1)).toEqual({role:'user',content:'one more question'});
    expect(f.checkpoint).not.toHaveBeenCalled();
    expect(readFileSync(f.file,'utf8')).toBe(original);
    expect(f.log).toHaveLength(0);
  });

  it('does not count a stream_options 400 retry twice when sending file results',async()=>{
    const f=fixture(true);
    const reads=Array.from({length:4},(_,i)=>{
      const path=i+'.txt';
      writeFileSync(join(f.root,path),String(i).repeat(12000));
      return call('project_read',{path},'r'+i);
    });
    const {requests,results}=await loopback(f,[reads.slice(0,3),reads.slice(3)],{rejectStreamOptions:true});
    expect(requests).toHaveLength(4);
    expect(requests[1].stream_options).toEqual({include_usage:true});
    expect(requests[2].stream).toBe(true);
    expect(requests[2].stream_options).toBeUndefined();
    expect(requests[2].messages).toEqual(requests[1].messages);
    expect(results.map(r=>r.data.content.length)).toEqual([12000,12000,12000,12000]);
  });
});
