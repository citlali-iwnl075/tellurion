import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {startLocal} from '../../protocol/local.mjs';
import {MEMORY_PROPOSAL_RULES,QUESTION_RULES,SUBMISSION_RULES,PEER_DISPATCH_RULES,TEAM_RULES,roomRecapFor} from '../../protocol/promptRules.mjs';
import {serviceExe} from './support/exe.mjs';

const BASE_INSTRUCTION = '请只用文字回复本轮消息，不运行命令、不访问文件、不调用工具。';

const root = fileURLToPath(new URL('../target/',import.meta.url));
const exe = serviceExe();

async function until(condition) {
  for(let i=0;i<200;i++) {
    if(await condition()) return;
    await delay(30);
  }
  assert.fail('Timed out waiting for local dispatch');
}

test('v5 upgrade, real dispatch to loopback, destination history and immutable usage brands', async t => {
  const dir = await mkdtemp(join(root,'custom-dispatch-'));
  let client, resume;
  const first = new Promise(resolve=>{resume=resolve;});
  const calls = [];
  const server = createServer(async (req,res)=>{
    let raw='';
    for await(const bytes of req) raw+=bytes;
    const index=calls.push({path:req.url,auth:req.headers.authorization,...JSON.parse(raw)});
    if(index===1) await first;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:'result-'+index},finish_reason:'stop'}],
      usage:{prompt_tokens:9,completion_tokens:5,prompt_tokens_details:{cached_tokens:2}}}));
  });
  t.after(async()=>{
    resume();
    await client?.stop();
    server.close();
    server.closeAllConnections();
    await rm(dir,{recursive:true,maxRetries:5,force:true});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const host='http://127.0.0.1:'+server.address().port;
  const baseUrl=host+'/one/v1';
  const db=new DatabaseSync(join(dir,'tellurion.sqlite'));
  try {
    for(let n=1;n<=5;n++) db.exec(await readFile(new URL('../migrations/00'+n+'.sql',import.meta.url),'utf8'));
    db.exec("PRAGMA application_id=0x54454c4c; PRAGMA user_version=5; INSERT INTO draft VALUES('general','desktop','before',1)");
  } finally { db.close(); }
  const start=async()=>{client=await startLocal(exe,dir,{providers:{}});return client.request;};
  let api=await start();
  assert.ok((await readdir(dir)).some(f=>f.startsWith('tellurion.sqlite.bak-v5-')));
  assert.equal((await api('/v1/channels/general/draft')).text,'before');
  const create={requestId:'create',name:'First',brand:'moonshot',baseUrl,
    models:['M','N'],defaultModel:'M',efforts:['low','high'],defaultEffort:'low'};
  const [p,...duplicates]=await Promise.all(Array.from({length:6},()=>api('/v1/partners','POST',create)));
  for(const duplicate of duplicates) assert.deepEqual(duplicate,p);
  assert.equal((await api('/v1/partners')).items.filter(x=>x.kind==='api').length,1);
  const partner='/v1/partners/'+p.id;
  const {team,directs}=await api('/v1/teams','POST',{requestId:'team',name:null,memberIds:[p.id],firstMessage:{text:'original'}});
  const room='/v1/channels/'+team.id+'/messages';
  const direct='/v1/channels/'+directs[0].id+'/messages';
  const waitReply=(path,n)=>until(async()=> (await api(path)).items.at(-1)?.text==='result-'+n);
  const send=async(path,n)=>{
    await api(path,'POST',{requestId:'send'+n,text:'q'+n,...(path===room?{recipientIds:[p.id]}:{})});
    await waitReply(path,n);
  };
  await until(()=>calls.length===1);
  await assert.rejects(api(partner,'PATCH',{requestId:'busy',expectedRevision:1,baseUrl:host+'/two/v1'}),{status:409});
  resume();
  await waitReply(room,1);
  const race=await Promise.allSettled(['a','b'].map(requestId=>api(partner,'PATCH',{requestId,expectedRevision:1,name:'Second'})));
  assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(race.find(r=>r.status==='rejected').reason.status,409);
  await send(room,2);
  await send(direct,3);
  // S382: only same-endpoint exchanges go into the personal history.
  assert.deepEqual(calls[1].messages.slice(1).map(m=>m.content),['original','result-1','q2']);
  assert.equal(calls[0].reasoning_effort,'low');
  await api(partner,'PATCH',{requestId:'move',expectedRevision:2,baseUrl:host+'/two/v1'});
  await send(room,4);
  await api(partner,'PATCH',{requestId:'back',expectedRevision:3,baseUrl});
  await client.stop();
  client=null;
  api=await start();
  await send(room,5);
  await send(direct,6);
  await api(partner,'PATCH',{requestId:'brand',expectedRevision:4,brand:'zhipu'});
  await send(room,7);
  await api('/v1/teams/'+team.teamId+'/overrides/'+p.id,'PUT',
    {requestId:'override',expectedRevision:0,model:'N',effort:'high'});
  await send(direct,8);
  // S112: team channels always get the memory-proposal sentence right after the team rules
  // (no memories exist in this test, so no memory book block); S126 adds the question-fence
  // sentence right after the proposal sentence; direct chats get neither.
  const teamCalls=new Set([0,1,3,4,6]);
  // S141: team calls also carry the room recap (messages before the current one) in the
  // system content. The partner was renamed to 'Second' by the race above, and the recap
  // uses the current display name.
  const author='Second';
  const pair=(text)=>({kind:'user',author:'用户',text});
  const reply=(n)=>({kind:'partner',author,text:'result-'+n});
  const recaps={
    0:[],
    1:[],
    3:[pair('original'),reply(1),pair('q2'),reply(2)],
    4:[pair('original'),reply(1),pair('q2'),reply(2),pair('q4'),reply(4)],
    6:[pair('original'),reply(1),pair('q2'),reply(2),pair('q4'),reply(4),pair('q5'),reply(5)],
  };
  for(const [i,call] of calls.entries()) {
    assert.equal(call.auth,undefined);
    assert.equal(call.path,(i===3?'/two':'/one')+'/v1/chat/completions');
    assert.equal(call.messages[0].role,'system');
    const parts=[BASE_INSTRUCTION,TEAM_RULES];
    if(teamCalls.has(i)) {
      parts.push(MEMORY_PROPOSAL_RULES,QUESTION_RULES,SUBMISSION_RULES,PEER_DISPATCH_RULES);
      const recap=roomRecapFor({job:'run',teamChannel:true,roomRecap:recaps[i]});
      if(recap) parts.push(recap);
    }
    assert.equal(call.messages[0].content,parts.join('\n\n'),'call '+i+(teamCalls.has(i)?' team':' direct'));
    if(i>=2) assert.deepEqual(call.messages.slice(1),[{role:'user',content:'q'+(i+1)}]);
  }
  assert.deepEqual([calls[7].model,calls[7].reasoning_effort],['N','high']);
  await api(partner,'DELETE',{requestId:'del',expectedRevision:5});
  await assert.rejects(api(direct,'POST',{requestId:'deleted',text:'never'}),{status:404});
  await assert.rejects(api(room,'POST',{requestId:'empty',text:'never'}),{status:404});
  const old=(await api(room)).items[1];
  assert.deepEqual([old.authorId,old.authorName,old.avatar],[p.id,'First','moonshot']);
  assert.equal((await api(direct)).items.length,6);
  const counts={};
  for(const row of (await api('/v1/usage/daily')).items) {
    assert.deepEqual([row.partnerId,row.teamId,row.billing],[p.id,team.teamId,'api']);
    assert.deepEqual([row.input,row.output,row.cacheRead],[9,5,2].map(v=>v*row.runs));
    const key=row.provider+'/'+row.model;
    counts[key]=(counts[key]??0)+row.runs;
  }
  assert.deepEqual(counts,{'moonshot/M':6,'zhipu/M':1,'zhipu/N':1});
  assert.equal(calls.length,8);
});
