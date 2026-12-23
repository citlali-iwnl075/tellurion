import { randomUUID } from 'node:crypto';
import { parseBarCommand, spokenBarLine } from '../../shared/control/commandBar';
import type { VoiceState } from '../../shared/control/voiceControl';
import type { Runtime } from '../localModels/runtime';
import { classifier, interpret, type VoiceAction } from './voiceIntent';

export function voiceSession(io:{
  emit:(s:VoiceState)=>void;
  enabled:()=>boolean;
  ready:()=>boolean;
  stop:()=>void;
  handoff:(text:string,action:VoiceAction)=>void;
}) {
  let current:ReturnType<typeof start> | undefined;
  function start(model:Pick<Runtime,'transcribe'|'chat'>) {
    const id=randomUUID(), controller=new AbortController();
    const {signal}=controller;
    let phase:VoiceState['phase']='recording', text='';
    let timer:ReturnType<typeof setTimeout>;
    const live=()=>current?.id===id && !signal.aborted;
    const end=(next:VoiceState['phase'])=>{
      if (!live()) return;
      clearTimeout(timer);
      current=undefined;
      controller.abort();
      io.emit({id,phase:next,text});
    };
    const set=(next:VoiceState['phase'],ms:number)=>{
      clearTimeout(timer);
      phase=next;
      timer=setTimeout(()=>end('cancelled'),ms);
      io.emit({id,phase:next,text});
    };
    async function transcribe(wav:ArrayBuffer) {
      try {
        const heard=await model.transcribe(Buffer.from(wav),signal);
        if (!live()) return;
        text=heard;
        if (parseBarCommand(spokenBarLine(text))?.kind==='stop') {
          io.stop();
          return end('stopped');
        }
        if (!text.trim() || text.length>300) return end('clarify');
        set('heard',10000);
      } catch {end('unavailable');}
    }
    async function classify() {
      try {
        const answer=await model.chat([{role:'system',content:classifier},{role:'user',content:text}],24,signal);
        if (!live()) return;
        if (!io.ready()) return end('unavailable');
        const intent=interpret(text,answer);
        if (typeof intent==='string') return end(intent);
        if (!io.enabled()) return end('disabled');
        end('handoff');
        io.handoff(text,intent);
      } catch {end('clarify');}
    }
    return {
      id,begin:()=>set('recording',30000),
      cancel:()=>end('cancelled'),
      release(){if (phase==='recording') set('released',10000);},
      audio(wav:unknown){
        if (phase!=='released' || !(wav instanceof ArrayBuffer) || wav.byteLength<46 || wav.byteLength>964096 || !io.ready()) return false;
        set('transcribing',90000);
        void transcribe(wav);
        return true;
      },
      heard(){
        if (phase!=='heard') return false;
        if (!io.ready()) {end('unavailable');return false;}
        set('thinking',45000);
        void classify();
        return true;
      },
    };
  }
  return {
    record(model:Parameters<typeof start>[0]){
      current?.cancel();
      if (!io.ready()) return;
      current=start(model);
      current.begin();
    },
    release:()=>current?.release(),
    cancel:()=>current?.cancel(),
    receive(op:string,id:unknown,arg?:unknown) {
      if (!current || id!==current.id) return false;
      if (op==='audio') return current.audio(arg);
      if (op==='heard') return current.heard();
      if (op!=='cancel') return false;
      current.cancel();
      return true;
    },
  };
}
