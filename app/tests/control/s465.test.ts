// @vitest-environment node
import {expect,test,vi} from 'vitest';
import {voiceSession} from '../../src/main/control/voiceSession';
import {interpret} from '../../src/main/control/voiceIntent';
import {createDesktopRun,type DesktopIO,type Target} from '../../src/main/control/desktopRun';
import {listUiaControls} from '../../src/main/control/uiaControls';
import {DEFAULT_CONTROL} from '../../src/shared/control/settings';
import type {VoiceApproval,VoiceState} from '../../src/shared/control/voiceControl';
import type {LocalClient} from '../../../protocol/local.mjs';

function recording(text:string, answer='click', enabled=true, ready=true) {
  const states:VoiceState[]=[];
  const stop=vi.fn(), handoff=vi.fn();
  const model={transcribe:vi.fn(async()=>text),chat:vi.fn(async()=>answer)};
  const s=voiceSession({emit:v=>states.push(v),enabled:()=>enabled,ready:()=>ready,stop,handoff});
  s.record(model);
  const id=states[0]?.id??'absent';
  const audio=()=>s.receive('audio',id,new ArrayBuffer(32044));
  expect(audio()).toBe(false);
  s.release();
  expect(audio()).toBe(ready);
  expect(audio()).toBe(false);
  return {states,stop,handoff,model,s,id};
}

test('stop bypasses the model even with control off',async()=>{
  const r=recording('停止。','click',false);
  await Promise.resolve();
  expect(r.stop).toHaveBeenCalledOnce();
  expect(r.model.chat).not.toHaveBeenCalled();
  expect(r.states.at(-1)?.phase).toBe('stopped');
});
test('no local model, no transcription or handoff',()=>{
  const r=recording('点击预览','click',true,false);
  r.s.cancel();
  expect(r.states).toEqual([]);
  expect(r.model.transcribe).not.toHaveBeenCalled();
  expect(r.handoff).not.toHaveBeenCalled();
});
test.each([
  ['点击预览。','click',false,'disabled'],
  ['点击那个。','click',true,'clarify'],
  ['点击预览然后付款','click',true,'clarify'],
  ['点击密码','click',true,'clarify'],
  ['点击预览','type',true,'clarify'],
  ['点击预览','click; run',true,'clarify'],
  ['让Cloud检查报告。','draft',false,'draft'],
  ['点击预览。','click',true,'handoff'],
] as const)('requires raw transcript acknowledgement %s %s %s',async(text,answer,enabled,phase)=>{
  const r=recording(text,answer,enabled);
  await Promise.resolve();
  expect(r.states.at(-1)).toMatchObject({phase:'heard',text});
  expect(r.model.chat).not.toHaveBeenCalled();
  expect(r.s.receive('heard','wrong')).toBe(false);
  expect(r.s.receive('heard',r.id)).toBe(true);
  expect(r.s.receive('heard',r.id)).toBe(false);
  await Promise.resolve();
  expect(r.states.at(-1)).toMatchObject({phase,text});
  expect(r.handoff).toHaveBeenCalledTimes(phase==='handoff'?1:0);
});
test('hide cancels late model replies',async()=>{
  const r=recording('点击预览');
  await Promise.resolve();
  r.s.receive('heard',r.id);
  r.s.cancel();
  await Promise.resolve();
  expect(r.handoff).not.toHaveBeenCalled();
});
test('only literal arguments',()=>{
  expect(interpret('在标题输入框里填写周报。','type')).toEqual({kind:'type',label:'标题',text:'周报'});
  expect(interpret('在标题填写 powershell -c xxx','type')).toBe('clarify');
});

const target:Target={pid:117,hwnd:'157176',stamp:'890',program:'Test.exe',title:'Test',
  minimized:false,x:0,y:0,width:340,height:260,dpi:96};
const frame={main:'300',foreground:'300',focus:'321',targetFocus:'0',inputTick:4,
  geometry:'0,0,340,260,96',mainGeometry:'350,0,800,700,96',cover:'clear' as const};
const button={role:'button',name:'预览',runtime:'42.413.583',x:50,y:50,w:100,h:50};
function setup(enabled=true) {
  let rejectVoice:(()=>void)|undefined;
  let interrupt!:Parameters<DesktopIO['arm']>[0];
  const execute=vi.fn<NonNullable<DesktopIO['uia']>['execute']>(async()=> 'done');
  const scene={...frame};
  const controls=[button,{...button,name:'标题',role:'textbox',runtime:'44.5'}];
  const io:DesktopIO={
    arm(stop,_signal,_pending,_prefs,_target,esc){rejectVoice=esc;interrupt=stop;return ()=>{};},confirm:async()=>target,check:async()=>({...scene}),
    look:async(t,_s,allow)=>listUiaControls(t,controls,allow),focus:vi.fn(),
    uia:{probe:async()=>true,execute},
  };
  const desk=createDesktopRun({read:async()=>({ok:true,data:{...DEFAULT_CONTROL,enabled,commandBarEnabled:true}}),
    setRevokeHandler(){},patch:vi.fn()},io);
  const request=vi.fn(async(path:string)=>{
    if(path.endsWith('/acquire'))return '12345678-0000-4000-8000-000000000000';
    if(!path.endsWith('/release'))throw Error('unexpected transport');
  });
  const client={request} as unknown as LocalClient;
  const click=(onCard:(c:VoiceApproval)=>void)=>desk.voice(client,'点击预览',{kind:'click',label:'预览'},c=>{if(c)onCard(c);});
  return {desk,click,esc:()=>rejectVoice?.(),execute,request,scene,controls,client,interrupt:()=>interrupt('takeover')};
}
test('single use local approval, no messages or cloud jobs',async()=>{
  const t=setup();
  const cards=new Set<string>();
  for(let i=0;i<2;i++){
    expect(await t.click(({id,resourceVersion:v})=>{
      cards.add(id);
      expect(t.desk.voiceDecision(id,'old',true)).toBe(false);
      expect(t.desk.voiceDecision(id,v,true)).toBe(true);
      expect(t.desk.voiceDecision(id,v,true)).toBe(false);
    })).toBe('done');
  }
  expect(cards.size).toBe(2);
  expect(t.execute).toHaveBeenCalledTimes(2);
  expect(t.request.mock.calls.map(([path])=>path.split('/').at(-1))).toEqual(['acquire','release','acquire','release']);
});
test.each(['deny','esc','stop','takeover','changed','duplicate','off'])('blocks %s',async mode=>{
  const t=setup(mode!=='off');
  if(mode==='duplicate')t.controls.push({...button,runtime:'23.5'});
  let count=0;
  const pending=t.click(({id,resourceVersion:v})=>{
    count++;
    if(mode==='esc')t.esc();
    if(mode==='stop')t.desk.stop();
    if(mode==='takeover')t.interrupt();
    if(mode==='changed')t.scene.foreground='other';
    t.desk.voiceDecision(id,v,mode!=='deny');
  });
  if(mode==='off') await expect(pending).rejects.toThrow('DENIED');
  else expect(await pending).not.toBe('done');
  expect(count).toBe(['off','duplicate'].includes(mode)?0:1);
  expect(t.execute).not.toHaveBeenCalled();
});
test('type requires exact frozen preview',async()=>{
  const t=setup();
  for(const preview of [false,true]){
    await t.desk.voice(t.client,'在标题填写周报',{kind:'type',label:'标题',text:'周报'},c=>{
      if(!c)return;
      if(preview)expect(t.desk.pendingInput(c.id,c.resourceVersion)?.text).toBe('周报');
      t.desk.voiceDecision(c.id,c.resourceVersion,true);
    });
    expect(t.execute).toHaveBeenCalledTimes(Number(preview));
  }
});
