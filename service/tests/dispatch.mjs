import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {parseReply,provide} from '../../protocol/providers.mjs';
import {serviceExe} from './support/exe.mjs';
import {DatabaseSync} from 'node:sqlite';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
const fake=String.raw`
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const arg=key=>process.argv[process.argv.indexOf(key)+1];
const agy=process.argv.includes('--input-format');
if(agy){
 if(process.env.AGY_CLI_DISABLE_AUTO_UPDATE!=='true')process.exit(7);
 const user=JSON.parse(raw);
 if(user.event!=='user' || arg('--input-format')!=='stream-json' || arg('--output-format')!=='stream-json'
   || arg('--mode')!=='plan' || !process.argv.includes('--sandbox') || !process.argv.includes('--disable-slash-commands')
   || process.argv.includes('-p') || process.argv.includes('--dangerously-skip-permissions'))process.exit(5);
 const deny=JSON.parse(arg('--settings')).permissions.deny;
 for(const action of ['command','mcp','read_file','write_file','read_url','execute_url'])if(!deny.includes(action+'(*)'))process.exit(6);
 raw=user.message.content;
}
const messages=JSON.parse(raw.slice(raw.indexOf('\n[')+1));
const text=messages.at(-1).content;
if(text==='pause')await new Promise(resolve=>setTimeout(resolve,8000));
const model=process.argv[process.argv.indexOf('--model')+1];
const reply=model+' '+text+' '+messages.length;
if(process.argv.includes('exec')){
 if(model==='gpt-6.3-astra' && !process.argv.includes('model_reasoning_effort="'+text+'"'))process.exit(4);
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}));
 console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,cached_input_tokens:2,output_tokens:4}}));
}else if(agy){
 if(text==='trust'){
  console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'workspace is not trusted'}}));
  process.exitCode=1;
 }else{
 console.log(JSON.stringify({event:'init',init:{model}}));
 console.log(JSON.stringify({event:'step_update',step_update:{text_delta:'ignore'}}));
 console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:reply,usage:{input_tokens:11,output_tokens:4,cache_read_tokens:2}}}));
 }
}else{
 if(arg('--effort')==='ultracode'){
  if(text==='unsupported'){
   console.error('This model does not support ultracode');
   process.exit(1);
  }
  if(text==='workflows'){
   console.log(JSON.stringify({is_error:true,result:'Ultracode requires workflows to be enabled'}));
   process.exitCode=1;
  }else console.log(JSON.stringify({result:reply}));
 }else{
 if(!process.argv.includes('high'))process.exit(3);
 console.log(JSON.stringify({result:reply,usage:{input_tokens:9,cache_read_input_tokens:2,output_tokens:4}}));
 }
}`;
async function poll(fn) {
 for(let i=0;i<240;i++){const v=await fn();if(v)return v;await wait(40);}
 throw Error('timed out waiting for dispatcher');
}
async function setup(t,config=true) {
 const dir=await mkdtemp(join(root,'dispatch-'));
 let client;
 t.after(async()=>{await client?.stop();await rm(dir,{recursive:true,maxRetries:5,force:true});});
 const path=join(dir,'stub.mjs');
 await writeFile(path,fake);
 const providers={claude:{path,model:'test',effort:'high'},codex:{path,model:'test'},gemini:{path,model:'gemini-4-neon'},deepseek:{apiKey:'fixture',model:'test'}};
 const start=async()=>{client=await startLocal(exe,dir,{demo:true,providers:config?providers:undefined});return client.request;};
 return {start,dir,stop:()=>client.stop()};
}
test('Antigravity sends one stdin event and uses only a successful terminal reply',async t=>{
 const {dir}=await setup(t);
 const cfg={path:join(dir,'stub.mjs'),model:'gemini-4-neon',effort:'high'};
 const job={partnerId:'gemini',history:[],text:'/effort\n下一行'};
 for(const [override,model] of [
  [{},'gemini-4-neon-high'],
  [{model:'gemini-4-hydrogen',effort:'xhigh'},'gemini-4-hydrogen-xhigh'],
  [{model:'gemini-4-carbon',effort:'xhigh'},'gemini-4-carbon-high'],
  [{model:'gemini-4-neon-medium',effort:'low'},'gemini-4-neon-low']
 ]){
  const reply=await provide({...job,...override},cfg,dir,AbortSignal.timeout(5000));
  assert.deepEqual(reply,{model,text:model+' '+job.text+' 1',input:11,output:4,cacheRead:2,billing:null});
 }
 // S202a: unknown ids pass through agyModel (user-added models); provideText's slug check still rejects unsafe ones.
 await assert.rejects(provide({...job,model:'bad model;rm'},cfg,dir),/BAD_MODEL/);
 await assert.rejects(provide({...job,text:'trust'},cfg,dir,AbortSignal.timeout(5000)),/TRUST_REQUIRED/);
 await assert.rejects(provide({...job,effort:'max'},cfg,dir),/BAD_EFFORT/);
 for(const result of [{status:'ERROR',response:'partial'},{response:'no status'},null]){
  assert.throws(()=>parseReply('gemini',JSON.stringify({event:'result',result})),/PROVIDER_FAILED/);
 }
 assert.throws(()=>parseReply('gemini',JSON.stringify({event:'result',result:{status:'ERROR',error:'untrusted workspace'}})),/TRUST_REQUIRED/);
});
test('DeepSeek passes each selected reasoning_effort without disabling low',async t=>{
 const bodies=[];
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  bodies.push(JSON.parse(init.body));
  return Response.json({choices:[{finish_reason:'stop',message:{content:'ok'}}]});
 });
 for(const effort of ['none','low','high','max']){
  await provide({partnerId:'deepseek',history:[],text:'test',effort},{apiKey:'fixture',model:'deepseek-flash'});
  assert.equal(bodies.at(-1).reasoning_effort,effort);
  assert.equal(bodies.at(-1).thinking,undefined);
 }
});
test('Claude ultracode reaches the CLI and exposes only a stable failure reason on unsupported models',async t=>{
 const {dir,start}=await setup(t);
 const cfg={path:join(dir,'stub.mjs'),model:'opus',effort:'ultracode'};
 const job={partnerId:'claude',history:[],text:'normal'};
 for(const model of ['opus','fable']){
  const answer=await provide({...job,model},cfg,dir,AbortSignal.timeout(5000));
  assert.equal(answer.text,model+' normal 1');
 }
 for(const partnerId of ['codex','deepseek','gemini']){
  await assert.rejects(provide({...job,partnerId,model:'gemini-4-neon'},cfg,dir),/BAD_EFFORT/);
 }
 await assert.rejects(provide({...job,text:'workflows'},cfg,dir,AbortSignal.timeout(5000)),/ULTRACODE_UNAVAILABLE/);
 const parse=data=>parseReply('claude',JSON.stringify(data),'opus','ultracode');
 assert.throws(()=>parse({is_error:true,result:'Workflows are disabled'}),/ULTRACODE_UNAVAILABLE/);
 assert.throws(()=>parse({is_error:true,result:'Login required'}),/PROVIDER_FAILED/);
 assert.equal(parse({result:'Workflows are disabled'}).text,'Workflows are disabled');
 const api=await start();
 await api('/v1/teams/home/overrides/claude','PUT',{requestId:'u1',model:'fable',effort:'ultracode',expectedRevision:0});
 await api('/v1/channels/general/messages','POST',{requestId:'u2',text:'unsupported',recipientIds:['claude']});
 const failure=await poll(async()=> (await api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude'&&a.phase==='failed'));
 assert.deepEqual(failure.steps,['provider.request','provider.ultracodeUnavailable']);
});
test('Codex defaults and Rust team overrides pass exact effort arguments to exec',async t=>{
 const {dir,start}=await setup(t);
 const path=join(dir,'stub.mjs');
 const model='gpt-6.3-astra';
 const api=await start();
 const override='/v1/teams/home/overrides/codex';
 let revision=0;
 for(const effort of ['max','ultra','persistent']){
  const job={partnerId:'codex',history:[],text:effort};
  const result=await provide(job,{model,effort,path},dir,AbortSignal.timeout(5000));
  assert.equal(result.text,model+' '+effort+' 1');
  await api(override,'PUT',{requestId:'cfg-'+effort,model,effort,expectedRevision:revision++});
  assert.equal((await api(override)).effort,effort);
  await api('/v1/channels/general/messages','POST',{requestId:'msg-'+effort,text:effort,recipientIds:['codex']});
  await poll(async()=> (await api('/v1/channels/general/messages')).items.some(
   m=>m.authorId==='codex' && m.text.startsWith(model+' '+effort+' ')));
 }
 for(const [partnerId,effort] of [['codex','invalid'],['claude','ultra'],['deepseek','persistent']]){
  await assert.rejects(provide({partnerId},{effort},dir,AbortSignal.timeout(1000)),/BAD_EFFORT/);
 }
});

test('named recipients, all four adapters, receipts, direct isolation, team edit and rollback',async t=>{
 const base=globalThis.fetch;
 let calls=0;
 t.mock.method(globalThis,'fetch',async(url,init)=>{
  if(!url.startsWith('https:'))return base(url,init);
  assert.equal(url,'https://api.deepseek.com/chat/completions');
  calls++;
  assert.equal(JSON.parse(init.body).messages.at(-1).content,'首次协作。第二句');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'API'}}],usage:{prompt_tokens:11,completion_tokens:4,prompt_cache_hit_tokens:2}});
 });
 const {start,stop}=await setup(t);
 const api=await start();
 const memberIds=['claude','codex','deepseek','gemini'];
 const payload={requestId:'create',name:null,memberIds,firstMessage:{text:'首次协作。第二句'}};
 await assert.rejects(api('/v1/teams','POST',{...payload,firstMessage:{text:'invalid',recipientIds:['unknown']}}),{status:404});
 assert.equal((await api('/v1/health')).seq,0);
 const created=await api('/v1/teams','POST',payload);
 const {team,directs,message}=created;
 assert.equal(team.name,'首次协作');
 assert.deepEqual(team.memberIds,memberIds);
 assert.equal(directs.length,4);
 assert.equal(message.text,payload.firstMessage.text);
 assert.deepEqual(await api('/v1/teams','POST',payload),created);
 await assert.rejects(api('/v1/teams','POST',{...payload,name:'changed'}),{status:409});
 const path='/v1/channels/'+team.id;
 const activities=()=>api(path+'/activities');
 await poll(async()=> (await activities()).every(a=>['completed','failed'].includes(a.phase)));
 assert.deepEqual((await activities()).map(a=>a.phase),memberIds.map(()=> 'completed'));
 assert.equal(calls,1);
 const rows=(await api(path+'/messages')).items;
 assert.deepEqual(rows.slice(1).map(m=>m.authorId).sort(),memberIds);
 assert.equal(rows.length,5);
 const usage=(await api('/v1/usage/daily')).items;
 assert.equal(usage.length,4);
 for (const u of usage) {
  assert.equal(u.teamId, team.teamId);
  if (u.partnerId === 'deepseek') assert.ok(['peak','offpeak'].includes(u.window));
  else assert.equal(u.window,null);
 }
 for(const u of usage)assert.deepEqual([u.input,u.output,u.cacheRead,u.runs],[11,4,2,1]);
 await api('/v1/teams/'+team.teamId+'/overrides/claude','PUT',{requestId:'model',model:'override',effort:'high',expectedRevision:0});
 const send={requestId:'target',text:'only',recipientIds:['claude']};
 await api(path+'/messages','POST',send);
 await api(path+'/messages','POST',send);
 const dm=directs.find(c=>c.partnerId==='claude');
 const direct='/v1/channels/'+dm.id+'/messages';
 await assert.rejects(api(direct,'POST',{...send,requestId:'bad-target'}),{status:400});
 await api(direct,'POST',{requestId:'direct',text:'@codex'});
 await api(direct,'POST',{requestId:'second',text:'second'});
 await poll(async()=> (await api(direct)).items.length===4);
 const replies=(await api(direct)).items.filter(m=>m.authorId==='claude');
 assert.deepEqual(replies.map(m=>m.text),['override @codex 1','override second 3']);
 // S382: include this partner’s first exchange once.
 assert.equal((await api(path+'/messages')).items.at(-1).text,'override only 3');
 const patch='/v1/teams/'+team.teamId;
 const changes={name:'changed',requestId:'rename',memberIds:['codex']};
 const smaller=await api(patch,'PATCH',changes);
 assert.deepEqual(await api(patch,'PATCH',changes),smaller);
 assert.equal(smaller.directs.length,1);
 assert.deepEqual(smaller.team.memberIds,['codex']);
 await assert.rejects(api(direct,'POST',{requestId:'hidden',text:'no'}),{status:404});
 const restored=await api(patch,'PATCH',{requestId:'restore',memberIds});
 assert.ok(restored.directs.some(c=>c.id===dm.id));
 assert.equal((await api(direct)).items.length,4);
 await stop();
 const restarted=await start();
 assert.deepEqual(await restarted('/v1/teams','POST',payload),created);
 assert.equal(calls,1);
});
test('interrupt a running request, reject late output, and fail closed on invalid config',async t=>{
 const {start}=await setup(t);
 const api=await start();
 const path='/v1/channels/direct';
 await api(path+'/messages','POST',{requestId:'slow',text:'pause'});
 const a=await poll(async()=>{const a=await api(path+'/activity');return a.phase==='running'&&a.steps.length&&a;});
 const stop='/v1/runs/'+a.runId+'/interrupt';
 assert.equal((await api(stop,'POST')).phase,'interrupted');
 await assert.rejects(api('/v1/internal/runs/'+a.runId,'POST',{phase:'completed',steps:a.steps,text:'late'}),{status:409});
 assert.equal((await api(path+'/messages')).items.length,1);
 await api('/v1/teams/home/overrides/codex','PUT',{model:'-bad',effort:null,requestId:'cfg',expectedRevision:0});
 await api(path+'/messages','POST',{requestId:'bad',text:'not sent'});
 await poll(async()=> (await api(path+'/activity')).phase==='failed');
 assert.equal((await api(path+'/messages')).items.length,2);
 assert.deepEqual((await api('/v1/usage/daily')).items,[]);
});

test('answer, dismiss and archive cards are isolated from permissions and history',async t=>{
 const {start,stop,dir}=await setup(t,false);
 await start();await stop();
 const db=new DatabaseSync(join(dir,'tellurion.sqlite'));
 try{
  db.exec(`INSERT INTO question(id,channel_id,partner_id,body,state,reply) VALUES('q','general','codex','question','open',NULL);
    INSERT INTO imported_card VALUES('q2','general','claude','ask','archived','open',1);
    INSERT INTO imported_card VALUES('s','general','claude','summary','summary','done',1);`);
 }finally{db.close();}
 const api=await start();
 const path='/v1/channels/general/collaboration';
 assert.equal((await api(path)).questions.length,1);
 const body={requestId:'answer',reply:'yes'};
 const ask='/v1/questions/q/answer';
 await assert.rejects(api(ask,'POST',{requestId:'missing'}),{status:400});
 const sent=await api(ask,'POST',body);
 assert.equal(sent.kind,'collaborationChanged');
 assert.deepEqual(await api(ask,'POST',body),sent);
 await assert.rejects(api(ask,'POST',{requestId:'other',reply:null}),{status:409});
 await assert.rejects(api('/v1/questions/s/answer','POST',{requestId:'summary',reply:null}),{status:404});
 await api('/v1/questions/q2/answer','POST',{requestId:'dismiss',reply:null});
 const panel=await api(path);
 assert.equal(panel.questions.length,0);
 assert.equal(panel.cards.find(c=>c.id==='q2').state,'dismissed');
 assert.equal(panel.cards.length,2);
 // S126: answering with a reply writes one user message (no quote: the seeded question has no
 // source), addresses only codex and queues codex's run; events: message, activity, question
 // answer and the dismissed imported card (4 total). Dismissing sends nothing.
 assert.equal(panel.seq,4);
 const items=(await api('/v1/channels/general/messages')).items;
 assert.equal(items.length,1);
 assert.equal(items[0].text,'yes');
 assert.equal(items[0].replyTo ?? null,null);
 const lanes=await api('/v1/channels/general/activities');
 const codex=lanes.find(l=>l.partnerId==='codex');
 assert.equal(codex.phase,'queued');
 assert.equal(codex.messageId,items[0].id);
 assert.equal(lanes.filter(l=>l.partnerId!=='codex').every(l=>l.phase==='idle'),true);
});
test('starting a dispatcher submits recent queued text exactly once',async t=>{
 const {start,stop,dir}=await setup(t,false);
 const api=await start();
 await api('/v1/channels/direct/messages','POST',{requestId:'offline',text:'offline'});
 await stop();
 const path=join(dir,'stub.mjs');
 const live=await startLocal(exe,dir,{providers:{codex:{path}}});
 try{
   await poll(async()=>(await live.request('/v1/channels/direct/activity')).phase==='completed');
   const msgs=(await live.request('/v1/channels/direct/messages')).items;
   assert.equal(msgs.length,2);
   assert.match(msgs[1].text,/offline/);
   assert.equal((await live.request('/v1/channels/direct/activity')).queued,0);
 }finally{await live.stop();}
});
test('prioritize promotes a queued run behind the run in flight without interrupting it',async t=>{
 const holdStub=String.raw`
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const messages=JSON.parse(raw.slice(raw.indexOf('\n[')+1));
const text=messages.at(-1).content;
if(text==='hold')await new Promise(resolve=>setTimeout(resolve,4000));
const reply='reply '+text+' '+messages.length;
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}));
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,cached_input_tokens:2,output_tokens:4}}));
`;
 const {dir,start}=await setup(t);
 await writeFile(join(dir,'stub.mjs'),holdStub);
 const api=await start();
 const path='/v1/channels/direct';
 await api(path+'/messages','POST',{requestId:'hold',text:'hold'});
 const running=await poll(async()=>{const a=await api(path+'/activity');return a.phase==='running'&&a.runId&&a;});
 await api(path+'/messages','POST',{requestId:'second',text:'second'});
 await api(path+'/messages','POST',{requestId:'third',text:'third'});
 const queued=await api(path+'/activity');
 assert.equal(queued.phase,'running');
 assert.equal(queued.runId,running.runId);
 assert.equal(queued.queued,2);
 assert.equal(queued.queue.length,2);
 const [q1,q2]=queued.queue;
 assert.deepEqual(Object.keys(q1).sort(),['channelSeq','messageId','runId']);
 assert.ok(q1.channelSeq<q2.channelSeq);
 assert.ok(q1.runId!==q2.runId);

 // Unknown run is 404; the run in flight is 409 and stays running.
 await assert.rejects(api('/v1/runs/no-such-run/prioritize','POST'),{status:404});
 await assert.rejects(api('/v1/runs/'+running.runId+'/prioritize','POST'),{status:409});

 // Promote the last queued message: the running run is untouched, the queue order flips.
 const promoted=await api('/v1/runs/'+q2.runId+'/prioritize','POST');
 assert.equal(promoted.runId,running.runId);
 assert.equal(promoted.phase,'running');
 assert.deepEqual(promoted.queue,[q2,q1]);
 // Repeating on the head succeeds without changing anything.
 const again=await api('/v1/runs/'+q2.runId+'/prioritize','POST');
 assert.deepEqual(again.queue,[q2,q1]);
 assert.equal(again.runId,running.runId);

 // The reply order proves the dispatcher ran hold, then the promoted message, then the rest.
 await poll(async()=> (await api(path+'/messages')).items.length===6);
 const replies=(await api(path+'/messages')).items.filter(m=>m.authorId==='codex').map(m=>m.text);
 assert.equal(replies.length,3);
 assert.match(replies[0],/^reply hold /);
 assert.match(replies[1],/^reply third /);
 assert.match(replies[2],/^reply second /);
 assert.equal((await api(path+'/activity')).queue.length,0);
 await assert.rejects(api('/v1/runs/'+q1.runId+'/prioritize','POST'),{status:409});
 await assert.rejects(api('/v1/runs/'+running.runId+'/prioritize','POST'),{status:409});
});

const inspectStub=String.raw`
let raw='';
for await(const chunk of process.stdin)raw+=chunk;
const cut=raw.indexOf('\n[');
const prompt=raw.slice(0,cut);
const messages=JSON.parse(raw.slice(cut+1));
const text=messages.at(-1).content;
const info={
 text,
 count:messages.length,
 base:prompt.startsWith('请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。'),
 rules:prompt.includes('【团队守则】'),
 lang:prompt.includes('用用户这一轮讯息的语言回复；用户明确指定语言时照做'),
 fixedLang:/请用中文|请使用中文|用中文回复|用英文回复|respond in Chinese|respond in English/.test(prompt),
 nick:(prompt.match(/你在这个团队里叫「([^」]+)」/)||[])[1]||null,
 trunc:prompt.includes('（你只看得到最近几轮对话，更早的内容没有给你。不确定的地方直说，不要补写没看到的细节。）'),
};
const reply='INSPECT'+JSON.stringify(info);
if(process.argv.includes('exec')){
 console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:reply}}));
 console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:9,output_tokens:4}}));
}else{
 console.log(JSON.stringify({result:reply,usage:{input_tokens:9,output_tokens:4}}));
}
`;
async function inspectSetup(t) {
 const {dir,start}=await setup(t);
 await writeFile(join(dir,'stub.mjs'),inspectStub);
 return start();
}
test('team prompt rules follow the current message and the nickname line appears only when set',async t=>{
 const api=await inspectSetup(t);
 const created=await api('/v1/teams','POST',{
  requestId:'create',name:null,memberIds:['claude'],firstMessage:{text:'你好'},
 });
 const room='/v1/channels/'+created.team.id+'/messages';
 const replyFor=text=>poll(async()=>{
  const items=(await api(room)).items;
  const found=items.filter(m=>m.authorId==='claude'&&m.text.startsWith('INSPECT')).at(-1);
  if(!found)return false;
  const info=JSON.parse(found.text.slice(7));
  return info.text===text?info:false;
 });
 const first=await replyFor('你好');
 assert.deepEqual(first,{
  text:'你好',count:1,base:true,rules:true,lang:true,fixedLang:false,nick:null,trunc:false,
 });
 // Same rules for an English follow-up: the rule tracks the current message instead of a pinned language.
 await api(room,'POST',{requestId:'en',text:'hello there',recipientIds:['claude']});
 const second=await replyFor('hello there');
 // S382: include this partner’s first exchange once.
 assert.equal(second.count,3);
 assert.equal(second.base,true);
 assert.equal(second.rules,true);
 assert.equal(second.lang,true);
 assert.equal(second.fixedLang,false);
 assert.equal(second.nick,null);
 assert.equal(second.trunc,false);
 await api('/v1/teams/'+created.team.teamId+'/members/claude/nickname','PUT',{requestId:'nick',nickname:' 小克 '});
 await api(room,'POST',{requestId:'zh2',text:'再说一次',recipientIds:['claude']});
 const third=await replyFor('再说一次');
 assert.equal(third.nick,'小克');
 assert.equal(third.rules,true);
 assert.equal(third.trunc,false);
 await api('/v1/teams/'+created.team.teamId+'/members/claude/nickname','PUT',{requestId:'clear',nickname:null});
 await api(room,'POST',{requestId:'zh3',text:'最后一次',recipientIds:['claude']});
 const fourth=await replyFor('最后一次');
 assert.equal(fourth.nick,null);
 assert.equal(fourth.rules,true);
});
test('private chat keeps the old history window: truncation notice appears only when it overflows',async t=>{
 const api=await inspectSetup(t);
 const room='/v1/channels/direct/messages';
 const replyFor=text=>poll(async()=>{
  const items=(await api(room)).items;
  const found=items.filter(m=>m.authorId==='codex'&&m.text.startsWith('INSPECT')).at(-1);
  if(!found)return false;
  const info=JSON.parse(found.text.slice(7));
  return info.text===text?info:false;
 });
 await api(room,'POST',{requestId:'m1',text:'m1'});
 let info=await replyFor('m1');
 assert.equal(info.trunc,false);
 assert.equal(info.count,1);
 for(let n=2;n<=9;n++){
  await api(room,'POST',{requestId:'m'+n,text:'m'+n});
  info=await replyFor('m'+n);
  assert.equal(info.trunc,false,'m'+n+' has at most eight exchanges');
  assert.equal(info.count,2*(n-1)+1);
 }
 await api(room,'POST',{requestId:'m10',text:'m10'});
 info=await replyFor('m10');
 assert.equal(info.trunc,true);
 assert.equal(info.count,17);
 assert.equal(info.rules,true);
});
