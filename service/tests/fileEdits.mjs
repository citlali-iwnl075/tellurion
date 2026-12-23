import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {join, dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();

test('file edits ledger: record/check validation, collisions panel, note flag skips runs', async t=>{
  const dir=await mkdtemp(join(root,'file-edits-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===root) await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  const path=join(dir,'wait.mjs');
  await writeFile(path,'process.stdin.resume(); setTimeout(()=>process.exit(1),30000);');
  client=await startLocal(exe,dir,{demo:true,providers:{claude:{path,model:'test'},codex:{path,model:'test'}}});
  const api=client.request;
  const room='/v1/channels/general';
  await api(room+'/messages','POST',{requestId:'source',recipientIds:['claude','codex'],text:'fixture'});
  let runClaude, runCodex;
  for(let i=0;i<150 && !(runClaude && runCodex);i++){
    const lanes=await api(room+'/activities');
    runClaude=lanes.find(a=>a.partnerId==='claude' && a.phase==='running')?.runId;
    runCodex=lanes.find(a=>a.partnerId==='codex' && a.phase==='running')?.runId;
    if(!(runClaude && runCodex)) await wait(20);
  }
  assert.ok(runClaude);
  assert.ok(runCodex);

  const record=body=>api('/v1/internal/file-edits','POST',body);
  const check=body=>api('/v1/internal/file-edits/check','POST',body);
  const panel=()=>api(room+'/collaboration');

  // --- validation ---------------------------------------------------------
  for(const paths of [[], Array(33).fill('a.md'), ['a'.repeat(513)], ['bad\u0007name'], ['   '],
    ['../escape.md'], ['docs/../Plan.md'], ['..'], ['/etc/passwd'], ['C:/Windows/win.ini'], ['.'], ['./']]){
    await assert.rejects(record({runId:runClaude,paths}),{status:400});
  }
  await assert.rejects(check({runId:runClaude,paths:[]}),{status:400});
  await assert.rejects(record({runId:randomUUID(),paths:['a.md']}),{status:404});
  await assert.rejects(check({runId:'nope',paths:['a.md']}),{status:404});
  // unknown body fields are rejected (deny_unknown_fields)
  await assert.rejects(record({runId:runClaude,paths:['a.md'],extra:true}),{status:400});

  // --- record -------------------------------------------------------------
  const seqBefore=(await panel()).seq;
  assert.deepEqual(await record({runId:runClaude,paths:['docs/Plan.md']}),{recorded:1});
  // duplicates (case-insensitive) collapse inside one request; distinct paths all count
  assert.deepEqual(await record({runId:runClaude,paths:['DOCS/plan.md','docs/Plan.md','other.md']}),{recorded:2});
  // recording bumps the collaboration seq (CollaborationChanged event)
  assert.ok((await panel()).seq>seqBefore);

  // --- check --------------------------------------------------------------
  // the same partner does not collide with itself
  assert.deepEqual(await check({runId:runClaude,paths:['docs/Plan.md']}),{conflicts:[]});
  // another partner gets the nearest edit inside the window
  const conflicts=await check({runId:runCodex,paths:['docs/Plan.md','missing.md']});
  assert.equal(conflicts.conflicts.length,1);
  const c=conflicts.conflicts[0];
  assert.equal(c.path,'docs/Plan.md');
  assert.equal(c.partnerId,'claude');
  assert.equal(c.partnerName,'Claude');
  assert.equal(c.minutesAgo,1);
  // lower-case request still collides (path_key is case-folded)
  const lower=await check({runId:runCodex,paths:['DOCS/PLAN.MD']});
  assert.deepEqual(lower.conflicts.map(x=>[x.path,x.partnerId]),[['DOCS/PLAN.MD','claude']]);
  // backslash separators are normalized to '/'
  const back=await check({runId:runCodex,paths:['docs\\Plan.md']});
  assert.equal(back.conflicts.length,1);
  // S160: './' prefix, duplicate '/' and trailing '/' are collapsed to the canonical path
  const dotted=await check({runId:runCodex,paths:['./docs//Plan.md']});
  assert.deepEqual(dotted.conflicts.map(x=>[x.path,x.partnerId]),[['docs/Plan.md','claude']]);
  // record stores the canonical path and dedupes equivalent spellings in one request
  assert.deepEqual(await record({runId:runClaude,paths:['./other2//a.md','other2/a.md','other2/a.md/']}),{recorded:1});

  // --- panel collisions ---------------------------------------------------
  // a file edited by a single partner never shows up
  assert.deepEqual((await panel()).collisions,[]);
  // once codex edits the same path both partners show, most recent first
  await record({runId:runCodex,paths:['docs/Plan.md']});
  await record({runId:runClaude,paths:['solo.md']});
  const collisions=(await panel()).collisions;
  assert.equal(collisions.length,1);
  assert.equal(collisions[0].path,'docs/Plan.md');
  assert.deepEqual(collisions[0].partnerIds,['codex','claude']);
  assert.equal(collisions[0].minutesAgo,1);
  assert.ok(collisions[0].editedAt>0);
  // check now reports codex to claude as well
  const reverse=await check({runId:runClaude,paths:['docs/Plan.md']});
  assert.deepEqual(reverse.conflicts.map(x=>[x.partnerId,x.partnerName,x.minutesAgo]),[['codex','Codex',1]]);

  // --- 4.2 note flag: store the message but queue no new run ---------------
  const laneBefore=(await api(room+'/activities')).find(a=>a.partnerId==='claude');
  assert.equal(laneBefore.runId,runClaude);
  assert.equal(laneBefore.queued,0);
  const note=await api(room+'/messages','POST',
    {requestId:'note-1',recipientIds:['claude'],text:'补一句',note:true});
  assert.equal(note.kind,'messageCreated');
  assert.equal(note.message?.text,'补一句');
  const laneAfter=(await api(room+'/activities')).find(a=>a.partnerId==='claude');
  assert.equal(laneAfter.runId,runClaude);
  assert.equal(laneAfter.queued,0);
  assert.deepEqual(laneAfter.queue,[]);
  // the note is still part of history
  const page=await api(room+'/messages?limit=50');
  assert.ok(page.items.some(m=>m.text==='补一句'));
  // replaying the same requestId is idempotent and stores nothing twice
  const replay=await api(room+'/messages','POST',
    {requestId:'note-1',recipientIds:['claude'],text:'补一句',note:true});
  assert.equal(replay.message.id,note.message.id);
  const page2=await api(room+'/messages?limit=50');
  assert.equal(page2.items.filter(m=>m.text==='补一句').length,1);
  // without the flag, a busy partner queues a run as before
  await api(room+'/messages','POST',{requestId:'queued-1',recipientIds:['claude'],text:'正常排队'});
  const laneQueued=(await api(room+'/activities')).find(a=>a.partnerId==='claude');
  assert.equal(laneQueued.queued,1);
  assert.equal(laneQueued.queue.length,1);

  // --- S160: only a running run may write or read the ledger ----------------
  await api('/v1/runs/'+runClaude+'/interrupt','POST');
  await assert.rejects(record({runId:runClaude,paths:['late.md']}),{status:404});
  await assert.rejects(check({runId:runClaude,paths:['docs/Plan.md']}),{status:404});
  // a still-running partner run is unaffected
  const still=await check({runId:runCodex,paths:['docs/Plan.md']});
  assert.equal(still.conflicts.length,1);

  await client.stop();
  client=null;
  // Without --dispatch the internal file-edit routes do not exist.
  client=await startLocal(exe,dir,{demo:true});
  await assert.rejects(client.request('/v1/internal/file-edits','POST',{runId:randomUUID(),paths:['a.md']}),{status:404});
  await assert.rejects(client.request('/v1/internal/file-edits/check','POST',{runId:randomUUID(),paths:['a.md']}),{status:404});
});
