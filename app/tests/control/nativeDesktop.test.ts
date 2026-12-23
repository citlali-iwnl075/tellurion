// @vitest-environment node
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, test, vi } from 'vitest';
import { nativeDesktop } from '../../src/main/control/nativeDesktop';
import { HELPER_BOOTSTRAP, WINDOWS_POWERSHELL } from '../../src/main/control/windowsHelper';

const launch=vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',()=>({spawn:launch}));
vi.mock('electron',()=>({dialog:{},globalShortcut:{}}));
afterEach(()=>{vi.useRealTimers();vi.clearAllMocks();});

function setup(mode:'focus'|'probe'|'type'|'click'|'covered'='focus') {
  vi.useFakeTimers();
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,kill:vi.fn(),
  });
  launch.mockReturnValue(child);
  const win={
    isDestroyed:()=>false,isFocused:vi.fn(()=>true),getNativeWindowHandle:()=>Buffer.from([99,0,0,0,0,0,0,0]),
  };
  const io=nativeDesktop(()=>win as unknown as BrowserWindow);
  const target={pid:process.pid===43?44:43,hwnd:'2517456',program:'Editor.exe',title:'Document',minimized:false,
    stamp:'638412345678900001',x:0,y:0,width:200,height:100,dpi:96};
  const scene={main:'99',foreground:'99',focus:'101',targetFocus:'0',geometry:'0,0,200,100,96',
    mainGeometry:'2,3,960,520,96',cover:'main' as const,inputTick:121};
  const controller=new AbortController(), ready=vi.fn(()=>true);
  const until=Date.now()+3000;
  const text='  文字 🐋 $(literal) " "  ';
  const control={role:'button' as const,runtime:'42.157',name:'下一页',x:12,y:12,w:80,h:30};
  const action=mode==='click' ? {operation:'desktop_click' as const,control}
    : {operation:'desktop_type' as const,control:{...control,role:'textbox' as const,name:'标题'},text};
  const clear={...scene,cover:'clear' as const};
  const result=mode==='focus' ? io.focus(target,until,controller.signal,scene,ready)
    : mode==='probe' ? io.uia!.probe(target,action,until,controller.signal,clear)
    : io.uia!.execute(target,action,until,controller.signal,mode==='covered'?scene:clear,ready);
  if (mode==='covered') return {child,win,controller,result,ready,text};
  expect(launch).toHaveBeenCalledWith(WINDOWS_POWERSHELL,expect.arrayContaining([HELPER_BOOTSTRAP]),
    {shell:false,windowsHide:true,stdio:'pipe'});
  const data=child.stdin.read().toString().trim().split('\n');
  expect(data).toHaveLength(2);
  const req=JSON.parse(Buffer.from(data[1],'base64').toString());
  const base={target,main:'99',mainPid:process.pid,until};
  expect(req).toEqual(mode==='focus' ? {...base,focus:true,expected:scene}
    : {...base,expected:clear,control:action.control,operation:action.operation,commit:mode!=='probe'});
  expect(JSON.stringify(req)).not.toContain('literal');
  return {child,win,controller,result,ready,text};
}

test.each(['revoke','blur','stale','expired','unexpected'])('late native READY cannot authorize a switch after %s',async reason=>{
  const {child,win,controller,result,ready}=setup();
  child.stdout.write('REA');
  expect(child.stdin.read()).toBeNull();
  if (reason==='revoke') controller.abort();
  if (reason==='blur') win.isFocused.mockReturnValue(false);
  if (reason==='stale') ready.mockReturnValue(false);
  if (reason==='expired') vi.advanceTimersByTime(3000);
  child.stdout.write(reason==='unexpected'?'DY\ntrue\n':'DY\r\n');
  await expect(result).resolves.toBe(false);
  expect(child.stdin.read()).toBeNull();
  expect(child.kill).toHaveBeenCalledOnce();
  child.emit('close',0);
});

test.each(['confirmed','abort','timeout','pipe error'])('a confirmed worker holds its lease through close · %s',async mode=>{
  const {child,controller,result}=setup();
  const settled=vi.fn();
  void result.then(settled);
  child.stdout.write('READY\n');
  expect(child.stdin.read()?.toString()).toBe('CONFIRM\n');
  if (mode==='abort') controller.abort();
  if (mode==='timeout') vi.advanceTimersByTime(4000);
  if (mode==='pipe error') child.stdin.emit('error',Error('closed'));
  child.stdout.write('true\n');
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledTimes(mode==='confirmed'?0:1);
  child.emit('close',0);
  await expect(result).resolves.toBe(mode==='confirmed');
  expect(settled).toHaveBeenCalledOnce();
});

test('never starts a writer while the approving window covers the target',async()=>{
  const {result}=setup('covered');
  await expect(result).resolves.toBe('stale');
  expect(launch).not.toHaveBeenCalled();
});

test('the readiness probe closes stdin with no approval or text',async()=>{
  const {result,child}=setup('probe');
  expect(child.stdin.writableEnded).toBe(true);
  child.stdout.write('true\n');
  child.emit('close',0);
  await expect(result).resolves.toBe(true);
});

test.each(['click','type'] as const)('confirmation contains only the exact authorized literal · %s',async mode=>{
  const {child,result,text}=setup(mode);
  child.stdout.write('REA');
  expect(child.stdin.read()).toBeNull();
  child.stdout.write('DY\r\n');
  expect(child.stdin.read().toString()).toBe(mode==='click'?'CONFIRM\n':'CONFIRM '+Buffer.from(text).toString('base64')+'\n');
  child.stdout.write('"done"\n');
  child.emit('close',0);
  await expect(result).resolves.toBe('done');
});

test.each(['late','changed','stop','lost','malformed','ambiguous'])('never retries a write after %s',async mode=>{
  const {child,controller,result,ready}=setup('type');
  if (mode==='late') vi.advanceTimersByTime(3000);
  if (mode==='changed') ready.mockReturnValue(false);
  child.stdout.write('READY\n');
  const sent=mode!=='late' && mode!=='changed';
  expect(!!child.stdin.read()).toBe(sent);
  if (mode==='stop') controller.abort();
  if (mode==='malformed') child.stdout.write('true\n');
  if (mode==='ambiguous') child.stdout.write('"unknown"\n');
  child.emit('close',mode==='lost'?1:0);
  await expect(result).resolves.toBe(sent?'unknown':'stale');
  expect(launch).toHaveBeenCalledOnce();
});

test.each(['clear','covered','renamed','reused'])('text-only observation keeps native identifiers private · %s',async mode=>{
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,kill:vi.fn(),
  });
  launch.mockReturnValue(child);
  const io=nativeDesktop(()=>null);
  const t={pid:43,hwnd:'2517456',program:'Editor.exe',title:'Document',minimized:false,
    stamp:'638412345678900001',x:0,y:0,width:200,height:100,dpi:96};
  const result=io.look(t,new AbortController().signal,mode!=='covered');
  expect(child.stdin.read()).toBeTruthy();
  child.stdout.write('{"ready":true}\n');
  const wire=JSON.parse(child.stdin.read().toString());
  expect(wire.op).toBe('look');
  expect(wire.target).toEqual({hwnd:t.hwnd,pid:t.pid,stamp:t.stamp});
  const window={...t,title:mode==='renamed'?'Other':t.title,stamp:mode==='reused'?'638412345678900002':t.stamp};
  const box={x:12,y:12,w:80,h:30};
  child.stdout.write(JSON.stringify({id:wire.id,ok:true,window,controls:[
    {...box,name:'下一页',role:'button',runtime:'42.157'},
    {...box,name:'主题',role:'textbox',runtime:'42.158',value:'do not share'},
    {...box,name:'私密',role:'textbox',password:true,runtime:'42.159'},
  ]})+'\n');
  const listing=await result;
  expect(child.kill).toHaveBeenCalledOnce();
  if(mode==='renamed'||mode==='reused'){expect(listing).toBeNull();return;}
  if(!listing||typeof listing==='string') throw Error('missing listing');
  const items=JSON.parse(listing.controls);
  expect(listing.controls).not.toMatch(/42\.1|私密|do not share|Document|2517456|runtime|stamp/);
  if(mode==='covered') {
    expect(items).toEqual([{name:'下一页',role:'button'}]);
  } else {
    expect(items).toEqual([
      {name:'下一页',role:'button',controlId:expect.any(String),action:'desktop_click'},
      {name:'主题',role:'textbox',controlId:expect.any(String),action:'desktop_type'},
    ]);
    expect(listing.resolve(items[1].controlId)).toEqual({...box,name:'主题',role:'textbox',runtime:'42.158'});
  }
});
