import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {dirname,join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const exe=serviceExe();
const temp=resolve(tmpdir());

// S121 (#22): PATCH /v1/teams/{team} adding a member stays silent: it creates the direct
// channel, appends only one channelsChanged event, and never writes a message or a run.
test('PATCH team add member: no message, no run, direct channel created, only channelsChanged', async t=>{
  const dir=await mkdtemp(join(temp,'tam-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  client=await startLocal(exe,dir,{demo:true});

  const counts=()=>{
    const d=new DatabaseSync(join(dir,'tellurion.sqlite'),{readOnly:true});
    try{
      return {
        messages:d.prepare("SELECT count(*) AS n FROM message WHERE channel_id='lab'").get().n,
        runs:d.prepare('SELECT count(*) AS n FROM run').get().n,
        events:d.prepare('SELECT count(*) AS n FROM event').get().n,
      };
    }finally{ d.close(); }
  };

  const channels0=(await client.request('/v1/channels')).items;
  const lab0=channels0.find(c=>c.id==='lab');
  assert.ok(lab0,'missing lab channel');
  assert.deepEqual(lab0.memberIds.slice().sort(),['codex']);
  assert.equal(channels0.filter(c=>c.kind==='direct'&&c.teamId==='lab'&&c.partnerId==='gemini').length,0);

  const seq0=(await client.request('/v1/events?after=0&limit=64')).seq;
  const before=counts();

  const added=await client.request('/v1/teams/lab','PATCH',{requestId:'add-gemini-1',memberIds:['codex','gemini']});
  assert.deepEqual(added.team.memberIds.slice().sort(),['codex','gemini']);
  assert.equal(added.message??null,null,'PATCH must not return a new message');
  assert.ok(added.directs.some(d=>d.partnerId==='gemini'&&d.kind==='direct'),'TeamResult.directs should carry the new direct channel');

  const channels1=(await client.request('/v1/channels')).items;
  const lab1=channels1.find(c=>c.id==='lab');
  assert.deepEqual(lab1.memberIds.slice().sort(),['codex','gemini']);
  assert.equal(channels1.filter(c=>c.kind==='direct'&&c.teamId==='lab'&&c.partnerId==='gemini').length,1,'direct channel for gemini in lab should exist');
  assert.equal(channels1.filter(c=>c.kind==='direct'&&c.teamId==='lab'&&c.partnerId==='codex').length,1,'existing codex direct channel stays unique');

  // No new message and no new run in the database; exactly one event appended.
  const after=counts();
  assert.equal(after.messages,before.messages,'PATCH add member must not write a message');
  assert.equal(after.runs,before.runs,'PATCH add member must not create a run');
  assert.equal(after.events,before.events+1,'exactly one event appended');

  // The only new event is channelsChanged for the team channel.
  const page=await client.request(`/v1/events?after=${seq0}&limit=64`);
  assert.equal(page.items.length,1);
  assert.equal(page.items[0].kind,'channelsChanged');
  assert.equal(page.items[0].channelId,'lab');

  // The newly added member's lane is idle with nothing queued or running.
  const lanes=await client.request('/v1/channels/lab/activities');
  assert.deepEqual(lanes.map(l=>l.partnerId).sort(),['codex','gemini']);
  for(const lane of lanes){
    assert.equal(lane.phase,'idle');
    assert.equal(lane.queued,0);
    assert.equal(lane.runId??null,null);
  }
});
