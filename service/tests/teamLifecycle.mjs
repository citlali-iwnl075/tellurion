import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

const exe = serviceExe();

async function sandbox(t) {
  const base = resolve(tmpdir());
  const dir = await mkdtemp(join(base, 's325-'));
  let client;
  t.after(async () => {
    await client?.stop();
    if (dirname(resolve(dir)) === base) await rm(dir, { recursive: true, maxRetries: 5 });
  });
  const restart = async () => {
    await client?.stop();
    client = await startLocal(exe, dir, { demo: true }); // no provider, no dispatch loop
  };
  await restart();
  return { dir, restart, get client() { return client; }, api: (...args) => client.request(...args) };
}

function nextEvent(client, cursor) {
  return new Promise((resolve, reject) => {
    const stream = client.subscribe(cursor, event => { resolve(event); stream.close(); });
    const timer = setTimeout(() => { reject(Error('event timeout')); stream.close(); }, 10000);
    stream.addEventListener('close', e => { clearTimeout(timer); reject(Error('closed ' + e.code)); });
    stream.addEventListener('error', () => reject(Error('stream failed')));
  });
}

test('S325a archive is a durable pause, including phone compose, private threads and manual cron', async t => {
  const box = await sandbox(t);
  const { api } = box;
  const lab = await api('/v1/teams/lab', 'PATCH', { requestId:'add', memberIds:['codex','gemini'] });
  const dm = lab.directs.find(c => c.partnerId === 'gemini').id;
  const job = await api('/v1/cron/jobs','POST',{requestId:'j1',name:'pause',expr:'0 9 * * *',channelId:'lab',text:'queued'});
  const room = async () => (await api('/v1/device/compose')).teams.find(r => r.channelId === 'lab');
  const original = await room();
  assert.ok(original.version);
  await assert.rejects(api('/v1/teams/home','PATCH',{requestId:'home',archived:true}), {status:400});
  await assert.rejects(api('/v1/teams/home','DELETE',{requestId:'del-home',expectedRevision:1}), {status:400});
  const before = (await api('/v1/health')).seq;
  const pause = {requestId:'pause',archived:true};
  const [notice, saved] = await Promise.all([nextEvent(box.client,before),api('/v1/teams/lab','PATCH',pause)]);
  assert.equal(notice.kind,'channelsChanged');
  assert.equal(notice.entityId,'lab');
  assert.equal(notice.channelId ?? null,null);
  assert.equal(saved.team.archived,true);
  assert.deepEqual(await api('/v1/teams/lab','PATCH',pause),saved);
  assert.equal((await api('/v1/health')).seq,notice.seq);
  assert.equal(await room(),undefined);
  await box.restart();
  assert.equal((await api('/v1/channels')).items.some(c=>c.teamId==='lab'),false);
  assert.deepEqual((await api('/v1/channels?archived=true')).items.map(c=>c.id),['lab']);
  assert.equal(await room(),undefined);
  await assert.rejects(api('/v1/channels/lab/messages','POST',{requestId:'old',text:'stale',recipientIds:['codex']}), {status:404});
  await assert.rejects(api('/v1/channels/'+dm+'/messages','POST',{requestId:'old-dm',text:'stale'}), {status:404});
  await assert.rejects(api('/v1/cron/jobs/'+job.id+'/run','POST',{requestId:'now'}), {status:404});
  assert.equal((await api('/v1/health')).seq,notice.seq);
  const restored = await api('/v1/teams/lab','PATCH',{requestId:'resume',archived:false});
  assert.equal(restored.team.archived,false);
  const change = await nextEvent(box.client,notice.seq);
  assert.equal(change.kind,'channelsChanged');
  assert.equal(change.channelId ?? null,null);
  assert.notEqual((await room()).version,original.version);
  assert.deepEqual((await api('/v1/channels?archived=true')).items,[]);
  assert.equal((await api('/v1/cron/jobs')).items.find(j=>j.id===job.id).runCount,0);
  await api('/v1/channels/lab/messages','POST',{requestId:'new',text:'current',recipientIds:['codex']});
  await assert.rejects(api('/v1/teams/lab','PATCH',{requestId:'busy',archived:true}), {status:409,message:'TEAM_BUSY'});
});

test('S325b delete is durable, invalidates the previous confirmation and retains the event high water mark', async t => {
  const box = await sandbox(t);
  const { api } = box;
  const create = {requestId:'create-once',name:'one',memberIds:['codex'],firstMessage:{text:'start once'}};
  const {team,directs} = await api('/v1/teams','POST',create);
  const path = '/v1/teams/'+team.teamId;
  const current = async () => (await api('/v1/channels')).items.find(c => c.id === team.id)?.revision;
  const remove = () => ({requestId:'remove-once', expectedRevision:team.revision});
  await assert.rejects(api(path,'DELETE',remove()), {status:409,message:'TEAM_BUSY'});
  await api(path+'/stop','POST');
  const changes = [
    ['/v1/channels/'+team.id+'/messages','POST',{requestId:'msg',text:'keep',note:true}],
    ['/v1/channels/'+directs[0].id+'/draft','PUT',{requestId:'save',text:'draft',expectedRevision:0}],
    [path+'/memories','POST',{requestId:'remember',text:'keep this'}],
    ['/v1/cron/jobs','POST',{requestId:'cron',name:'pause',expr:'0 9 * * *',channelId:team.id,text:'queued'}],
  ];
  for (const [route,method,body] of changes) {
    const old = await current();
    await api(route,method,body);
    assert.ok(await current() > old,route);
    await assert.rejects(api(path,'DELETE',{...remove(), expectedRevision:old}), {status:409,message:'REVISION_CONFLICT'});
  }
  const cmd = {...remove(), expectedRevision:await current()};
  const head = (await api('/v1/health')).seq;
  const [event,result] = await Promise.all([nextEvent(box.client,head),api(path,'DELETE',cmd)]);
  assert.ok(event.seq>head);
  assert.equal(event.kind,'channelsChanged');
  assert.equal(event.entityId,team.teamId);
  assert.equal(event.channelId ?? null,null);
  assert.equal(result.channelId,team.id);
  assert.equal(result.cronJobs,1);
  assert.equal(await current(),undefined);
  await box.restart();
  assert.equal((await nextEvent(box.client,head)).seq,event.seq);
  assert.deepEqual(await api(path,'DELETE',cmd),result);
  await assert.rejects(api('/v1/teams','POST',create), {status:410,message:'TEAM_DELETED'});
  await assert.rejects(api('/v1/teams','POST',{...create,name:'changed'}), {status:409,message:'REQUEST_ID_REUSED'});
  await assert.rejects(api('/v1/teams','POST',{...create,requestId:cmd.requestId}), {status:409,message:'REQUEST_ID_REUSED'});
  assert.equal((await api('/v1/health')).seq,event.seq);
  assert.equal(await current(),undefined);
  assert.equal((await api('/v1/device/compose')).teams.some(c=>c.channelId===team.id),false);
});

test('S325b manual responder leases are busy only until completion, deletion notifies even with zero events left', async t => {
  const box = await sandbox(t);
  const { api } = box;
  const path = '/v1/teams/lab';
  const room = '/v1/channels/lab';
  const get = async () => (await api('/v1/channels')).items.find(c => c.id === 'lab').revision;
  await api(room+'/messages','POST',{requestId:'msg',text:'notes',note:true});
  const s = await api(room+'/summaries/responder','POST',{requestId:'begin'});
  await assert.rejects(api(path,'DELETE',{requestId:'remove',expectedRevision:await get()}),
    {status:409,message:'TEAM_BUSY'});
  await api(room+'/summaries/'+s.roundId+'/responder-complete','POST',{version:s.version,body:'ok',provider:'codex'});
  const head = (await api('/v1/health')).seq;
  await api(path,'DELETE',{requestId:'remove',expectedRevision:await get()});
  const event = await nextEvent(box.client,head);
  assert.ok(event.seq > head);
  assert.equal(event.kind,'channelsChanged');
  assert.equal((await nextEvent(box.client,0)).seq,event.seq);
});
