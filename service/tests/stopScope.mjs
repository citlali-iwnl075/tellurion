// S410a: 用户按停 / 停团队 / 停派工链之后的派工范围（只写真服务测试，不改产品代码）。
// 每条起隔离服务：临时资料夹 + demo 资料 + 假 provider，不碰正式库、不叫真 CLI。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {serviceExe} from './support/exe.mjs';
import {boot} from './support/manualDispatch.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();

// 假 provider（claude 与 codex 共用一个 stub，绝不叫真 CLI）：
// - 最后一句以 SLOW 开头 → 睡 9 秒，让测试有机会在它奔跑时按停；
// - codex 最后一句含 B2A → 2.5 秒后回「@Claude 接力」，服务会当成点名派工给 claude。
const FAKE=String.raw`
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const messages=JSON.parse(raw.slice(raw.indexOf('\n[')+1));
const text=String(messages.at(-1).content||'');
const codex=process.argv.includes('exec');
const finish=(reply)=>{
  if(codex){
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}));
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,cached_input_tokens:2,output_tokens:4}}));
  }else{
    if(!process.argv.includes('high'))process.exit(3);
    console.log(JSON.stringify({result:reply,usage:{input_tokens:9,cache_read_input_tokens:2,output_tokens:4}}));
  }
};
if(codex&&text.includes('B2A')){
  await new Promise(resolve=>setTimeout(resolve,2500));
  finish('@Claude 接力');
}else{
  if(text.trimStart().startsWith('SLOW'))await new Promise(resolve=>setTimeout(resolve,9000));
  finish((codex?'codex':'claude')+' '+text+' '+messages.length);
}`;

// 真派工循环（和 stop.mjs 一样）：服务自己做认领与跑，providers 是假 CLI。
async function real(t){
  const dir=await mkdtemp(join(root,'stopscope-'));
  const stub=join(dir,'fake.mjs');
  await writeFile(stub,FAKE);
  const local=await startLocal(exe,dir,{demo:true,providers:{
    claude:{path:stub,model:'test',effort:'high'},
    codex:{path:stub,model:'test'},
    allowPeerMentions:async()=>true,
  }});
  t.after(async()=>{
    await local.stop();
    await wait(200);
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  });
  return local.request;
}
// 手动认领（和 dispatch.mjs 一样）：测试自己 /v1/internal/claim 与回报，派工工具由测试直接打 /v1/internal/team/send。
async function manual(t){
  const dir=await mkdtemp(join(root,'stopscope-'));
  const {api,stop}=await boot(dir,{demo:true});
  t.after(async()=>{
    await stop();
    await wait(200);
    await rm(dir,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  });
  return api;
}

const sendUser=(api,text,recipients,requestId)=>{
  return api('/v1/channels/general/messages','POST',{requestId,text,recipientIds:recipients});
};
async function laneOf(api,partner,channel='general'){
  const list=await api(`/v1/channels/${channel}/activities`);
  return list.find(a=>a.partnerId===partner);
}
async function waitLane(api,partner,pred,label,channel='general',ms=30000){
  const started=Date.now();
  while(Date.now()-started<ms){
    const a=await laneOf(api,partner,channel);
    if(a&&pred(a))return a;
    await wait(50);
  }
  const last=await laneOf(api,partner,channel);
  throw new Error('等不到伙伴 '+partner+' 的状态（'+label+'）：'+(last?JSON.stringify(last):'没有这条 activity'));
}
async function messages(api,channel='general'){
  return (await api(`/v1/channels/${channel}/messages`)).items;
}
async function claim(api){
  const job=await api('/v1/internal/claim','POST',{});
  assert.ok(job&&job.runId,'应该认领到一件工作');
  return job;
}
const finishRun=(api,runId,text='完成')=>{
  return api(`/v1/internal/runs/${runId}`,'POST',{phase:'completed',steps:[],text});
};
const teamSend=(api,input)=>{
  return api('/v1/internal/team/send','POST',input);
};
// 原本派工的伙伴有没有收到通知：系统消息的 peer.reportTo 或 peer.to 里有它。
function noticesFor(msgs,partner){
  return msgs.filter(m=>m.authorId==='system'&&m.peer&&(
    (m.peer.reportTo||[]).includes(partner)||(m.peer.to||[]).includes(partner)
  ));
}

// 1. A 正在跑，用户按停 A；之后 B 派工给 A，A 照常开工并完成，中间没有任何用户消息。
test('1. 用户停掉正在跑的 A 之后，B 派工给 A，A 照常开工并完成（中间没有用户消息）',async (t)=>{
  const api=await real(t);
  // 同一则用户消息同时交给 A（claude，慢跑）与 B（codex，稍后回「@Claude 接力」）。
  await sendUser(api,'SLOW B2A',['claude','codex'],'scope-1-1');
  const first=await waitLane(api,'claude',(x)=>x.phase==='running'&&x.runId,'A 开始跑');
  await waitLane(api,'codex',(x)=>x.phase==='running'&&x.runId,'B 开始跑');
  const stopped=await api(`/v1/runs/${first.runId}/interrupt`,'POST');
  assert.equal(stopped.phase,'interrupted','A 要被用户停掉');
  // B 还没跑完；它回「@Claude 接力」之后，A 应该重新开工并跑完这一件。
  const second=await waitLane(api,'claude',(x)=>x.phase==='completed'&&x.runId!==first.runId,'A 被 B 派工后跑完');
  assert.ok(second.runId&&second.runId!==first.runId);
  const msgs=await messages(api);
  assert.equal(msgs.filter(m=>m.authorId==='owner').length,1,'中间不应再出现用户消息');
  assert.ok(msgs.some(m=>m.authorId==='claude'),'A 要照常开工并回出结果');
});

// 2a. 同上，但派工来自「自动挑人」（Target::Auto）。
test('2a. 用户停掉 A 之后，「自动挑人」（Target::Auto）派的工，A 照常开工并完成',async (t)=>{
  const api=await manual(t);
  // A = deepseek（demo 里唯一直接够额度的 API 伙伴，自动挑人会挑到它）。
  await sendUser(api,'先跑一件',['deepseek'],'scope-2a-1');
  const a=await claim(api);
  assert.equal(a.partnerId,'deepseek');
  const stopped=await api(`/v1/runs/${a.runId}/interrupt`,'POST');
  assert.equal(stopped.phase,'interrupted');
  // B = codex：让它跑起来当派工者。
  await sendUser(api,'派一件给自动挑人',['codex'],'scope-2a-2');
  const b=await claim(api);
  assert.equal(b.partnerId,'codex');
  const sent=await teamSend(api,{runId:b.runId,channelId:'general',partnerId:'codex',to:'auto',message:'自动派的活'});
  assert.ok(!sent.error,'自动挑人不应被拒：'+JSON.stringify(sent));
  assert.equal(sent.queued.find(q=>q.partnerId==='deepseek')?.partnerId,'deepseek','自动挑人要挑到刚被停过的 A');
  const job=await claim(api);
  assert.equal(job.partnerId,'deepseek','A 要照常开工');
  const done=await finishRun(api,job.runId);
  assert.equal(done.phase,'completed');
  const msgs=await messages(api);
  assert.ok(msgs.some(m=>m.authorId==='deepseek'),'A 要照常完成并留下回应');
});

// 2b. 同上，但派工来自目标板自动分配。
test('2b. 用户停掉 A 之后，目标板自动分配的任务，A 照常开工并完成',async (t)=>{
  const api=await manual(t);
  await sendUser(api,'先跑一件',['deepseek'],'scope-2b-1');
  const a=await claim(api);
  assert.equal(a.partnerId,'deepseek');
  const stopped=await api(`/v1/runs/${a.runId}/interrupt`,'POST');
  assert.equal(stopped.phase,'interrupted');
  // 目标板开自动分配，再放一件任务进去（放任务会触发自动分配）。
  await api('/v1/channels/general/goal','POST',{goalTitle:'S410a 目标',autopilot:true});
  await api('/v1/channels/general/tasks','POST',{requestId:'scope-2b-task',title:'自动分配的活'});
  const job=await claim(api);
  assert.equal(job.partnerId,'deepseek','A 要接住目标板自动分配的任务');
  assert.equal(job.kind,'goal_task');
  const done=await finishRun(api,job.runId);
  // 目标板任务跑完后不贴文字回频道，完成后流程会立刻接下一件；认到新的 runId 就代表原来那件已经结掉。
  assert.notEqual(done.runId,job.runId,'A 要照常把目标板自动分配的那件跑完');
  assert.equal(done.partnerId,'deepseek');
});

// 3. A 有一件在跑、一件排队，只停正在跑的那一件：预期只停当下那一件，排队的照跑。
test('3. A 有一件在跑、一件排队，只停正在跑的那一件，排队的照跑',async (t)=>{
  const api=await real(t);
  await sendUser(api,'SLOW 1',['claude'],'scope-3-1');
  const first=await waitLane(api,'claude',(x)=>x.phase==='running'&&x.runId,'第一件在跑');
  await sendUser(api,'second 2',['claude'],'scope-3-2');
  await waitLane(api,'claude',(x)=>x.queued>=1,'第二件在排队');
  await api(`/v1/runs/${first.runId}/interrupt`,'POST');
  // 预期：排队的那件接着跑完，结果留在频道里。
  const second=await waitLane(api,'claude',(x)=>x.phase==='completed'&&x.runId!==first.runId,'排队的第二件跑完','general',6000);
  assert.ok(second.runId&&second.runId!==first.runId);
  const msgs=await messages(api);
  assert.ok(msgs.some(m=>m.authorId==='claude'&&m.text.includes('second 2')),'排队的第二件要跑出结果');
});

test('3b. 取消中间的排队项保留队首和之后的工作，取消可重试',async t=>{
  const api=await manual(t);
  await sendUser(api,'第一件',['claude'],'scope-3b-1');
  const first=await claim(api);
  const second=await sendUser(api,'第二件',['claude'],'scope-3b-2');
  const third=await sendUser(api,'第三件',['claude'],'scope-3b-3');
  const [mid,last]=(await laneOf(api,'claude')).queue;
  for(let i=0;i<2;i++){
    const lane=await api(`/v1/runs/${mid.runId}/interrupt`,'POST');
    assert.equal(lane.phase,'running');
    assert.equal(lane.runId,first.runId);
    assert.deepEqual(lane.queue,[last]);
    assert.deepEqual(lane.interruptions,[{runId:mid.runId,messageId:second.message.id,steps:['interrupted.user']}]);
  }
  await finishRun(api,first.runId);
  const job=await claim(api);
  assert.equal(job.runId,last.runId);
  assert.equal(last.messageId,third.message.id);
  await api('/v1/channels/general/messages','POST',{
    requestId:'scope-3b-resume',text:'接着做',recipientIds:['claude'],replyToId:second.message.id,
  });
  const after=await laneOf(api,'claude');
  assert.deepEqual(after.interruptions??[],[]);
  assert.equal(after.runId,last.runId);
  assert.equal(after.queued,1);
});

// 4. 停整个团队后，B 再派工给 A，A 要能开工。
test('4. 停整个团队之后，B 再派工给 A，A 能开工并完成',async (t)=>{
  const api=await real(t);
  await sendUser(api,'SLOW team',['claude'],'scope-4-1');
  const first=await waitLane(api,'claude',(x)=>x.phase==='running'&&x.runId,'A 开始跑');
  await api('/v1/teams/home/stop','POST');
  await waitLane(api,'claude',(x)=>x.phase==='interrupted','停团队后 A 停下');
  // 用户另外让 B 派工给 A；B 回「@Claude 接力」，A 要能重新开工。
  await sendUser(api,'B2A team',['codex'],'scope-4-2');
  const second=await waitLane(api,'claude',(x)=>x.phase==='completed'&&x.runId!==first.runId,'A 被 B 派工后跑完');
  assert.ok(second.runId&&second.runId!==first.runId);
  const msgs=await messages(api);
  assert.ok(msgs.some(m=>m.authorId==='claude'),'A 要照常开工并回出结果');
});

// 5. 停一条派工链后：在旧链里继续派会得到什么错误码；开一条新链要能正常派。
test('5. 停一条派工链后：旧链里再派要被明确拒绝，开一条新链能正常派',async (t)=>{
  const api=await manual(t);
  await sendUser(api,'开链',['codex'],'scope-5-1');
  const b=await claim(api);
  assert.equal(b.partnerId,'codex');
  const first=await teamSend(api,{runId:b.runId,channelId:'general',partnerId:'codex',to:'claude',message:'旧链第一派'});
  assert.ok(!first.error,'旧链第一派应排队：'+JSON.stringify(first));
  const listed=await api('/v1/channels/general/chains/active');
  const chain=listed.chains.find((c)=>c.chainId);
  assert.ok(chain,'应该有进行中的派工链');
  const stopped=await api(`/v1/channels/general/chains/${chain.chainId}/stop`,'POST');
  assert.equal(stopped.chainId,chain.chainId);
  // 旧链的原派工人收到明确原因，新链不受影响。
  const again=await teamSend(api,{runId:b.runId,channelId:'general',partnerId:'codex',to:'claude',message:'旧链第二派'});
  assert.equal(again.error,'CHAIN_STOPPED');
  assert.equal(again.status,409);
  // 开一条新链：正常派、正常跑完。
  await sendUser(api,'开新链',['codex'],'scope-5-2');
  const b2=await claim(api);
  assert.equal(b2.partnerId,'codex');
  const fresh=await teamSend(api,{runId:b2.runId,channelId:'general',partnerId:'codex',to:'claude',message:'新链派工'});
  assert.ok(!fresh.error,'新链应能正常派：'+JSON.stringify(fresh));
  assert.equal(fresh.queued[0].partnerId,'claude');
  const c=await claim(api);
  assert.equal(c.partnerId,'claude');
  await finishRun(api,c.runId,'新链完成');
  const msgs=await messages(api);
  assert.ok(msgs.some(m=>m.authorId==='claude'&&m.text==='新链完成'),'新链要能正常跑完');
});

// 6a. 排队中的工作被停团队清掉时，原本派工的伙伴有没有收到通知。
test('6a. 停团队清掉排队的工作时，原本派工的伙伴要收到通知',async (t)=>{
  const api=await manual(t);
  // claude 先跑一件占住 lane，让 B 派来的活排在它后面。
  await sendUser(api,'claude占线',['claude'],'scope-6a-1');
  const a=await claim(api);
  assert.equal(a.partnerId,'claude');
  await sendUser(api,'codex派工',['codex'],'scope-6a-2');
  const b=await claim(api);
  assert.equal(b.partnerId,'codex');
  const sent=await teamSend(api,{runId:b.runId,channelId:'general',partnerId:'codex',to:'claude',message:'排队活'});
  assert.ok(!sent.error,'排队活应排进 claude 的 lane：'+JSON.stringify(sent));
  await api('/v1/teams/home/stop','POST');
  const msgs=await messages(api);
  const notices=noticesFor(msgs,'codex');
  assert.equal(notices.length,1);
  assert.match(notices[0].text,/用户已停止.*未执行.*频道消息 #\d+/);
  const lane=await laneOf(api,'claude');
  assert.equal(lane.queued,0);
  assert.equal(lane.interruptions.length,1);
  assert.deepEqual(lane.interruptions[0].steps,['interrupted.team']);
  assert.equal(lane.phase,'interrupted');
  assert.equal(await api('/v1/internal/claim','POST',{}),null,'通知不能再唤醒派工人');
});

// 6b. 排队中的工作被停链清掉时，原本派工的伙伴有没有收到通知。
test('6b. 停链清掉排队的工作时，原本派工的伙伴要收到通知',async (t)=>{
  const api=await manual(t);
  await sendUser(api,'claude占线',['claude'],'scope-6b-1');
  const a=await claim(api);
  assert.equal(a.partnerId,'claude');
  await sendUser(api,'codex派工',['codex'],'scope-6b-2');
  const b=await claim(api);
  assert.equal(b.partnerId,'codex');
  const sent=await teamSend(api,{runId:b.runId,channelId:'general',partnerId:'codex',to:'claude',message:'排队活'});
  assert.ok(!sent.error,'排队活应排进 claude 的 lane：'+JSON.stringify(sent));
  const listed=await api('/v1/channels/general/chains/active');
  // 第一条链属于正在工作的 Claude。只停 Codex 派出的第二条链。
  const waiting=(await laneOf(api,'claude')).queue[0];
  const source=(await messages(api)).find(m=>m.id===waiting.messageId);
  const chain=listed.chains.find(c=>c.chainId===source.peer.chainId);
  assert.ok(chain,'应该有进行中的派工链');
  await api(`/v1/channels/general/chains/${chain.chainId}/stop`,'POST');
  const msgs=await messages(api);
  const notices=noticesFor(msgs,'codex');
  assert.equal(notices.length,1);
  assert.match(notices[0].text,/用户已停止.*未执行.*频道消息 #\d+/);
  const lane=await laneOf(api,'claude');
  assert.equal(lane.queued,0);
  assert.equal(lane.interruptions.length,1);
  assert.deepEqual(lane.interruptions[0].steps,['interrupted.chain']);
  assert.equal(lane.phase,'running');
  assert.equal(await api('/v1/internal/claim','POST',{}),null,'通知不能再唤醒派工人');
});

// 7a. 连按两次停之后，A 之后仍可被派进去。
test('7a. 连按两次停之后，A 之后仍可被派进去',async (t)=>{
  const api=await real(t);
  await sendUser(api,'SLOW twice',['claude'],'scope-7a-1');
  const first=await waitLane(api,'claude',(x)=>x.phase==='running'&&x.runId,'A 开始跑');
  const [r1,r2]=await Promise.all([
    api(`/v1/runs/${first.runId}/interrupt`,'POST'),
    api(`/v1/runs/${first.runId}/interrupt`,'POST'),
  ]);
  assert.equal(r1.phase,'interrupted');
  assert.equal(r2.phase,'interrupted','连按两次停应幂等，不报错');
  await sendUser(api,'B2A twice',['codex'],'scope-7a-2');
  const second=await waitLane(api,'claude',(x)=>x.phase==='completed'&&x.runId!==first.runId,'A 被 B 派工后跑完');
  assert.ok(second.runId&&second.runId!==first.runId);
  const msgs=await messages(api);
  assert.ok(msgs.some(m=>m.authorId==='claude'),'A 要照常开工并回出结果');
});

// 7b. 停的瞬间刚好完成（对已完成的那件按停）之后，A 之后仍可被派进去。
test('7b. 停的瞬间刚好完成之后，A 之后仍可被派进去',async (t)=>{
  const api=await real(t);
  await sendUser(api,'FAST one',['claude'],'scope-7b-1');
  const done=await waitLane(api,'claude',(x)=>x.phase==='completed'&&x.runId,'A 已跑完');
  // 按停慢了一拍，正好落在完成之后：只该回冲突，不能坏掉背后的状态。
  let raced=null;
  try{
    raced=await api(`/v1/runs/${done.runId}/interrupt`,'POST');
  }catch(err){
    raced={error:err.message,status:err.status};
  }
  assert.equal(raced.status,409,'完成后再按停应回 409 冲突');
  assert.equal(raced.error||raced.code,'REVISION_CONFLICT');
  await sendUser(api,'B2A race',['codex'],'scope-7b-2');
  const second=await waitLane(api,'claude',(x)=>x.phase==='completed'&&x.runId!==done.runId,'A 被 B 派工后跑完');
  assert.ok(second.runId&&second.runId!==done.runId);
  const msgs=await messages(api);
  assert.ok(msgs.filter(m=>m.authorId==='claude').length>=2,'A 的第一件与 B 派来的新一件都要有结果');
});
