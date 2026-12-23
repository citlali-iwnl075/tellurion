import type { VoiceApproval, VoiceOutcome } from '../../shared/control/voiceControl';
import { executeIntent, type VoiceAction } from './voiceIntent';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { ControlToolCall, ControlToolResult, DesktopControlSettings, Partner, ControlTicket } from '../../../../protocol/index';
import type { LocalClient, StartControl } from '../../../../protocol/local.mjs';
import { customId } from '../../../../protocol/apiEndpoint.mjs';
import { createControlSession } from './controlSession';
import { createApiTools, createUiaTools } from './apiTools';
import type { UiaToolCall, UiaWriteCall } from '../../../../protocol/control.mjs';
import { createDesktopTraceRecorder } from './desktopTrace';
import type { DesktopTraceRecorder } from './desktopTrace';
import { hasSuccessfulTraceStep } from '../../shared/control/desktopTrace';
import type { DesktopTrace } from '../../shared/control/desktopTrace';
import type { ControlSettingsStore } from './settingsStore';
import type { HelperWindow } from './windowsHelper';
import type { Interrupt } from './inputGuard';
import { bindUiaAction, uiaSummary, type UiaAction, type UiaListing } from './uiaControls';
import { readIdentity } from './windowIdentity';
import { focusBlock, fresh, observe, sceneChange, writeBlock, type Observation, type PreflightFailure, type Scene } from './observation';

export type Target = HelperWindow & { x:number; y:number; width:number; height:number; dpi:number };
export type UiaResult = 'done' | 'stale' | 'unknown';
export interface DesktopIO {
  uia?: {
    probe(target:Target, action:UiaAction, until:number, signal:AbortSignal, expected:Scene):Promise<boolean>;
    execute(target:Target, action:UiaAction, until:number, signal:AbortSignal, expected:Scene, ready:()=>boolean):Promise<UiaResult>;
  };
  arm(stop:(reason:Interrupt)=>void, signal:AbortSignal, awaitingApproval:()=>boolean, settings:DesktopControlSettings, target:Target, rejectVoice?:()=>void):(()=>void)|Promise<()=>void>;
  confirm(partner:Partner, text:string, signal:AbortSignal, settings:DesktopControlSettings):Promise<Target|null>;
  check(target:Target, signal:AbortSignal):Promise<Scene|null>;
  look(target:Target, signal:AbortSignal, allowActions:boolean):Promise<string|UiaListing|null>;
  focus(target:Target, expiresAt:number, signal:AbortSignal, expected:Scene, ready:()=>boolean):Promise<boolean>;
}
type VoiceCard = (card:VoiceApproval|null)=>void;
const localPartner:Partner={id:'voice-local',name:'本地助手',baseUrl:'仅在此电脑',provider:'local',avatar:'',model:null,effort:null};
type Pending = {
  voice?:VoiceCard; target:Target; partner:Partner; settings:DesktopControlSettings; client:LocalClient;
  channelId:string; requestId:string; text:string; expiresAt:number;
};
type Slot = {
  rejectVoice?:()=>void;
  voiceDecision?:(id:string,v:string,allow:boolean)=>boolean;
  releaseInput?:()=>void; acting?:Promise<UiaResult>;
  preview?:(id:string,version:string)=>{text:string;expiresAt:number}|null;
  controller:AbortController; release?:()=>void; timer?:ReturnType<typeof setTimeout>;
  awaitingApproval?:boolean; pending?:Pending; decision?:(id:string,version:string,allowed:boolean)=>void;
  channelId?:string; trace?:DesktopTraceRecorder;
};
type TaskCall = ControlToolCall | UiaToolCall;
function isNamedWrite(call:TaskCall):call is UiaWriteCall {
  return (call.name==='desktop_click'||call.name==='desktop_type') && 'controlId' in call.arguments;
}
const denied = {ok:false,code:'DENIED'} as const;
const stale = {ok:false,code:'STALE'} as const;

export function createDesktopRun(settings:ControlSettingsStore, io:DesktopIO) {
  const permitted=new Set(['desktop_windows','desktop_look','desktop_focus',...(io.uia?['desktop_click','desktop_type']:[])]);
  let current:Slot|undefined;
  // S214: last desktop task trace per channel — main-process memory only (no disk, no logs).
  // Cleared when a new desktop task begins, when discarded from the preview dialog, or on app quit.
  const traces=new Map<string,DesktopTrace>();
  function end(slot:Slot, reason?:Interrupt) {
    if (slot!==current) return false;
    current=undefined;
    clearTimeout(slot.timer);
    slot.preview=undefined;
    slot.controller.abort(reason);
    if (slot.trace && slot.channelId) traces.set(slot.channelId, slot.trace.finish());
    try { slot.release?.(); } finally {
      // Abort first. A confirmed native operation must settle before handoff.
      if (slot.acting) void slot.acting.then(slot.releaseInput,slot.releaseInput);
      else slot.releaseInput?.();
    }
    return true;
  }
  const stop=()=>current ? end(current,'emergency-stop') : false;
  settings.setRevokeHandler(stop);

  async function prepare(client:LocalClient,channelId:string,key:string,text:string,voice?:VoiceCard) {
    if (current) throw Error('BUSY');
    const slot:Slot={controller:new AbortController()};
    current=slot;
    const {signal}=slot.controller;
    try {
      const prefs=await settings.read();
      if (signal.aborted || !prefs.ok || !prefs.data.enabled) throw Error('DENIED');
      let partner=localPartner;
      if (!voice) {
        const channel=(await client.request('/v1/channels')).items.find(c=>c.id===channelId);
        const id=channel?.partnerId;
        if (signal.aborted || channel?.kind!=='direct' || !id || (id!=='deepseek' && !customId(id))) throw Error('DENIED');
        const remote=(await client.request('/v1/partners')).items.find(p=>p.id===id);
        if (signal.aborted || !remote || (id!=='deepseek' && (remote.kind!=='api'||!remote.baseUrl||!remote.revision))) throw Error('DENIED');
        partner=remote;
      } else if (!prefs.data.commandBarEnabled || !io.uia) throw Error('DENIED');
      const task=randomUUID();
      const instance=await client.request(`/v1/internal/remote/ai/${task}/acquire`,'POST',{}).catch(error=>{
        if (signal.aborted) throw Error('CANCELLED');
        throw Error(error?.message==='BUSY'||error?.message==='REVISION_CONFLICT'?'BUSY':'UNAVAILABLE');
      });
      if (typeof instance!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(instance)) throw Error('DENIED');
      slot.releaseInput=()=>{
        void client.request(`/v1/internal/remote/ai/${task}/release`,'POST',{instance}).catch(()=>{});
      };
      if (signal.aborted) { slot.releaseInput(); throw Error('CANCELLED'); }
      const chosen=await io.confirm(partner,text,signal,prefs.data);
      if (!chosen || signal.aborted) throw Error('CANCELLED');
      const target=Object.freeze({...chosen});
      if (!readIdentity({hwnd:target.hwnd,pid:target.pid,stamp:target.stamp})) throw Error('STALE');
      const expiresAt=Date.now()+180000;
      slot.timer=setTimeout(()=>end(slot),180000);
      const release=await io.arm(reason=>end(slot,reason),signal,()=>!!slot.awaitingApproval,prefs.data,target,voice?()=>slot.rejectVoice?.():undefined);
      if (signal.aborted) { release(); throw Error('CANCELLED'); }
      slot.release=release;
      if (!await io.check(target,signal) || signal.aborted || Date.now()>=expiresAt) throw Error('STALE');
      const requestId='desktopTask_'+createHash('sha256').update(key).digest('hex');
      slot.pending={voice,target,partner,settings:prefs.data,channelId,requestId,text,client,expiresAt};
      return {slot,requestId};
    } catch(error) {
      end(slot);
      throw error;
    }
  }

  async function send(client:LocalClient,channelId:string,key:string,text:string,draftRevision:number|null) {
    const {slot,requestId}=await prepare(client,channelId,key,text);
    try {
      slot.controller.signal.throwIfAborted();
      return await client.request(`/v1/channels/${channelId}/messages`,'POST',{requestId,text,draftRevision});
    } catch(error) {end(slot); throw error;}
  }

  async function voice(client:LocalClient,text:string,action:VoiceAction,card:VoiceCard):Promise<VoiceOutcome> {
    const channelId=randomUUID();
    const {slot,requestId}=await prepare(client,channelId,randomUUID(),text,card);
    try {
      const lease=begin({channelId,requestId,text,runId:randomUUID(),partnerId:localPartner.id},slot.controller.signal);
      return await executeIntent(lease,action);
    } finally { end(slot); }
  }

  const begin:StartControl=(job,upstream)=>{
    const slot=current, p=slot?.pending;
    if (!slot || !p || job.requestId!==p.requestId || job.channelId!==p.channelId ||
        job.partnerId!==p.partner.id || job.text!==p.text) throw Error('NOT_CONFIGURED');
    slot.pending=undefined;
    const {partner,client,target,expiresAt}=p;
    const identity={hwnd:target.hwnd,pid:target.pid,stamp:target.stamp};
    const session=createControlSession({now:Date.now,onRevoke:()=>end(slot)});
    const grant=session.begin({confirmed:true,runId:job.runId,allowed:[identity],expiresAt,settings:p.settings});
    if (!grant || upstream.aborted || (!p.voice && partner.id!=='deepseek' &&
        (job.partner?.id!==partner.id || job.partner?.baseUrl!==partner.baseUrl || job.partner?.revision!==partner.revision))) {
      end(slot);
      session.revoke('closed');
      throw Error('NOT_CONFIGURED');
    }
    const {signal}=slot.controller;
    upstream.addEventListener('abort',()=>end(slot),{once:true,signal});
    let windowId:string|undefined;
    let view:Observation|undefined;
    let listing:UiaListing|undefined;
    const secret=randomBytes(32);
    const live=()=>!signal.aborted && session.stillWanted(grant,identity);
    const verified=async(abort:AbortSignal):Promise<Scene|null>=>{
      if (abort.aborted || !live()) return null;
      try {
        const scene=await io.check(target,abort);
        if (scene && !abort.aborted && live()) return scene;
      } catch { /* Losing native verification must end the grant, not just one tool call. */ }
      end(slot,'target-changed');
      return null;
    };
    // S214: record the trace of this desktop task (memory only). A new task replaces the
    // previous trace of the same channel; if begin fails above, the old trace is untouched.
    if (!p.voice) traces.delete(p.channelId);
    const trace=createDesktopTraceRecorder({userText:p.text,partnerId:partner.id,targetProgram:target.program,startedAt:Date.now()});
    if (!p.voice) slot.trace=trace;
    slot.channelId=p.channelId;
    // An aborted native call may settle after a new task has replaced this trace.
    const publishTrace=()=>{if (!p.voice && current===slot && !signal.aborted) traces.set(p.channelId,trace.snapshot());};

    // Reasons are kept in the local step trace only. API callers still receive
    // the existing fixed STALE code and no native facts about the desktop.
    type LocalResult=ControlToolResult & {reason?:PreflightFailure};
    const blocked=(reason:PreflightFailure):LocalResult=>({...stale,reason});
    async function approve(inputId:string, abort:AbortSignal, observation:Observation, action?:UiaAction, controlId?:string):Promise<LocalResult> {
      // Reserve this observation for a single attempt, including denied or lost approvals.
      view=undefined;
      listing=undefined;
      const operation=action?.operation??'desktop_focus';
      const summary=action ? uiaSummary(target,action) : '切换到已选窗口 · '+target.program;
      if (!summary) return denied;
      const until=Math.min(expiresAt,observation.expiresAt,Date.now()+44000);
      const callId=randomUUID(), runId=job.runId;
      const resourceVersion=createHmac('sha256',secret)
        .update(JSON.stringify([runId,callId,inputId,operation,'desktop',grant?.generation,grant?.scope,
          observation,target,controlId,action,until])).digest('hex');
      const claim={runId,callId,resourceVersion};
      const matches=(t:ControlTicket)=>t.runId===runId && t.callId===callId && t.resourceVersion===resourceVersion && t.expiresAt===until;
      const active=()=>!abort.aborted && live() && fresh(observation) && Date.now()<until;
      if (action) {
        if (!io.uia || !active() || !await io.uia.probe(target,action,until,abort,observation.scene))
          return blocked(fresh(observation)?'NATIVE_CHECK_FAILED':'VIEW_EXPIRED');
        const checked=active() && await verified(abort);
        if (!checked || !active()) return blocked(fresh(observation)?'NATIVE_CHECK_FAILED':'VIEW_EXPIRED');
        const reason=writeBlock(observation,checked);
        if (reason) return blocked(reason);
      }
      let finish!:(allow:boolean)=>void;
      const decision=new Promise<boolean>(resolve=>{finish=resolve;});
      let previewed=operation!=='desktop_type';
      const decide=(allow:boolean)=>{
        if (!slot!.awaitingApproval) return;
        slot!.awaitingApproval=false;
        slot!.preview=undefined;
        finish(allow && previewed);
      };
      const cancel=()=>decide(false);
      const timer=setTimeout(cancel,Math.max(0,until-Date.now()));
      abort.addEventListener('abort',cancel,{once:true});
      slot!.awaitingApproval=true;
      if (action?.operation==='desktop_type') {
        // A matching local card must fetch the exact frozen text before it
        // can approve. Proposals, traces and durable summaries omit this text.
        slot!.preview=(id,v)=>{
          if (id!==callId || v!==resourceVersion || !slot!.awaitingApproval || !active()) return null;
          previewed=true;
          return {text:action.text,expiresAt:until};
        };
      }
      const resolveCard=(id:string,v:string,allowed:boolean)=>{
        if(id!==callId || v!==resourceVersion || !slot!.awaitingApproval || !active()) return false;
        decide(allowed);
        return true;
      };
      if (p!.voice) {slot!.voiceDecision=resolveCard;slot!.rejectVoice=cancel;}
      else slot!.decision=resolveCard;
      let claimed=false;
      try {
        if (p!.voice) {
          if (!action || !active()) return denied;
          p!.voice({id:callId,resourceVersion,operation:action.operation,summary,expiresAt:until});
        } else {
          const t=await client.request('/v1/internal/control/propose','POST',{
            ...claim,operation,summary,expiresAt:until,
          });
          if (!matches(t)||t.state!=='pending') return denied;
        }
        if (!active() || !await decision) return fresh(observation) ? denied : blocked('VIEW_EXPIRED');
        const approved=active() && await verified(abort);
        if (!approved || !active()) return blocked(fresh(observation)?'NATIVE_CHECK_FAILED':'VIEW_EXPIRED');
        const changed=(action?writeBlock:focusBlock)(observation,approved,true);
        if (changed) return blocked(changed);
        if (!p!.voice) {
          const ticket=await client.request('/v1/internal/control/claim','POST',claim);
          if (!matches(ticket)||ticket.state!=='claimed') return denied;
        }
        claimed=true;
        const current=active() && await verified(abort);
        if (!current || !active()) return blocked(fresh(observation)?'NATIVE_CHECK_FAILED':'VIEW_EXPIRED');
        const afterClaim=sceneChange(approved,current);
        if (afterClaim) return blocked(afterClaim);
        slot!.acting=Promise.resolve().then(async():Promise<UiaResult>=>{
          if (!active()) return 'stale';
          if (action) return io.uia ? io.uia.execute(target,action,until,abort,current,active) : 'stale';
          return await io.focus(target,until,abort,current,active) ? 'done' : 'stale';
        });
        try {
          const result=await slot!.acting;
          if (result==='done' && active()) return {ok:true,kind:'done'};
          if (result==='unknown' || (action && result==='done')) return {ok:false,code:'UNKNOWN_RESULT'};
          return blocked(fresh(observation)?'NATIVE_CHECK_FAILED':'VIEW_EXPIRED');
        }
        finally { slot!.acting=undefined; }
      } finally {
        clearTimeout(timer);
        abort.removeEventListener('abort',cancel);
        slot!.awaitingApproval=false;
        slot!.decision=undefined;
        slot!.preview=undefined;
        slot!.voiceDecision=undefined;
        slot!.rejectVoice=undefined;
        if (p!.voice) p!.voice(null);
        else if (!claimed) void client.request('/v1/internal/control/cancel','POST',claim).catch(()=>{});
      }
    }

    const invokeCore=async(id:string,call:TaskCall,callSignal:AbortSignal):Promise<LocalResult>=>{
      const abort=AbortSignal.any([signal,callSignal]);
      if (!live() || abort.aborted || !permitted.has(call.name)) return denied;
      if (call.name==='desktop_click' || call.name==='desktop_type') {
        if (!io.uia || !isNamedWrite(call)) return denied;
        if (!view || !listing || view.windowId!==windowId || view.viewId!==call.arguments.viewId) return blocked('VIEW_USED');
        if (!fresh(view)) return blocked('VIEW_EXPIRED');
        const action=bindUiaAction(listing,call);
        if (!action) return denied;
        const scene=await verified(abort);
        if (!scene || abort.aborted || !live()) return stale;
        const reason=writeBlock(view,scene);
        if (reason) return blocked(reason);
        return approve(id,abort,view,action,call.arguments.controlId);
      }
      if (call.name!=='desktop_windows' && (!windowId || !('windowId' in call.arguments) || call.arguments.windowId!==windowId)) return denied;
      if (call.name==='desktop_focus' && (!view || !fresh(view))) return blocked(view?'VIEW_EXPIRED':'VIEW_USED');
      const scene=await verified(abort);
      if (!scene || abort.aborted || !live()) return stale;
      if (call.name==='desktop_windows') {
        listing=undefined;
        windowId=randomUUID();
        view=observe(windowId,scene,expiresAt);
        return {ok:true,kind:'windows',windows:[{windowId,title:target.program}]};
      }
      if (!windowId) return denied;
      if (call.name==='desktop_focus') {
        if (!view || view.windowId!==windowId) return blocked('VIEW_USED');
        const reason=focusBlock(view,scene);
        if (reason) return blocked(reason);
        return approve(id,abort,view);
      }
      if (call.name!=='desktop_look') return denied;
      view=undefined;
      listing=undefined;
      const next=observe(windowId,scene,expiresAt);
      const result=await io.look(target,abort,!!io.uia && writeBlock(next,scene)===null);
      const after=result!==null && await verified(abort);
      if (result===null || !after || abort.aborted || !live()) return stale;
      const changed=sceneChange(scene,after);
      if (changed || !fresh(next)) return blocked(changed??'VIEW_EXPIRED');
      view=next;
      listing=typeof result==='string' ? undefined : result;
      const controls=typeof result==='string' ? result : result.controls;
      return {ok:true,kind:'view',viewId:next.viewId,width:target.width,height:target.height,controls};
    };
    const invoke=async(id:string,call:TaskCall,callSignal:AbortSignal)=>{
      const args=call.name==='desktop_type' ? {textLength:[...call.arguments.text].length} : call.arguments;
      let outcome:LocalResult;
      try {
        outcome=await invokeCore(id,call,callSignal);
      } catch(error) {
        trace.record(call.name,args,{ok:false,code:'FAILED'});
        publishTrace();
        throw error;
      }
      trace.record(call.name,args,{ok:outcome.ok,code:outcome.ok?undefined:outcome.reason??outcome.code,result:outcome});
      publishTrace();
      return outcome.reason ? stale : outcome;
    };
    const tools=io.uia ? createUiaTools({permitted:true,invoke}) : createApiTools({permitted:true,invoke});
    signal.addEventListener('abort',()=>{
      listing=undefined;
      view=undefined;
      windowId=undefined;
      tools.stop();
      const reason=signal.reason;
      session.revokeIfCurrent(grant,reason==='takeover'||reason==='emergency-stop'||reason==='disconnected'?reason:'task-ended');
    },{once:true});
    // A provider can still send a batch despite parallel_tool_calls=false. One failure
    // must prevent all subsequent operations, including those in the same reply.
    return {tools:{
      get stopped(){return tools.stopped;},
      tools:()=>tools.tools().filter(t=>permitted.has(t.function.name)),
      stop:tools.stop,
      async run(calls,abort) {
        const results=[];
        for (const call of calls) {
          const [reply]=await tools.run([call],abort);
          if (!reply || JSON.parse(reply.content).ok!==true) tools.stop();
          results.push(reply);
        }
        return results;
      },
    },signal,close:()=>end(slot)};
  };
  // S214: the last trace with at least one successful step, or null (entry button hidden).
  function lastTrace(channelId:string):DesktopTrace|null {
    const trace=traces.get(channelId);
    if (!trace || !hasSuccessfulTraceStep(trace)) return null;
    return trace;
  }
  function discardTrace(channelId:string):boolean {
    return traces.delete(channelId);
  }
  return {send,begin,stop,voice,voiceDecision:(id:string,v:string,allow:boolean)=>current?.voiceDecision?.(id,v,allow)??false,pendingInput:(id:string,v:string)=>current?.preview?.(id,v)??null,
    decided:(id:string,v:string,allow:boolean)=>current?.decision?.(id,v,allow),lastTrace,discardTrace};
}
