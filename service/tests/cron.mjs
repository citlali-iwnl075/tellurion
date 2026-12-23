import {afterEach,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rename,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const exe=serviceExe();
// S87: test profiles live under os.tmpdir(); cleanup only ever removes a directory whose parent is
// exactly tmpdir() (the old service/tests base had a trailing slash, so the guard never matched).
const temp=resolve(tmpdir());
const MIN=60000;

async function fails(promise,status,code){
  let err;
  try{ await promise; }catch(e){ err=e; }
  assert.ok(err,'expected failure '+code+' but succeeded');
  assert.equal(err.status,status,'wrong status for '+code);
  assert.equal(err.message,code);
}

// S104: cron e2e uses the controlled clock: `--demo` reads the integer milliseconds in
// TELLURION_CRON_NOW_FILE instead of the system clock and ticks every TELLURION_CRON_TICK_MS.
// We only ever advance the file; every wait is a poll (20 ms steps, 2 s cap), never a long sleep.
let client;
let dir;
let nowFile;
let clock=0;

async function boot(){
  dir=await mkdtemp(join(temp,'tellurion-cron-'));
  nowFile=join(dir,'now.txt');
  clock=Math.floor(Date.now()/MIN)*MIN;
  await writeFile(nowFile,String(clock));
  process.env.TELLURION_CRON_NOW_FILE=nowFile;
  process.env.TELLURION_CRON_TICK_MS='30';
  client=await startLocal(exe,dir,{demo:true,providers:{}});
  return client.request;
}

// The 30 ms reader can still hold now.txt when Windows tries to replace it.
// Keep the previous clock readable throughout; never unlink it or retry a request.
async function publishClock(tmp,dest,replace=rename,windows=process.platform==='win32'){
  for(let attempt=0;;attempt++){
    try{ await replace(tmp,dest); return; }
    catch(error){
      if(!windows||attempt>=5||!['EPERM','EACCES','EBUSY'].includes(error.code)) throw error;
      await pause(10*(attempt+1));
    }
  }
}

async function setClock(ms){
  // Atomic replace so the service never reads a half-written file (an unreadable file falls back
  // to the real clock, which would make a job due right away).
  const tmp=nowFile+'.tmp';
  await writeFile(tmp,String(ms));
  await publishClock(tmp,nowFile);
  clock=ms;
}

async function waitFor(fn,what,timeout=2000){
  const deadline=Date.now()+timeout;
  for(;;){
    const value=await fn();
    if(value) return value;
    if(Date.now()>deadline) assert.fail('timed out waiting for '+what);
    await new Promise((r)=>setTimeout(r,20));
  }
}

const pause=(ms)=>new Promise((r)=>setTimeout(r,ms));

afterEach(async()=>{
  delete process.env.TELLURION_CRON_NOW_FILE;
  delete process.env.TELLURION_CRON_TICK_MS;
  const c=client;
  client=undefined;
  if(c) await c.stop();
  if(dir&&dirname(dir)===temp) await rm(dir,{recursive:true,maxRetries:5,force:true});
  dir=undefined;
});

// The next `*/stepMinutes` boundary strictly after `ms`, in local wall time.
function nextStepBoundary(ms,stepMinutes){
  const off=new Date(ms).getTimezoneOffset()*MIN; // UTC - local
  const local=ms-off;
  const step=stepMinutes*MIN;
  return Math.floor(local/step)*step+step+off;
}

test('cron clock fixture: tolerate a transient Windows lock but propagate persistent or unrelated errors',async()=>{
  let tries=0;
  const locked=Object.assign(new Error('fixture locked'),{code:'EPERM'});
  await publishClock('from','to',async(from,to)=>{
    assert.equal(from,'from');
    assert.equal(to,'to');
    if(++tries<3) throw locked;
  },true);
  assert.equal(tries,3);
  for(const [windows,code,count] of [[true,'EPERM',6],[false,'EPERM',1],[true,'ENOENT',1]]){
    tries=0;
    const error=Object.assign(new Error('fixture'),{code});
    await assert.rejects(publishClock('from','to',async()=>{tries++;throw error;},windows),e=>e===error);
    assert.equal(tries,count);
  }
});

test('cron: CRUD, validation, idempotency and errors', async()=>{
  const api=await boot();
  const jobs=async()=>(await api('/v1/cron/jobs')).items;
  const create=(body)=>api('/v1/cron/jobs','POST',body);
  const patch=(id,body)=>api(`/v1/cron/jobs/${id}`,'PATCH',body);
  const base={requestId:'bad',name:'A',expr:'0 9 * * *',channelId:'general',recipientIds:['claude'],text:'x'};

  assert.deepEqual(await jobs(),[]);

  // Unsupported / malformed expressions -> INVALID.
  for(const [i,expr] of ['61 * * * *','0 9 ? * *','0 9 L * *','0 9 * * 8','0 9 * * MON#2','@daily','* * * *','0 0 30 2 *','*/0 * * * *','0 9 * * MON-FRI/2x'].entries()){
    await fails(create({...base,requestId:'bad-expr-'+i,expr}),400,'INVALID');
  }
  await fails(create({...base,requestId:'bad-name-empty',name:'   '}),400,'INVALID');
  await fails(create({...base,requestId:'bad-name-long',name:'x'.repeat(81)}),400,'INVALID');
  await fails(create({...base,requestId:'bad-name-ctrl',name:'A\nB'}),400,'INVALID');
  await fails(create({...base,requestId:'bad-text-blank',text:' \n '}),400,'INVALID');
  await fails(create({...base,requestId:'bad-text-nul',text:'a\u0000b'}),400,'INVALID');
  await fails(create({...base,requestId:'bad-text-big',text:'x'.repeat(64*1024+1)}),400,'INVALID');
  await fails(create({...base,requestId:'bad-missed',onMissed:'ask'}),400,'INVALID');
  // Team targets are 1-64 unique active members, or omitted/[] = every active member at
  // fire time (S110). Direct targets forbid recipients (not even []).
  await fails(create({...base,requestId:'bad-team-dup',recipientIds:['claude','claude']}),400,'INVALID');
  await fails(create({...base,requestId:'bad-team-ghost',recipientIds:['ghost']}),400,'INVALID');
  await fails(create({...base,requestId:'bad-direct-recip',channelId:'direct',recipientIds:['codex']}),400,'INVALID');
  await fails(create({...base,requestId:'bad-direct-empty',channelId:'direct',recipientIds:[]}),400,'INVALID');
  await fails(create({...base,requestId:'bad-channel',channelId:'nope'}),404,'NOT_FOUND');
  await fails(create({requestId:'bad-missing-fields'}),400,'INVALID');

  const req1={requestId:'c-1',name:'  Morning   ping  ',expr:'  0   9 * *   mon-fri ',channelId:'general',recipientIds:['claude','gemini'],text:'早安，记得看板',onMissed:'run_once'};
  const job=await create(req1);
  assert.equal(typeof job.id,'string');
  assert.ok(job.id.length>0);
  assert.equal(job.name,'Morning   ping');
  assert.equal(job.expr,'0 9 * * MON-FRI');
  assert.equal(job.channelId,'general');
  assert.deepEqual(job.recipientIds,['claude','gemini']);
  assert.equal(job.text,'早安，记得看板');
  assert.equal(job.enabled,true);
  assert.equal(job.onMissed,'run_once');
  assert.equal(job.createdAt,clock);
  assert.equal(job.updatedAt,clock);
  assert.equal(job.runCount,0);
  assert.equal(job.lastError,'');
  assert.ok(Number.isSafeInteger(job.nextRunAt)&&job.nextRunAt>clock);
  assert.equal(job.lastRunAt??null,null);
  assert.equal(job.lastStatus??null,null);
  assert.equal(job.lastRunId??null,null);

  // Same request id + same body replays the stored response; a different body is a reuse error.
  const replay=await create(req1);
  assert.equal(replay.id,job.id);
  assert.equal(replay.createdAt,job.createdAt);
  assert.equal((await jobs()).length,1);
  await fails(create({...req1,name:'Different'}),409,'REQUEST_ID_REUSED');

  // Optimistic concurrency: stale expectedUpdatedAt -> REVISION_CONFLICT (no receipt stored).
  await fails(patch(job.id,{requestId:'p-bad',expectedUpdatedAt:job.updatedAt-1,name:'X'}),409,'REVISION_CONFLICT');
  // A patch with no fields is INVALID.
  await fails(patch(job.id,{requestId:'p-none',expectedUpdatedAt:job.updatedAt}),400,'INVALID');
  await fails(patch('nope',{requestId:'p-nope',expectedUpdatedAt:job.updatedAt,name:'X'}),404,'NOT_FOUND');

  const p1={requestId:'p-1',expectedUpdatedAt:job.updatedAt,name:'Morning ping',expr:'*/5 * * * *',onMissed:'skip'};
  const updated=await patch(job.id,p1);
  assert.equal(updated.id,job.id);
  assert.equal(updated.name,'Morning ping');
  assert.equal(updated.expr,'*/5 * * * *');
  assert.equal(updated.onMissed,'skip');
  assert.equal(updated.createdAt,job.createdAt);
  assert.ok(updated.updatedAt>job.updatedAt);
  assert.equal(updated.nextRunAt,nextStepBoundary(clock,5));
  // Replaying the patch returns the same job without bumping updatedAt again.
  const replayPatch=await patch(job.id,p1);
  assert.equal(replayPatch.updatedAt,updated.updatedAt);
  assert.equal(replayPatch.name,updated.name);
  assert.equal(replayPatch.expr,updated.expr);
  // Stale revision after the patch is rejected.
  await fails(patch(job.id,{requestId:'p-stale',expectedUpdatedAt:job.updatedAt,name:'Y'}),409,'REVISION_CONFLICT');

  const off=await patch(job.id,{requestId:'p-off',expectedUpdatedAt:updated.updatedAt,enabled:false});
  assert.equal(off.enabled,false);
  assert.ok(off.updatedAt>updated.updatedAt);
  const on=await patch(job.id,{requestId:'p-on',expectedUpdatedAt:off.updatedAt,enabled:true});
  assert.equal(on.enabled,true);
  assert.equal(on.nextRunAt,nextStepBoundary(clock,5));
  const listed=(await jobs())[0];
  assert.equal(listed.id,job.id);
  assert.equal(listed.enabled,true);
  assert.deepEqual(listed.recipientIds,['claude','gemini']);

  await fails(api('/v1/cron/jobs/nope','DELETE',{requestId:'d-nope'}),404,'NOT_FOUND');
  assert.deepEqual(await api(`/v1/cron/jobs/${job.id}`,'DELETE',{requestId:'d-1'}),{id:job.id});
  // Delete is idempotent per request id even after the row is gone.
  assert.deepEqual(await api(`/v1/cron/jobs/${job.id}`,'DELETE',{requestId:'d-1'}),{id:job.id});
  assert.deepEqual(await jobs(),[]);
  await fails(api(`/v1/cron/jobs/${job.id}`,'DELETE',{requestId:'d-2'}),404,'NOT_FOUND');
  await fails(api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'r-1'}),404,'NOT_FOUND');

  // S110: team "everyone" jobs. `recipientIds: []` (or omitted) stores NULL and reads back as null.
  const all1=await create({...base,requestId:'all-1',recipientIds:[]});
  assert.equal(all1.recipientIds??null,null);
  const {recipientIds:_,...teamBase}=base;
  const all2=await create({...teamBase,requestId:'all-2'});
  assert.equal(all2.recipientIds??null,null);
  // Omitting recipientIds on PATCH still means "no change": the job stays "everyone".
  const renamed=await patch(all2.id,{requestId:'p-all-rename',expectedUpdatedAt:all2.updatedAt,name:'B'});
  assert.equal(renamed.name,'B');
  assert.equal(renamed.recipientIds??null,null);
  // An explicit list replaces "everyone", and recipientIds: [] switches it back to everyone.
  const explicit=await patch(all2.id,{requestId:'p-all-explicit',expectedUpdatedAt:renamed.updatedAt,recipientIds:['claude']});
  assert.deepEqual(explicit.recipientIds,['claude']);
  const backToAll=await patch(all2.id,{requestId:'p-all-back',expectedUpdatedAt:explicit.updatedAt,recipientIds:[]});
  assert.equal(backToAll.recipientIds??null,null);
});

test('cron: tick fires on the controlled clock, run-now, idempotency and disable', async()=>{
  const api=await boot();
  const jobs=async()=>(await api('/v1/cron/jobs')).items;
  const messages=async(channel)=>(await api(`/v1/channels/${channel}/messages?limit=50`)).items;

  const job=await api('/v1/cron/jobs','POST',{requestId:'c-fire',name:'整点提醒',expr:'* * * * *',channelId:'general',recipientIds:['claude'],text:'整点提醒：看板'});
  assert.equal(job.nextRunAt,clock+MIN);

  // Not due yet: several ticks pass without firing or sending.
  await pause(180);
  assert.equal((await jobs())[0].runCount,0);
  assert.equal((await messages('general')).some(m=>m.text==='整点提醒：看板'),false);

  // 10 ms past the minute boundary: inside the 60 s grace window, fires once.
  await setClock(clock+MIN+10);
  const fired=await waitFor(async()=>{
    const j=(await jobs())[0];
    return j.runCount===1&&j.lastStatus==='ok'?j:null;
  },'scheduled fire');
  assert.equal(fired.lastRunAt,clock);
  assert.equal(fired.lastError,'');
  assert.equal(fired.nextRunAt,nextStepBoundary(clock,1));
  assert.equal(typeof fired.lastRunId,'string');
  const msg=await waitFor(async()=>(await messages('general')).find(m=>m.id===fired.lastRunId),'cron message');
  assert.equal(msg.kind,'cron');
  assert.equal(msg.text,'整点提醒：看板');
  assert.equal(msg.requestId,`cron:${job.id}:${job.nextRunAt}`);
  // The same scheduled instant never fires twice.
  await pause(180);
  assert.equal((await jobs())[0].runCount,1);

  // Run now: one message per request id, nextRunAt is untouched, runCount grows.
  const beforeRun=(await jobs())[0];
  const run1=await api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'run-1'});
  assert.equal(typeof run1.messageId,'string');
  let cur=(await jobs())[0];
  assert.equal(cur.runCount,2);
  assert.equal(cur.lastRunId,run1.messageId);
  assert.equal(cur.lastRunAt,clock);
  assert.equal(cur.lastStatus,'ok');
  assert.equal(cur.nextRunAt,beforeRun.nextRunAt);
  const replayRun=await api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'run-1'});
  assert.equal(replayRun.messageId,run1.messageId);
  assert.equal((await jobs())[0].runCount,2);
  const run2=await api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'run-2'});
  assert.notEqual(run2.messageId,run1.messageId);
  assert.equal((await jobs())[0].runCount,3);
  const runMsg=await waitFor(async()=>(await messages('general')).find(m=>m.id===run2.messageId),'run-now message');
  assert.equal(runMsg.kind,'cron');
  assert.equal(runMsg.requestId,`cron:run:${job.id}:run-2`);

  // The next minute fires again on the clock.
  await setClock(clock+MIN);
  const fired2=await waitFor(async()=>{
    const j=(await jobs())[0];
    return j.runCount===4&&j.lastRunAt===clock?j:null;
  },'second scheduled fire');
  assert.equal(fired2.nextRunAt,nextStepBoundary(clock,1));

  // Disabled jobs are never touched by the tick, even when overdue.
  const off=await api(`/v1/cron/jobs/${job.id}`,'PATCH',{requestId:'p-off',expectedUpdatedAt:fired2.updatedAt,enabled:false});
  assert.equal(off.enabled,false);
  const frozenNext=off.nextRunAt;
  await setClock(clock+3*MIN);
  await pause(200);
  const still=(await jobs())[0];
  assert.equal(still.enabled,false);
  assert.equal(still.runCount,4);
  assert.equal(still.nextRunAt,frozenNext);
  // Re-enabling recomputes the next run from the current clock.
  const on=await api(`/v1/cron/jobs/${job.id}`,'PATCH',{requestId:'p-on',expectedUpdatedAt:still.updatedAt,enabled:true});
  assert.equal(on.enabled,true);
  assert.equal(on.nextRunAt,nextStepBoundary(clock,1));
});

test('cron: missed jobs — skip is marked missed, run_once catches up once, over 24 h is skipped', async()=>{
  const api=await boot();
  const jobs=async()=>(await api('/v1/cron/jobs')).items;
  const messages=async(channel)=>(await api(`/v1/channels/${channel}/messages?limit=50`)).items;
  const base=clock;

  const skip=await api('/v1/cron/jobs','POST',{requestId:'miss-skip',name:'miss-skip',expr:'* * * * *',channelId:'direct',text:'miss-skip',onMissed:'skip'});
  const catchup=await api('/v1/cron/jobs','POST',{requestId:'miss-catch',name:'miss-catch',expr:'* * * * *',channelId:'direct',text:'miss-catch',onMissed:'run_once'});
  const old=await api('/v1/cron/jobs','POST',{requestId:'miss-old',name:'miss-old',expr:'0 0 * * *',channelId:'general',recipientIds:['codex'],text:'太晚不补',onMissed:'run_once'});
  assert.equal(skip.nextRunAt,base+MIN);
  assert.equal(catchup.nextRunAt,base+MIN);
  assert.ok(old.nextRunAt>base);

  // 10 ms past the 60 s grace window: skip -> missed (no message); run_once -> fires once.
  await setClock(base+MIN+MIN+10);
  const settled=await waitFor(async()=>{
    const list=await jobs();
    const s=list.find(j=>j.id===skip.id),c=list.find(j=>j.id===catchup.id);
    return s.lastStatus==='missed'&&c.runCount===1?{s,c}:null;
  },'missed handling');
  assert.equal(settled.s.runCount,0);
  assert.equal(settled.s.lastRunAt??null,null);
  assert.equal(settled.s.nextRunAt,base+3*MIN);
  assert.equal(settled.c.lastStatus,'ok');
  assert.equal(settled.c.nextRunAt,base+3*MIN);
  assert.equal((await messages('direct')).some(m=>m.text==='miss-skip'),false);
  const caught=await waitFor(async()=>(await messages('direct')).find(m=>m.text==='miss-catch'),'catch-up message');
  assert.equal(caught.kind,'cron');
  assert.equal(caught.requestId,`cron:${catchup.id}:${base+MIN}`);
  // Only one catch-up message, even though two intervals were missed.
  await pause(120);
  assert.equal((await messages('direct')).filter(m=>m.text==='miss-catch').length,1);

  // More than 24 h late: run_once does not catch up (neither the daily job nor the minute job).
  await setClock(Math.max(old.nextRunAt+25*3600000,base+3*MIN+25*3600000));
  const late=await waitFor(async()=>{
    const list=await jobs();
    const o=list.find(j=>j.id===old.id),c=list.find(j=>j.id===catchup.id);
    return o.lastStatus==='missed'&&c.lastStatus==='missed'?{o,c}:null;
  },'24 h cap');
  assert.equal(late.o.runCount,0);
  assert.equal(late.c.runCount,1);
  assert.ok(late.o.nextRunAt>clock);
  assert.equal((await messages('general')).some(m=>m.text==='太晚不补'),false);
});

test('cron: five consecutive failures auto-disable the job and record the reason', async()=>{
  const api=await boot();
  const jobs=async()=>(await api('/v1/cron/jobs')).items;
  const messages=async(channel)=>(await api(`/v1/channels/${channel}/messages?limit=50`)).items;
  // A throwaway custom API partner in its own team; `firstMessage: null` keeps the team quiet
  // (no runs), so the partner can be deleted right away.
  const target=await api('/v1/partners','POST',{
    requestId:'mk-target',name:'CronTarget',brand:'moonshot',baseUrl:'http://127.0.0.1:9/v1',
    models:['M'],defaultModel:'M',efforts:['low'],defaultEffort:'low',
  });
  const {team}=await api('/v1/teams','POST',{requestId:'mk-team',name:'CronTeam',memberIds:[target.id],firstMessage:null});

  const job=await api('/v1/cron/jobs','POST',{requestId:'fail-1',name:'给 CronTarget',expr:'* * * * *',channelId:team.id,recipientIds:[target.id],text:'给 CronTarget 的提醒'});
  // Removing the partner hides it from every team, so the target has no active recipients left.
  await api('/v1/partners/'+target.id,'DELETE',{requestId:'del-target',expectedRevision:target.revision??1});

  for(let n=1;n<=5;n++){
    await setClock(Math.floor(clock/MIN)*MIN+MIN+10);
    const j=await waitFor(async()=>{
      const cur=(await jobs())[0];
      const due=cur.nextRunAt>clock; // advanced past this firing
      const state=cur.lastStatus==='error'&&due;
      if(n===5) return state&&cur.enabled===false?cur:null;
      return state&&cur.enabled===true&&cur.lastError==='no active recipients'?cur:null;
    },`failure ${n}`);
    if(n<5){
      assert.equal(j.lastError,'no active recipients');
      assert.equal(j.runCount,0);
    }else{
      assert.ok(j.lastError.startsWith('auto-disabled after 5 consecutive failures:'),j.lastError);
      assert.ok(j.lastError.includes('no active recipients'));
      assert.equal(j.runCount,0);
    }
  }
  // Nothing was delivered, and the disabled job stays put on later clock advances.
  assert.equal((await messages(team.id)).some(m=>m.text==='给 CronTarget 的提醒'),false);
  const frozen=(await jobs())[0];
  await setClock(clock+5*MIN);
  await pause(200);
  const after=(await jobs())[0];
  assert.equal(after.enabled,false);
  assert.equal(after.nextRunAt,frozen.nextRunAt);
  assert.equal(after.lastStatus,'error');
  assert.equal(after.lastError,frozen.lastError);
  void job;
});

test('cron: team "everyone" job resolves active members at fire time', async()=>{
  const api=await boot();
  const made=await api('/v1/teams','POST',{requestId:'all-team',name:'全体测试队',memberIds:['codex'],firstMessage:null});
  const channel=made.team.id;
  const team=made.team.teamId;
  const job=await api('/v1/cron/jobs','POST',{requestId:'all-job',name:'全体提醒',expr:'0 9 * * *',channelId:channel,recipientIds:[],text:'全体：看板'});
  assert.equal(job.recipientIds??null,null);
  assert.equal(job.channelId,channel);

  const receivers=async(messageId,count)=>waitFor(async()=>{
    const lanes=await api(`/v1/channels/${channel}/activities`);
    // Boot runs dispatch with no provider config, so every claimed run ends "failed".
    const hits=lanes.filter(l=>l.messageId===messageId&&l.phase==='failed');
    const got=hits.map(l=>l.partnerId).sort();
    return got.length>=count?got:null;
  },`receivers ${messageId}`);

  const first=await api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'all-run-1'});
  assert.deepEqual(await receivers(first.messageId,1),['codex']);
  await pause(150);
  assert.deepEqual(await receivers(first.messageId,1),['codex']);

  // claude joins later: the same stored job (NULL recipients) reaches both members next time.
  const grown=await api(`/v1/teams/${team}`,'PATCH',{requestId:'all-team-add',memberIds:['codex','claude']});
  assert.deepEqual([...grown.team.memberIds].sort(),['claude','codex']);
  const second=await api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'all-run-2'});
  assert.deepEqual(await receivers(second.messageId,2),['claude','codex']);

  // codex leaves the team: the next fire reaches only claude.
  await api(`/v1/teams/${team}`,'PATCH',{requestId:'all-team-shrink',memberIds:['claude']});
  const third=await api(`/v1/cron/jobs/${job.id}/run`,'POST',{requestId:'all-run-3'});
  assert.deepEqual(await receivers(third.messageId,1),['claude']);
  await pause(150);
  assert.deepEqual(await receivers(third.messageId,1),['claude']);

  // Nobody left: a throwaway custom partner in its own team, then delete it. The saved
  // "everyone" job fails a manual run with the same "no active recipients" error.
  const target=await api('/v1/partners','POST',{
    requestId:'all-target',name:'AllTarget',brand:'moonshot',baseUrl:'http://127.0.0.1:9/v1',
    models:['M'],defaultModel:'M',efforts:['low'],defaultEffort:'low',
  });
  const {team:empty}=await api('/v1/teams','POST',{requestId:'all-empty-team',name:'AllEmpty',memberIds:[target.id],firstMessage:null});
  const emptyJob=await api('/v1/cron/jobs','POST',{requestId:'all-empty-job',name:'没人了',expr:'0 9 * * *',channelId:empty.id,recipientIds:[],text:'没人收'});
  await api('/v1/partners/'+target.id,'DELETE',{requestId:'all-del-target',expectedRevision:target.revision??1});
  await fails(api(`/v1/cron/jobs/${emptyJob.id}/run`,'POST',{requestId:'all-run-4'}),400,'INVALID');
  const after=(await api('/v1/cron/jobs')).items.find(j=>j.id===emptyJob.id);
  assert.equal(after.lastStatus,'error');
  assert.equal(after.lastError,'no active recipients');
});

test('service daily brief: migration, concurrent claims, template, restart and stale edits',async()=>{
  let api=await boot();
  const base='/v1/cron/briefs';
  const save=req=>api(base,'POST',req);
  const claim=()=>api('/v1/internal/briefs/claim','POST',{});
  const done=claimId=>api('/v1/internal/briefs/finish','POST',{claimId,result:{provider:'claude',body:'假简报'}});
  const req={channelId:'lab',time:'09:00',enabled:true,template:'',revision:null,remove:false};
  const t=new Date(2026,11,20,8,58).getTime();
  await setClock(t);
  await api('/v1/channels/lab/messages','POST',{requestId:'brief-discussion',text:'议题一',note:true});
  for(const patch of [{time:'25:00'},{template:'x'.repeat(1001)},{template:'a\u0000b'}]){
    await fails(save({...req,...patch}),400,'INVALID');
  }
  await assert.rejects(save({...req,channelId:'direct'}),{status:404});
  const legacy={...req,legacy:{lastDate:'2026-12-19',lastAt:t-86400000,lastOutcome:'ok'}};
  const [stored]=await save(legacy);
  assert.equal(stored.lastDate,'2026-12-19');
  const [edited]=await save({...req,revision:stored.revision,template:'进展与风险'});
  assert.equal((await save(legacy))[0].template,'进展与风险');
  await fails(save({...req,revision:stored.revision}),409,'REVISION_CONFLICT');
  assert.equal(await claim(),null);
  assert.equal((await api('/v1/cron/jobs')).items.length,0);
  await setClock(t+2*MIN);
  const work=await waitFor(async()=>{
    const tasks=(await Promise.all([claim(),claim()])).filter(Boolean);
    assert.ok(tasks.length<=1);
    return tasks[0];
  },'daily briefing');
  assert.equal(work.channelId,'lab');
  assert.ok(work.custom && work.prompt.includes('议题一') && work.prompt.endsWith('进展与风险'));
  await done(work.claimId);
  await fails(done(work.claimId),409,'REVISION_CONFLICT');
  assert.equal((await api('/v1/channels/lab/messages')).items.filter(m=>m.kind==='summary').length,1);
  await client.stop();
  client=await startLocal(exe,dir,{demo:true,providers:{}});
  api=client.request;
  assert.equal((await api(base))[0].lastOutcome,'ok');
  assert.deepEqual(await save({...req,revision:edited.revision,remove:true}),[]);
  assert.deepEqual(await save(legacy),[]);
  const [again]=await save(req);
  assert.equal(again.lastDate,'2026-12-20');
  await api('/v1/channels/lab/messages','POST',{requestId:'brief-discussion2',text:'议题二',note:true});
  await pause(100);
  assert.equal(await claim(),null);
  await setClock(t+2*MIN+86400000);
  const tomorrow=await waitFor(claim,'next day');
  assert.ok(!tomorrow.custom && !tomorrow.prompt.includes('议题一') && tomorrow.prompt.includes('议题二'));
  await save({...req,revision:again.revision,enabled:false});
  await fails(done(tomorrow.claimId),409,'REVISION_CONFLICT');
  assert.equal((await api('/v1/channels/lab/messages')).items.filter(m=>m.kind==='summary').length,1);
});

test('daily brief claim is unavailable without dispatch',async()=>{
  dir=await mkdtemp(join(temp,'tellurion-cron-'));
  client=await startLocal(exe,dir,{demo:true});
  await assert.rejects(client.request('/v1/internal/briefs/claim','POST',{}));
  await assert.rejects(client.request('/v1/internal/briefs/finish','POST',{claimId:'x',result:null}));
});
