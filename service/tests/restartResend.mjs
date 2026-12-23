// S87: restart / resend risk checks against the real service (--demo + local stub provider, no
// network, no real CLI). Covers:
//  - a draft saved before a kill survives reopen and sends once;
//  - a committed send replayed after a kill is idempotent per (requestId, exact payload);
//  - a service killed mid-run reopens with the run interrupted (not running, not re-run);
//  - recent queued runs resume in order after reopen with --dispatch;
//  - a claimed job is never executed twice across a crash.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm,writeFile,appendFile,readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {startDispatch} from '../../protocol/dispatch.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
// Test profiles live under os.tmpdir(); cleanup only ever removes a directory whose parent is
// exactly tmpdir().
const temp=resolve(tmpdir());
const sha256=(b)=>createHash('sha256').update(b).digest('hex');

async function fails(promise,status,code){
  let err;
  try{ await promise; }catch(e){ err=e; }
  assert.ok(err,'expected failure '+code+' but succeeded');
  assert.equal(err.status,status,'wrong status for '+code);
  assert.equal(err.message,code);
}

async function poll(fn){
  for(let i=0;i<240;i++){
    const v=await fn();
    if(v) return v;
    await wait(40);
  }
  throw Error('timeout');
}

// Minimal client with a hard kill, mirroring protocol/local.mjs. `providers` adds --dispatch and
// starts the same dispatch loop the desktop main process runs.
async function boot(dir,{demo=true,providers,startRuns=true}={}){
  const args=[dir,...(demo?['--demo']:[]),...(providers?['--dispatch']:[])];
  const child=spawn(exe,args,{stdio:['pipe','pipe','ignore'],windowsHide:true});
  child.stdin.on('error',()=>{});
  const exited=once(child,'close').catch(()=>[]);
  const lines=createInterface({input:child.stdout});
  const secret=randomBytes(32).toString('hex');
  const line=once(lines,'line',{signal:AbortSignal.timeout(15000)});
  child.stdin.write(secret+'\n');
  const [hello]=await line;
  const {port}=JSON.parse(hello);
  const host='127.0.0.1:'+port;
  const session=await fetch(`http://${host}/v1/session`,{method:'POST',headers:{Authorization:'Bearer '+secret}});
  const {token}=await session.json();
  async function raw(path,{method='GET',body,headers={}}={}){
    return fetch(`http://${host}${path}`,{method,body,headers:{Authorization:'Bearer '+token,...headers},redirect:'error',signal:AbortSignal.timeout(15000)});
  }
  async function api(path,method='GET',body){
    const res=await raw(path,{method,body:body===undefined?undefined:JSON.stringify(body),headers:{'Content-Type':'application/json'}});
    const data=await res.json().catch(()=>null);
    if(!res.ok) throw Object.assign(Error((data&&data.code)||('HTTP '+res.status)),{status:res.status,code:data&&data.code});
    return data;
  }
  function subscribe(after,onEvent){
    const ws=new WebSocket('ws://'+host+'/v1/stream');
    ws.addEventListener('open',()=>ws.send(JSON.stringify({token,after})));
    ws.addEventListener('message',(e)=>onEvent(JSON.parse(e.data)));
    return ws;
  }
  let endDispatch;
  if(providers&&startRuns){
    const {seq}=await api('/v1/health');
    endDispatch=startDispatch(api,subscribe,dir,providers,seq,undefined,exe);
  }
  async function stop(){
    endDispatch?.(); endDispatch=undefined;
    lines.close();
    child.stdin.end();
    const timer=setTimeout(()=>child.kill(),3000);
    try{ await exited; }finally{ clearTimeout(timer); }
  }
  // Simulates the app dying: the dispatch parent goes away first (without reporting anything) and
  // the service process is killed outright, leaving whatever was committed in place.
  async function crash(){
    endDispatch?.(); endDispatch=undefined;
    lines.close();
    child.kill();
    await exited;
  }
  return {api,addAttachment:async(name,bytes)=>{
    const meta=await api('/v1/attachments','POST',{name,mime:'text/plain',bytes:bytes.length,sha256:sha256(bytes)});
    const res=await raw(`/v1/attachments/${meta.id}/blob`,{method:'PUT',body:bytes,headers:{'Content-Type':'application/octet-stream'}});
    if(!res.ok) throw Error('blob put '+res.status);
    return meta.id;
  },stop,crash};
}

async function setup(t,{block=false}={}){
  const root=await mkdtemp(join(temp,'rr-'));
  const profile=join(root,'profile');
  await mkdir(profile);
  const stub=join(root,'stub.mjs');
  const countFile=join(root,'starts.txt');
  const gate=join(root,'gate');
  if(block) await writeFile(gate,'1');
  await writeFile(stub,`
import {appendFileSync,existsSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
appendFileSync(${JSON.stringify(countFile)},'x\\n');
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const messages=JSON.parse(raw.slice(raw.indexOf('\\n[')+1));
const text=messages.at(-1).content;
if(existsSync(${JSON.stringify(gate)})) await wait(30000);
console.log(JSON.stringify({result:'ok '+text,usage:{input_tokens:1,cache_read_input_tokens:0,output_tokens:1}}));
`);
  const providers={claude:{path:stub,model:'test',effort:'high'}};
  const starts=async()=>{
    try{ return (await readFile(countFile,'utf8')).split('\n').filter(Boolean).length; }catch{ return 0; }
  };
  let svc=null;
  t.after(async()=>{
    await svc?.stop();
    if(resolve(dirname(root))===temp) await rm(root,{recursive:true,maxRetries:5,retryDelay:100});
  });
  const open=async(options={})=>{
    svc=await boot(profile,{demo:true,...options});
    return svc;
  };
  return {profile,providers,gate,starts,open,get svc(){ return svc; },set svc(v){ svc=v; }};
}

test('draft saved before a kill survives reopen and the send is idempotent across restarts', async t=>{
  const s=await setup(t);
  let svc=await s.open();
  assert.deepEqual(await svc.api('/v1/channels/general/draft'),{channelId:'general',text:'',revision:0});
  await svc.api('/v1/channels/general/draft','PUT',{requestId:'rr-d-1',text:'unsent hello',expectedRevision:0});
  assert.equal((await svc.api('/v1/channels/general/draft')).text,'unsent hello');
  await svc.crash();

  svc=await s.open();
  const draft=await svc.api('/v1/channels/general/draft');
  assert.equal(draft.text,'unsent hello');
  assert.equal(draft.revision,1);
  const sent=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-s-1',text:'unsent hello',draftRevision:1});
  assert.equal(sent.kind,'messageCreated');
  const messageId=sent.message.id;
  assert.deepEqual(await svc.api('/v1/channels/general/draft'),{channelId:'general',text:'',revision:2});
  await svc.crash();

  svc=await s.open();
  const msgs=(await svc.api('/v1/channels/general/messages')).items;
  assert.equal(msgs.length,1);
  assert.equal(msgs[0].id,messageId);
  assert.deepEqual(await svc.api('/v1/channels/general/draft'),{channelId:'general',text:'',revision:2});

  // Replaying the exact same payload after the restart returns the original event.
  const replay=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-s-1',text:'unsent hello',draftRevision:1});
  assert.equal(replay.kind,'messageCreated');
  assert.equal(replay.seq,sent.seq);
  assert.equal(replay.message.id,messageId);
  assert.equal((await svc.api('/v1/channels/general/messages')).items.length,1);
  // The idempotency scope is (requestId, exact payload); reusing the id for a changed body is refused.
  await fails(svc.api('/v1/channels/general/messages','POST',{requestId:'rr-s-1',text:'changed',draftRevision:1}),409,'REQUEST_ID_REUSED');
  assert.equal((await svc.api('/v1/channels/general/messages')).items.length,1);

  // Attachments bind by id: the same ids replay, new ids under the same requestId are refused.
  const a1=await svc.addAttachment('a.txt',Buffer.from('attachment one'));
  const att=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-att-1',text:'with att',attachments:[a1]});
  const attReplay=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-att-1',text:'with att',attachments:[a1]});
  assert.equal(attReplay.seq,att.seq);
  assert.equal(attReplay.message.id,att.message.id);
  const a2=await svc.addAttachment('a.txt',Buffer.from('attachment one'));
  assert.notEqual(a2,a1);
  await fails(svc.api('/v1/channels/general/messages','POST',{requestId:'rr-att-1',text:'with att',attachments:[a2]}),409,'REQUEST_ID_REUSED');
});

test('service killed mid-run reopens interrupted and the run is never started again', async t=>{
  const s=await setup(t,{block:true});
  let svc=await s.open({providers:s.providers});
  const sent=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-run-1',text:'do the thing',recipientIds:['claude']});
  const lane=async()=>(await svc.api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude');
  await poll(async()=>{ const a=await lane(); return a.phase==='running'&&a.steps.length>0&&a; });
  await poll(async()=>(await s.starts())===1);
  const before=await lane();
  assert.equal(before.phase,'running');
  assert.equal(before.messageId,sent.message.id);
  assert.ok(before.runId);
  assert.ok(typeof before.busySince==='number');
  await svc.crash();
  await rm(s.gate,{force:true});

  svc=await s.open({providers:s.providers});
  await wait(1000);
  const after=await lane();
  assert.equal(after.phase,'interrupted');
  assert.equal(after.runId,before.runId);
  assert.equal(after.messageId,before.messageId);
  assert.deepEqual(after.steps,[...before.steps,'interrupted.restart']);
  assert.equal(after.busySince,null);
  assert.equal(after.queued,0);
  assert.deepEqual(after.queue,[]);
  const msgs=(await svc.api('/v1/channels/general/messages')).items;
  assert.equal(msgs.length,1);
  assert.equal(msgs[0].id,sent.message.id);
  assert.equal(msgs.some(m=>m.authorId==='claude'),false);
  // No automatic re-run: the stub was started exactly once.
  assert.equal(await s.starts(),1);

  // The user may resend by hand; that is a new run and it completes once.
  const again=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-run-1-again',text:'do the thing',recipientIds:['claude']});
  const done=await poll(async()=>{ const a=await lane(); return a.phase==='completed'&&a; });
  assert.notEqual(done.runId,before.runId);
  assert.equal(done.messageId,again.message.id);
  assert.deepEqual(done.steps,['provider.request','provider.reply']);
  assert.equal(await s.starts(),2);
  assert.equal((await svc.api('/v1/channels/general/messages')).items.filter(m=>m.authorId==='claude').length,1);
});

test('recent queued runs stay queued without dispatch and resume in order with dispatch', async t=>{
  const s=await setup(t,{block:true});
  let svc=await s.open({providers:s.providers});
  const lane=async()=>(await svc.api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude');
  await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-q-1',text:'first long',recipientIds:['claude']});
  await poll(async()=>{ const a=await lane(); return a.phase==='running'&&a.steps.length>0&&a; });
  await poll(async()=>(await s.starts())===1);
  const running=await lane();
  await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-q-2',text:'second queued',recipientIds:['claude']});
  const withQueue=await poll(async()=>{ const a=await lane(); return a.queued===1&&a; });
  assert.equal(withQueue.queue.length,1);
  const queued=withQueue.queue[0];
  await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-q-3',text:'third queued',recipientIds:['claude']});
  const tail=(await lane()).queue[1];
  await svc.crash();
  await rm(s.gate,{force:true});

  // Reopen without a dispatcher (no --dispatch): the running run is interrupted, the queued one
  // stays queued (no dispatcher exists to claim it) and nothing runs.
  svc=await s.open();
  await wait(500);
  const noDispatch=await lane();
  assert.equal(noDispatch.phase,'interrupted');
  assert.equal(noDispatch.runId,running.runId);
  assert.equal(noDispatch.steps.at(-1),'interrupted.restart');
  assert.equal(noDispatch.queued,2);
  assert.equal(noDispatch.queue[0].runId,queued.runId);
  assert.equal(await s.starts(),1);
  await svc.stop();

  svc=await s.open({providers:s.providers});
  const finalLane=await poll(async()=>{
    const a=await lane();
    return a.phase==='completed'&&a.runId===tail.runId&&a;
  });
  assert.equal(finalLane.busySince,null);
  assert.equal(finalLane.queued,0);
  assert.deepEqual(finalLane.queue,[]);
  assert.deepEqual(finalLane.interruptions,[
    {runId:running.runId,messageId:running.messageId,steps:['interrupted.restart']}
  ]);
  assert.equal(await s.starts(),3);
  const msgs=(await svc.api('/v1/channels/general/messages')).items;
  assert.deepEqual(msgs.filter(m=>m.authorId==='claude').map(m=>m.text),['ok second queued','ok third queued']);
});

test('restarted goal stays on hold until the desktop resumes its exact revision once', async t=>{
  const s=await setup(t);
  const open=()=>s.open({providers:s.providers,startRuns:false});
  let svc=await open();
  const board='/v1/channels/general/goal';
  const read=async()=>(await svc.api(board)).tasks.find(row=>row.title==='原任务');
  const claim=()=>svc.api('/v1/internal/claim','POST',{});
  await svc.api(board,'POST',{goalTitle:'重启验证',autopilot:true});
  await svc.api('/v1/channels/general/tasks','POST',{requestId:'rr-goal',title:'原任务'});
  const first=await claim();
  assert.ok(first?.runId);
  await svc.crash();

  svc=await open();
  assert.equal(await claim(),null);
  const held=await read();
  assert.equal(held.status,'pending');
  assert.equal(held.interruptionReason,'interrupted.restart');
  assert.equal(held.ownerId,first.partnerId);
  const path='/v1/tasks/'+held.id+'/resume';
  const body={requestId:'resume-once',expectedUpdatedAt:held.updatedAt};
  await fails(svc.api(path,'POST',{...body,expectedUpdatedAt:held.updatedAt-1}),409,'REVISION_CONFLICT');
  assert.equal(await claim(),null);
  const receipt=await svc.api(path,'POST',body);
  assert.deepEqual(await svc.api(path,'POST',body),receipt);
  assert.ok(!(await read()).interruptionReason);
  const resumed=await claim();
  assert.equal(resumed.partnerId,first.partnerId);
  assert.notEqual(resumed.runId,first.runId);
  assert.equal(await claim(),null);
});

test('a claimed job is never executed twice across a crash', async t=>{
  const s=await setup(t);
  let svc=await s.open({providers:s.providers,startRuns:false});
  const lane=async()=>(await svc.api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude');
  const sent=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-c-1',text:'claim me',recipientIds:['claude']});
  await poll(async()=>(await lane()).phase==='queued');
  const job=await svc.api('/v1/internal/claim','POST',{});
  assert.ok(job,'expected a claimed job');
  assert.equal(job.partnerId,'claude');
  assert.equal(job.channelId,'general');
  assert.equal(job.text,'claim me');
  assert.ok(job.runId);
  // Claiming again (before or after a restart) must not hand out the same job twice.
  assert.equal(await svc.api('/v1/internal/claim','POST',{}),null);
  const claimed=await lane();
  assert.equal(claimed.phase,'running');
  assert.equal(claimed.runId,job.runId);
  assert.equal(claimed.messageId,sent.message.id);
  await svc.crash();

  svc=await s.open({providers:s.providers});
  await wait(1200);
  assert.equal(await s.starts(),0);
  const after=await lane();
  assert.equal(after.phase,'interrupted');
  assert.equal(after.runId,job.runId);
  assert.equal(after.queued,0);
  assert.deepEqual(after.queue,[]);
  assert.equal(await svc.api('/v1/internal/claim','POST',{}),null);

  // Only a fresh user message starts new work, exactly once.
  const again=await svc.api('/v1/channels/general/messages','POST',{requestId:'rr-c-2',text:'claim me again',recipientIds:['claude']});
  const done=await poll(async()=>{ const a=await lane(); return a.phase==='completed'&&a; });
  assert.notEqual(done.runId,job.runId);
  assert.equal(done.messageId,again.message.id);
  assert.equal(await s.starts(),1);
});
