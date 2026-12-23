import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join, dirname, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
const temp=resolve(tmpdir());
const version=(runId,callId)=>createHash('sha256').update(`${runId}:${callId}`).digest('hex');
const conflict={status:409,message:'REVISION_CONFLICT'};

test('generic CLI approvals: propose/cancel, 10-minute expiry, 4 KiB Markdown summary, panel shape', async t=>{
  const dir=await mkdtemp(join(root,'approvals-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===root) await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const path=join(dir,'wait.mjs');
  await writeFile(path,'process.stdin.resume(); setTimeout(()=>process.exit(1),30000);');
  client=await startLocal(exe,dir,{demo:true,providers:{claude:{path,model:'test'}}});
  const api=client.request;
  const room='/v1/channels/general';
  await api(room+'/messages','POST',{requestId:'source',recipientIds:['claude'],text:'fixture'});
  let runId;
  for(let i=0;i<150 && !runId;i++){
    runId=(await api(room+'/activities')).find(a=>a.partnerId==='claude' && a.phase==='running')?.runId;
    if(!runId) await wait(20);
  }
  assert.ok(runId);

  const record=body=>api('/v1/internal/approvals/record','POST',body);
  const input={runId,channelId:'general',partnerId:'claude',command:'npm test'};
  const records=()=>api(room+'/command-records');
  assert.deepEqual(await records(),[]);
  for(const bad of [{partnerId:'codex'},{channelId:'other'},{runId:randomUUID()}])
    await assert.rejects(record({...input,...bad}),conflict);
  assert.equal(await record(input),true);
  const [logged]=await records();
  assert.equal(logged.command,input.command);
  assert.equal(logged.runId,runId);
  assert.equal(logged.partnerId,'claude');
  assert.ok(logged.allowedAt>0);
  assert.deepEqual(await api('/v1/channels/elsewhere/command-records'),[]);
  const propose=body=>api('/v1/internal/approvals/propose','POST',body);
  const cancel=(id,body)=>api(`/v1/internal/approvals/${id}/cancel`,'POST',body);
  const decide=(q,allowed=true)=>api('/v1/approvals/'+q.callId+'/decision','POST',
    {requestId:q.callId,resourceVersion:q.resourceVersion,allowed});
  const panel=async()=>(await api(room+'/collaboration')).approvals;
  const make=(extra={})=>{
    const callId=randomUUID();
    return {runId,callId,operation:'file_edit',summary:'修改 `D:/Work/Lab/a.md`\n+1 行',
      resourceVersion:version(runId,callId),expiresAt:Date.now()+60000,...extra};
  };

  assert.deepEqual(await panel(),[]);

  // --- validation ---------------------------------------------------------
  // expiry: must be in (now, now + 10 min].
  await assert.rejects(propose(make({expiresAt:Date.now()-1000})),{status:400});
  await assert.rejects(propose(make({expiresAt:Date.now()+600000+10000})),{status:400});
  // operation whitelist (desktop_* kinds and junk are rejected).
  for(const operation of ['desktop_click','shell','file_edit ','','FILE_EDIT','bypass']){
    await assert.rejects(propose(make({operation})),{status:400});
  }
  // summary: non-blank, <= 4096 bytes, no control chars except \n and \t.
  for(const summary of ['', '   \n\t ', 'a'.repeat(4097), '中'.repeat(1366), 'bad\rreturn', 'bell\u0007']){
    await assert.rejects(propose(make({summary})),{status:400});
  }
  // ids / resourceVersion shape.
  await assert.rejects(propose(make({callId:'not-a-uuid'})),{status:400});
  await assert.rejects(propose(make({runId:'not-a-uuid'})),{status:400});
  await assert.rejects(propose(make({resourceVersion:'a'.repeat(63)})),{status:400});
  await assert.rejects(propose(make({resourceVersion:'g'.repeat(64)})),{status:400});
  // unknown / non-running run -> conflict (same as desktop control).
  await assert.rejects(propose(make({runId:randomUUID()})),conflict);

  // --- propose ------------------------------------------------------------
  const q=make();
  const ticket=await propose(q);
  assert.deepEqual([ticket.runId,ticket.callId,ticket.resourceVersion,ticket.expiresAt,ticket.state],
    [q.runId,q.callId,q.resourceVersion,q.expiresAt,'pending']);
  await assert.rejects(propose(q),conflict);
  // 4 KiB summary and \n/\t are accepted.
  const big=make({summary:'行'.repeat(1365),operation:'command'}); // 4095 bytes
  assert.equal((await propose(big)).state,'pending');
  const tabbed=make({summary:'命令\t`git status`\n路径 C:/Work',operation:'other'});
  assert.equal((await propose(tabbed)).state,'pending');

  // Panel: cards look like normal approvals, operation is omitted for generic kinds
  // (the renderer falls back to rendering summary as Markdown).
  const cards=await panel();
  assert.equal(cards.length,3);
  const card=cards.find(c=>c.id===q.callId);
  assert.ok(card);
  assert.equal(card.partnerId,'claude');
  assert.equal(card.summary,q.summary);
  assert.equal(card.resourceVersion,q.resourceVersion);
  assert.equal(card.expiresAt,q.expiresAt);
  assert.equal('operation' in card,false);
  assert.ok(cards.every(c=>c.operation===undefined));

  // --- decision (existing route) -----------------------------------------
  const accepted=await decide(q,true);
  assert.equal(accepted.deviceId,'desktop');
  assert.equal((await panel()).some(c=>c.id===q.callId),false);
  // An approved generic card can still be cancelled (cleanup path) exactly once.
  const cancelledApproved=await cancel(q.callId,{runId,resourceVersion:q.resourceVersion});
  assert.equal(cancelledApproved.state,'cancelled');
  await assert.rejects(cancel(q.callId,{runId,resourceVersion:q.resourceVersion}),conflict);
  // A new decision request on the cancelled approval is a conflict...
  await assert.rejects(api('/v1/approvals/'+q.callId+'/decision','POST',
    {requestId:randomUUID(),resourceVersion:q.resourceVersion,allowed:true}),conflict);
  // ...while replaying the exact original decision request is idempotent (existing apply() dedupe).
  const replay=await decide(q,true);
  assert.equal(replay.deviceId,'desktop');

  // --- cancel pending -----------------------------------------------------
  const deniedCheck=big;
  await assert.rejects(cancel(deniedCheck.callId,{runId,resourceVersion:'b'.repeat(64)}),conflict);
  await assert.rejects(cancel(randomUUID(),{runId,resourceVersion:deniedCheck.resourceVersion}),conflict);
  await assert.rejects(cancel(deniedCheck.callId,{runId:randomUUID(),resourceVersion:deniedCheck.resourceVersion}),conflict);
  const cancelled=await cancel(deniedCheck.callId,{runId,resourceVersion:deniedCheck.resourceVersion});
  assert.equal(cancelled.state,'cancelled');
  assert.equal(cancelled.callId,deniedCheck.callId);
  await assert.rejects(cancel(deniedCheck.callId,{runId,resourceVersion:deniedCheck.resourceVersion}),conflict);
  await assert.rejects(propose(deniedCheck),conflict);

  // --- desktop control cards cannot be cancelled through the generic route
  const controlCallId=randomUUID();
  const control={runId,callId:controlCallId,operation:'desktop_click',summary:'Test · Save',
    resourceVersion:'a'.repeat(64),expiresAt:Date.now()+30000};
  assert.equal((await api('/v1/internal/control/propose','POST',control)).state,'pending');
  await assert.rejects(cancel(controlCallId,{runId,resourceVersion:control.resourceVersion}),conflict);
  // the desktop control card stays visible with its enum operation.
  const controlCard=(await panel()).find(c=>c.id===controlCallId);
  assert.equal(controlCard.operation,'desktop_click');
  await decide(control,false);

  // Remaining pending card disappears when the run is interrupted.
  assert.deepEqual((await panel()).map(c=>c.id),[tabbed.callId]);
  await api('/v1/runs/'+runId+'/interrupt','POST');
  assert.deepEqual(await panel(),[]);
  // proposals on a finished run are rejected.
  await assert.rejects(propose(make()),conflict);

  // Without --dispatch the internal approval routes do not exist.
  await client.stop(); client=null;
  client=await startLocal(exe,dir,{demo:true});
  await assert.rejects(client.request('/v1/internal/approvals/propose','POST',make()),{status:404});
});
