import { ipcMain, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { senderIs } from '../ipcGuard';
import { commandBarWindow, setVoiceHooks } from '../commandBar';
import { serviceClient, stopDesktopTask, voiceDesktop } from '../service';
import { voiceRuntime } from '../localModels/ipc';
import { localReady } from '../localModels/answer';
import { watchHold } from './voiceHold';
import { voiceSession } from './voiceSession';
import type { VoiceAction } from './voiceIntent';
import type { VoiceOutcome } from '../../shared/control/voiceControl';

export function registerVoice(main:()=>BrowserWindow|null) {
  let close:(()=>void)|undefined, enabled=false, generation=0;
  const focused=()=>commandBarWindow()?.isFocused() && commandBarWindow()?.isVisible();
  async function handoff(text:string, action:VoiceAction) {
    const win=main(), desk=voiceDesktop(), client=serviceClient();
    if (!win || win.isDestroyed() || !focused()) return;
    commandBarWindow()?.hide();
    win.show();
    win.focus();
    const live=()=>win===main() && !win.isDestroyed();
    let result:VoiceOutcome='cancelled';
    try {
      if (!win.isFocused()) await new Promise<void>(resolve=>{
        const ready=()=>{clearTimeout(timer);win.off('focus',ready);resolve();};
        const timer=setTimeout(ready,750);
        win.once('focus',ready);
      });
      if (live() && desk && client && localReady() && enabled && win.isFocused()) {
        result=await desk.voice(client,text,action,card=>{
          if (live()) win.webContents.send('voice:approval',card);
        });
      }
    } finally {
      if (live()) win.webContents.send('voice:outcome',result);
    }
  }
  const session=voiceSession({
    ready:localReady,enabled:()=>enabled,stop:stopDesktopTask,
    emit:state=>commandBarWindow()?.webContents.send('voice:state',state),
    handoff:(text,action)=>void handoff(text,action).catch(()=>{}),
  });
  function cancel() {
    generation++;
    close?.();
    close=undefined;
    session.cancel();
  }
  setVoiceHooks({
    cancel,
    settings(value){cancel();enabled=value;},
    press(shortcut){
      cancel();
      if (process.platform!=='win32') return;
      const turn=generation;
      const timer=setTimeout(()=>{
        if (turn!==generation || !focused()) return;
        close=watchHold(shortcut,event=>{
          if (turn!==generation) return;
          if (event==='failed' || !focused()) return cancel();
          if (event==='released') {generation++; session.release();return;}
          void voiceRuntime().then(model=>{
            if (turn!==generation || !focused()) return;
            if (model) session.record(model);
            else commandBarWindow()?.webContents.send('voice:state',{id:randomUUID(),phase:'unavailable'});
          }).catch(()=>{if(turn===generation) cancel();});
        });
      },350);
      close=()=>clearTimeout(timer);
    },
  });
  for (const op of ['audio','heard','cancel']) {
    ipcMain.handle('voice:'+op,(event,...args:unknown[])=>{
      if (!senderIs(event,commandBarWindow()) || args.length!==(op==='audio'?2:1) || !focused()) return false;
      return session.receive(op,args[0],args[1]);
    });
  }
  ipcMain.handle('voice:decide',(event,...args:unknown[])=>{
    const [id,v,allow]=args;
    if (!senderIs(event,main()) || !main()?.isFocused() || args.length!==3 ||
        typeof id!=='string' || typeof v!=='string' || typeof allow!=='boolean') return false;
    return voiceDesktop()?.voiceDecision(id,v,allow)??false;
  });
}
