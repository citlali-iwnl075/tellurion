import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {serviceExe} from './support/exe.mjs';

const exe=serviceExe();
const temp=resolve(tmpdir());

async function fails(promise,status,code){
  let err;
  try{ await promise; }catch(e){ err=e; }
  assert.ok(err,'expected failure '+code+' but succeeded');
  assert.equal(err.status,status,'wrong status for '+code);
  assert.equal(err.message,code);
}

// Enable the real claim endpoint without starting the JS dispatch loop or a provider.
async function startService(dir,demo){
  const child=spawn(exe,[dir,'--dispatch',...(demo?['--demo']:[])],{stdio:['pipe','pipe','inherit'],windowsHide:true});
  child.stdin.on('error',()=>{});
  const exited=once(child,'close').catch(()=>[]);
  const lines=createInterface({input:child.stdout});
  async function stop(){
    lines.close();
    child.stdin.end();
    const timer=setTimeout(()=>child.kill(),3000);
    try{ await exited; }finally{ clearTimeout(timer); }
  }
  try{
    const secret=randomBytes(32).toString('hex');
    const signal=AbortSignal.timeout(15000);
    const ready=once(lines,'line',{signal});
    child.stdin.write(secret+'\n');
    const [hello]=await Promise.race([ready,exited]);
    assert.equal(typeof hello,'string','service exited before startup');
    const {port,protocol}=JSON.parse(hello);
    assert.equal(protocol,1);
    assert.ok(Number.isInteger(port) && port>0 && port<=65535);
    const host='http://127.0.0.1:'+port;
    const session=await fetch(host+'/v1/session',{method:'POST',headers:{Authorization:'Bearer '+secret},redirect:'error',signal});
    assert.ok(session.ok);
    const {token}=await session.json();
    async function request(path,method='GET',body){
      const res=await fetch(host+path,{method,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});
      const data=await res.json();
      if(!res.ok) throw Object.assign(Error(data.code),{status:res.status});
      return data;
    }
    return {request,stop};
  }catch(error){
    await stop();
    throw error;
  }
}

async function claim(api,id){
  const job=await api('/v1/internal/claim','POST',{});
  assert.equal(job?.runId,id);
}

async function boot(t){
  const dir=await mkdtemp(join(temp,'xtm-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  client=await startService(dir,true);
  const api=(...args)=>client.request(...args);
  async function restart(){
    await client.stop();
    client=await startService(dir,false);
  }
  const q=(fn)=>{
    const d=new DatabaseSync(join(dir,'tellurion.sqlite'),{readOnly:true});
    try{ return fn(d); }finally{ d.close(); }
  };
  let previous;
  async function runFor(requestId){
    if(previous) await api('/v1/runs/'+previous+'/interrupt','POST');
    await api('/v1/channels/general/messages','POST',{requestId,recipientIds:['claude'],text:'fixture'});
    const id=q(d=>d.prepare('SELECT r.id FROM run r JOIN message m ON m.id=r.message_id WHERE m.request_id=?').get(requestId).id);
    await claim(api,id);
    previous=id;
    return id;
  }
  async function makeTeam(requestId,name,memberIds){
    const made=await api('/v1/teams','POST',{requestId,name,memberIds,firstMessage:null});
    return {teamId:made.team.teamId,channelId:made.team.id,team:made.team};
  }
  return {api,q,runFor,makeTeam,restart,dir};
}

const crossSend=(api,runId,body)=>api('/v1/internal/cross-team/send','POST',{
  runId,channelId:'general',partnerId:'claude',...body,
});

test('POST /v1/internal/cross-team/send: wake, snapshots, wire crossTeam and refusals', async t=>{
  const {api,q,runFor,makeTeam}=await boot(t);
  const target=await makeTeam('xt-team-b','Target B',['claude','gemini']);
  const run=await runFor('xt-src-1');

  // --- happy path with toPartnerName: wakes exactly one member of the target team ---
  const out=await crossSend(api,run,{targetTeamId:target.teamId,message:'  hello from home  ',toPartnerName:'Gemini'});
  assert.equal(out.teamId,target.teamId);
  assert.equal(out.teamName,'Target B');
  assert.equal(out.hop,1);
  assert.equal(out.woke,true);
  assert.equal(out.wokePartnerName,'Gemini');

  const row=q(d=>d.prepare(
    `SELECT m.id AS id, m.kind AS kind, m.author_id AS author, m.author_name AS author_name, m.text AS text,
            ct.source_team_id AS source_team_id, ct.source_team_name AS source_team_name,
            ct.source_partner_id AS source_partner_id, ct.source_partner_name AS source_partner_name,
            ct.target_team_id AS target_team_id, ct.target_channel_id AS target_channel_id,
            ct.target_partner_id AS target_partner_id, ct.chain_id AS chain_id, ct.hop AS hop
     FROM message m JOIN cross_team_message ct ON ct.message_id=m.id
     WHERE ct.source_run_id=?`).get(run));
  assert.equal(row.kind,'cross_team');
  assert.equal(row.author,'claude');
  assert.equal(row.author_name,'Claude');
  assert.equal(row.text,'hello from home');
  assert.equal(row.source_team_id,'home');
  assert.equal(row.source_team_name,'Tellurion');
  assert.equal(row.source_partner_id,'claude');
  assert.equal(row.source_partner_name,'Claude');
  assert.equal(row.target_team_id,target.teamId);
  assert.equal(row.target_channel_id,target.channelId);
  assert.equal(row.target_partner_id,'gemini');
  assert.equal(row.chain_id,row.id);
  assert.equal(row.hop,1);

  // One recipient and one queued run for the woken partner in the target channel.
  const recips=q(d=>d.prepare('SELECT partner_id FROM recipient WHERE message_id=?').all(row.id));
  assert.deepEqual(recips.map(r=>r.partner_id),['gemini']);
  const runs=q(d=>d.prepare('SELECT id,partner_id,status FROM run WHERE message_id=?').all(row.id));
  assert.deepEqual(runs.map(r=>({partner_id:r.partner_id,status:r.status})),[{partner_id:'gemini',status:'queued'}]);

  await claim(api,runs[0].id);

  // Wire: GET messages carries Message.crossTeam with the agreed field names.
  const page=await api(`/v1/channels/${target.channelId}/messages?limit=20`);
  const msg=page.items.find(m=>m.id===row.id);
  assert.ok(msg,'cross-team message must be listed in the target channel');
  assert.equal(msg.kind,'cross_team');
  assert.deepEqual(msg.crossTeam,{
    sourceTeamId:'home',sourceTeamName:'Tellurion',
    sourcePartnerId:'claude',sourcePartnerName:'Claude',
    targetPartnerId:'gemini',
  });
  // Ordinary messages carry no crossTeam.
  const general=await api('/v1/channels/general/messages?limit=20');
  const normal=general.items.find(m=>m.requestId==='xt-src-1');
  assert.ok(normal);
  assert.equal(normal.crossTeam??null,null);

  // --- happy path without toPartnerName: stored, nobody woken, crossTeam.targetPartnerId omitted ---
  const run2=await runFor('xt-src-2');
  const quiet=await crossSend(api,run2,{targetTeamId:target.teamId,message:'just a note'});
  assert.deepEqual(quiet,{teamId:target.teamId,teamName:'Target B',hop:1,woke:false,wokePartnerName:null});
  const quietRow=q(d=>d.prepare(
    'SELECT ct.message_id AS id, ct.target_partner_id AS tp FROM cross_team_message ct WHERE ct.source_run_id=?'
  ).get(run2));
  assert.equal(quietRow.tp,null);
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM recipient WHERE message_id=?').get(quietRow.id)).n,0);
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM run WHERE message_id=?').get(quietRow.id)).n,0);
  const quietPage=await api(`/v1/channels/${target.channelId}/messages?limit=20`);
  const quietMsg=quietPage.items.find(m=>m.id===quietRow.id);
  assert.equal(quietMsg.crossTeam.targetPartnerId??null,null);

  // --- refusals: exact status + code, nothing written ---
  const run3=await runFor('xt-src-3');
  const before=q(d=>d.prepare('SELECT count(*) AS n FROM message').get().n);
  await fails(crossSend(api,run3,{targetTeamId:'home',message:'x'}),409,'SAME_TEAM');
  await fails(crossSend(api,run3,{targetTeamId:'00000000-0000-4000-8000-000000000000',message:'x'}),404,'TARGET_NOT_FOUND');
  await fails(crossSend(api,run3,{targetTeamId:target.teamId,message:'x',toPartnerName:'Nobody'}),409,'TARGET_PARTNER_NOT_FOUND');
  // claude is a member of the target team too, so naming itself resolves to SAME_PARTNER.
  await fails(crossSend(api,run3,{targetTeamId:target.teamId,message:'x',toPartnerName:'Claude'}),409,'SAME_PARTNER');
  await fails(crossSend(api,'00000000-0000-4000-8000-000000000000',{targetTeamId:target.teamId,message:'x'}),404,'NOT_FOUND');
  await fails(api('/v1/internal/cross-team/send','POST',{runId:run3,channelId:'general',partnerId:'codex',targetTeamId:target.teamId,message:'x'}),400,'INVALID');
  await fails(crossSend(api,run3,{targetTeamId:target.teamId,message:'   '}),400,'INVALID');
  await fails(crossSend(api,run3,{targetTeamId:target.teamId,message:'x'.repeat(2001)}),400,'INVALID');
  await fails(crossSend(api,run3,{targetTeamId:target.teamId,message:'x',toPartnerName:'   '}),400,'INVALID');
  // Unknown extra field is rejected by serde(deny_unknown_fields) -> 400 INVALID.
  await fails(crossSend(api,run3,{targetTeamId:target.teamId,message:'x',extra:1}),400,'INVALID');
  // The same partner is in both teams. Its run belongs to general, not target.channelId.
  await fails(crossSend(api,run3,{channelId:target.channelId,targetTeamId:'home',message:'x'}),400,'INVALID');
  // Non-team channel (direct) is refused.
  await fails(crossSend(api,run3,{channelId:'direct',targetTeamId:target.teamId,message:'x'}),400,'INVALID');
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM message').get().n),before,'refused calls must write nothing');
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM cross_team_message').get().n),2);

  // --- pair limit: 10 per (source team -> target team) per 10 minutes ---
  // Two sends are already counted (one wake + one note). Eight more are accepted.
  for(let i=0;i<8;i++){
    const r=await runFor('xt-pair-'+i);
    await crossSend(api,r,{targetTeamId:target.teamId,message:'pair '+i});
  }
  const r11=await runFor('xt-pair-last');
  await fails(crossSend(api,r11,{targetTeamId:target.teamId,message:'11th'}),429,'RATE_LIMITED');
  assert.equal(
    q(d=>d.prepare("SELECT count(*) AS n FROM cross_team_message WHERE source_team_id='home' AND target_team_id=?").get(target.teamId)).n,
    10
  );
  // A different target team is unaffected by the pair limit.
  const other=await makeTeam('xt-team-c','Target C',['deepseek']);
  const rOther=await runFor('xt-other');
  const otherOut=await crossSend(api,rOther,{targetTeamId:other.teamId,message:'other team'});
  assert.equal(otherOut.woke,false);

  // --- per-run limit: 2 sends total from the same run ---
  const rRun=await runFor('xt-run-limit');
  await crossSend(api,rRun,{targetTeamId:other.teamId,message:'1'});
  await crossSend(api,rRun,{targetTeamId:other.teamId,message:'2'});
  await fails(crossSend(api,rRun,{targetTeamId:target.teamId,message:'3'}),429,'RATE_LIMITED');
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM cross_team_message WHERE source_run_id=?').get(rRun)).n,2);

  // --- team limit: 20 per source team per 10 minutes (across all targets) ---
  // home has 10 (team-b) + 1 (team-c) + 2 (rRun to team-c) = 13 so far.
  const teamD=await makeTeam('xt-team-d','Target D',['codex']);
  const teamE=await makeTeam('xt-team-e','Target E',['codex']);
  for(let i=0;i<7;i++){
    const r=await runFor('xt-team-'+i);
    await crossSend(api,r,{targetTeamId:teamD.teamId,message:'t '+i});
  }
  assert.equal(q(d=>d.prepare("SELECT count(*) AS n FROM cross_team_message WHERE source_team_id='home'").get().n),20);
  const r21=await runFor('xt-team-21');
  await fails(crossSend(api,r21,{targetTeamId:teamE.teamId,message:'21st'}),429,'RATE_LIMITED');
});

test('cross-team hop chain: limits apply while running, restart invalidates old senders', async t=>{
  const {api,q,runFor,makeTeam,restart,dir}=await boot(t);
  const teamB=await makeTeam('h-team-b','B',['claude','gemini']);
  const teamC=await makeTeam('h-team-c','C',['deepseek']);
  const teamD=await makeTeam('h-team-d','D',['codex']);

  // hop 1: claude (home/general) -> team B, wakes Gemini.
  const r0=await runFor('h-src');
  const h1=await api('/v1/internal/cross-team/send','POST',{
    runId:r0,channelId:'general',partnerId:'claude',targetTeamId:teamB.teamId,message:'hop 1',toPartnerName:'Gemini',
  });
  assert.equal(h1.hop,1);
  assert.equal(h1.woke,true);
  const m1=q(d=>d.prepare(
    "SELECT ct.message_id AS id, ct.chain_id AS chain FROM cross_team_message ct WHERE ct.hop=1 AND ct.target_team_id=?"
  ).get(teamB.teamId));
  const r1=q(d=>d.prepare('SELECT id FROM run WHERE message_id=?').get(m1.id)).id;

  await fails(api('/v1/internal/cross-team/send','POST',{
    runId:r1,channelId:teamB.channelId,partnerId:'gemini',targetTeamId:teamC.teamId,message:'still queued',
  }),400,'INVALID');
  await claim(api,r1);
  // hop 2: gemini replies from the woken run R1 in team B's channel -> team C, wakes DeepSeek.
  const h2=await api('/v1/internal/cross-team/send','POST',{
    runId:r1,channelId:teamB.channelId,partnerId:'gemini',targetTeamId:teamC.teamId,message:'hop 2',toPartnerName:'DeepSeek',
  });
  assert.equal(h2.hop,2);
  assert.equal(h2.woke,true);
  assert.equal(h2.wokePartnerName,'DeepSeek');
  const m2=q(d=>d.prepare(
    'SELECT ct.message_id AS id, ct.chain_id AS chain FROM cross_team_message ct WHERE ct.hop=2'
  ).get());
  assert.equal(m2.chain,m1.id,'hop 2 inherits the root chain id');
  const r2=q(d=>d.prepare('SELECT id FROM run WHERE message_id=?').get(m2.id)).id;

  await claim(api,r2);
  // hop 3: deepseek replies from R2 -> LOOP_LIMIT, nothing written.
  const msgsBefore=q(d=>d.prepare('SELECT count(*) AS n FROM message').get().n);
  await fails(api('/v1/internal/cross-team/send','POST',{
    runId:r2,channelId:teamC.channelId,partnerId:'deepseek',targetTeamId:teamD.teamId,message:'hop 3',
  }),409,'LOOP_LIMIT');
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM message').get().n),msgsBefore);
  assert.equal(q(d=>d.prepare('SELECT count(*) AS n FROM cross_team_message WHERE hop>2').get().n),0);

  // Both hop-1 and hop-2 messages carry the snapshot in the feed; targetPartnerId follows the wake.
  const feedB=await api(`/v1/channels/${teamB.channelId}/messages?limit=20`);
  const msg1=feedB.items.find(m=>m.id===m1.id);
  assert.deepEqual(msg1.crossTeam,{
    sourceTeamId:'home',sourceTeamName:'Tellurion',sourcePartnerId:'claude',sourcePartnerName:'Claude',targetPartnerId:'gemini',
  });
  const feedC=await api(`/v1/channels/${teamC.channelId}/messages?limit=20`);
  const msg2=feedC.items.find(m=>m.id===m2.id);
  assert.equal(msg2.kind,'cross_team');
  assert.deepEqual(msg2.crossTeam,{
    sourceTeamId:teamB.teamId,sourceTeamName:'B',sourcePartnerId:'gemini',sourcePartnerName:'Gemini',targetPartnerId:'deepseek',
  });
  assert.notEqual(msg2.crossTeam.sourceTeamId,msg1.crossTeam.sourceTeamId);

  // r1 already sent hop 2. It has one send left while running.
  const again={runId:r1,channelId:teamB.channelId,partnerId:'gemini',targetTeamId:teamC.teamId,message:'again'};
  const r1b=await api('/v1/internal/cross-team/send','POST',again);
  assert.equal(r1b.hop,2);
  await fails(api('/v1/internal/cross-team/send','POST',again),429,'RATE_LIMITED');
  const counters=()=>q(d=>d.prepare('SELECT source_run_id,chain_id,hop FROM cross_team_message ORDER BY message_id').all());
  const saved=counters();
  await restart();
  assert.deepEqual(counters(),saved);

  // Keep a single read-only connection across all refused calls. Any commit by the
  // service that changes this database increments its SQLite data_version.
  const reader=new DatabaseSync(join(dir,'tellurion.sqlite'),{readOnly:true});
  try{
    const version=()=>reader.prepare('PRAGMA data_version').get().data_version;
    const before=version();
    for(const body of [
      {runId:r0,channelId:'general',partnerId:'claude',targetTeamId:teamB.teamId,message:'late',toPartnerName:'Gemini'},
      again,
      {runId:r2,channelId:teamC.channelId,partnerId:'deepseek',targetTeamId:teamD.teamId,message:'late'},
    ]){
      assert.equal(reader.prepare('SELECT status FROM run WHERE id=?').get(body.runId).status,'interrupted');
      await fails(api('/v1/internal/cross-team/send','POST',body),400,'INVALID');
      assert.equal(version(),before,'a rejected late send must not commit any changes');
    }
  }finally{ reader.close(); }
});
