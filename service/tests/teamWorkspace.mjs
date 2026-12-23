import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';

import {boot} from './support/manualDispatch.mjs';

const temp=resolve(tmpdir());

async function fails(promise,status,code){
  let err;
  try{ await promise; }catch(e){ err=e; }
  assert.ok(err,'expected failure '+code+' but succeeded');
  assert.equal(err.status,status,'wrong status for '+code);
  assert.equal(err.message,code);
}

test('S400 API team permissions are independent of CLI and cannot enable local chat-only agents', async t=>{
  const dir=await mkdtemp(join(temp,'project-api-'));
  const svc=await boot(dir);
  t.after(async()=>{await svc.stop(); if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});});
  const api=svc.api;
  const p=await api('/v1/partners','POST',{requestId:'custom',name:'Demo',brand:'moonshot',
    baseUrl:'https://demo.invalid/v1',models:['M'],defaultModel:'M',efforts:['low'],defaultEffort:'low'});
  const team=(await api('/v1/teams','POST',{requestId:'room',name:'Demo',memberIds:['gemini','deepseek',p.id]})).team.teamId;
  const base='/v1/teams/'+team;
  let ch=(await api(base+'/workspace','PUT',{dir:'/tmp/example',mode:'ask',requestId:'folder'})).team;
  const set=partnerId=>api(base+'/member-permission','PUT',{requestId:'change-'+partnerId,partnerId,mode:'auto-edit',duration:'none',expectedRevision:ch.revision});
  for(const partnerId of ['gemini','acp-qwen','custom-nonexistent']) await fails(set(partnerId),400,'INVALID');
  for(const id of ['deepseek',p.id]) {
    ch=(await set(id)).team;
    assert.equal(ch.members.find(m=>m.partnerId===id).permission,'auto-edit');
    assert.equal(ch.members.find(m=>m.partnerId==='gemini').permission,undefined);
  }
});

test('S399 desktop member permissions are scoped, expiring and cannot be injected through team settings', async t=>{
  const dir=await mkdtemp(join(temp,'permissions-'));
  const svc=await boot(dir);
  t.after(async()=>{await svc.stop(); if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});});
  const api=svc.api;
  const team=(await api('/v1/teams','POST',{requestId:'p-new',name:'Test',memberIds:['claude','codex']})).team.teamId;
  const workspace='/v1/teams/'+team+'/workspace';
  const change=(body)=>api('/v1/teams/'+team+'/member-permission','PUT',body);
  const folder={dir:'/tmp/project',mode:'auto-edit'};
  await fails(api(workspace,'PUT',{...folder,requestId:'p-global',mode:'full-auto'}),400,'INVALID');
  let current=(await api(workspace,'PUT',{...folder,requestId:'p-dir'})).team;
  assert.equal(current.members[0].permission,undefined);
  const body={partnerId:'claude',mode:'full-auto',duration:'hour',expectedRevision:current.revision,requestId:'p-one'};
  for(const bad of [{mode:'yolo'},{duration:'none'},{mode:'ask'},{duration:'forever'},{mode:'full-auto',permissionUntil:12}]){
    await fails(change({...body,...bad}),400,'INVALID');
  }
  const start=Date.now();
  const first=await change(body);
  assert.deepEqual(await change(body),first);
  const read=x=>x.members.find(m=>m.partnerId==='claude');
  for(const ch of [first.team,...first.directs]) {
    assert.equal(read(ch).permission,'full-auto');
    assert.ok(Math.abs(read(ch).permissionUntil-start-3600000)<5000);
    assert.equal(ch.members.find(m=>m.partnerId==='codex').permission,undefined);
    assert.equal(ch.filePolicy,'auto-edit');
  }
  await fails(change({...body,requestId:'p-stale'}),409,'REVISION_CONFLICT');
  current=first.team;
  for(const [i,[mode,duration]] of [['full-auto','today'],['full-auto','always'],['ask','none'],['inherit','none'],['auto-edit','none'],['full-auto','hour']].entries()){
    current=(await change({...body,requestId:'p-'+i,mode,duration,expectedRevision:current.revision})).team;
    assert.equal(read(current).permission,mode==='inherit'?undefined:mode);
    if(duration==='today'){
      const end=new Date();end.setHours(24,0,0,0);
      assert.equal(read(current).permissionUntil,end.getTime());
    }else if(duration!=='hour')assert.equal(read(current).permissionUntil,undefined);
  }
  const moved=(await api(workspace,'PUT',{...folder,dir:'/tmp/other',requestId:'p-moved'})).team;
  assert.equal(read(moved).permission,'ask');
  assert.equal(read(moved).permissionUntil,undefined);
});

test('team workspace: defaults, SetTeamWorkspace validation/idempotency, Job carries workspaceDir/filePolicy', async t=>{
  const dir=await mkdtemp(join(temp,'tw-'));
  let svc;
  t.after(async()=>{
    await svc?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  svc=await boot(dir);
  const api=svc.api;
  const channels=async()=>(await api('/v1/channels')).items;
  const byTeam=async teamId=>(await channels()).find(c=>c.teamId===teamId && c.kind==='team');

  // Old/home team channels expose the migration defaults.
  const general=(await channels()).find(c=>c.id==='general');
  assert.equal(general.workspaceDir??null,null);
  assert.equal(general.filePolicy,'ask');

  const created=await api('/v1/teams','POST',{requestId:'tw-create-1',name:'Lab',memberIds:['claude','codex'],firstMessage:null,nicknames:null});
  const teamId=created.team.teamId;
  assert.ok(teamId);
  assert.equal(created.team.workspaceDir??null,null);
  assert.equal(created.team.filePolicy,'ask');

  const put=(body,id=teamId)=>api(`/v1/teams/${id}/workspace`,'PUT',body);

  // Syntax validation: relative, dot segments, control chars, blank, too long, bad mode.
  for(const [i,bad] of [
    {dir:'relative/path',mode:'ask'},
    {dir:'D:\\Work\\..\\Lab',mode:'ask'},
    {dir:'D:\\Work\\.\\Lab',mode:'ask'},
    {dir:' D:\\Work\\Lab',mode:'ask'},
    {dir:'',mode:'ask'},
    {dir:'D:\\Work\\L\nab',mode:'ask'},
    {dir:'D:\\'+'a'.repeat(4095),mode:'ask'},
    {dir:'D:\\Work\\Lab',mode:'full'},
    {dir:'D:\\Work\\Lab',mode:'bypassPermissions'},
    {dir:'D:\\Work\\Lab',mode:'ASK'},
    {dir:'/tmp/ws',mode:'ask',requestId:''},
  ].entries()){
    const body={requestId:`tw-bad-${i}`,...bad};
    await fails(put(body),400,'INVALID');
  }
  // Missing team (team does not exist), and workspace channel id instead of team id.
  await fails(put({requestId:'tw-miss',dir:'D:\\Work\\Lab',mode:'ask'},'no-such-team'),404,'NOT_FOUND');
  await fails(put({requestId:'tw-miss-ch',dir:'D:\\Work\\Lab',mode:'ask'},created.team.id),404,'NOT_FOUND');

  // Set folder (POSIX-style absolute is syntactically accepted too on the service side).
  const seq0=(await api('/v1/channels')).seq;
  const set1=await put({requestId:'tw-w1',dir:'D:\\Work\\Lab',mode:'ask'});
  assert.equal(set1.team.workspaceDir,'D:\\Work\\Lab');
  assert.equal(set1.team.filePolicy,'ask');
  assert.equal(set1.message??null,null);
  assert.equal((await byTeam(teamId)).workspaceDir,'D:\\Work\\Lab');
  assert.equal((await byTeam(teamId)).filePolicy,'ask');
  const seq1=(await api('/v1/channels')).seq;
  assert.equal(seq1,seq0+1);
  // Same requestId + same target + same body replays the receipt without a new event.
  const replay=await put({requestId:'tw-w1',dir:'D:\\Work\\Lab',mode:'ask'});
  assert.deepEqual(replay,set1);
  assert.equal((await api('/v1/channels')).seq,seq1);
  // Same requestId with different content or a different team is rejected.
  await fails(put({requestId:'tw-w1',dir:'D:\\Work\\Other',mode:'ask'}),409,'REQUEST_ID_REUSED');
  await fails(put({requestId:'tw-w1',dir:'D:\\Work\\Lab',mode:'auto-edit'}),409,'REQUEST_ID_REUSED');

  // Mode switch: caller passes the current folder again (dir is always full state).
  const set2=await put({requestId:'tw-w2',dir:'D:\\Work\\Lab',mode:'auto-edit'});
  assert.equal(set2.team.filePolicy,'auto-edit');
  assert.equal(set2.team.workspaceDir,'D:\\Work\\Lab');
  // dir=null clears the folder while updating mode.
  const cleared=await put({requestId:'tw-w3',dir:null,mode:'auto-edit'});
  assert.equal(cleared.team.workspaceDir??null,null);
  assert.equal(cleared.team.filePolicy,'auto-edit');
  // Renaming the team does not touch workspaceDir / filePolicy.
  const renamed=await api(`/v1/teams/${teamId}`,'PATCH',{requestId:'tw-rename',name:'Lab 2',memberIds:['claude','codex']});
  assert.equal(renamed.team.name,'Lab 2');
  assert.equal(renamed.team.workspaceDir??null,null);
  assert.equal(renamed.team.filePolicy,'auto-edit');

  // Imported legacy paths are not a source of extra permissions. The desktop
  // must send a complete list, and a change cannot cross team or run boundaries.
  const main = 'D:\\Work\\Lab';
  const extraDirs = ['D:\\Lab data', 'E:\\资料'];
  const grant = {requestId:'tw-grant', dir:main, mode:'ask', extraDirs};
  for (const [i,fields] of [
    {dir:null}, {dir:'D:\\'}, {extraDirs:['/']}, {extraDirs:['C:/']}, {extraDirs:['\\\\host\\share']},
    {extraDirs:['C:\\work\\..\\private']}, {extraDirs:['relative']}, {extraDirs:['d:/work/Lab/']},
    {extraDirs:['D:/Other', 'd:\\other']}, {extraDirs:Array.from({length:9},(_,n)=>'/work/'+n)},
  ].entries()) await fails(put({...grant, ...fields, requestId:'tw-invalid-extra-'+i}),400,'INVALID');
  const saved=await put(grant);
  assert.deepEqual(saved.team.workspaceExtraDirs,extraDirs);
  assert.deepEqual((await byTeam(teamId)).workspaceExtraDirs,extraDirs);
  assert.deepEqual(await put(grant),saved);
  await fails(put({...grant,extraDirs:[]}),409,'REQUEST_ID_REUSED');
  assert.equal((await byTeam('home')).workspaceExtraDirs,undefined);
  const legacyEdit=await put({requestId:'tw-legacy',dir:main,mode:'auto-edit'});
  assert.deepEqual(legacyEdit.team.workspaceExtraDirs,extraDirs);
  const switched=await put({requestId:'tw-switch',dir:'/new',mode:'ask'});
  assert.equal(switched.team.workspaceExtraDirs,undefined);
  await put({...grant, requestId:'tw-regrant'});
  // Set folder again; the claimed Job must carry workspaceDir + filePolicy.
  const set3=await put({requestId:'tw-w4',dir:'D:\\Work\\Lab',mode:'auto-edit'});
  const channelId=set3.team.id;
  await api(`/v1/channels/${channelId}/messages`,'POST',{requestId:'tw-msg-1',recipientIds:['claude'],text:'work'});
  const job=await api('/v1/internal/claim','POST',{});
  assert.ok(job,'expected the team job');
  assert.equal(job.channelId,channelId);
  assert.equal(job.workspaceDir,'D:\\Work\\Lab');
  assert.equal(job.filePolicy,'auto-edit');
  assert.equal(job.teamChannel,true);
  assert.deepEqual(job.workspaceExtraDirs,extraDirs);
  const revoke={...grant,requestId:'tw-revoke',extraDirs:extraDirs.slice(1)};
  await fails(put(revoke),409,'TEAM_BUSY');
  assert.deepEqual((await byTeam(teamId)).workspaceExtraDirs,extraDirs);
  await api('/v1/internal/runs/'+job.runId,'POST',{phase:'completed',steps:[],text:'ok'});
  await api(`/v1/channels/${channelId}/messages`,'POST',{requestId:'tw-queued',recipientIds:['codex'],text:'queued'});
  assert.deepEqual((await put(revoke)).team.workspaceExtraDirs,extraDirs.slice(1));
  const queued=await api('/v1/internal/claim','POST',{});
  assert.deepEqual(queued.workspaceExtraDirs,extraDirs.slice(1));
  await api('/v1/internal/runs/'+queued.runId,'POST',{phase:'completed',steps:[],text:'ok'});
  const clear=await put({...grant,requestId:'tw-ungrant',extraDirs:[]});
  assert.equal(clear.team.workspaceExtraDirs,undefined);
  // A late retry of the original grant can replay its receipt but must not restore access.
  assert.deepEqual(await put(grant), saved);
  assert.equal((await byTeam(teamId)).workspaceExtraDirs,undefined);
  // Home team has no workspace: job fields are null / 'ask'.
  await api('/v1/channels/general/messages','POST',{requestId:'tw-msg-2',recipientIds:['codex'],text:'hi'});
  const job2=await api('/v1/internal/claim','POST',{});
  assert.ok(job2,'expected the home job');
  assert.equal(job2.channelId,'general');
  assert.equal(job2.workspaceDir??null,null);
  assert.equal(job2.filePolicy,'ask');
  assert.equal(job2.workspaceExtraDirs,undefined);
  assert.equal(await api('/v1/internal/claim','POST',{}),null);
});
