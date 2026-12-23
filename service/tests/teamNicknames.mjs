import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
// S87: test profiles live under os.tmpdir(); cleanup only ever removes a directory whose parent is
// exactly tmpdir() (the old service/tests base had a trailing slash, so the guard never matched).
const temp=resolve(tmpdir());

async function fails(promise,status,code){
  let err;
  try{ await promise; }catch(e){ err=e; }
  assert.ok(err,'expected failure '+code+' but succeeded');
  assert.equal(err.status,status,'wrong status for '+code);
  assert.equal(err.message,code);
}

const nick=(channel,partner)=>{
  const m=channel.members.find(x=>x.partnerId===partner);
  assert.ok(m,'missing member '+partner);
  return m.nickname;
};

// S83: per-team partner nicknames over the real service: channels carry optional members with
// nicknames, createTeam accepts nicknames, PUT nickname sets/clears idempotently.
test('team nicknames: read, create with nicknames, set and clear with validation and idempotency', async t=>{
  const dir=await mkdtemp(join(temp,'tn-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  client=await startLocal(exe,dir,{demo:true});
  const channels=async()=>(await client.request('/v1/channels')).items;
  const general=async()=>(await channels()).find(c=>c.id==='general');
  const setNick=(team,partner,body)=>client.request(`/v1/teams/${team}/members/${partner}/nickname`,'PUT',body);

  // Existing team channels expose an optional members list with null nicknames, keeping memberIds.
  const before=await general();
  assert.deepEqual(before.memberIds.slice().sort(),['claude','codex','deepseek','gemini']);
  assert.deepEqual(before.members.map(m=>m.partnerId).slice().sort(),['claude','codex','deepseek','gemini']);
  for(const m of before.members) assert.equal(m.nickname??null,null);
  const seq0=(await client.request('/v1/channels')).seq;

  // Set (trimmed), then replay idempotently without appending a new event.
  const set1=await setNick('home','codex',{requestId:'n1',nickname:'  小码  '});
  assert.equal(set1.kind,'channelsChanged');
  assert.equal(set1.channelId,'general');
  assert.equal(set1.entityId,'home');
  assert.equal(nick(await general(),'codex'),'小码');
  assert.equal(nick((await channels()).find(c=>c.id==='direct'),'codex'),'小码');
  const seq1=(await client.request('/v1/channels')).seq;
  assert.equal(seq1,seq0+1);
  const replay=await setNick('home','codex',{requestId:'n1',nickname:'  小码  '});
  assert.equal(replay.id,set1.id);
  assert.equal((await client.request('/v1/channels')).seq,seq1);
  await fails(setNick('home','codex',{requestId:'n1',nickname:'别人'}),409,'REQUEST_ID_REUSED');

  // Change to another nickname.
  const set2=await setNick('home','codex',{requestId:'n2',nickname:'Coder'});
  assert.ok(set2.id!==set1.id);
  assert.equal(nick(await general(),'codex'),'Coder');

  // Clear with null, then set again and clear with a blank string.
  const cleared=await setNick('home','codex',{requestId:'n3',nickname:null});
  assert.equal(cleared.kind,'channelsChanged');
  assert.equal(nick(await general(),'codex'),null);
  await setNick('home','codex',{requestId:'n4',nickname:'小码'});
  assert.equal(nick(await general(),'codex'),'小码');
  await setNick('home','codex',{requestId:'n5',nickname:'   '});
  assert.equal(nick(await general(),'codex'),null);

  // Validation: 40 chars pass, 41/control fail; non-members and unknown teams/partners are missing.
  const forty='字'.repeat(40);
  await setNick('home','claude',{requestId:'v1',nickname:forty});
  assert.equal(nick(await general(),'claude'),forty);
  await fails(setNick('home','claude',{requestId:'v2',nickname:'字'.repeat(41)}),400,'INVALID');
  await fails(setNick('home','claude',{requestId:'v3',nickname:'坏\u0007称呼'}),400,'INVALID');
  await fails(setNick('home','claude',{requestId:'v4',nickname:'行\n列'}),400,'INVALID');
  assert.equal(nick(await general(),'claude'),forty);
  // claude is not a member of lab (only codex is).
  await fails(setNick('lab','claude',{requestId:'v5',nickname:'小克'}),404,'NOT_FOUND');
  await fails(setNick('nope','codex',{requestId:'v6',nickname:'小码'}),404,'NOT_FOUND');
  await fails(setNick('home','ghost',{requestId:'v7',nickname:'小码'}),404,'NOT_FOUND');

  // CreateTeam with nicknames: trimmed and returned both in the receipt and in channel reads.
  const created=await client.request('/v1/teams','POST',{
    requestId:'ct1',
    name:'小组',
    memberIds:['claude','gemini'],
    nicknames:[{partnerId:'claude',nickname:' 小克 '},{partnerId:'gemini',nickname:'小吉'}],
  });
  assert.equal(created.team.name,'小组');
  assert.deepEqual(created.team.memberIds.slice().sort(),['claude','gemini']);
  assert.equal(nick(created.team,'claude'),'小克');
  assert.equal(nick(created.team,'gemini'),'小吉');
  const listed=(await channels()).find(c=>c.id===created.team.id);
  assert.ok(listed,'created channel listed');
  assert.equal(nick(listed,'claude'),'小克');
  assert.equal(nick(listed,'gemini'),'小吉');
  assert.ok(!listed.memberIds.includes('codex'));
  // Same request id and body replays the stored receipt; a different body is key reuse.
  const ctReplay=await client.request('/v1/teams','POST',{
    requestId:'ct1',
    name:'小组',
    memberIds:['claude','gemini'],
    nicknames:[{partnerId:'claude',nickname:' 小克 '},{partnerId:'gemini',nickname:'小吉'}],
  });
  assert.equal(ctReplay.team.id,created.team.id);
  await fails(client.request('/v1/teams','POST',{
    requestId:'ct1',
    name:'小组',
    memberIds:['claude','gemini'],
    nicknames:[{partnerId:'claude',nickname:'别的'},{partnerId:'gemini',nickname:'小吉'}],
  }),409,'REQUEST_ID_REUSED');

  // CreateTeam without nicknames leaves them null; a member added later starts null too.
  const plain=await client.request('/v1/teams','POST',{requestId:'ct2',name:'无称呼',memberIds:['deepseek']});
  assert.equal(nick(plain.team,'deepseek'),null);
  const patched=await client.request(`/v1/teams/${plain.team.teamId}`,'PATCH',{requestId:'ct2p',memberIds:['deepseek','codex']});
  assert.equal(nick(patched.team,'codex'),null);
  assert.equal(nick(patched.team,'deepseek'),null);

  // Creating with invalid nicknames fails and leaves no team behind.
  const countBefore=(await channels()).length;
  for(const [i,nicknames] of [
    [{partnerId:'codex',nickname:'路人'}], // not in memberIds
    [{partnerId:'claude',nickname:'甲'},{partnerId:'claude',nickname:'乙'}], // duplicate partner
    [{partnerId:'claude',nickname:'   '}],
    [{partnerId:'claude',nickname:'字'.repeat(41)}],
    [{partnerId:'claude',nickname:'坏\u0001'}],
  ].entries()){
    await fails(client.request('/v1/teams','POST',{requestId:'bad'+i,name:'坏组'+i,memberIds:['claude','gemini'],nicknames}),400,'INVALID');
  }
  assert.equal((await channels()).length,countBefore);
});
