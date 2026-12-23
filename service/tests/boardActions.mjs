import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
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

// S79: board actions over the protected /v1 routes. Uses the real service binary
// with --demo so the desktop owner talks to a real sqlite profile.
test('board actions: create, status, blocked-by and assign with validation, revision and idempotency', async t=>{
  const dir=await mkdtemp(join(temp,'ba-'));
  let client;
  t.after(async()=>{
    await client?.stop();
    if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100});
  });
  client=await startLocal(exe,dir,{demo:true});
  const post=(path,body)=>client.request(path,'POST',body);
  const board=async()=>(await client.request('/v1/channels/lab/collaboration')).board;
  const row=async id=>{
    const found=(await board()).find(r=>r.id===id);
    assert.ok(found,'missing board row '+id);
    return found;
  };
  const create=(body)=>post('/v1/channels/lab/tasks',body);
  const status=(id,body)=>post('/v1/tasks/'+id+'/status',body);
  const blocked=(id,body)=>post('/v1/tasks/'+id+'/blocked-by',body);
  const assign=(id,body)=>post('/v1/tasks/'+id+'/assign',body);

  // CreateTask: trims title/description, defaults to pending, emits collaborationChanged.
  const aEvent=await create({requestId:'ra',title:'  第一张  ',description:'  说明  ',ownerId:'codex'});
  assert.equal(aEvent.kind,'collaborationChanged');
  assert.equal(aEvent.channelId,'lab');
  const idA=aEvent.entityId;
  assert.ok(typeof idA==='string' && idA.length>0);
  let a=await row(idA);
  const progress=async()=> (await client.request('/v1/channels/lab/goal')).tasks.find(t=>t.id===idA);
  const initial=await progress();
  assert.equal(initial.createdBy,'user');
  assert.equal(initial.batchId,idA);
  assert.equal(initial.createdAt,a.updatedAt);
  assert.equal(initial.startedAt,undefined);
  assert.equal(initial.completedAt,undefined);
  assert.ok(!(await client.request('/v1/channels/general/goal')).tasks.some(t=>t.id===idA));
  assert.equal(a.title,'第一张');
  assert.equal(a.status,'pending');
  assert.equal(a.description,'说明');
  assert.equal(a.ownerId,'codex');
  assert.deepEqual(a.blockedBy,[]);
  assert.equal(a.version,1);
  assert.ok(a.updatedAt>0);

  // Idempotency: same requestId + same body replays the same event; different body is a key reuse.
  const replay=await create({requestId:'ra',title:'  第一张  ',description:'  说明  ',ownerId:'codex'});
  assert.equal(replay.entityId,idA);
  assert.equal((await board()).filter(r=>r.id===idA).length,1);
  await fails(create({requestId:'ra',title:'另一张'}),409,'REQUEST_ID_REUSED');

  // CreateTask validation.
  await fails(create({requestId:'c1',title:'   '}),400,'INVALID');
  await fails(create({requestId:'c2',title:'x'.repeat(201)}),400,'INVALID');
  await fails(create({requestId:'c3',title:'坏\u0001标题'}),400,'INVALID');
  await fails(create({requestId:'c4',title:'长描述',description:'x'.repeat(4001)}),400,'INVALID');
  await fails(create({requestId:'c5',title:'自重复',blockedBy:[idA,idA]}),400,'INVALID');
  await fails(create({requestId:'c6',title:'缺依赖',blockedBy:['no-such-task']}),400,'INVALID');
  await fails(create({requestId:'c7',title:'太多依赖',blockedBy:Array.from({length:51},(_,i)=>'t'+i)}),400,'INVALID');
  // lab's team only has codex as an active member.
  await fails(create({requestId:'c8',title:'非成员',ownerId:'claude'}),400,'INVALID');
  await fails(create({requestId:'c9',title:'不存在',ownerId:'nobody'}),400,'INVALID');

  // B depends on A (still allowed while A is pending).
  const bEvent=await create({requestId:'rb',title:'第二张',blockedBy:[idA]});
  const idB=bEvent.entityId;
  let b=await row(idB);
  assert.deepEqual(b.blockedBy,[idA]);
  assert.equal(b.description??null,null);
  assert.equal(b.ownerId??null,null);
  assert.equal(b.status,'pending');

  // Assign: owner changes without touching version; only active members of the channel's team.
  const sB=b.updatedAt;
  const assigned=await assign(idB,{requestId:'as1',partnerId:'codex',expectedUpdatedAt:sB});
  assert.equal(assigned.kind,'collaborationChanged');
  assert.equal(assigned.entityId,idB);
  b=await row(idB);
  assert.equal(b.ownerId,'codex');
  assert.equal(b.version,1);
  const bumped=b.updatedAt;
  assert.ok(bumped>0);
  await fails(assign(idB,{requestId:'as2',partnerId:'claude',expectedUpdatedAt:bumped}),400,'INVALID');
  await fails(assign(idB,{requestId:'as3',partnerId:'codex',expectedUpdatedAt:bumped-1}),409,'REVISION_CONFLICT');
  // Replaying the first assign is idempotent (same requestId/body), even though the stamp moved.
  const assignReplay=await assign(idB,{requestId:'as1',partnerId:'codex',expectedUpdatedAt:sB});
  assert.equal(assignReplay.id,assigned.id);
  // Clear owner with null.
  await assign(idB,{requestId:'as4',partnerId:null,expectedUpdatedAt:bumped});
  b=await row(idB);
  assert.equal(b.ownerId??null,null);
  assert.ok(b.updatedAt>bumped);
  // Restore owner for later assertions.
  await assign(idB,{requestId:'as5',partnerId:'codex',expectedUpdatedAt:b.updatedAt});
  b=await row(idB);

  // SetStatus: completing with an incomplete dependency is a 409.
  await fails(status(idB,{requestId:'s1',status:'completed',expectedUpdatedAt:b.updatedAt}),409,'REVISION_CONFLICT');
  await fails(status(idA,{requestId:'s2',status:'done',expectedUpdatedAt:a.updatedAt}),400,'INVALID');
  // pending -> in_progress -> pending -> completed.
  a=await row(idA);
  const sA=a.updatedAt;
  const aProgress=await status(idA,{requestId:'sa1',status:'in_progress',expectedUpdatedAt:sA});
  assert.equal(aProgress.kind,'collaborationChanged');
  a=await row(idA);
  assert.equal(a.status,'in_progress');
  // Same-value transition succeeds and advances updatedAt.
  const firstStart=a.updatedAt;
  assert.equal((await progress()).startedAt,firstStart);
  await status(idA,{requestId:'sa1b',status:'in_progress',expectedUpdatedAt:a.updatedAt});
  a=await row(idA);
  await status(idA,{requestId:'sa2',status:'pending',expectedUpdatedAt:a.updatedAt});
  a=await row(idA);
  await status(idA,{requestId:'sa3',status:'completed',expectedUpdatedAt:a.updatedAt});
  a=await row(idA);
  assert.equal(a.status,'completed');
  assert.equal((await progress()).completedAt,a.updatedAt);
  // completed -> pending is rejected; completed -> in_progress reopens.
  await fails(status(idA,{requestId:'sa4',status:'pending',expectedUpdatedAt:a.updatedAt}),400,'INVALID');
  await status(idA,{requestId:'sa5',status:'in_progress',expectedUpdatedAt:a.updatedAt});
  a=await row(idA);
  assert.equal(a.status,'in_progress');
  const reopened=await progress();
  assert.equal(reopened.startedAt,firstStart);
  assert.equal(reopened.completedAt,undefined);
  assert.equal(reopened.batchId,initial.batchId);
  assert.equal(reopened.createdBy,'user');
  await status(idA,{requestId:'sa6',status:'completed',expectedUpdatedAt:a.updatedAt});
  a=await row(idA);
  assert.equal(a.status,'completed');
  // Replay an earlier status request: returns the original event instead of re-applying.
  const progressReplay=await status(idA,{requestId:'sa1',status:'in_progress',expectedUpdatedAt:sA});
  assert.equal(progressReplay.id,aProgress.id);
  assert.equal((await row(idA)).status,'completed');

  // B's dependency is complete now, so B can complete directly from pending.
  b=await row(idB);
  await status(idB,{requestId:'sb1',status:'completed',expectedUpdatedAt:b.updatedAt});
  b=await row(idB);
  assert.equal(b.status,'completed');
  await fails(status(idB,{requestId:'sb2',status:'in_progress',expectedUpdatedAt:b.updatedAt-1}),409,'REVISION_CONFLICT');

  // SetBlockedBy: validation, cycles and cross-channel rejection.
  const cEvent=await create({requestId:'rc',title:'第三张'});
  const idC=cEvent.entityId;
  const dEvent=await create({requestId:'rd',title:'第四张',blockedBy:[idC]});
  const idD=dEvent.entityId;
  const eEvent=await create({requestId:'re',title:'第五张',blockedBy:[idD]});
  const idE=eEvent.entityId;
  let c=await row(idC);
  await fails(blocked(idC,{requestId:'bc1',blockedBy:[idC],expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  await fails(blocked(idC,{requestId:'bc2',blockedBy:[idA,idA],expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  await fails(blocked(idC,{requestId:'bc3',blockedBy:['no-such'],expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  await fails(blocked(idC,{requestId:'bc4',blockedBy:Array.from({length:51},(_,i)=>'t'+i),expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  // Cycle: C -> D? D already depends on C, so letting C depend on D (or E) forms a loop.
  await fails(blocked(idC,{requestId:'bc5',blockedBy:[idD],expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  await fails(blocked(idC,{requestId:'bc6',blockedBy:[idE],expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  await fails(blocked(idC,{requestId:'bc7',blockedBy:[idC],expectedUpdatedAt:c.updatedAt-1}),409,'REVISION_CONFLICT');
  // Cross-channel: a task in the direct thread cannot be a dependency here.
  const direct=await post('/v1/channels/direct/tasks',{requestId:'rdir',title:'私聊任务',ownerId:'codex'});
  const idDirect=direct.entityId;
  assert.equal((await client.request('/v1/channels/direct/collaboration')).board.find(r=>r.id===idDirect).title,'私聊任务');
  await fails(blocked(idC,{requestId:'bc8',blockedBy:[idDirect],expectedUpdatedAt:c.updatedAt}),400,'INVALID');
  // A valid update keeps order and emits an event.
  const updated=await blocked(idC,{requestId:'bc9',blockedBy:[idA,idB],expectedUpdatedAt:c.updatedAt});
  assert.equal(updated.kind,'collaborationChanged');
  assert.equal(updated.entityId,idC);
  c=await row(idC);
  assert.deepEqual(c.blockedBy,[idA,idB]);
  // Removing dependencies works and breaks the chain so C can complete.
  await blocked(idC,{requestId:'bc10',blockedBy:[],expectedUpdatedAt:c.updatedAt});
  c=await row(idC);
  assert.deepEqual(c.blockedBy,[]);
  // A completed gate: F depends on G (both freshly pending); F cannot complete until G does.
  const gEvent=await create({requestId:'rg',title:'第六张'});
  const idG=gEvent.entityId;
  const fEvent=await create({requestId:'rf',title:'第七张',blockedBy:[idG]});
  const idF=fEvent.entityId;
  const f0=await row(idF);
  await fails(status(idF,{requestId:'sf1',status:'completed',expectedUpdatedAt:f0.updatedAt}),409,'REVISION_CONFLICT');
  // C itself is blocked by nothing, so it completes.
  await status(idC,{requestId:'sc1',status:'completed',expectedUpdatedAt:c.updatedAt});
  assert.equal((await row(idC)).status,'completed');
  const g0=await row(idG);
  await status(idG,{requestId:'sg1',status:'completed',expectedUpdatedAt:g0.updatedAt});
  await status(idF,{requestId:'sf2',status:'completed',expectedUpdatedAt:f0.updatedAt});
  assert.equal((await row(idF)).status,'completed');
  // Missing task ids are 404 for all actions.
  await fails(status('no-such-task',{requestId:'sx',status:'in_progress',expectedUpdatedAt:0}),404,'NOT_FOUND');
  await fails(blocked('no-such-task',{requestId:'bx',blockedBy:[],expectedUpdatedAt:0}),404,'NOT_FOUND');
  await fails(assign('no-such-task',{requestId:'ax',partnerId:null,expectedUpdatedAt:0}),404,'NOT_FOUND');

  // Legacy rows: raw status strings and dangling dependencies are mapped on read, never rewritten.
  const raw=new DatabaseSync(join(dir,'tellurion.sqlite'));
  try{
    raw.exec("PRAGMA busy_timeout=5000;");
    raw.exec("INSERT INTO task(id,channel_id,title,version,status,device_id) VALUES('legacy-1','lab','旧完成卡',1,'resolved','desktop');");
    raw.exec("INSERT INTO task(id,channel_id,title,version,status,device_id) VALUES('legacy-2','lab','旧进行卡',1,'doing','desktop');");
    raw.exec("INSERT INTO task(id,channel_id,title,version,status,device_id) VALUES('legacy-3','lab','旧待办卡',1,'todo','desktop');");
    raw.exec("UPDATE task SET blocked_by='[\"ghost-task\"]' WHERE id IN ('legacy-1','legacy-3');");
  } finally { raw.close(); }
  const legacy1=await row('legacy-1');
  assert.equal(legacy1.status,'completed');
  assert.deepEqual(legacy1.blockedBy,['ghost-task']);
  assert.equal(legacy1.description??null,null);
  assert.equal(legacy1.ownerId??null,null);
  assert.equal(legacy1.updatedAt,0);
  assert.equal((await row('legacy-2')).status,'in_progress');
  const legacy3=await row('legacy-3');
  assert.equal(legacy3.status,'pending');
  assert.deepEqual(legacy3.blockedBy,['ghost-task']);
  // A legacy pending card with a dangling dependency can still complete (dangling deps are ignored).
  await status('legacy-3',{requestId:'sl1',status:'completed',expectedUpdatedAt:0});
  assert.equal((await row('legacy-3')).status,'completed');
  const check=new DatabaseSync(join(dir,'tellurion.sqlite'),{readOnly:true});
  try{
    assert.equal(check.prepare("SELECT status FROM task WHERE id='legacy-1'").get().status,'resolved');
    assert.equal(check.prepare("SELECT count(*) AS n FROM task WHERE channel_id='lab'").get().n,10);
  } finally { check.close(); }
});
