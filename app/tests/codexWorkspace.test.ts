// @vitest-environment node
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { provide, type ProviderRunConfig } from '../../protocol/providers.mjs';
import { resolveWorkspacePath } from '../src/main/workspace';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

// Exercise the real stdio transport, including interleaved notifications and server requests.
async function harness(scenario: string, override: ProviderRunConfig = {}, extras?: string[]) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'tellurion-codex-')));
  roots.push(cwd);
  const script = join(cwd, 'stub.mjs');
  await writeFile(script, `
    import { createInterface } from 'node:readline';
    import { appendFileSync } from 'node:fs';
    const cwd = process.cwd();
    const log = data => appendFileSync('events', JSON.stringify(data)+'\\n');
    log(process.argv.slice(2));
    const write = data => process.stdout.write(JSON.stringify(data)+'\\r\\n');
    const binding = {threadId:'thread',turnId:'turn'};
    const note = (method, params) => write({method,params:{...binding,...params}});
    const request = (id, method, params) => write({id,method,params:{...binding,itemId:'i'+id,...params}});
    const file = 'item/fileChange/requestApproval', cmd = 'item/commandExecution/requestApproval';
    const change = {path:'文档.txt',kind:{type:'add'},diff:'+ hello'};
    const start = (id,changes=[change]) => note('item/started',{item:{id:'i'+id,type:'fileChange',changes}});
    const finish = () => {
      note('item/completed',{item:{type:'agentMessage',id:'reply',phase:'final_answer',text:'完成'}});
      note('thread/tokenUsage/updated',{tokenUsage:{total:{inputTokens:40,cachedInputTokens:12,outputTokens:2}}});
      note('turn/completed',{turn:{id:'turn',status:'completed'}});
    };
    let replies = 0;
    for await (const raw of createInterface({input:process.stdin})) {
      const msg = JSON.parse(raw), {id,method,params} = msg;
      log(msg);
      if (method === 'initialize') write({id,result:{userAgent:'stub'}});
      if (method === 'config/read') write({id,result:{config:{mcp_servers:{personal:{enabled:true},tellurion_personal:{enabled:true}}}}});
      if (method === 'thread/start') {
        const thread = {thread:{id:'thread'},model:params.model,cwd,approvalPolicy:'untrusted',approvalsReviewer:'user',
          sandbox:{type:'readOnly',networkAccess:false}};
        if (${JSON.stringify(scenario === 'unsafe')}) thread.approvalsReviewer = 'auto_review';
        write({id,result:thread});
      }
      if (method === 'turn/start') write({id,result:{turn:{id:'turn'}}});
      if (!method) replies++;
      if (method === 'turn/start' || !method) { ${scenario} }
    }
  `);
  const dispose = vi.fn(async () => {});
  const record = vi.fn(), check = vi.fn(async () => ({ conflicts: [{ partnerName: 'other' }] }));
  const approve = vi.fn(async () => 'allowed' as const), onPartial = vi.fn(), onWork = vi.fn();
  const config: ProviderRunConfig = {
    path: script, billing: 'subscription', workspaceCheck: () => ({ ok: true, path: cwd }),
    workspaceResolve: resolveWorkspacePath, fileEdits: { record, check }, approve, onPartial, onWork,
    prepareRun: async () => ({args: [], dispose, allowedTools: ['mcp__tellurion_team__task_review'], codexServers: {
      tellurion_team: { command: 'fake', args: [], env: { TEST: 'only-on-stdin' } }
    }}), ...override
  };
  const run = (filePolicy: 'auto-edit' | 'ask' = 'ask', signal = AbortSignal.timeout(5500)) => provide({
    partnerId: 'codex', runId: 'run', text: 'hello', history: [], model: 'gpt-6-luna', effort: 'low',
    workspaceDir: cwd, filePolicy, workspaceExtraDirs: extras
  }, config, cwd, signal);
  const events = async () => (await readFile(join(cwd, 'events'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
  const responses = async () => (await events()).filter(e => e.result || e.error);
  return { run, events, responses, dispose, check, record, approve, onPartial, onWork, cwd };
}

it('negotiates an ephemeral read-only thread, streams, approves once, and records completed files', async () => {
  const h = await harness(`
    if (!replies) {
      note('item/agentMessage/delta',{itemId:'p',delta:'正在修改'});
      start(10); request(10,file,{});
    } else {
      note('item/completed',{item:{type:'fileChange',id:'i10',status:'completed',changes:[change]}});
      finish();
    }
  `);
  expect(await h.run()).toEqual({text:'完成',model:'gpt-6-luna',billing:'subscription',input:40,output:2,cacheRead:12});
  expect(h.onWork.mock.calls.map(c=>c[0])).toEqual([
    { type:'file', key:'i10', value:'文档.txt' }, { type:'end', key:'i10' }
  ]);
  const [args,init,ready,read,thread,turn] = await h.events();
  expect(args.slice(0,3)).toEqual(['app-server','--listen','stdio://']);
  expect(args.join(' ')).not.toContain('only-on-stdin');
  expect([init.method,ready.method,read.method]).toEqual(['initialize','initialized','config/read']);
  expect(thread.params).toMatchObject({ephemeral:true,cwd:h.cwd,approvalPolicy:'untrusted',approvalsReviewer:'user',
    sandbox:'read-only',config:{'mcp_servers.personal.enabled':false,'mcp_servers.tellurion_team':{env:{TEST:'only-on-stdin'},enabled_tools:['task_review']}}});
  expect(turn.params.effort).toBe('low');
  expect(turn.params.input[0].text).toContain('工作文件夹');
  expect(h.onPartial).toHaveBeenCalledWith('正在修改');
  expect(h.check).toHaveBeenCalledWith({runId:'run',paths:['文档.txt']});
  expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({operation:'file_edit', summary:expect.stringContaining('只看得到本频道的改档。\n注意：其他伙伴')}));
  expect(await h.responses()).toEqual([{id:10,result:{decision:'accept'}}]);
  expect(h.record).toHaveBeenCalledWith({runId:'run',paths:['文档.txt']});
  expect(h.dispose).toHaveBeenCalledOnce();
});

it('waits for the ledger retry before returning a completed run', async () => {
  let recorded = false;
  const record = vi.fn().mockRejectedValueOnce(Error('transient')).mockImplementation(async () => { recorded = true; });
  const h = await harness(`
    note('item/completed',{item:{type:'fileChange',id:'f',status:'completed',
      changes:[{...change,kind:{type:'update',move_path:'after.txt'}}]}});
    finish();
  `, { fileEdits: { record } });
  await h.run();
  expect(recorded).toBe(true);
  expect(record).toHaveBeenCalledTimes(2);
  expect(record).toHaveBeenLastCalledWith({runId:'run',paths:['文档.txt','after.txt']});
});

it('S346: Codex approves exact extra paths, not siblings, escaped links, session grants or silent edits', async () => {
  const extra = await realpath(await mkdtemp(join(tmpdir(),'tellurion-other-')));
  const sibling = await realpath(await mkdtemp(join(tmpdir(),'tellurion-blocked-')));
  roots.push(extra,sibling);
  const file = join(extra,'文档.txt');
  const alias = join(extra,'link');
  await symlink(sibling,alias,process.platform === 'win32' ? 'junction' : 'dir');
  const checkpoint = vi.fn(async () => true);
  const h = await harness(`
    const extra = ${JSON.stringify(extra)};
    const path = ${JSON.stringify(file)};
    if (!replies) { start(10,[{...change,path}]); request(10,file,{}); }
    else if (replies===1) request(11,cmd,{cwd:extra,command:'dir'});
    else if (replies===2) { start(12,[{...change,path:${JSON.stringify(join(alias,'a'))}}]); request(12,file,{}); }
    else if (replies===3) { start(13,[{...change,path}]); request(13,file,{grantRoot:extra}); }
    else if (replies===4) request(14,cmd,{cwd:${JSON.stringify(sibling)},command:'dir'});
    else if (replies===5) { start(15,[{...change,path,kind:{type:'update',move_path:${JSON.stringify(join(sibling,'x'))}}}]); request(15,file,{}); }
    else finish();
  `,{workspaceCheck:dir=>({ok:true,path:dir}),checkpoint},[extra]);
  await h.run('auto-edit');
  const events = await h.events();
  expect(events.find(e=>e.method==='thread/start').params).toMatchObject({sandbox:'read-only',approvalPolicy:'untrusted'});
  expect(events.find(e=>e.method==='turn/start').params.input[0].text).toContain(JSON.stringify(extra));
  expect((await h.responses()).map(r=>r.result.decision)).toEqual(['accept','accept','decline','decline','decline','decline']);
  expect(h.approve).toHaveBeenCalledTimes(2);
  expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({operation:'file_edit',summary:expect.stringContaining('文档')}));
  expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({operation:'command',summary:expect.stringContaining(extra)}));
  expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({cwd:extra,targets:null}));
  expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({cwd:extra,targets:[expect.objectContaining({abs:file,rel:'文档.txt'})]}));
});

it('S399 checks the active member before each Codex edit, even if the old team setting was auto-edit', async () => {
  const autoEdit = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const h = await harness(`
    if (!replies) { start(10); request(10,file,{}); }
    else if (replies===1) { start(11); request(11,file,{}); }
    else finish();
  `, {autoEdit});
  await h.run('auto-edit');
  expect(autoEdit).toHaveBeenCalledTimes(2);
  expect(h.approve).toHaveBeenCalledTimes(1);
  expect((await h.responses()).map(r=>r.result.decision)).toEqual(['accept','accept']);
});

it('auto-edit still requires command approval and only accepts the validated rename', async () => {
  const h = await harness(`
    if (!replies) {
      start(10,[{...change,kind:{type:'update',move_path:'b'}}]); request(10,file,{});
    } else if (replies===1) request(11,cmd,{environmentId:'local',cwd,command:'echo [abc]',availableDecisions:['accept','decline']});
    else finish();
  `);
  await h.run('auto-edit');
  expect((await h.responses()).map(r=>r.result.decision)).toEqual(['accept','accept']);
  expect(h.approve).toHaveBeenCalledOnce();
  expect(h.approve).toHaveBeenCalledWith(expect.objectContaining({operation:'command',command:'echo [abc]',cwd:h.cwd,summary:expect.stringContaining('echo [abc]')}));
});

it('denies missing, stale, outside, blanket and unsupported requests without a card', async () => {
  const h = await harness(`
    if (!replies) {
      request(10,file,{});
      start(11);request(11,file,{grantRoot:cwd});
      start(12,[{...change,kind:{type:'update',move_path:'../other'}}]);request(12,file,{});
      start(13,[change,{...change,path:'../outside'}]);request(13,file,{});
      request(14,cmd,{cwd,command:'a',turnId:'old'});
      request(15,cmd,{cwd,command:'a',threadId:'other'});
      request(16,cmd,{cwd,command:'x'.repeat(4200)});
      request(17,cmd,{cwd,command:'x',networkApprovalContext:{}});
      request(18,cmd,{cwd,command:'x',environmentId:'remote'});
      request(19,cmd,{cwd:cwd+'/..',command:'x'});
      request(20,'item/permissions/requestApproval',{});
      request(21,'unknown',{});
    } else if (replies===12) finish();
  `);
  await h.run('auto-edit');
  const rows = await h.responses();
  expect(rows.filter(r=>r.result?.decision==='decline')).toHaveLength(10);
  expect(rows.find(r=>r.id===20).result.permissions).toEqual({});
  expect(rows.find(r=>r.id===21).error.code).toBe(-32601);
  expect(h.approve).not.toHaveBeenCalled();
});

it('rejects a change of target during the approval and ignores failed edits', async () => {
  const h = await harness(`
    if (!replies) {
      start(10); request(10,file,{});
      setTimeout(() => note('item/fileChange/patchUpdated',{itemId:'i10',changes:[{...change,path:'elsewhere'}]}), 10);
    } else {
      note('item/completed',{item:{type:'fileChange',id:'i10',status:'failed',changes:[change]}});
      finish();
    }
  `, { approve: async () => { await new Promise(r => setTimeout(r,40)); return 'allowed'; } });
  await h.run();
  expect((await h.responses())[0].result.decision).toBe('decline');
  expect(h.record).not.toHaveBeenCalled();
});

it('checks the canonical path again after the user accepts and denies if it has changed', async () => {
  const workspaceResolve = vi.fn()
    .mockReturnValueOnce({ok:true,rel:'a',abs:'/ws/a'})
    .mockReturnValueOnce({ok:false,code:'OUTSIDE_WORKSPACE'});
  const h = await harness("if (!replies) { start(10); request(10,file,{}); } else finish();", {workspaceResolve});
  await h.run();
  expect(h.approve).toHaveBeenCalledOnce();
  expect(workspaceResolve).toHaveBeenCalledTimes(2);
  expect((await h.responses())[0].result.decision).toBe('decline');
});

it('keeps credentials out of an inherited server with the same name', async () => {
  const h = await harness('finish()', {prepareRun:async()=>({
    args: [], allowedTools:['mcp__tellurion_personal__task_review'],
    codexServers:{ tellurion_personal:{command:'bin',args:[],env:{TEST:'private'}} }
  })});
  await expect(h.run()).rejects.toThrow('CLI_FAILED');
  expect(JSON.stringify(await h.events())).not.toContain('private');
});

it.each(['denied','timeout','cancelled'] as const)('maps %s to a one-shot decision', async outcome => {
  const h = await harness("if (!replies) request(11,cmd,{cwd,command:'dir'}); else finish();", {approve:async()=>outcome});
  await h.run();
  expect((await h.responses())[0].result.decision).toBe(outcome==='cancelled'?'cancel':'decline');
});

it.each(['unsafe', "process.exit(0)", "write({error:{message:'private details'}})", "note('turn/completed',{turn:{id:'turn',status:'failed'}})"])(
  'fails closed with no private error on %s', async script => {
    const h = await harness(script);
    await expect(h.run()).rejects.toThrow(/^CLI_FAILED$/);
    expect(h.dispose).toHaveBeenCalledOnce();
  });

it('aborts pending approval, reaps the child and disposes delivery', async () => {
  const ctl = new AbortController();
  let askSignal: AbortSignal | undefined;
  const h = await harness("request(11,cmd,{cwd,command:'dir'});", {approve:async req=>{
    askSignal=req.signal;
    ctl.abort();
    return 'allowed';
  }});
  await expect(h.run('ask',ctl.signal)).rejects.toThrow('ABORTED');
  expect(askSignal?.aborted).toBe(true);
  expect(h.dispose).toHaveBeenCalledOnce();
});

it.each(['ask','auto-edit'] as const)('checkpoints both sides of a move and a deletion before release under %s',async policy=>{
  const checkpoint=vi.fn(async (_input:unknown)=>true);
  const h=await harness(`
    if (!replies) {
      start(10,[{...change,path:'from.docx',kind:{type:'update',move_path:'to.docx'}},
        {...change,path:'existing.pptx',kind:{type:'delete'}}]);
      request(10,file,{});
    } else if(replies===1) request(11,cmd,{cwd,command:'echo ok'});
    else finish();
  `,{checkpoint});
  await h.run(policy);
  expect((await h.responses()).map(r=>r.result.decision)).toEqual(['accept','accept']);
  expect(h.approve).toHaveBeenCalledTimes(policy==='ask'?2:1);
  expect(checkpoint).toHaveBeenCalledTimes(2);
  expect(checkpoint.mock.calls[0][0]).toMatchObject({cwd:h.cwd,targets:[
    {raw:'from.docx',rel:'from.docx',abs:join(h.cwd,'from.docx')},
    {raw:'to.docx',rel:'to.docx',abs:join(h.cwd,'to.docx')},
    {raw:'existing.pptx',rel:'existing.pptx',abs:join(h.cwd,'existing.pptx')},
  ]});
  expect(checkpoint.mock.calls[1][0]).toMatchObject({cwd:h.cwd,targets:null});
  expect(checkpoint.mock.invocationCallOrder[1]).toBeGreaterThan(h.approve.mock.invocationCallOrder.at(-1)!);
});

it('rechecks a patch that was replaced during automatic checkpointing',async()=>{
  const h=await harness(`
    if (!replies) {
      start(10,[{...change,path:'plan.docx'}]); request(10,file,{});
      note('item/fileChange/patchUpdated',{itemId:'i10',changes:[{...change,path:'different.docx'}]});
    } else finish();
  `,{checkpoint:async()=>{await new Promise(r=>setTimeout(r,30));return true;}});
  await h.run('auto-edit');
  expect((await h.responses())[0].result.decision).toBe('decline');
  expect(h.approve).not.toHaveBeenCalled();
});

it('does not checkpoint a denied edit and fails closed on a rejected checkpoint',async()=>{
  const checkpoint=vi.fn(async()=>{throw Error('hidden original path');});
  const h=await harness(`
    if(!replies){ start(10);request(10,file,{}); }
    else if(replies===1){ start(11);request(11,file,{}); }
    else finish();
  `,{checkpoint,approve:vi.fn().mockResolvedValueOnce('denied').mockResolvedValueOnce('allowed')});
  await h.run('ask');
  expect(checkpoint).toHaveBeenCalledOnce();
  expect((await h.responses()).map(r=>r.result.decision)).toEqual(['decline','decline']);
  expect(h.onWork).not.toHaveBeenCalled();
  expect(JSON.stringify(await h.responses())).not.toContain('hidden original path');
});

it.each([true,false])('sets the Codex workspace and turn to the confirmed speed (fast=%s)',async (codexFast) => {
  const h = await harness('finish();', { codexFast });
  await h.run();
  const messages = await h.events();
  for (const method of ['thread/start','turn/start']) {
    expect(messages.find(m=>m.method===method).params.serviceTier).toBe(codexFast ? 'fast' : 'default');
  }
});
