// ACP v1: one child, one session, one prompt per Tellurion run.
// No client-side file access, terminals, login, MCP servers or persistent approvals.
import { killTree } from './killTree.mjs';
const record = v => !!v && typeof v==='object' && !Array.isArray(v);
const validId = v => typeof v==='string' && v.length>0 && v.length<=512 && !/\p{Cc}/u.test(v);
const cancelled = {outcome:{outcome:'cancelled'}};

function permission(params) {
  const {toolCall:tool,options}=params;
  if (!record(tool) || !validId(tool.toolCallId) || !validId(tool.title) ||
      !Array.isArray(options) || !options.every(o=>validId(o?.optionId)) ||
      new Set(options.map(o=>o.optionId)).size!==options.length) return null;
  const once=options.filter(o=>o.kind==='allow_once');
  if (once.length!==1) return null;
  const operation=tool.kind==='execute'?'command':tool.kind==='edit'?'file_edit':'other';
  // Keep agent-provided Markdown inert. Never authorize from a truncated description.
  const detail=JSON.stringify({kind:tool.kind,title:tool.title,locations:tool.locations,input:tool.rawInput,content:tool.content});
  if (/[\x60\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(detail) || Buffer.byteLength(detail)>3950) return null;
  return {operation,summary:'ACP · 仅本次\n\n~~~json\n'+detail+'\n~~~',optionId:once[0].optionId};
}

export function acpTurn(child,{cwd,prompt,runId,approve,onPartial,onWork,signal}) {
  return new Promise((resolve,reject)=>{
    let phase=1,sessionId,text='',buffer='',done=false,waiting=false,bytes=0,messages=0;
    const auth=new AbortController();
    const seen=new Set();
    const decoder=new TextDecoder('utf-8',{fatal:true});
    const work=event=>{ try { onWork?.(event); } catch {} };
    function finish(error,value) {
      if (done) return;
      done=true;
      signal?.removeEventListener('abort',abort);
      auth.abort();
      clearTimeout(deadline);
      try { child.stdin.end(); } catch {}
      if (child.exitCode===null) {
        const kill=()=>{ void killTree(child); };
        if (signal?.aborted) {
          const timer=setTimeout(kill,250);
          child.once('close',()=>clearTimeout(timer));
        } else kill();
      }
      if (error) reject(error); else resolve(value);
    }
    const fail=()=>finish(Error('ACP_FAILED'));
    function send(message) {
      if (done) return;
      try {
        if (child.stdin.writableLength>1048576) return fail();
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n');
      } catch { fail(); }
    }
    function abort() {
      if (sessionId && phase===3) send({method:'session/cancel',params:{sessionId}});
      finish(Error('CANCELLED'));
    }
    const deadline=setTimeout(fail,30000);
    function request({id,method,params}) {
      if (!(validId(id)||Number.isSafeInteger(id)) || seen.has(id) || seen.size>=256) return fail();
      seen.add(id);
      if (method!=='session/request_permission') {
        return send({id,error:{code:-32601,message:'Method not supported'}});
      }
      const card=phase===3 && !waiting && params?.sessionId===sessionId && permission(params);
      if (!card || !runId || !approve) return send({id,result:cancelled});
      waiting=true;
      Promise.resolve().then(()=>auth.signal.aborted?'cancelled':approve({
        operation:card.operation,summary:card.summary,runId,signal:auth.signal,
      })).catch(()=>'denied').then(answer=>{
        if (done) return;
        waiting=false;
        send({id,result:answer==='allowed'?{outcome:{outcome:'selected',optionId:card.optionId}}:cancelled});
      });
    }
    function update(params) {
      if (phase!==3 || params?.sessionId!==sessionId || !record(params.update)) return;
      const u=params.update;
      if (u.sessionUpdate==='agent_message_chunk' && u.content?.type==='text') {
        if (typeof u.content.text!=='string') return fail();
        bytes+=Buffer.byteLength(u.content.text);
        if (bytes>65536) return fail();
        text+=u.content.text;
        try { onPartial?.(text); } catch {}
      }
      if (['tool_call','tool_call_update'].includes(u.sessionUpdate) && validId(u.toolCallId)) {
        const key=u.toolCallId;
        if (['completed','failed'].includes(u.status)) work({type:'end',key});
        else work({type:'tool',key,value:''});
      }
    }
    function receive(msg) {
      if (!record(msg) || msg.jsonrpc!=='2.0' || ++messages>20000) return fail();
      if (typeof msg.method==='string') {
        if (Object.hasOwn(msg,'id')) return request(msg);
        if (msg.method==='session/update') update(msg.params);
        return;
      }
      const r=msg.result;
      if (msg.id!==phase) return fail();
      if (msg.error) {
        // Reuse the dispatcher's quota-hold matcher. Never return CLI text to the UI.
        const reason=Error('ACP_FAILED');
        if (typeof msg.error.message==='string') {
          Object.defineProperty(reason,'detail',{value:msg.error.message.slice(0,4096)});
        }
        return finish(reason);
      }
      if (!record(r)) return fail();
      if (phase===1) {
        if (r.protocolVersion!==1) return fail();
        send({id:++phase,method:'session/new',params:{cwd,mcpServers:[]}});
      } else if (phase===2) {
        if (!validId(r.sessionId)) return fail();
        clearTimeout(deadline);
        sessionId=r.sessionId;
        send({id:++phase,method:'session/prompt',params:{sessionId,prompt:[{type:'text',text:prompt}]}});
      } else {
        if (waiting || r.stopReason!=='end_turn' || !text.trim()) return fail();
        finish(null,{text,usage:r.usage});
      }
    }
    child.on('error',fail);
    child.on('close',fail);
    child.stdin.on('error',fail);
    child.stderr.on('error',fail);
    child.stderr.resume();
    child.stdout.on('error',fail);
    child.stdout.on('end',fail);
    child.stdout.on('data',chunk=>{
      if (done) return;
      try {
        const lines=(buffer+decoder.decode(chunk,{stream:true})).split('\n');
        buffer=lines.pop();
        if (buffer.length>1048576) return fail();
        for (const line of lines) {
          if (done) break;
          if (line.length>1048576) return fail();
          if (line.trim()) receive(JSON.parse(line));
        }
      } catch { fail(); }
    });
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort',abort,{once:true});
    send({id:1,method:'initialize',params:{protocolVersion:1,clientCapabilities:{},clientInfo:{name:'Tellurion',version:'0.1.0'}}});
  });
}
