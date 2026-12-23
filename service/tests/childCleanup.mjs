// S89: when the app or the service goes away, the dispatched CLI child and every process it
// started must go away too. Windows only: the stub spawns its grandchild through cmd.exe ->
// powershell (a native chain). A node-spawned grandchild would die with its node parent anyway
// because of libuv, which would hide the leak this file is guarding against.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {existsSync,readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {tmpdir} from 'node:os';
import {join,dirname,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import {startDispatch} from '../../protocol/dispatch.mjs';
import {serviceExe} from './support/exe.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
const exe=serviceExe();
const temp=resolve(tmpdir());
const windowsOnly={skip:process.platform!=='win32'};
const sha256=(bytes)=>createHash('sha256').update(bytes).digest('hex');

function alive(pid){
  try{ process.kill(pid,0); return true; }
  catch(error){ return error?.code!=='ESRCH'; }
}

async function poll(fn,ms=15000){
  const end=Date.now()+ms;
  for(;;){
    const value=await fn();
    if(value) return value;
    if(Date.now()>end) throw Error('timed out waiting');
    await wait(60);
  }
}

function childPids(pid){
  try{
    const out=execFileSync('powershell',['-NoProfile','-Command',
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { $_.ProcessId }`],
      {encoding:'utf8',timeout:10000});
    return out.trim().split(/\s+/).filter(Boolean).map(Number);
  }catch{ return []; }
}

// Minimal client with a hard service kill, mirroring protocol/local.mjs (`providers` adds
// --dispatch and starts the same dispatch loop the desktop main process runs, passing the
// service exe as the job runner).
async function boot(dir,{demo=true,providers}={}){
  const args=[dir,...(demo?['--demo']:[]),...(providers?['--dispatch']:[])];
  const child=spawn(exe,args,{stdio:['pipe','pipe','ignore'],windowsHide:true});
  child.stdin.on('error',()=>{});
  const exited=once(child,'close').catch(()=>[]);
  const lines=createInterface({input:child.stdout});
  const secret=randomBytes(32).toString('hex');
  const line=once(lines,'line',{signal:AbortSignal.timeout(15000)});
  child.stdin.write(secret+'\n');
  const [hello]=await line;
  const {port}=JSON.parse(hello);
  const host='127.0.0.1:'+port;
  const session=await fetch(`http://${host}/v1/session`,{method:'POST',headers:{Authorization:'Bearer '+secret}});
  const {token}=await session.json();
  async function api(path,method='GET',body){
    const res=await fetch(`http://${host}${path}`,{method,
      body:body===undefined?undefined:JSON.stringify(body),
      headers:{Authorization:'Bearer '+token,...(body===undefined?{}:{'Content-Type':'application/json'})},
      redirect:'error',signal:AbortSignal.timeout(15000)});
    const data=await res.json().catch(()=>null);
    if(!res.ok) throw Object.assign(Error((data&&data.code)||('HTTP '+res.status)),{status:res.status,code:data&&data.code});
    return data;
  }
  function subscribe(after,onEvent){
    const ws=new WebSocket('ws://'+host+'/v1/stream');
    ws.addEventListener('open',()=>ws.send(JSON.stringify({token,after})));
    ws.addEventListener('message',(e)=>onEvent(JSON.parse(e.data)));
    return ws;
  }
  let endDispatch;
  let ended=false;
  const endDispatchOnce=()=>{ if(ended) return; ended=true; const end=endDispatch; endDispatch=undefined; end?.(); };
  // Same as protocol/local.mjs: when the service process exits, the dispatch loop is torn down.
  child.once('close',()=>endDispatchOnce());
  const {seq}=await api('/v1/health');
  endDispatch=startDispatch(api,subscribe,dir,providers,seq,undefined,exe);
  async function stop(){
    endDispatchOnce();
    lines.close();
    child.stdin.end();
    const timer=setTimeout(()=>child.kill(),3000);
    try{ await exited; }finally{ clearTimeout(timer); }
  }
  // Hard kill the service without tearing dispatch down ourselves; the exit handler above does it,
  // exactly like the desktop app does when the service dies unexpectedly.
  async function killService(){
    child.kill();
    await exited;
  }
  return {api,stop,killService,servicePid:child.pid};
}

async function setup(t,{delayMs=30000,grand:withGrand=true}={}){
  const root=await mkdtemp(join(temp,'cc-'));
  const profile=join(root,'profile');
  await mkdir(profile);
  const log=join(root,'pids.txt');
  const stdinFile=join(root,'stdin.txt');
  const grand=join(root,'grand.ps1');
  await writeFile(grand,
    // Add-Content needs the file to itself; the 60 ms reader below can be in the way, so retry.
    'for($i=0;$i -lt 50;$i++){ try{ Add-Content -Path '+JSON.stringify(log)+' -Value ("grand " + $PID) -ErrorAction Stop; break }catch{ Start-Sleep -Milliseconds 50 } }\nStart-Sleep -Seconds 120\n');
  const stub=join(root,'stub.mjs');
  // A spawned child keeps node's event loop alive until it exits; the 120s grandchild would
  // therefore keep the stub from ever finishing. Tests that need a normal completion skip it.
  const spawnGrand=withGrand?`spawn('cmd.exe',['/d','/s','/c','powershell -NoProfile -ExecutionPolicy Bypass -File "'+ps+'"'],
  {stdio:'ignore',windowsHide:true,windowsVerbatimArguments:true});`:'';
  await writeFile(stub,`
import {appendFileSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
const log=${JSON.stringify(log)};
const ps=${JSON.stringify(grand)};
const stdinFile=${JSON.stringify(stdinFile)};
appendFileSync(log,'stub '+process.pid+'\\n');
appendFileSync(log,'runner '+process.ppid+'\\n');
${spawnGrand}
let input='';
process.stdin.on('data',(d)=>{ input+=d; });
process.stdin.on('end',()=>{
  writeFileSync(stdinFile,input);
  setTimeout(()=>{
    process.stdout.write(JSON.stringify({result:'ok',usage:{input_tokens:1,cache_read_input_tokens:0,output_tokens:1}}));
  },${delayMs});
});
`);
  const providers={claude:{path:stub,model:'test',effort:'high'}};
  function logText(){
    // powershell's Add-Content briefly locks the file; treat that as "not ready yet"
    try{ return readFileSync(log,'utf8'); }catch{ return ''; }
  }
  function pids(){
    const out={};
    for(const line of logText().split(/\r?\n/)){
      const [key,value]=line.split(' ');
      if(key&&value) out[key]=Number(value);
    }
    return out;
  }
  async function waitPids(){
    return poll(()=>{ const p=pids(); return p.stub&&p.grand&&p.runner?p:null; });
  }
  function starts(){
    return logText().split(/\r?\n/).filter(line=>line.startsWith('stub ')).length;
  }
  let svc=null;
  t.after(async()=>{
    await svc?.stop();
    const p=pids();
    for(const pid of [p.stub,p.grand,p.runner]) if(pid&&alive(pid)) { try{ process.kill(pid,'SIGKILL'); }catch{} }
    if(resolve(dirname(root))===temp) await rm(root,{recursive:true,maxRetries:5,retryDelay:100});
  });
  const open=async(options={})=>{
    svc=await boot(profile,{demo:true,...options});
    return svc;
  };
  return {root,profile,stub,stdinFile,providers,pids,waitPids,starts,open,get svc(){ return svc; },set svc(v){ svc=v; }};
}

test('hard-killing the service reaps the CLI tree and recovery never starts it again',windowsOnly,async t=>{
  const s=await setup(t);
  const svc=await s.open({providers:s.providers});
  await svc.api('/v1/channels/general/messages','POST',{requestId:'cc-svc-1',text:'sleep',recipientIds:['claude']});
  const p=await s.waitPids();
  assert.equal(alive(p.stub),true);
  assert.equal(alive(p.grand),true);
  assert.equal(alive(p.runner),true);

  const lane=async client=>(await client.api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude');
  const running=await lane(svc);
  assert.equal(running.phase,'running');
  await svc.killService();
  await poll(()=>!alive(p.stub)&&!alive(p.grand)&&!alive(p.runner),8000);
  assert.equal(alive(p.stub),false);
  assert.equal(alive(p.grand),false);
  assert.equal(alive(p.runner),false);
  const reopened=await s.open({providers:s.providers});
  const recovered=await lane(reopened);
  assert.equal(recovered.phase,'interrupted');
  assert.equal(recovered.runId,running.runId);
  assert.equal(recovered.steps.at(-1),'interrupted.restart');
  assert.equal(recovered.queued,0);
  assert.equal(await reopened.api('/v1/internal/claim','POST',{}),null);
  assert.equal(s.starts(),1);
});

test('hard-killing the simulated Electron main kills the CLI child and its native grandchild',windowsOnly,async t=>{
  const s=await setup(t);
  const localModule=pathToFileURL(fileURLToPath(new URL('../../protocol/local.mjs',import.meta.url))).href;
  const hostFile=join(s.root,'main.mjs');
  await writeFile(hostFile,`
import {startLocal} from ${JSON.stringify(localModule)};
const [exe,profile,stub]=process.argv.slice(2);
const client=await startLocal(exe,profile,{demo:true,providers:{claude:{path:stub,model:'test',effort:'high'}}});
await client.request('/v1/channels/general/messages','POST',{requestId:'cc-main-1',text:'sleep',recipientIds:['claude']});
console.log('READY host='+process.pid);
setInterval(()=>{},1000);
`);
  const host=spawn(process.execPath,[hostFile,exe,s.profile,s.stub],{stdio:['ignore','pipe','pipe'],windowsHide:true});
  let hostOut='';
  host.stdout.on('data',(d)=>{ hostOut+=d; });
  host.stderr.on('data',(d)=>{ hostOut+=d; });
  const p=await s.waitPids();
  await poll(()=>hostOut.includes('READY'));
  const servicePids=childPids(host.pid).filter(pid=>pid!==p.runner);
  assert.ok(servicePids.length>=1,'service process should be a child of the simulated main');
  assert.equal(alive(p.stub),true);
  assert.equal(alive(p.grand),true);

  host.kill();
  await poll(()=>!alive(p.stub)&&!alive(p.grand)&&!alive(p.runner)&&servicePids.every(pid=>!alive(pid)),10000);
  assert.equal(alive(p.stub),false);
  assert.equal(alive(p.grand),false);
  assert.equal(alive(p.runner),false);
  for(const pid of servicePids) assert.equal(alive(pid),false,'service should exit when its main dies');
});

test('interrupt still stops the run and cleans up the CLI child and its native grandchild',windowsOnly,async t=>{
  const s=await setup(t);
  const svc=await s.open({providers:s.providers});
  await svc.api('/v1/channels/general/messages','POST',{requestId:'cc-int-1',text:'sleep',recipientIds:['claude']});
  const p=await s.waitPids();
  const lane=async()=>(await svc.api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude');
  const running=await poll(async()=>{ const a=await lane(); return a.phase==='running'&&a.runId&&a.steps.length&&a; });
  const stopped=await svc.api('/v1/runs/'+running.runId+'/interrupt','POST');
  assert.equal(stopped.phase,'interrupted');
  await poll(()=>!alive(p.stub)&&!alive(p.grand)&&!alive(p.runner),8000);
  assert.equal(alive(p.stub),false);
  assert.equal(alive(p.grand),false);
  assert.equal(alive(p.runner),false);
  await wait(300);
  assert.equal((await lane()).phase,'interrupted');
  assert.equal(s.starts(),1);
});

test('normal stop() cleans up the CLI child and its native grandchild',windowsOnly,async t=>{
  const s=await setup(t);
  const svc=await s.open({providers:s.providers});
  await svc.api('/v1/channels/general/messages','POST',{requestId:'cc-stop-1',text:'sleep',recipientIds:['claude']});
  const p=await s.waitPids();
  await svc.stop();
  await poll(()=>!alive(p.stub)&&!alive(p.grand)&&!alive(p.runner),8000);
  assert.equal(alive(p.stub),false);
  assert.equal(alive(p.grand),false);
  assert.equal(alive(p.runner),false);
  assert.equal(alive(svc.servicePid),false);
});

test('job-runner passes stdout and the exit code back unchanged',windowsOnly,async t=>{
  const dir=await mkdtemp(join(temp,'cc-'));
  t.after(async()=>{ if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100}); });
  const script=join(dir,'exit.mjs');
  const text='line one\nline two \u2713 \u4e2d\u6587\n';
  await writeFile(script,`process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(${JSON.stringify(text)});process.exit(7);});`);
  const child=spawn(exe,['--job-runner',String(process.pid),'--',process.execPath,script],
    {stdio:['pipe','pipe','pipe'],windowsHide:true});
  let stdout='';
  let stderr='';
  child.stdout.on('data',(d)=>{ stdout+=d; });
  child.stderr.on('data',(d)=>{ stderr+=d; });
  child.stdin.end('hello');
  const [code]=await once(child,'close');
  assert.equal(stderr,'');
  assert.equal(stdout,text);
  assert.equal(code,7);
});

test('job-runner does not start anything when the parent is already gone',windowsOnly,async t=>{
  const dir=await mkdtemp(join(temp,'cc-'));
  t.after(async()=>{ if(resolve(dirname(dir))===temp) await rm(dir,{recursive:true,maxRetries:5,retryDelay:100}); });
  const dead=spawn(process.execPath,['-e','process.exit(0)'],{stdio:'ignore',windowsHide:true});
  await once(dead,'exit');
  const marker=join(dir,'started.txt');
  const script=join(dir,'marker.mjs');
  await writeFile(script,`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'started');`);
  const child=spawn(exe,['--job-runner',String(dead.pid),'--',process.execPath,script],
    {stdio:['ignore','pipe','pipe'],windowsHide:true});
  let stdout='';
  child.stdout.on('data',(d)=>{ stdout+=d; });
  const [code]=await once(child,'close');
  await wait(300);
  assert.equal(stdout,'');
  assert.notEqual(code,0);
  assert.equal(existsSync(marker),false,'program must not be started');
});

test('special characters in the prompt reach the stub verbatim through the runner',windowsOnly,async t=>{
  const s=await setup(t,{delayMs:400,grand:false});
  const svc=await s.open({providers:s.providers});
  const text='keep & this | that ^ part %PATH% "quoted" \'single\'\nsecond line <tag>';
  await svc.api('/v1/channels/general/messages','POST',{requestId:'cc-char-1',text,recipientIds:['claude']});
  const lane=async()=>(await svc.api('/v1/channels/general/activities')).find(a=>a.partnerId==='claude');
  await poll(async()=>{ const a=await lane(); return a.phase==='completed'&&a; });
  const p=s.pids();
  assert.ok(p.stub&&p.runner&&p.runner!==p.stub,'stub should be started by the job-runner');
  const raw=await readFile(s.stdinFile,'utf8');
  const messages=JSON.parse(raw.slice(raw.indexOf('\n[')+1));
  assert.equal(messages.at(-1).content,text);
  const reply=(await svc.api('/v1/channels/general/messages')).items.find(m=>m.authorId==='claude');
  assert.equal(reply.text,'ok');
});
