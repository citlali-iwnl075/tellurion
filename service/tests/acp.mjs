import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,rm,readFile,mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {provide,spawnProvider} from '../../protocol/providers.mjs';
import {agentCatalog,agentArgs,agentLaunch,findAgent} from '../../protocol/acpAgents.mjs';
import {quotaLimitFromText} from '../../protocol/partnerQuota.mjs';
import {acpTurn} from '../../protocol/acpClient.mjs';
import {serviceExe} from './support/exe.mjs';

const path=fileURLToPath(new URL('./support/fakeAcp.mjs',import.meta.url));
async function temp(t) {
  const dir=await mkdtemp(join(tmpdir(),'s369-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:6,retryDelay:100}));
  return dir;
}
test('ACP catalog is passive, fixed and does not disclose paths', async t=>{
  const dir=await temp(t);
  const pkg=join(dir,'node_modules','@qwen-code','qwen-code');
  await mkdir(pkg,{recursive:true});
  assert.deepEqual(agentCatalog(dir).slice(0,5).map(x=>x.id),['qwen','kimi','copilot','cursor','opencode']);
  assert.equal(findAgent('qwen',dir),null);
  assert.throws(()=>agentArgs('unknown'));
  const manifest=bin=>writeFile(join(pkg,'package.json'),JSON.stringify({name:'@qwen-code/qwen-code',bin:{qwen:bin}}));
  await writeFile(join(pkg,'cli.js'),'throw Error("never execute")');
  await manifest('./cli.js');
  const list=agentCatalog(dir);
  assert.ok(list[0].installed && list.filter(a=>a.enabled).length===44 && !JSON.stringify(list).includes('s369-'));
  await manifest('../other.js');
  await writeFile(join(pkg,'..','other.js'),'');
  assert.equal(findAgent('qwen',dir),null);
});

test('S369c fixed ids, no package runners or implicit shell; Aion is not an external CLI',()=>{
  const rows=agentCatalog('');
  assert.equal(new Set(rows.map(a=>a.id)).size,45);
  assert.deepEqual(rows.filter(a=>!a.enabled).map(a=>a.id),['aion-cli']);
  assert.throws(()=>agentArgs('aion-cli'));
  for (const a of rows.filter(a=>a.enabled)) {
    assert.match(a.command,/^[a-z0-9-]+$/);
    assert.ok(!['cmd','bun','npm','npx','uvx','powershell','sh'].includes(a.command));
    assert.match(a.installUrl,/^https:\/\//);
    assert.equal(a.installed,false);
  }
});

test('extensionless npm entry must be a recognized Node launcher inside its package',async t=>{
  const dir=await temp(t), root=join(dir,'node_modules','cline');
  await mkdir(join(root,'bin'),{recursive:true});
  await writeFile(join(root,'package.json'),JSON.stringify({name:'cline',bin:{cline:'bin/cline'}}));
  const bin=join(root,'bin','cline');
  await writeFile(bin,'#!/bin/sh\nexit 1');
  assert.equal(findAgent('cline',dir),null);
  await writeFile(bin,'#!/usr/bin/env node\r\nthrow Error("never execute")');
  assert.equal(findAgent('cline',dir),bin);
});

test('ACP resolves recognized npm launchers without running them',async t=>{
  const dir=await temp(t);
  for(const [id,pkg,bin] of [['kimi','@moonshot-ai/kimi-code','dist/main.mjs'],['copilot','@github/copilot','npm-loader.js'],['opencode','opencode-ai','bin/opencode.exe']]){
    const root=join(dir,'node_modules',pkg);
    await mkdir(join(root,bin,'..'),{recursive:true});
    await writeFile(join(root,'package.json'),JSON.stringify({name:pkg,bin:{[id]:bin}}));
    await writeFile(join(root,bin),'');
    assert.equal(findAgent(id,dir),id==='opencode' && process.platform!=='win32'?null:join(root,bin));
    await writeFile(join(root,'package.json'),JSON.stringify({name:pkg,bin:'untrusted.cmd'}));
    await writeFile(join(root,'untrusted.cmd'),'');
    assert.equal(findAgent(id,dir),null);
  }
});

test('Cursor Windows bundle uses its own node, never the cmd shim',{skip:process.platform!=='win32'},async t=>{
  const root=join(await temp(t),'dist-package');
  await mkdir(root);
  await writeFile(join(root,'cursor-agent.cmd'),'exit 1');
  await writeFile(join(root,'index.js'),'');
  assert.equal(findAgent('cursor',root),null);
  await writeFile(join(root,'node.exe'),'');
  assert.deepEqual(agentLaunch('cursor',findAgent('cursor',root)),{program:join(root,'node.exe'),args:[join(root,'index.js'),'acp']});
});

test('Cursor Windows launcher must identify a single installed version',{skip:process.platform!=='win32'},async t=>{
  const local=await temp(t);
  const root=join(local,'cursor-agent'), version='2026.12.15-99da7c2';
  const bundle=join(root,'versions',version), launcher=join(root,'cursor-agent.cmd');
  await mkdir(bundle,{recursive:true});
  await writeFile(join(bundle,'index.js'),'');
  await writeFile(join(bundle,'node.exe'),'');
  const old=process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA=local;
    await writeFile(launcher,'versions\\'+version);
    assert.equal(findAgent('cursor',root),join(bundle,'index.js'));
    await writeFile(launcher,version+' 2026.12.14-abcdef0');
    assert.equal(findAgent('cursor',root),null);
    await writeFile(launcher,'echo no version');
    assert.equal(findAgent('cursor',root),null);
  } finally {
    if(old===undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA=old;
  }
});

test('ACP stream, reject, once, forged session, no permanent grant or file bridge',async t=>{
  const dir=await temp(t);
  for(const mode of ['plain','deny','allow','wrong','always','fs','throw','bad','die','limit']){
    const partial=[],cards=[],events=[];
    const p=provide({partnerId:'qwen',history:[],text:'fixture-'+mode,runId:'run1'},{
      path,onPartial:v=>partial.push(v),onWork:v=>events.push(v),approve:q=>{
        cards.push(q);
        if (mode==='throw') throw Error('offline');
        return mode==='deny'?'denied':'allowed';
      }
    },dir,AbortSignal.timeout(5000));
    if(['bad','die'].includes(mode)){await assert.rejects(p,/ACP_FAILED/);continue;}
    if(mode==='limit') {
      await assert.rejects(p,e=>e.message==='ACP_FAILED' && quotaLimitFromText(e.detail)?.resetsAt===null &&
        !JSON.stringify(e).includes('Usage limit'));
      continue;
    }
    const reply=await p;
    assert.deepEqual([reply.input,reply.output,reply.cacheRead],[21,8,4]);
    assert.equal(reply.text,'你好'+({plain:'',allow:' selected',fs:' blocked'}[mode]??' cancelled'));
    assert.equal(partial[0],'你好');
    assert.equal(partial.at(-1),reply.text);
    assert.equal(cards.length,['allow','deny','throw'].includes(mode)?1:0);
    if(cards.length) {
      assert.deepEqual(events.map(e=>e.type),['tool','end']);
      assert.equal(cards[0].operation,'command');
      assert.equal(cards[0].runId,'run1');
    }
  }
});

test('ACP cancellation sends session/cancel before terminating',async t=>{
  const cwd=await temp(t);
  const controller=new AbortController();
  const child=spawnProvider(path,['--acp'],cwd,undefined,'qwen');
  await assert.rejects(acpTurn(child,{cwd,prompt:'fixture-cancel',
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
    onPartial:()=>controller.abort()}),/CANCELLED/);
  for(let i=0;i<40;i++){
    if(await readFile(join(cwd,'cancelled'),'utf8').catch(()=>null)==='yes') return;
    await wait(20);
  }
  assert.fail('agent did not receive cancellation');
});

for(const {id:partnerId,name} of agentCatalog('').filter(a=>a.enabled)) test(name+' opt-in, team dispatch, real service approval, reply and usage', {timeout:18000},async t=>{
  const dir=await temp(t);
  const jobs=[];
  let api,room;
  const providers={resolveAcp:id=>id===partnerId?path:null,onWork:w=>jobs.push(w),
    approve:async({runId,operation,summary})=>{
      const callId=randomUUID();
      const resourceVersion=createHash('sha256').update(runId+':'+callId).digest('hex');
      await api('/v1/internal/approvals/propose','POST',{runId,operation,summary,callId,resourceVersion,expiresAt:Date.now()+60000});
      const card=(await api(room+'/collaboration')).approvals.find(a=>a.id===callId);
      assert.equal(card.partnerId,partnerId);
      assert.match(card.summary,/echo test/);
      await api('/v1/approvals/'+callId+'/decision','POST',{requestId:callId,resourceVersion,allowed:true});
      return 'allowed';
    }};
  const client=await startLocal(serviceExe(),dir,{demo:true,providers});
  try{
    api=client.request;
    const catalog=()=>api('/v1/partners');
    const before=await catalog();
    assert.ok(!before.items.some(p=>p.id===partnerId));
    const change=(state,expectedSeq)=>api('/v1/partners/access','POST',{requestId:randomUUID(),partnerId,state,expectedSeq});
    await change('active',before.seq);
    assert.equal((await catalog()).items.find(p=>p.id===partnerId).name,name);
    const created=await api('/v1/teams','POST',{requestId:randomUUID(),name:'Test',memberIds:[partnerId],firstMessage:null,nicknames:null});
    room='/v1/channels/'+(await api('/v1/channels')).items.find(c=>c.teamId===created.team.teamId && c.kind==='team').id;
    await api(room+'/messages','POST',{requestId:randomUUID(),recipientIds:[partnerId],text:'fixture-allow '+partnerId});
    for(let i=0;i<160;i++){
      if((await api(room+'/messages?limit=12')).items.some(m=>m.text==='你好 selected')) break;
      await wait(40);
    }
    assert.ok((await api(room+'/messages?limit=12')).items.some(m=>m.text==='你好 selected'));
    assert.ok(jobs.some(w=>w.partnerId===partnerId && w.event.type==='tool'));
    assert.ok((await api('/v1/usage/daily')).items.some(u=>u.partnerId===partnerId && u.input===21 && u.output===8));
    await change('paused',(await catalog()).seq);
    assert.ok(!(await catalog()).items.some(p=>p.id===partnerId));
  }finally{await client.stop();}
});
