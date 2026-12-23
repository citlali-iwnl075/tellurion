// @vitest-environment node
// S321. No Electron, desktop hooks, UIA, service data, or provider calls here.
import { afterEach, expect, test, vi } from 'vitest';
import type { LocalClient } from '../../../protocol/local.mjs';
import type { ControlProposal } from '../../../protocol/index';
import { createDesktopRun, type DesktopIO, type Target } from '../../src/main/control/desktopRun';
import { listUiaControls } from '../../src/main/control/uiaControls';
import type { Scene } from '../../src/main/control/observation';
import type { ControlSettingsStore } from '../../src/main/control/settingsStore';
import { DEFAULT_CONTROL } from '../../src/shared/control/settings';

const target:Target={pid:117,hwnd:'157176',stamp:'890',program:'Test.exe',title:'Private title',
  minimized:false,x:0,y:0,width:340,height:260,dpi:96};
const controls=[
  {role:'button',name:'预览',runtime:'42.413.583',x:50,y:50,w:100,h:50},
  {role:'textbox',name:'标题',runtime:'42.438.719',x:50,y:120,w:100,h:60},
];
const text='  开会 🐾  ';
const call=(id:string,name:string,args:object)=>({id,type:'function',function:{name,arguments:JSON.stringify(args)}});
const cleanup=new Set<()=>void>();
afterEach(()=>{for(const end of cleanup) end();cleanup.clear();vi.useRealTimers();});

async function task() {
  const frame:Scene={main:'300',foreground:'300',focus:'321',targetFocus:'0',inputTick:4,
    geometry:'0,0,340,260,96',mainGeometry:'350,0,800,700,96',cover:'clear'};
  const changes={
    atProbe:()=>true, beforeDecision:()=>{}, atClaim:()=>{}, atReady:()=>{},
    preview:true, decision:true, badProposal:false, badClaim:false, attached:true,
  };
  const upstream=new AbortController();
  let stop!:Parameters<DesktopIO['arm']>[0], waiting!:()=>boolean;
  const release=vi.fn(), releaseInput=vi.fn(), applied=vi.fn();
  type Native=NonNullable<DesktopIO['uia']>;
  const probe=vi.fn<Native['probe']>(async()=>changes.atProbe());
  const execute=vi.fn<Native['execute']>(async (_t,action,_until,signal,expected,ready)=>{
    changes.atReady();
    if (!ready()||signal.aborted||Object.keys(expected).some(k=>frame[k as keyof Scene]!==expected[k as keyof Scene])) return 'stale';
    applied(action);
    return 'done';
  });
  const io:DesktopIO={
    arm(interrupt,_signal,awaiting){ stop=interrupt; waiting=awaiting; return release; },
    confirm:async()=>({...target}),check:async()=>changes.attached?{...frame}:null,focus:vi.fn(async()=>true),
    look:async(t,_s,canAct)=>listUiaControls(t,controls,canAct),uia:{probe,execute},
  };
  let revoke!:()=>void;
  const prefs:ControlSettingsStore={
    setRevokeHandler(fn){if (fn) revoke=fn;},async patch(){throw Error();},
    async read(){return {ok:true,data:{...DEFAULT_CONTROL,enabled:true}};},
  };
  const desk=createDesktopRun(prefs,io);
  let requestId='', expiry=0;
  const proposals:ControlProposal[]=[], claims:string[]=[], cancels:string[]=[];
  const previews:ReturnType<typeof desk.pendingInput>[]=[],waitingHistory:boolean[]=[];
  const request=vi.fn(async(path:string,_method?:string,body?:any)=>{
    if(path==='/v1/channels') return {items:[{id:'d',kind:'direct',partnerId:'deepseek'}]};
    if(path==='/v1/partners') return {items:[{id:'deepseek'}]};
    if(path.endsWith('/acquire')) return '12345678-0000-4000-8000-000000000000';
    if(path.endsWith('/release')) releaseInput();
    if(path.endsWith('/messages')) requestId=body.requestId;
    if(path.endsWith('/propose')){
      proposals.push(body);
      expiry=body.expiresAt;
      const {callId,resourceVersion}=body;
      waitingHistory.push(waiting());
      previews.push(desk.pendingInput('other',resourceVersion),desk.pendingInput(callId,'other'));
      desk.decided(callId,'other',true);
      desk.decided('other',resourceVersion,true);
      changes.beforeDecision();
      if(changes.preview) previews.push(desk.pendingInput(callId,resourceVersion));
      desk.decided(callId,resourceVersion,changes.decision);
      desk.decided(callId,resourceVersion,true);
      previews.push(desk.pendingInput(callId,resourceVersion));
      waitingHistory.push(waiting());
      return {...body,state:'pending',expiresAt:expiry+Number(changes.badProposal)};
    }
    if(path.endsWith('/claim')){
      claims.push(body.resourceVersion);
      changes.atClaim();
      return {...body,state:'claimed',expiresAt:expiry,callId:changes.badClaim?'other':body.callId};
    }
    if(path.endsWith('/cancel')) cancels.push(body.callId);
    return {};
  });
  await desk.send({request} as unknown as LocalClient,'d','key','执行测试',null);
  const lease=desk.begin({runId:'r',requestId,channelId:'d',partnerId:'deepseek',text:'执行测试'},upstream.signal);
  cleanup.add(lease.close);
  let index=0;
  const run=async (...calls:ReturnType<typeof call>[])=>{
    const replies=await lease.tools.run(calls,upstream.signal) as {content:string}[];
    return replies.map(item=>JSON.parse(item.content));
  };
  const one=async(name:string,args:object,id='id'+ ++index)=>(await run(call(id,name,args)))[0];
  const windows=async()=> (await one('desktop_windows',{})).windows[0].windowId as string;
  const windowId=await windows();
  const look=async()=>{
    const view=await one('desktop_look',{windowId});
    const items=JSON.parse(view.controls);
    return {viewId:view.viewId,items,button:{viewId:view.viewId,controlId:items[0]?.controlId},
      field:{viewId:view.viewId,controlId:items[1]?.controlId,text}};
  };
  return {desk,io,lease,frame,upstream,revoke,stop,waitingHistory,releaseInput,release,probe,execute,applied,
    proposals,claims,cancels,previews,changes,run,one,windows,look};
}

test('one card per action, one approval per observation, no private locator or input in trace',async()=>{
  const t=await task();
  const a=await t.look();
  expect(a.items.map((i:any)=>i.action)).toEqual(['desktop_click','desktop_type']);
  const done={ok:true,kind:'done'};
  expect(await t.one('desktop_click',a.button,'b')).toEqual(done);
  expect(await t.one('desktop_click',a.button,'b')).toEqual(done);
  const b=await t.look();
  expect(b.viewId).not.toBe(a.viewId);
  expect(b.field.controlId).not.toBe(a.field.controlId);
  expect(await t.one('desktop_type',b.field,'t')).toEqual(done);
  expect(await t.one('desktop_type',b.field,'t')).toEqual(done);
  expect(t.proposals.map(p=>p.operation)).toEqual(['desktop_click','desktop_type']);
  expect(t.proposals[1].summary).toContain('标题');
  expect(t.claims).toEqual(t.proposals.map(p=>p.resourceVersion));
  expect(new Set(t.claims).size).toBe(2);
  expect(t.waitingHistory).toEqual([true,false,true,false]);
  expect(t.previews.filter(Boolean)).toEqual([{text,expiresAt:t.proposals[1].expiresAt}]);
  expect(t.applied).toHaveBeenCalledTimes(2);
  expect(t.applied.mock.calls[1][0]).toMatchObject({operation:'desktop_type',text});
  expect(t.io.focus).not.toHaveBeenCalled();
  const trace=t.desk.lastTrace('d');
  expect(trace?.steps.at(-1)?.detail).toBe('输入 '+[...text].length+' 个字符');
  for(const literal of [text,target.title,controls[0].runtime,controls[1].runtime])
    expect(JSON.stringify([a.items,trace,t.proposals])).not.toContain(literal);
  expect((await t.one('desktop_type',b.field,'new')).ok).toBe(false);
  expect(t.applied).toHaveBeenCalledTimes(2);
  expect(t.proposals).toHaveLength(2);
});

test.each(['coordinates','no look','role','wrong id','other view','re-list','other control','newline','unsafe','receiver covered','expired','keys','no submit'])(
  'invalid write never reaches probe or approval · %s',async mode=>{
    vi.useFakeTimers();
    const t=await task();
    if (mode==='receiver covered') t.frame.cover='main';
    const a=mode==='no look'?{field:{viewId:'old',controlId:'x',text},button:{controlId:'y'}}:await t.look();
    if (mode==='other view'||mode==='other control') {
      const next=await t.look();
      if(mode==='other control') a.field.viewId=next.viewId;
    }
    if(mode==='expired') vi.advanceTimersByTime(30000);
    if(mode==='re-list') await t.windows();
    if(mode==='role') a.field.controlId=a.button.controlId;
    if(mode==='wrong id'||mode==='receiver covered') a.field.controlId='missing';
    if(mode==='newline') a.field.text='line\nnext';
    if(mode==='unsafe') a.field.text='https://example.com';
    const result=mode==='coordinates'?await t.one('desktop_click',{viewId:a.field.viewId,x:10,y:10,button:'left'}):
      mode==='keys'?await t.one('desktop_keys',{viewId:a.field.viewId,keys:'Enter'}):
      await t.one('desktop_type',mode==='no submit'?{...a.field,submit:true}:a.field);
    expect(result.ok).toBe(false);
    expect(t.probe).not.toHaveBeenCalled();
    expect(t.proposals).toHaveLength(0);
    expect(t.applied).not.toHaveBeenCalled();
  });

test.each(['unseen','denied','proposal','claim','stale','takeover','emergency','offline','identity','settings','upstream','missing target'])(
  'disallowed action cannot be revived by a late approval or a later call in the same batch · %s',async mode=>{
    vi.useFakeTimers();
    const t=await task();
    const {field}=await t.look();
    const c=t.changes;
    c.preview=mode!=='unseen';
    c.decision=mode!=='denied';
    c.badProposal=mode==='proposal';
    c.badClaim=mode==='claim';
    c.beforeDecision=()=>{
      if(mode==='stale') vi.advanceTimersByTime(30000);
      if(mode==='takeover') t.stop('takeover');
      if(mode==='emergency') t.desk.stop();
      if(mode==='offline') t.stop('disconnected');
      if(mode==='identity') t.stop('target-changed');
      if(mode==='settings') t.revoke();
      if(mode==='upstream') t.upstream.abort();
      if(mode==='missing target') c.attached=false;
    };
    const batch=await t.run(call('first','desktop_type',field),call('second','desktop_windows',{}));
    expect(batch.map(m=>m.ok)).toEqual([false,false]);
    expect(t.proposals).toHaveLength(1);
    const p=t.proposals[0];
    expect(t.desk.pendingInput(p.callId,p.resourceVersion)).toBeNull();
    t.desk.decided(p.callId,p.resourceVersion,true);
    await Promise.resolve();
    expect(t.claims).toHaveLength(mode==='claim'?1:0);
    expect(t.cancels).toEqual([p.callId]);
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.applied).not.toHaveBeenCalled();
  });

test.each(['probe','probe change','before decision','claim','ready','claim expiry','ready expiry','ready stop','input after decision','obstruction'])(
  'preflight rechecks after each handoff · %s',async mode=>{
    vi.useFakeTimers();
    const t=await task(), {button}=await t.look();
    t.changes.atProbe=()=>{
      if (mode==='probe change') t.frame.targetFocus='333';
      return mode!=='probe';
    };
    t.changes.beforeDecision=()=>{
      t.frame.inputTick++; // approval click only
      if(mode==='before decision') t.frame.foreground='500';
    };
    t.changes.atClaim=()=>{
      if(mode==='claim') t.frame.mainGeometry='350,0,800,700,120';
      if(mode==='obstruction') t.frame.cover='main';
      if(mode==='input after decision') t.frame.inputTick++;
      if(mode==='claim expiry') vi.advanceTimersByTime(30000);
    };
    t.changes.atReady=()=>{
      if(mode==='ready') t.frame.focus='222';
      if(mode==='ready expiry') vi.advanceTimersByTime(30000);
      if(mode==='ready stop') t.stop('emergency-stop');
    };
    expect((await t.one('desktop_click',button)).ok).toBe(false);
    expect(t.proposals).toHaveLength(mode.startsWith('probe')?0:1);
    expect(t.execute).toHaveBeenCalledTimes(mode.startsWith('ready')?1:0);
    expect(t.applied).not.toHaveBeenCalled();
  });

test('result loss halts the batch without retrying the native call',async()=>{
  const t=await task(), {button}=await t.look();
  t.execute.mockResolvedValueOnce('unknown');
  const op=call('c','desktop_click',button);
  const batch=await t.run(op,op,call('w','desktop_windows',{}));
  expect(batch[0]).toEqual({ok:false,code:'UNKNOWN_RESULT'});
  expect(batch.every(m=>!m.ok)).toBe(true);
  expect(t.execute).toHaveBeenCalledOnce();
  expect(t.claims).toHaveLength(1);
  expect(t.cancels).toHaveLength(0);
});

test('if emergency stop happens during native confirmation the input lease waits for worker exit',async()=>{
  const t=await task(), {field}=await t.look();
  let done!:()=>void;
  const closing=new Promise<void>(resolve=>{done=resolve;});
  t.execute.mockImplementationOnce(async()=>{
    t.stop('emergency-stop');
    await closing;
    return 'unknown';
  });
  expect((await t.one('desktop_type',field)).ok).toBe(false);
  expect(t.release).toHaveBeenCalledOnce();
  expect(t.releaseInput).not.toHaveBeenCalled();
  done();
  await vi.waitFor(()=>expect(t.releaseInput).toHaveBeenCalledOnce());
});
