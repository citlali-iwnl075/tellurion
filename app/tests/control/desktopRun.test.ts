// @vitest-environment node
import { test, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { startLocal, type LocalClient } from '../../../protocol/local.mjs';
import { DEFAULT_CONTROL } from '../../src/shared/control/settings';
import { createDesktopRun, type DesktopIO, type Target } from '../../src/main/control/desktopRun';
import { sceneChange, type Scene } from '../../src/main/control/observation';
import { listUiaControls } from '../../src/main/control/uiaControls';
import type { ControlSettingsStore } from '../../src/main/control/settingsStore';

const target={pid:43,hwnd:'2517456',program:'Editor.exe',title:'Private title',minimized:false,
  stamp:'123',x:0,y:0,width:200,height:100,dpi:96};
const scene={main:'99',foreground:'99',focus:'101',targetFocus:'0',geometry:'0,0,200,100,96',
  mainGeometry:'2,3,960,520,96',cover:'main' as const,inputTick:121};
const instance='12345678-0000-4000-8000-000000000000';
const call=(id:string,name:string,args={})=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
function setup(uia?:DesktopIO['uia']){
  const release=vi.fn();
  let revoke=()=>{};
  const settings:ControlSettingsStore={
    setRevokeHandler(fn){if(fn) revoke=fn;},
    async read(){return {ok:true,data:{...DEFAULT_CONTROL,enabled:true}};},
    async patch(){throw Error();},
  };
  const io:DesktopIO={
    uia,arm:()=>release,confirm:async()=>target,check:async()=>({...scene}),look:async()=>'labels',focus:vi.fn(async()=>true),
  };
  const desk=createDesktopRun(settings,io);
  return {desk,release,io,revoke:()=>revoke()};
}

async function trial(mode:string) {
  const {desk,release,io,revoke}=setup();
  const upstream=new AbortController();
  let key='',claims=0,proposals=0,expiry=0;
  const request=vi.fn(async(path:string,_method?:string,body?:any)=>{
    if(path.endsWith('/acquire')) return instance;
    if(path==='/v1/channels') return {items:[{id:'d',kind:'direct',partnerId:'deepseek'}]};
    if(path==='/v1/partners') return {items:[{id:'deepseek'}]};
    if(path.endsWith('/messages')) { key=body.requestId;return {}; }
    if(path.endsWith('/propose')) {
      proposals++;
      expect(JSON.stringify(body)).not.toContain(target.title);
      expiry=body.expiresAt;
      desk.decided(body.callId,'stale',true);
      desk.decided(body.callId,body.resourceVersion,mode!=='deny');
      return {...body,state:'pending'};
    }
    if(path.endsWith('/claim')){
      claims++;
      if(mode==='stop') desk.stop();
      if(mode==='settings') revoke();
      if(mode==='interrupt') upstream.abort();
      if(mode==='lost') throw Error('ambiguous');
      if(mode==='moved') io.check=async()=>null;
      return {...body,state:'claimed',expiresAt:expiry+(mode==='wrong'?1:0)};
    }
    return {};
  });
  const client={request} as unknown as LocalClient;
  await desk.send(client,'d','once','task',null);
  const job={runId:'run',partnerId:'deepseek',channelId:'d',requestId:key,text:'task'};
  expect(()=>desk.begin({...job,text:'different'},upstream.signal)).toThrow();
  const lease=desk.begin(job,upstream.signal);
  expect(()=>desk.begin(job,upstream.signal)).toThrow();
  const run=async(...calls:ReturnType<typeof call>[])=>{
    const msgs=await lease.tools.run(calls,upstream.signal) as {content:string}[];
    return JSON.parse(msgs[0].content);
  };
  const windows=await run(call('one','desktop_windows'));
  expect(windows.ok).toBe(true);
  expect(JSON.stringify(windows)).not.toContain(target.hwnd);
  const params={windowId:windows.windows[0].windowId};
  const focus=call('two','desktop_focus',params);
  if(mode==='draining'){
    const released=()=>request.mock.calls.filter(([path])=>path.endsWith('/release')).length;
    let duringFocus=-1;
    io.focus=vi.fn(async()=>{
      desk.stop();
      await Promise.resolve();
      duringFocus=released();
      return true;
    });
    expect((await run(focus)).ok).toBe(false);
    await Promise.resolve();
    expect(duringFocus).toBe(0);
    expect(released()).toBe(1);
    return;
  }
  if(mode==='batch') await run(call('bad','desktop_look',{windowId:'wrong'}),focus);
  else {
    const result=await run(focus);
    expect(result.ok).toBe(mode==='ok');
    if(mode==='ok') expect(await run(focus)).toEqual(result);
  }
  expect(io.focus).toHaveBeenCalledTimes(mode==='ok'?1:0);
  expect(proposals).toBe(mode==='batch'?0:1);
  expect(claims).toBe(['batch','deny'].includes(mode)?0:1);
  lease.close();
  expect(release).toHaveBeenCalledTimes(1);
  expect(lease.signal.aborted).toBe(true);
}
test.each(['ok','deny','settings','interrupt','stop','wrong','moved','lost','batch','draining'])('approval and claim · %s',trial);

test.each(['address','revision','expiry'])('a pending authorization is bound to its destination and lifetime · %s',async mode=>{
  vi.useFakeTimers();
  const {desk,release}=setup();
  const partner={id:'custom-one',name:'test',provider:'test',avatar:'test',kind:'api' as const,model:null,
    effort:null,baseUrl:'https://approved.invalid/v1',revision:1};
  let requestId='';
  const client={request:async(path:string,_method?:string,body?:{requestId:string})=>{
    if(path.endsWith('/acquire')) return instance;
    if(path.endsWith('/release')) return null;
    if (path==='/v1/channels') return {items:[{id:'d',kind:'direct',partnerId:partner.id}]};
    if (path==='/v1/partners') return {items:[partner]};
    requestId=body!.requestId;
    return {};
  }} as unknown as LocalClient;
  try {
    await desk.send(client,'d','once','task',null);
    expect(requestId).toMatch(/^desktopTask_[a-f0-9]{64}$/);
    const changed={...partner};
    if (mode==='address') changed.baseUrl='https://other.invalid/v1';
    if (mode==='revision') changed.revision++;
    if (mode==='expiry') await vi.advanceTimersByTimeAsync(180000);
    expect(()=>desk.begin({requestId,channelId:'d',partnerId:partner.id,partner:changed,runId:'r',text:'task'},
      new AbortController().signal)).toThrow('NOT_CONFIGURED');
    expect(release).toHaveBeenCalledTimes(1);
  } finally {desk.stop();vi.useRealTimers();}
});

test('cancel or revoke at confirmation sends nothing',async()=>{
  const {desk,io,revoke}=setup();
  const request=vi.fn(async(path:string)=>path.endsWith('/acquire') ? instance : {items:[{id:'d',partnerId:'deepseek',kind:'direct'},{id:'deepseek'}]});
  const client={request} as unknown as LocalClient;
  io.confirm=async()=>null;
  await expect(desk.send(client,'d','once','task',null)).rejects.toThrow('CANCELLED');
  io.confirm=async()=>{revoke();return target;};
  await expect(desk.send(client,'d','once','task',null)).rejects.toThrow('CANCELLED');
  expect(request.mock.calls.filter(([path])=>path.endsWith('/release'))).toHaveLength(2);
  expect(request.mock.calls.some(([path])=>path.endsWith('/messages'))).toBe(false);
});

test.each(['busy','late','malformed'])('AI lease %s cannot open a picker or send a message',async mode=>{
  const {desk,io}=setup();
  io.confirm=vi.fn(async()=>target);
  const request=vi.fn(async(path:string)=>{
    if(path.endsWith('/acquire')) {
      if(mode==='busy') throw Error('BUSY');
      if(mode==='malformed') return {};
      desk.stop();
      return instance;
    }
    return {items:[{id:'d',partnerId:'deepseek',kind:'direct'},{id:'deepseek'}]};
  });
  await expect(desk.send({request} as unknown as LocalClient,'d','once','task',null)).rejects.toThrow(
    mode==='busy'?'BUSY':mode==='late'?'CANCELLED':'DENIED');
  expect(io.confirm).not.toHaveBeenCalled();
  expect(request.mock.calls.some(([p])=>p.endsWith('/messages'))).toBe(false);
  expect(request.mock.calls.filter(([p])=>p.endsWith('/release'))).toHaveLength(mode==='late'?1:0);
});

function traceClient() {
  let key='';
  const request=vi.fn(async(path:string,_method?:string,body?:{requestId?:string})=>{
    if(path.endsWith('/acquire')) return instance;
    if(path==='/v1/channels') return {items:[{id:'d',kind:'direct',partnerId:'deepseek'}]};
    if(path==='/v1/partners') return {items:[{id:'deepseek'}]};
    if(path.endsWith('/messages')) { key=body?.requestId??''; return {}; }
    return {};
  });
  return {request, client:{request} as unknown as LocalClient, key:()=>key};
}

test('a missing start time cannot even arm a task, let alone send it',async()=>{
  const {desk,io}=setup();
  const {client,request}=traceClient();
  io.confirm=async()=>({...target,stamp:''});
  io.arm=vi.fn(()=>()=>{});
  await expect(desk.send(client,'d','once','task',null)).rejects.toThrow('STALE');
  expect(io.arm).not.toHaveBeenCalled();
  expect(request.mock.calls.some(([p])=>p.endsWith('/messages'))).toBe(false);
  expect(request.mock.calls.filter(([p])=>p.endsWith('/release'))).toHaveLength(1);
});

test('a native mismatch revokes the whole task before exposing a control label',async()=>{
  const {desk,io,release}=setup();
  const {client,key}=traceClient();
  await desk.send(client,'d','once','task',null);
  const upstream=new AbortController();
  const lease=desk.begin({requestId:key(),channelId:'d',partnerId:'deepseek',runId:'r',text:'task'},upstream.signal);
  const [w]=await lease.tools.run([call('w','desktop_windows')],upstream.signal) as {content:string}[];
  expect(w.content).not.toContain('stamp');
  const params={windowId:JSON.parse(w.content).windows[0].windowId};
  io.look=async()=>{io.check=async()=>null;return 'do not expose this';};
  const results=await lease.tools.run([call('l','desktop_look',params),call('f','desktop_focus',params)],upstream.signal);
  expect(JSON.stringify(results)).not.toContain('do not expose this');
  expect(lease.signal.reason).toBe('target-changed');
  expect(io.focus).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
  expect(desk.stop()).toBe(false);
});

test('late input watcher cannot send or interrupt the next grant', async()=>{
  const {io,desk,release}=setup();
  const {client,request,key}=traceClient();
  let old!:Parameters<DesktopIO['arm']>[0];
  io.arm=async stop=>{
    old=stop;
    stop('takeover');
    return release;
  };
  await expect(desk.send(client,'d','one','task',null)).rejects.toThrow('CANCELLED');
  expect(release).toHaveBeenCalledOnce();
  expect(request.mock.calls.some(([p])=>p.endsWith('/messages'))).toBe(false);
  io.arm=()=>release;
  await desk.send(client,'d','two','task',null);
  old('emergency-stop');
  const lease=desk.begin({requestId:key(),text:'task',runId:'new',partnerId:'deepseek',channelId:'d'},new AbortController().signal);
  expect(lease.signal.aborted).toBe(false);
  lease.close();
  expect(release).toHaveBeenCalledTimes(2);
});

test.each(['takeover','emergency-stop','disconnected','target-changed'] as const)('interrupt during approval: %s revokes the queue, ticket and input lease',async reason=>{
  const {io,desk,release}=setup();
  const {client,request,key}=traceClient();
  let interrupt!:Parameters<DesktopIO['arm']>[0], waiting!:()=>boolean;
  io.arm=(stop,_signal,check)=>{interrupt=stop;waiting=check;return release;};
  await desk.send(client,'d','one','task',null);
  const upstream=new AbortController();
  const lease=desk.begin({requestId:key(),text:'task',runId:'r',partnerId:'deepseek',channelId:'d'},upstream.signal);
  const [w]=await lease.tools.run([call('w','desktop_windows')],upstream.signal) as {content:string}[];
  const params={windowId:JSON.parse(w.content).windows[0].windowId};
  const paths:string[]=[];
  let ticket!:{callId:string;resourceVersion:string};
  request.mockImplementation(async(path:string,_method?:string,body?:any)=>{
    paths.push(path);
    if (path.endsWith('/propose')) {ticket=body;return {...body,state:'pending'};}
    return {};
  });
  expect(waiting()).toBe(false);
  const running=lease.tools.run([call('f','desktop_focus',params),call('l','desktop_look',params)],upstream.signal);
  await vi.waitFor(()=>expect(waiting()).toBe(true));
  interrupt(reason);
  desk.decided(ticket.callId,ticket.resourceVersion,true);
  await running;
  await vi.waitFor(()=>expect(paths.filter(p=>p.endsWith('/cancel'))).toHaveLength(1));
  expect(paths.filter(p=>p.endsWith('/release'))).toHaveLength(1);
  expect(paths.some(p=>p.endsWith('/claim'))).toBe(false);
  expect(waiting()).toBe(false);
  expect(lease.signal.reason).toBe(reason);
  expect(io.focus).not.toHaveBeenCalled();
  expect(desk.lastTrace('d')?.steps[0].ok).toBe(true);
  expect(release).toHaveBeenCalledOnce();
});

test('S214: desktop task trace records successful steps in memory and can be discarded',async()=>{
  const {desk,release,io}=setup();
  io.look=async()=>JSON.stringify([{role:'button',name:'保存'},{role:'edit',name:'文件名'}]);
  const upstream=new AbortController();
  const {client,key}=traceClient();
  await desk.send(client,'d','once','请帮我看一下记事本窗口',null);
  expect(desk.lastTrace('d')).toBeNull();
  const lease=desk.begin({runId:'run',partnerId:'deepseek',channelId:'d',requestId:key(),text:'请帮我看一下记事本窗口'},upstream.signal);
  const run=async(...calls:ReturnType<typeof call>[])=>{
    const msgs=await lease.tools.run(calls,upstream.signal) as {content:string}[];
    return JSON.parse(msgs[0].content);
  };
  const windows=await run(call('one','desktop_windows'));
  expect(desk.lastTrace('d')?.steps).toHaveLength(1);
  expect(desk.lastTrace('d')?.steps[0]).toMatchObject({index:1,tool:'desktop_windows',ok:true,summary:'查看可用窗口'});
  const params={windowId:windows.windows[0].windowId};
  await run(call('two','desktop_look',params));
  const denied=await run(call('three','desktop_click',{viewId:'view-1',x:1,y:2,button:'left'}));
  expect(denied.ok).toBe(false);
  const trace=desk.lastTrace('d');
  expect(trace).not.toBeNull();
  expect(trace!.userText).toBe('请帮我看一下记事本窗口');
  expect(trace!.partnerId).toBe('deepseek');
  expect(trace!.targetProgram).toBe('Editor.exe');
  expect(trace!.steps.map(s=>s.tool)).toEqual(['desktop_windows','desktop_look','desktop_click']);
  expect(trace!.steps[1].summary).toBe('查看窗口控件');
  expect(trace!.steps[1].detail).toContain('button「保存」');
  expect(trace!.steps[1].detail).toContain('edit「文件名」');
  expect(trace!.steps[2]).toMatchObject({ok:false,code:'DENIED'});
  expect(trace!.truncated).toBe(false);
  expect(JSON.stringify(trace)).not.toContain(target.title);
  expect(JSON.stringify(trace)).not.toContain(target.hwnd);
  lease.close();
  expect(release).toHaveBeenCalledTimes(1);
  expect(desk.lastTrace('d')?.steps).toHaveLength(3);
  expect(desk.discardTrace('d')).toBe(true);
  expect(desk.lastTrace('d')).toBeNull();
  expect(desk.discardTrace('d')).toBe(false);
  expect(desk.lastTrace('other')).toBeNull();
});

test('S214: a trace with no successful step is not offered and a new task replaces the old trace',async()=>{
  const {desk,release}=setup();
  const upstream=new AbortController();
  const first=traceClient();
  await desk.send(first.client,'d','once','任务一',null);
  const lease1=desk.begin({runId:'run1',partnerId:'deepseek',channelId:'d',requestId:first.key(),text:'任务一'},upstream.signal);
  const failed=JSON.parse((await lease1.tools.run([call('x','desktop_click',{viewId:'view-1',x:1,y:2,button:'left'})],upstream.signal) as {content:string}[])[0].content);
  expect(failed.ok).toBe(false);
  lease1.close();
  expect(desk.lastTrace('d')).toBeNull();

  const second=traceClient();
  await desk.send(second.client,'d','once','任务二',null);
  const lease2=desk.begin({runId:'run2',partnerId:'deepseek',channelId:'d',requestId:second.key(),text:'任务二'},upstream.signal);
  expect(desk.lastTrace('d')).toBeNull();
  await lease2.tools.run([call('w','desktop_windows')],upstream.signal);
  expect(desk.lastTrace('d')).toMatchObject({userText:'任务二'});
  expect(desk.lastTrace('d')?.steps).toHaveLength(1);
  lease2.close();
  expect(desk.lastTrace('d')?.userText).toBe('任务二');
  expect(release).toHaveBeenCalledTimes(2);
});

async function scenario() {
  const {desk,io}=setup();
  const {client,request,key}=traceClient();
  const upstream=new AbortController();
  let frame:Scene={...scene};
  const changes={
    beforeDecision:()=>{}, duringClaim:()=>{}, atNativeReady:()=>{},
  };
  const observe=vi.fn(async()=>({...frame}));
  io.check=observe;
  const focus=vi.fn(async(_target:Target,_until:number,_signal:AbortSignal,expected:Scene,ready:()=>boolean)=>{
    changes.atNativeReady();
    return ready() && sceneChange(expected,frame)===null;
  });
  io.focus=focus;
  await desk.send(client,'d','one','task',null);
  const lease=desk.begin({requestId:key(),channelId:'d',partnerId:'deepseek',runId:'r',text:'task'},upstream.signal);
  const proposals:Record<string,unknown>[]=[];
  const claims:string[]=[];
  const cancellations:string[]=[];
  let expiresAt=0;
  request.mockImplementation(async(path:string,_method?:string,body?:any)=>{
    if(path.endsWith('/propose')){
      proposals.push(body);
      expiresAt=body.expiresAt;
      changes.beforeDecision();
      desk.decided(body.callId,body.resourceVersion,true);
      return {...body,state:'pending'};
    }
    if(path.endsWith('/claim')){
      claims.push(body.resourceVersion);
      changes.duringClaim();
      return {...body,state:'claimed',expiresAt};
    }
    if(path.endsWith('/cancel')) cancellations.push(body.callId);
    return {};
  });
  let next=0;
  const run=async(name:string,windowId?:string)=>{
    const [reply]=await lease.tools.run([call(String(++next),name,windowId?{windowId}:{})],upstream.signal) as {content:string}[];
    return JSON.parse(reply.content);
  };
  const list=async()=> (await run('desktop_windows')).windows[0].windowId as string;
  const change=(patch:Partial<Scene>)=>{frame={...frame,...patch};};
  return {io,focus,proposals,claims,cancellations,change,changes,run,list,close:lease.close,
    lastCode:()=>desk.lastTrace('d')?.steps.at(-1)?.code};
}

test.each(['replace','expired','used','already blocked','new obstruction','different foreground','focus','target focus','resize','dpi','input'])(
  'invalid or reused observation is rejected before asking for another approval · %s',async mode=>{
    vi.useFakeTimers();
    const s=await scenario();
    try{
      if(mode==='already blocked') s.change({cover:'blocked'});
      const id=await s.list();
      if(mode==='replace') expect(await s.list()).not.toBe(id);
      if(mode==='used') expect((await s.run('desktop_focus',id)).ok).toBe(true);
      if(mode==='expired') vi.advanceTimersByTime(30000);
      if(mode==='new obstruction') s.change({cover:'blocked'});
      if(mode==='different foreground') s.change({foreground:'67'});
      if(mode==='focus') s.change({focus:'106'});
      if(mode==='target focus') s.change({targetFocus:'109'});
      if(mode==='resize') s.change({mainGeometry:'2,3,1000,520,96'});
      if(mode==='dpi') s.change({geometry:'0,0,200,100,144'});
      if(mode==='input') s.change({inputTick:124});
      const response=await s.run('desktop_focus',id);
      expect(response).toEqual({ok:false,code:mode==='replace'?'DENIED':'STALE'});
      const reasons:Record<string,string>={replace:'DENIED',expired:'VIEW_EXPIRED',used:'VIEW_USED','already blocked':'OBSTRUCTED',
        'new obstruction':'OBSTRUCTED','different foreground':'FOREGROUND_CHANGED',focus:'FOCUS_CHANGED','target focus':'FOCUS_CHANGED',
        resize:'GEOMETRY_CHANGED',dpi:'GEOMETRY_CHANGED',input:'INPUT_CHANGED'};
      expect(s.lastCode()).toBe(reasons[mode]);
      expect(s.proposals).toHaveLength(mode==='used'?1:0);
      expect(s.focus).toHaveBeenCalledTimes(mode==='used'?1:0);
    }finally{s.close();vi.useRealTimers();}
  });

test.each(['beforeDecision','duringClaim','atNativeReady'] as const)('observation expires at %s and never authorizes the switch',async phase=>{
  vi.useFakeTimers();
  const s=await scenario();
  try{
    const at=Date.now();
    const id=await s.list();
    vi.advanceTimersByTime(1000);
    const view=await s.run('desktop_look',id);
    expect(view.kind).toBe('view');
    vi.advanceTimersByTime(27000);
    s.changes[phase]=()=>vi.advanceTimersByTime(3000);
    expect((await s.run('desktop_focus',id)).ok).toBe(false);
    expect(s.proposals).toHaveLength(1);
    expect(s.proposals[0].expiresAt).toBe(at+31_000);
    expect(s.claims).toHaveLength(phase==='beforeDecision'?0:1);
    expect(s.cancellations).toHaveLength(phase==='beforeDecision'?1:0);
    expect(s.focus).toHaveBeenCalledTimes(phase==='atNativeReady'?1:0);
  }finally{s.close();vi.useRealTimers();}
});

test.each(['beforeDecision','duringClaim'] as const)('a late changed scene at %s invalidates an otherwise approved ticket',async phase=>{
  const s=await scenario();
  try{
    const id=await s.list();
    s.changes[phase]=()=>s.change({cover:'blocked'});
    expect((await s.run('desktop_focus',id)).ok).toBe(false);
    expect(s.focus).not.toHaveBeenCalled();
    expect(s.claims).toHaveLength(phase==='beforeDecision'?0:1);
    expect(s.cancellations).toHaveLength(phase==='beforeDecision'?1:0);
  }finally{s.close();}
});

test.each([true,false])('only the actual approval can reset the input tick · more input %s',async extra=>{
  const s=await scenario();
  try{
    const id=await s.list();
    const view=await s.run('desktop_look',id);
    s.changes.beforeDecision=()=>s.change({inputTick:435});
    if(extra) s.changes.duringClaim=()=>s.change({inputTick:436});
    expect((await s.run('desktop_focus',id)).ok).toBe(!extra);
    expect(s.focus).toHaveBeenCalledTimes(extra?0:1);
    const request=JSON.stringify(s.proposals);
    for(const field of [target.title,target.hwnd,'inputTick','targetFocus','mainGeometry',view.viewId,id])
      expect(request).not.toContain(field);
    expect(s.proposals[0].resourceVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(s.claims).toEqual([s.proposals[0].resourceVersion]);
  }finally{s.close();}
});

test('a focus change while UIA reads cannot publish a view',async()=>{
  const s=await scenario();
  try{
    const id=await s.list();
    s.io.look=async()=>{s.change({targetFocus:'404'});return 'discarded';};
    expect(await s.run('desktop_look',id)).toMatchObject({ok:false,code:'STALE'});
    expect(s.proposals).toHaveLength(0);
  }finally{s.close();}
});

const root=resolve('../service/target');
const exe=join(root,'debug','tellurion-service'+(process.platform==='win32'?'.exe':''));
test.skipIf(!existsSync(exe)).each(['approved','takeover','button','type','type-takeover','type-denied'] as const)('local service → loopback API → approval → %s',async mode=>{
  const dir=await mkdtemp(join(root,'desktop-run-'));
  const writes=mode==='button'||mode.startsWith('type');
  const abort=mode==='takeover'||mode==='type-takeover';
  const deny=mode==='type-denied';
  const input='样本 🐾';
  const action=mode==='button'?'desktop_click':writes?'desktop_type':'desktop_focus';
  const execute=vi.fn<NonNullable<DesktopIO['uia']>['execute']>(async(_t,_a,_d,_s,_c,ready)=>ready()?'done':'stale');
  const {io,desk,release}=setup(writes?{probe:async()=>true,execute}:undefined);
  if (writes) {
    io.check=async()=>({...scene,cover:'clear',mainGeometry:'215,3,960,520,96'});
    io.look=async(t,_signal,canAct)=>listUiaControls(t,[
      {name:'labels',role:mode==='button'?'button':'textbox',runtime:'42.23.1928',x:10,y:10,w:80,h:30},
    ],canAct);
  }
  let interrupt!:Parameters<DesktopIO['arm']>[0];
  io.arm=stop=>{interrupt=stop;return release;};
  const calls:any[]=[];
  let client:LocalClient|undefined;
  const api=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req) body+=chunk;
    const data=JSON.parse(body);
    const i=calls.push(data);
    const ref=JSON.parse(data.messages.find((m:any)=>m.role==='tool')?.content??'null')?.windows?.[0];
    const view=writes&&i===3?JSON.parse(data.messages.filter((m:any)=>m.role==='tool').at(-1).content):null;
    const args=view?{viewId:view.viewId,controlId:JSON.parse(view.controls)[0].controlId,
      ...(action==='desktop_type'?{text:input}:{})}:{windowId:ref?.windowId};
    const tool=i===1?call('w','desktop_windows'):i===2?call('l','desktop_look',{windowId:ref?.windowId}):
      i===3?call('f',action,args):null;
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:tool?'tool_calls':'stop',
      message:tool?{tool_calls:[tool]}:{content:'completed'}}]}));
  });
  try {
    api.listen(0,'127.0.0.1');
    await once(api,'listening');
    const addr=api.address();
    if(!addr || typeof addr==='string') throw Error();
    client=await startLocal(exe,dir,{providers:{},control:desk.begin});
    const c=client;
    const partner=await c.request('/v1/partners','POST',{requestId:'create',name:'Local',brand:'moonshot',
      baseUrl:'http://127.0.0.1:'+addr.port+'/v1',models:['demo'],defaultModel:'demo',efforts:[],defaultEffort:null});
    const {directs}=await c.request('/v1/teams','POST',{requestId:'team',name:'test',memberIds:[partner.id],firstMessage:null});
    const channelId=directs[0].id;
    await desk.send(c,channelId,'once','task',null);
    const approval=await vi.waitFor(async()=>{
      const row=(await c.request(`/v1/channels/${channelId}/collaboration`)).approvals[0];
      expect(row).toBeDefined();
      return row;
    },{timeout:6000});
    expect(io.focus).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(approval.operation).toBe(action);
    expect(JSON.stringify(approval)).not.toContain(input);
    expect(JSON.stringify(approval)).not.toContain('42.23.1928');
    const preview=()=>desk.pendingInput(approval.id,approval.resourceVersion);
    expect(preview()).toEqual(action==='desktop_type'?{text:input,expiresAt:approval.expiresAt}:null);
    const other='/v1/internal/remote/ai/aaaaaaaa-1111-4444-8888-aaaaaaaaaaaa';
    await expect(c.request(`${other}/acquire`,'POST',{})).rejects.toThrow('BUSY');
    const approve=()=>c.request(`/v1/approvals/${approval.id}/decision`,'POST',{allowed:!deny,resourceVersion:approval.resourceVersion,requestId:'yes'});
    if(abort){
      interrupt('takeover');
      await vi.waitFor(async()=>{
        const collab=await c.request(`/v1/channels/${channelId}/collaboration`);
        expect(collab.approvals.some(a=>a.id===approval.id)).toBe(false);
      },{timeout:4000});
      await expect(approve()).rejects.toThrow();
      desk.decided(approval.id,approval.resourceVersion,true);
      expect(release).toHaveBeenCalledOnce();
    }else{
      await approve();
      desk.decided(approval.id,approval.resourceVersion,!deny);
      if (!deny) await vi.waitFor(async()=>{
        const page=await c.request(`/v1/channels/${channelId}/messages`);
        expect(page.items.at(-1)?.text).toBe('completed');
      },{timeout:4000});
    }
    expect(calls).toHaveLength(abort||deny?3:4);
    const names=['desktop_focus','desktop_look','desktop_windows'];
    if (writes) names.push('desktop_click','desktop_type');
    expect(calls[0].tools.map((t:any)=>t.function.name).sort()).toEqual(names.sort());
    expect(JSON.stringify(calls)).not.toContain(target.title);
    expect(JSON.stringify(calls)).not.toContain('42.23.1928');
    expect(JSON.stringify(calls)).toContain('labels');
    expect(io.focus).toHaveBeenCalledTimes(mode==='approved'?1:0);
    expect(execute).toHaveBeenCalledTimes(writes&&!abort&&!deny?1:0);
    if (mode==='type') expect(execute.mock.calls[0][1]).toMatchObject({operation:action,text:input});
    if (mode==='button') expect(execute.mock.calls[0][1]).toMatchObject({operation:action});
    expect(preview()).toBeNull();
    expect(JSON.stringify(desk.lastTrace(channelId))).not.toContain(input);
    const next=await vi.waitFor(()=>c.request(`${other}/acquire`,'POST',{}));
    await c.request(`${other}/release`,'POST',{instance:next});
  } finally {
    desk.stop();
    await client?.stop();
    api.close();
    api.closeAllConnections();
    await rm(dir,{recursive:true,force:true,maxRetries:4});
  }
},15000);
