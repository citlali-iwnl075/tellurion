import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startLocal } from '../../protocol/local.mjs';
import { controlTools, parseControl } from '../../protocol/control.mjs';
import { serviceExe } from './support/exe.mjs';

test('MCP and API arguments share a strict schema and never select their own authority', () => {
  const click={viewId:'A',x:0,y:12,button:'left'};
  const call=parseControl('desktop_click',click);
  click.x=99;
  assert.equal(call.arguments.x,0);
  assert.ok(Object.isFrozen(call.arguments));
  assert.equal(controlTools.length,8);
  for (const tool of controlTools) assert.equal(tool.inputSchema.additionalProperties,false);
  for (const args of [{...click,runId:'other'}, {...click,approved:true}, {...click,x:-1},
      {...click,y:1.1}, {...click,button:'bad'}, {...click,viewId:''}, null, []]) {
    assert.throws(()=>parseControl('desktop_click',args),/INVALID_TOOL_INPUT/);
  }
  assert.throws(()=>parseControl('desktop_type',{viewId:'v',text:'one\ntwo'}));
  assert.throws(()=>parseControl('desktop_shell',{}));
  assert.throws(()=>parseControl('desktop_scroll',{viewId:'v',x:0,y:0,ticks:0}));
  assert.equal(parseControl('desktop_windows',{}).name,'desktop_windows');
});

test('approval only authorizes one live, matching claim, never a retry', async t => {
  const root=fileURLToPath(new URL('../target/',import.meta.url));
  const exe=serviceExe();
  const dir=await mkdtemp(join(root,'control-'));
  let client;
  t.after(async()=>{await client?.stop();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  const path=join(dir,'wait.mjs');
  await writeFile(path,'process.stdin.resume(); setTimeout(()=>process.exit(1),30000);');
  client=await startLocal(exe,dir,{demo:true,providers:{claude:{path,model:'test'}}});
  const api=client.request;
  const room='/v1/channels/general';
  await api(room+'/messages','POST',{requestId:'source',recipientIds:['claude'],text:'fixture'});
  let runId;
  for(let i=0;i<150 && !runId;i++){
    runId=(await api(room+'/activities')).find(a=>a.partnerId==='claude' && a.phase==='running')?.runId;
    if (!runId) await wait(20);
  }
  assert.ok(runId);
  const submit=(op,body)=>api('/v1/internal/control/'+op,'POST',body);
  const make=()=>({runId,callId:randomUUID(),resourceVersion:'a'.repeat(64)});
  const propose=(q,ttl=30000,extra={})=>submit('propose',{...q,operation:'desktop_click',summary:'Test · Save',expiresAt:Date.now()+ttl,...extra});
  const claim=q=>submit('claim',q);
  const decide=(q,allowed=true)=>api('/v1/approvals/'+q.callId+'/decision','POST',
    {requestId:q.callId,resourceVersion:q.resourceVersion,allowed});
  const conflict={status:409,message:'REVISION_CONFLICT'};
  const q=make();
  await assert.rejects(propose(q,60000),{status:400});
  await assert.rejects(propose(q,30000,{text:'private'}),{status:400});
  await assert.rejects(propose(q,30000,{operation:'desktop_shell'}),{status:400});
  assert.equal((await propose(q)).state,'pending');
  await assert.rejects(propose(q),conflict);
  const card=(await api(room+'/collaboration')).approvals[0];
  assert.deepEqual([card.id,card.operation,card.partnerId],[q.callId,'desktop_click','claude']);
  await assert.rejects(claim(q),conflict);
  for (const deviceId of ['desktop','device-'+randomUUID()]) {
    await assert.rejects(api('/v1/approvals/'+q.callId+'/decision','POST',
      {requestId:q.callId,resourceVersion:q.resourceVersion,allowed:true,deviceId}),{status:400});
    await assert.rejects(submit('claim',{...q,deviceId}),{status:400});
  }
  const accepted=await decide(q);
  assert.equal(accepted.deviceId,'desktop');
  await assert.rejects(claim({...q,resourceVersion:'b'.repeat(64)}),conflict);
  await assert.rejects(claim({...q,runId:randomUUID()}),conflict);
  const race=await Promise.allSettled(Array.from({length:6},()=>claim(q)));
  assert.equal(race.filter(r=>r.value?.state==='claimed').length,1);
  assert.equal(race.filter(r=>r.reason?.status===409).length,5);
  assert.deepEqual(await decide(q),accepted);
  await assert.rejects(claim(q),conflict);
  await assert.rejects(submit('cancel',q),conflict);
  const denied=make();
  await propose(denied); await decide(denied,false);
  await assert.rejects(claim(denied),conflict);
  for(const approveFirst of [false,true]){
    const stale=make();
    await propose(stale);
    if (approveFirst) await decide(stale);
    assert.equal((await submit('cancel',stale)).state,'cancelled');
    if (!approveFirst) await assert.rejects(decide(stale),conflict);
    await assert.rejects(claim(stale),conflict);
  }
  const expired=make();
  const ticket=await propose(expired,1000);
  await decide(expired);
  await wait(Math.max(0,ticket.expiresAt-Date.now())+30);
  await assert.rejects(claim(expired),conflict);
  const stopped=make();
  await propose(stopped);await decide(stopped);
  await api('/v1/runs/'+runId+'/interrupt','POST');
  await assert.rejects(claim(stopped),conflict);
  assert.deepEqual((await api(room+'/collaboration')).approvals,[]);
  await client.stop(); client=null;
  client=await startLocal(exe,dir,{providers:{}});
  await assert.rejects(client.request('/v1/internal/control/claim','POST',q),conflict);
});
