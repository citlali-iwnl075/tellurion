import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
// S87: test profiles live under os.tmpdir(); cleanup only ever removes a directory whose parent is
// exactly tmpdir().
const temp=resolve(tmpdir());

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

// S85b: GET /v1/channels/{channel}/steps?replyIds=... over the real service (--demo + local stub
// provider, no network). Ledger rows come from run_result; steps/seconds come from the latest
// completed activityChanged snapshot looked up by run id (entity_id), not by event adjacency.
test('team steps: completed replies resolve by reply id on team and direct channels', async t=>{
  const dir=await mkdtemp(join(temp,'ts-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  const stub=join(dir,'stub.mjs');
  await writeFile(stub, `
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const messages=JSON.parse(raw.slice(raw.indexOf('\\n[')+1));
const text=messages.at(-1).content;
console.log(JSON.stringify({result:'ok '+text,usage:{input_tokens:1,cache_read_input_tokens:0,output_tokens:1}}));
`);
  client=await startLocal(exe,dir,{demo:true,providers:{claude:{path:stub,model:'test',effort:'high'}}});
  const api=(path,method,body)=>client.request(path,method,body);
  const steps=(channel,ids)=>api(`/v1/channels/${channel}/steps?replyIds=${ids.map(id=>encodeURIComponent(id)).join(',')}`);

  // Demo team channel starts with four idle lanes.
  const lanes=await api('/v1/channels/general/activities');
  assert.deepEqual(lanes.map(a=>a.partnerId).sort(),['claude','codex','deepseek','gemini']);
  for(const a of lanes) assert.equal(a.phase,'idle');

  // First targeted team message runs claude through the stub provider.
  const send1=await api('/v1/channels/general/messages','POST',{requestId:'s1',text:'first',recipientIds:['claude']});
  const firstMessageId=send1.message.id;
  const firstReply=await poll(async()=>{
    const list=(await api('/v1/channels/general/messages')).items;
    return list.find(m=>m.authorId==='claude');
  });
  const done1=await poll(async()=>{
    const a=(await api('/v1/channels/general/activities')).find(x=>x.partnerId==='claude');
    return a.phase==='completed'&&a;
  });
  assert.ok(done1.runId);
  assert.equal(done1.messageId,firstMessageId);
  assert.deepEqual(done1.steps,['provider.request','provider.reply']);
  assert.equal(typeof done1.thinkingSeconds,'number');

  const page1=await steps('general',[firstReply.id]);
  assert.equal(page1.items.length,1);
  const item1=page1.items[0];
  assert.equal(item1.runId,done1.runId);
  assert.equal(item1.replyId,firstReply.id);
  assert.equal(item1.messageId,firstMessageId);
  assert.equal(item1.partnerId,'claude');
  assert.equal(item1.phase,'completed');
  assert.equal(item1.thinkingSeconds,done1.thinkingSeconds);
  assert.deepEqual(item1.steps,['provider.request','provider.reply']);
  assert.equal(typeof item1.completedAt,'number');
  assert.ok(item1.startedAt===null||typeof item1.startedAt==='number');
  if(item1.startedAt!==null) assert.ok(item1.completedAt>=item1.startedAt);

  // A second run overwrites claude's lane, but the first reply still resolves to its own snapshot.
  const send2=await api('/v1/channels/general/messages','POST',{requestId:'s2',text:'second',recipientIds:['claude']});
  const secondMessageId=send2.message.id;
  const secondReply=await poll(async()=>{
    const list=(await api('/v1/channels/general/messages')).items.filter(m=>m.authorId==='claude');
    return list.length===2&&list[1];
  });
  const done2=await poll(async()=>{
    const a=(await api('/v1/channels/general/activities')).find(x=>x.partnerId==='claude');
    return a.phase==='completed'&&a.runId!==done1.runId&&a;
  });
  assert.deepEqual(await steps('general',[firstReply.id]),page1);

  // Duplicate ids are deduped and the result is ordered by the reply's channelSeq (old to new),
  // regardless of the order ids were requested in.
  const both=await steps('general',[secondReply.id,firstReply.id,firstReply.id]);
  assert.deepEqual(both.items.map(i=>i.replyId),[firstReply.id,secondReply.id]);
  assert.deepEqual(both.items[0],item1);
  assert.equal(both.items[1].runId,done2.runId);
  assert.equal(both.items[1].messageId,secondMessageId);
  assert.deepEqual(both.items[1].steps,['provider.request','provider.reply']);

  // Direct (private) channels share the same route.
  const direct=(await api('/v1/channels')).items.find(c=>c.kind==='direct'&&c.partnerId==='claude');
  assert.ok(direct,'missing direct channel for claude');
  const sendDm=await api(`/v1/channels/${direct.id}/messages`,'POST',{requestId:'sdm',text:'direct hello'});
  const dmReply=await poll(async()=>{
    const list=(await api(`/v1/channels/${direct.id}/messages`)).items;
    return list.find(m=>m.authorId==='claude');
  });
  const dmItem=await poll(async()=>{
    const p=await steps(direct.id,[dmReply.id]);
    return p.items[0];
  });
  assert.equal(dmItem.partnerId,'claude');
  assert.equal(dmItem.replyId,dmReply.id);
  assert.equal(dmItem.messageId,sendDm.message.id);
  assert.equal(dmItem.phase,'completed');
  assert.deepEqual(dmItem.steps,['provider.request','provider.reply']);
  assert.equal(typeof dmItem.completedAt,'number');
  assert.ok(dmItem.runId);

  // Unknown and cross-channel ids are ignored rather than rejected.
  assert.deepEqual((await steps('general',['missing'])).items,[]);
  assert.deepEqual((await api(`/v1/channels/lab/steps?replyIds=${firstReply.id}`)).items,[]);
  assert.deepEqual((await steps('general',[firstReply.id,dmReply.id])).items.map(i=>i.replyId),[firstReply.id]);

  // Bad channel -> 404; malformed query -> 400.
  await fails(api('/v1/channels/nope/steps?replyIds='+firstReply.id),404,'NOT_FOUND');
  await fails(api('/v1/channels/nope/activities'),404,'NOT_FOUND');
  await fails(api('/v1/channels/general/steps'),400,'INVALID');
  await fails(api('/v1/channels/general/steps?replyIds='),400,'INVALID');
  await fails(api('/v1/channels/general/steps?replyIds='+encodeURIComponent('x'.repeat(65))),400,'INVALID');
  await fails(api('/v1/channels/general/steps?replyIds='+Array.from({length:101},(_,i)=>'r'+i).join(',')),400,'INVALID');
  await fails(api('/v1/channels/general/steps?replyIds='+encodeURIComponent('a b')),400,'INVALID');
  await fails(api('/v1/channels/general/steps?replyIds=x&extra=1'),400,'INVALID');
});
