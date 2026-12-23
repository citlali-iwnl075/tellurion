import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { provide } from '../../protocol/providers.mjs';
import { startDispatch } from '../../protocol/dispatch.mjs';

const partner = {
  id:'custom-test',kind:'api',brand:'moonshot',baseUrl:'https://example.org/prefix/v1/',
  models:['test','vendor/model:latest'],model:'test',efforts:['low','high','max'],effort:'high',
};
const job = {
  runId:'r',partnerId:partner.id,channelId:'c',text:'current',history:[['earlier','reply']],
  baseUrl:'https://ignored.invalid/',apiKey:'not-a-credential'
};
const key = 'fixture-only';
const cfg = {partner,partnerKey:()=>key};
const answer = {
  choices:[{finish_reason:'stop',message:{content:'done'}}],
  usage:{prompt_tokens:11,completion_tokens:4,prompt_tokens_details:{cached_tokens:3}}
};

test('API uses only the registered destination and exact effort, with team override before default', async t=>{
  const sent=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(url,'https://example.org/prefix/v1/chat/completions');
    assert.equal(init.redirect,'error');
    assert.equal(init.credentials,'omit');
    assert.equal(init.headers.Authorization,'Bearer '+key);
    assert.equal(init.body.includes(key),false);
    const body=JSON.parse(init.body);
    assert.deepEqual(body.messages.slice(1),[
      {role:'user',content:'earlier'},{role:'assistant',content:'reply'},{role:'user',content:'current'}
    ]);
    sent.push(body);
    return Response.json(answer);
  });
  const reply=await provide(job,cfg);
  assert.deepEqual(reply,{text:'done',model:'test',input:11,output:4,cacheRead:3,billing:'api'});
  assert.equal(sent[0].reasoning_effort,'high');
  for (const effort of ['none','low','medium','high','xhigh','max','vendor-level']) {
    await provide({...job,model:partner.models[1],effort},{...cfg,partner:{...partner,efforts:[effort]}});
    assert.equal(sent.at(-1).reasoning_effort,effort);
    assert.equal(sent.at(-1).model,partner.models[1]);
  }
  await provide(job,{...cfg,partner:{...partner,efforts:[],effort:null}});
  assert.equal(Object.hasOwn(sent.at(-1),'reasoning_effort'),false);
});

test('rejects stale or invalid registry entries without sending anything',async t=>{
  const http=t.mock.method(globalThis,'fetch',()=>{throw Error('unexpected call');});
  const wrong = [
    {id:'custom-else'}, {kind:'cli'}, {baseUrl:'http://example.org/v1'},
    {baseUrl:'https://example.org/v1?key=marker'}, {baseUrl:'https://x:y@example.org'},
    {models:[]}, {efforts:[]}, {model:'old'}, {effort:'old'},
  ];
  for (const changed of wrong) {
    await assert.rejects(provide(job,{...cfg,partner:{...partner,...changed}}),/NOT_CONFIGURED|BAD_MODEL|BAD_EFFORT/);
  }
  await assert.rejects(provide(job,{partner,apiKey:key}),/NOT_CONFIGURED/);
  await assert.rejects(provide({...job,effort:'xhigh'},cfg),/BAD_EFFORT/);
  await assert.rejects(provide({...job,model:'removed'},cfg),/BAD_MODEL/);
  await assert.rejects(provide(job,cfg,'',AbortSignal.abort()),{name:'AbortError'});
  assert.equal(http.mock.callCount(),0);
});

test('real loopback API supports no key and refuses redirects',async t=>{
  const paths=[];
  const server=createServer((req,res)=>{
    paths.push([req.url,req.headers.authorization]);
    req.resume();
    if (req.url.startsWith('/redirect/')) res.writeHead(307,{Location:'/other'});
    res.end(JSON.stringify(answer));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const host='http://127.0.0.1:'+server.address().port;
  const call=path=>provide(job,{partner:{...partner,baseUrl:host+path}},'',AbortSignal.timeout(3000));
  assert.equal((await call('/v1')).text,'done');
  await assert.rejects(call('/redirect'));
  assert.deepEqual(paths,[['/v1/chat/completions',undefined],['/redirect/chat/completions',undefined]]);
});

test('invalid replies and diagnostics stay out of chat',async t=>{
  const responses=[
    new Response(key,{status:403}),new Response('bad-json-'+key),
    Response.json({choices:[{finish_reason:'length',message:{content:key}}]}),
    Response.json({choices:[{finish_reason:'stop',message:{content:key}}]}),
    new Response('x'.repeat(4*1024*1024+1))
  ];
  t.mock.method(globalThis,'fetch',async()=>responses.shift());
  for (const message of ['API_FAILED','INVALID_REPLY','INCOMPLETE','INVALID_REPLY','TOO_LARGE']) {
    await assert.rejects(provide(job,cfg),{message});
  }
});

test('S346: the worker checks the dispatch preference twice, never trusts a job or a model',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(_url,opts)=>{
    calls.push(JSON.parse(opts.body).messages[0].content);
    return Response.json({choices:[{finish_reason:'stop',message:{content:'@Coder 请检查'}}]});
  });
  for (const [override, permissions, expected] of [
    [{}, [true,true], true], [{}, [true,false], false], [{}, [false], false],
    [{teamChannel:false}, [], false], [{peer:{kind:'report'}}, [], false],
    [{crossTeam:{sourceTeamName:'x',sourcePartnerName:'y'}}, [], false],
  ]) {
    const queue=[{...job,kind:'reply',teamChannel:true,peerMentions:true,...override}];
    const {promise,resolve}=Promise.withResolvers();
    async function request(path,_method,body) {
      if (path==='/v1/internal/claim') return queue.shift()??null;
      if (path==='/v1/partners') return {items:[partner]};
      if (body.phase!=='running') resolve(body);
    }
    const checks=[];
    const stop=startDispatch(request,()=>({readyState:3,addEventListener(){}}),'',{
      partnerKey:()=>key,allowPeerMentions:id=>{ checks.push(id);return permissions.shift(); },
    },0);
    const allowed=permissions[0]===true;
    const timeout=setTimeout(()=>resolve({phase:'timeout'}),3000);
    try {
      const receipt=await promise;
      assert.equal(receipt.phase,'completed');
      assert.equal(receipt.peerMentions,expected||undefined);
      assert.equal(permissions.length,0);
      assert.ok(checks.every(id=>id===partner.id));
      assert.equal(calls.at(-1).includes('另起一行写「@伙伴全名'),allowed);
    } finally { clearTimeout(timeout);stop(); }
  }
});

test('a claim reads the current registry and retries only the receipt, never the model',async t=>{
  const http=t.mock.method(globalThis,'fetch',async()=>Response.json(answer));
  const lookups=[];
  const providers={partnerKey:(id,url)=>{lookups.push([id,url]);return key;}};
  const queued=[job,{...job,runId:'deleted'}];
  let reads=0;
  const receipts=[];
  const {promise,resolve}=Promise.withResolvers();
  async function request(path,method,body) {
    if (path==='/v1/internal/claim') return queued.shift()??null;
    if (path==='/v1/partners') return {items:++reads===1?[partner]:[]};
    if (body.phase==='running') return;
    receipts.push(body);
    if (body.phase==='completed' && receipts.filter(x=>x.phase==='completed').length===1) throw Error('reply lost');
    if (receipts.length===3) resolve();
  }
  const stop=startDispatch(request,()=>({readyState:3,addEventListener(){}}),'',providers,0);
  t.after(stop);
  const timeout=setTimeout(()=>resolve(),3000);
  await promise;
  clearTimeout(timeout);
  assert.equal(reads,2);
  assert.deepEqual(lookups,[[partner.id,'https://example.org/prefix/v1']]);
  assert.equal(http.mock.callCount(),1);
  const completed=receipts.filter(x=>x.phase==='completed');
  assert.equal(completed.length,2);
  assert.deepEqual(completed[0],completed[1]);
  assert.equal(completed[0].cacheRead,3);
  assert.equal(receipts.find(x=>x.phase==='failed').steps.at(-1),'provider.notConfigured');
  assert.ok(!JSON.stringify(receipts).includes(key));
});
