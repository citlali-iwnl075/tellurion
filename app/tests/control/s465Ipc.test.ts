// @vitest-environment node
import {test,vi,expect,afterEach} from 'vitest';
import {registerVoice} from '../../src/main/control/voiceIpc';
import type {BrowserWindow} from 'electron';

const harness=vi.hoisted(()=>{
  const handlers=new Map<string,Function>();
  const bar={isFocused:()=>true,isVisible:()=>true,hide:vi.fn(),webContents:{send:vi.fn()}};
  const main={isFocused:()=>true,isDestroyed:()=>false,show:vi.fn(),focus:vi.fn(),webContents:{send:vi.fn()}};
  const model={chat:vi.fn(async()=>'click'),transcribe:vi.fn(async()=>'点击预览。')};
  const desk={voice:vi.fn(async()=> 'done'),voiceDecision:vi.fn(()=>true)};
  return {handlers,bar,main,model,desk,installed:true,edge:vi.fn(),hooks:null as any};
});
vi.mock('electron',()=>({ipcMain:{handle:(name:string,fn:Function)=>harness.handlers.set(name,fn)}}));
vi.mock('../../src/main/commandBar',()=>({commandBarWindow:()=>harness.bar,setVoiceHooks:(h:unknown)=>{harness.hooks=h;}}));
vi.mock('../../src/main/ipcGuard',()=>({senderIs:(a:unknown,b:unknown)=>a===b}));
vi.mock('../../src/main/service',()=>({serviceClient:()=>({}),voiceDesktop:()=>harness.desk,stopDesktopTask:vi.fn()}));
vi.mock('../../src/main/localModels/ipc',()=>({voiceRuntime:async()=>harness.installed?harness.model:undefined}));
vi.mock('../../src/main/localModels/answer',()=>({localReady:()=>harness.installed}));
vi.mock('../../src/main/control/voiceHold',()=>({watchHold:(_s:string,cb:typeof harness.edge)=>{harness.edge=cb;return ()=>{};}}));
afterEach(()=>{harness.hooks?.cancel();vi.clearAllMocks();vi.useRealTimers();harness.installed=true;});

test.skipIf(process.platform!=='win32')('hold, release, trusted PCM, render acknowledgement, main-window only decision',async()=>{
  vi.useFakeTimers();
  const h=harness;
  registerVoice(()=>h.main as unknown as BrowserWindow);
  h.hooks.settings(true);
  h.hooks.press('Ctrl+Alt+Space');
  await vi.advanceTimersByTimeAsync(350);
  h.edge('held');
  await Promise.resolve();
  expect(h.bar.hide).not.toHaveBeenCalled();
  const {id,phase}=h.bar.webContents.send.mock.calls[0][1];
  expect(phase).toBe('recording');
  h.edge('released');
  const audio=h.handlers.get('voice:audio')!;
  const wave=new ArrayBuffer(32044);
  expect(audio(h.main,id,wave)).toBe(false);
  expect(audio(h.bar,id,wave)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.model.chat).not.toHaveBeenCalled();
  expect(h.handlers.get('voice:heard')!(h.bar,id)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.bar.webContents.send.mock.calls.map(c=>c[1].phase)).toEqual(['recording','released','transcribing','heard','thinking','handoff']);
  expect(h.desk.voice).toHaveBeenCalledOnce();
  expect(h.bar.hide).toHaveBeenCalledOnce();
  expect(h.main.webContents.send).toHaveBeenCalledWith('voice:outcome','done');
  const decide=h.handlers.get('voice:decide')!;
  expect(decide(h.bar,id,'v',true)).toBe(false);
  expect(decide(h.main,id,'v','yes')).toBe(false);
  expect(decide(h.main,id,'v',true)).toBe(true);
  expect(h.desk.voiceDecision).toHaveBeenCalledOnce();
});

test.skipIf(process.platform!=='win32')('missing models and late helper edges cannot activate the microphone',async()=>{
  vi.useFakeTimers();
  const h=harness;
  registerVoice(()=>h.main as unknown as BrowserWindow);
  h.installed=false;
  h.hooks.press('Ctrl+Alt+Space');
  await vi.advanceTimersByTimeAsync(350);
  h.edge('held');
  await Promise.resolve();
  expect(h.bar.webContents.send).toHaveBeenCalledWith('voice:state',expect.objectContaining({phase:'unavailable'}));
  h.hooks.cancel();
  h.installed=true;
  h.edge('held');
  await Promise.resolve();
  expect(h.bar.webContents.send).toHaveBeenCalledOnce();
  expect(h.model.transcribe).not.toHaveBeenCalled();
});
