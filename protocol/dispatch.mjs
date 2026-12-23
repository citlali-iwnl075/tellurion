import { supportsAcp } from './acpAgents.mjs';
import { MAX_IMAGE_BYTES, imageMimeOf, provide, sanitizeAccountEnv } from './providers.mjs';
import { claudeBlockedLimit, claudeCliReport, quotaLimitFromText } from './partnerQuota.mjs';
import { watchQuota } from './quota.mjs';
import { customId } from './apiEndpoint.mjs';

// S226b: a failed run whose cause is an exhausted quota gets limit:{resetsAt: ms|null}.
// Prefer a blocked rate_limit_event from this run; otherwise parse the provider's error text.
// The original error text itself is never sent to the service.
function failedQuotaLimit(rateLimitInfo, error) {
  const blocked = claudeBlockedLimit(rateLimitInfo);
  if (blocked) return blocked;
  const text = [error?.detail, error?.message].filter(v => typeof v === 'string' && v).join('\n');
  return quotaLimitFromText(text);
}

// This module runs in the trusted parent, never the renderer. The SQLite queue
// is authoritative. A lost HTTP response must never cause a second model call.
export function startDispatch(request, subscribe, profile, providers, initialSeq, control, runner, hooks) {
  const quota=watchQuota(request,profile,providers);
  const running=new Map();
  const desktopRuns=new Set();
  const connectionLost=new DOMException('Service connection lost','AbortError');
  // 4.2 mid-turn insert: runId -> { channelId, partnerId, writeUser }. Claude workspace runs and
  // (S177) API tool-loop runs (DeepSeek / custom) register.
  const activeRuns=new Map();
  if (hooks && typeof hooks==='object') {
    hooks.sendToRun=(channelId, partnerId, text)=>{
      if (typeof channelId!=='string' || typeof partnerId!=='string' || typeof text!=='string' || !text) return { injected:false };
      for (const entry of activeRuns.values()) {
        if (entry.channelId===channelId && entry.partnerId===partnerId) {
          try { return { injected: entry.writeUser(text)===true }; } catch { return { injected:false }; }
        }
      }
      return { injected:false };
    };
    hooks.activePartners=(channelId)=>{
      const ids=[];
      if (typeof channelId!=='string') return ids;
      for (const entry of activeRuns.values()) {
        if (entry.channelId===channelId && !ids.includes(entry.partnerId)) ids.push(entry.partnerId);
      }
      return ids;
    };
  }
  let closed=false, pumping=false, pending=false;
  const wake=()=>{
    if (closed) return;
    if (pumping) { pending=true;return; }
    pumping=true;
    void (async()=>{
      while (!closed && running.size<4) {
        const job=await request('/v1/internal/claim','POST');
        if (!job || closed) break;
        const controller=new AbortController();
        running.set(job.runId,controller);
        void execute(job,controller).catch(()=>{}).finally(()=>{
          running.delete(job.runId);
          if (job.partnerId==='codex') quota.refresh();
          wake();
        });
      }
    })().catch(()=>{}).finally(()=>{
      pumping=false;
      if (pending) {pending=false; wake();}
    });
  };
  async function execute(job,controller) {
    const path='/v1/internal/runs/'+job.runId;
    const update=async body=>{
      for (let attempt=0; ;attempt++) {
        try { return await request(path,'POST',body); }
        catch(e) {
          if (closed || e.status===409 || attempt>=2 || e.status===400) throw e;
          await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));
        }
      }
    };
    // S409b: 最终状态（completed / failed / interrupted）写失败就用同一份内容重试：间隔 1、2、5、10 秒，
    // 之后每 10 秒；累计 60 秒都写不进去才放弃。409 当作成功（服务端已落库，重复写 completed 会回 409
    // 且不会多出一则回复），closed 就停。回 'ok' | 'failed'（60 秒都没写成）| 'closed'。
    const FINAL_RETRY_MS=[1000,2000,5000,10000];
    const updateFinal=async body=>{
      const since=Date.now();
      let tries=0;
      for(;;) {
        if (closed) return 'closed';
        try { await request(path,'POST',body); return 'ok'; }
        catch(e) {
          if (closed) return 'closed';
          if (e?.status===409) return 'ok';
          // The service refused this very content: sending it again cannot help.
          if (e?.status>=400 && e.status<500 && e.status!==408 && e.status!==429) return 'failed';
          const elapsed=Date.now()-since;
          if (elapsed>=60000) return 'failed';
          const wait=Math.min(FINAL_RETRY_MS[Math.min(tries,FINAL_RETRY_MS.length-1)],60000-elapsed);
          tries++;
          await new Promise(resolve=>setTimeout(resolve,wait));
        }
      }
    };
    const workspace=typeof job.workspaceDir==='string' && job.workspaceDir.length>0;
    // S147: runs with a team workspace folder get 30 minutes; all others keep 180 seconds.
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(workspace?1800000:180000)]);
    const closePermissions=()=>providers.onCommandEnd?.(job.runId);
    if (workspace) signal.addEventListener('abort',closePermissions,{once:true});
    const steps=['provider.request'];
    let reporting=job.teamChannel===true && typeof providers.onWork==='function';
    const work=event=>{
      if (!reporting) return;
      try { providers.onWork({channelId:job.channelId,partnerId:job.partnerId,runId:job.runId,event}); }
      catch { /* presentation must never change an approval or the outcome of a run */ }
    };
    let timer,lease,steer;
    let progress=Promise.resolve();
    // S409: a run stopped by continuous progress-update failures is failed, not interrupted.
    let progressStop=false;
    let partial='';
    const onPartial=(text)=>{ partial=typeof text==='string'?text:''; };
    // S226: last rate_limit_event seen during this run; reported once when the run ends.
    let rateLimitInfo=null, quotaReport=null, quotaPath=null, quotaAccount=null;
    try {
      await update({phase:'running',steps});
      signal.throwIfAborted();
      let busy=false;
      let progressFailSince=0;
      timer=setInterval(()=>{
        if (busy) return;
        busy=true;
        progress=update({phase:'running',steps}).then(()=>{ progressFailSince=0; },(e)=>{
          // S409: 409 still stops at once (and closed behaves as before). Any other failure keeps
          // the run going; only 60 seconds of consecutive failures stop it, marked failed.
          if (closed || e?.status===409) { controller.abort(); return; }
          const now=Date.now();
          if (!progressFailSince) progressFailSince=now;
          if (now-progressFailSince>=60000) { progressStop=true; controller.abort(); }
        }).finally(()=>{busy=false;});
      },3000);
      let cfg;
      if (supportsAcp(job.partnerId)) {
        const path=providers.resolveAcp?.(job.partnerId);
        if (!path) throw Error('NOT_CONFIGURED');
        cfg={path,onPartial,approve:job.kind==='summary'?undefined:providers.approve};
      } else if (customId(job.partnerId)) {
        // Resolve at claim time, never from a renderer, chat message or cached URL.
        // The service blocks destination changes while a job is queued/running.
        const {items}=await request('/v1/partners');
        signal.throwIfAborted();
        const matches=items.filter(p=>p.id===job.partnerId);
        if (matches.length!==1 || matches[0].kind!=='api') throw Error('NOT_CONFIGURED');
        // S160b: API partners stream when onPartial is present, so an interrupted run keeps the
        // text received so far (same hook as the workspace branch below).
        cfg={partner:matches[0], partnerKey:providers.partnerKey, onPartial};
      } else {
        const settings=Object.hasOwn(providers,job.partnerId)?providers[job.partnerId]:null;
        // 主进程工具派送注入点（技能／资料库 MCP）；没挂时 cfg 与原来同一个对象。
        // S147: workspace runs (first batch) deliver no skills and write no tellurion-mcp.json into the user's folder.
        // 1b: workspace runs get the pre-run folder check hook, the approval hook (Claude streaming
        // runner), path containment, tool delivery (A.7), #20 file edits, interrupted
        // partial text (A.8) and mid-turn user injection (4.2).
        if (settings && workspace) {
          cfg={...settings};
          if (typeof providers.workspaceCheck==='function') cfg.workspaceCheck=providers.workspaceCheck;
          if (typeof providers.autoEdit==='function') cfg.autoEdit=()=>providers.autoEdit({
            partnerId:job.partnerId,channelId:job.channelId,root:job.workspaceDir});
          if (typeof providers.approve==='function') {
            // Only a claimed workspace run can provide a scope. Never trust a
            // tool-supplied run, partner, folder, description or rendered summary.
            cfg.approve=input=>providers.approve({...input,runId:job.runId,
              scope:input.operation==='command' && (job.partnerId==='claude' || job.partnerId==='codex')
                ? {partnerId:job.partnerId,channelId:job.channelId,root:job.workspaceDir} : undefined});
          }
          if (typeof providers.workspaceResolve==='function') cfg.workspaceResolve=providers.workspaceResolve;
          if (typeof providers.prepareRun==='function') cfg.prepareRun=providers.prepareRun;
          if (providers.fileEdits) cfg.fileEdits=providers.fileEdits;
          // The CLI may describe targets, never the account of the running job.
          // Record a bounded set of outcome codes; no paths, commands or errors.
          if (typeof providers.checkpoint==='function') {
            cfg.checkpoint=async ({cwd,targets,signal:localSignal})=>{
              if (signal.aborted || localSignal?.aborted) return false;
              const active=localSignal ? AbortSignal.any([signal,localSignal]) : signal;
              let status;
              try {
                status=await providers.checkpoint({cwd,targets,signal:active,runId:job.runId,channelId:job.channelId,
                  filePolicy:job.filePolicy==='auto-edit'?'auto-edit':'ask'});
              } catch { status='blocked'; }
              if (active.aborted) return false;
              if (status==='unchanged') return true;
              const step=status==='saved'?'revision.saved':
                status==='partial' && targets===null?'revision.partial':'revision.blocked';
              if (!steps.includes(step)) steps.push(step);
              return step!=='revision.blocked';
            };
          }
          cfg.onPartial=onPartial;
          cfg.onReady=(session)=>{
            if (session && typeof session.writeUser==='function' && !controller.signal.aborted) {
              activeRuns.set(job.runId,{channelId:job.channelId,partnerId:job.partnerId,writeUser:session.writeUser});
            }
          };
        } else {
          // S160b: API partners (deepseek / custom, see customId branch above) stream when
          // onPartial is present; the hook is harmless for CLI partners, which ignore it.
          const hooks=typeof providers.prepareRun==='function' ? {prepareRun:providers.prepareRun} : {};
          cfg=settings && typeof settings==='object' ? {...settings,...hooks,onPartial} : settings;
        }
      }
      // S226: Claude streaming runs may emit rate_limit_event; keep only the last one.
      if (job.partnerId==='claude' && cfg && typeof cfg==='object') {
        const prev=cfg.onRateLimit;
        quotaPath=cfg.path;
        cfg={...cfg,onRateLimit:(info)=>{
          rateLimitInfo=info;
          // Timestamp at receipt, even if the turn finishes much later.
          quotaReport=claudeCliReport(info) ?? quotaReport;
          if (typeof prev==='function') { try { prev(info); } catch { /* ignore */ } }
        }};
      }
      // Never downgrade a queued desktop task to regular chat after revocation or restart.
      if (/^desktopTask_[a-f0-9]{64}$/.test(job.requestId)) {
        if (!control || stream.readyState!==1 || (job.partnerId!=='deepseek' && !customId(job.partnerId))) throw Error('NOT_CONFIGURED');
        desktopRuns.add(controller);
        signal.throwIfAborted();
        lease=control({runId:job.runId,requestId:job.requestId,partnerId:job.partnerId,
          channelId:job.channelId,text:job.text,partner:cfg?.partner}, signal);
        if (!lease?.tools || !lease.signal) throw Error('NOT_CONFIGURED');
        lease.signal.addEventListener('abort',()=>controller.abort(),{once:true,signal});
        if (lease.signal.aborted) controller.abort();
        signal.throwIfAborted();
        // S177: an interjection written while an API tool-loop run is active is drained before the
        // next model request. writeUser returns false once no step is left (or the run ends), so
        // svc:send falls back to the normal POST /messages queue instead of dropping the text.
        const pendingSteer=[];
        steer={accepting:true,drain:()=>pendingSteer.splice(0,pendingSteer.length)};
        activeRuns.set(job.runId,{channelId:job.channelId,partnerId:job.partnerId,
          writeUser:text=>{
            if (typeof text!=='string' || !text || steer.accepting!==true) return false;
            pendingSteer.push(text);
            return true;
          }});
        cfg=cfg && typeof cfg==='object' ? {...cfg,steer} : {steer};
      }
      // S221: "带上我自己的 Claude 设置" switch — re-read on every run through the main-process
      // hook; only Claude CLI runs change (providers.mjs drops `--setting-sources project,local`
      // when cfg.claudeUserSettings===true). Absent, false, throwing or non-boolean = isolated args.
      if (job.partnerId==='claude' && cfg && typeof cfg==='object' && typeof providers.claudeUserSettings==='function') {
        try {
          if ((await providers.claudeUserSettings())===true) cfg.claudeUserSettings=true;
        } catch { /* optional switch: a failing read keeps the isolated arguments */ }
      }
      // S344b/S344c: 多账号账号环境变量钩子（只 claude / codex）。主进程 providers.accountEnv(partnerId)
      // 每次 run 重读，回 { CLAUDE_CONFIG_DIR } / { CODEX_HOME }（额外账号）或 null（系统默认，不注入）。
      // 白名单过滤后才放进本次 run 的 cfg.accountEnv，切换账号只影响之后开始的 run；没接钩子、抛错、
      // 回传格式不对或相对路径一律当作没有，env 与现行为完全一样（沿用系统默认 ~/.claude、~/.codex）。
      if ((job.partnerId==='claude' || job.partnerId==='codex') && cfg && typeof cfg==='object' && typeof providers.accountEnv==='function') {
        try {
          const picked=sanitizeAccountEnv(job.partnerId,await providers.accountEnv(job.partnerId));
          if (picked) { cfg={...cfg,accountEnv:picked}; quotaAccount=picked; }
        } catch { /* optional hook: a failing read keeps the system default account */ }
      }
      // S415: Codex 原生聊天记录（②③）。主进程每次 run 重读选择（默认 off）、当前账号、团队名/任务名与
      // 会话映射；没接钩子、off、抛错、或不是 codex 的普通回复／目标任务跑 → 不加，行为与 ① 完全一样。
      // 摘要跑（kind==='summary'）和 responder 的 messages 调用不参与留档。
      if (job.partnerId==='codex' && cfg && typeof cfg==='object' && job.kind!=='summary' && !Array.isArray(job.messages) &&
          typeof providers.codexHistory==='function') {
        try {
          const plan=await providers.codexHistory(job,cfg.accountEnv?.CODEX_HOME ?? null);
          if (plan && typeof plan==='object') cfg={...cfg,codexHistory:plan};
        } catch { /* 映射/命名失败只降级成 ①，绝不让这轮回答失败 */ }
        signal.throwIfAborted();
      }
      // S323「关于我」：自我介绍只存在这台电脑；main 进程每次 run 重读，只以「关于使用者」段落
      // 附在提示词里（promptRules.aboutUserFor），空白不附。绝不写进 CLAUDE.md / AGENTS.md 或
      // ~/.claude / ~/.codex。摘要 run 不加；读取失败就照没写处理。
      if (job.kind!=='summary' && typeof providers.aboutUser==='function') {
        try {
          const about=await providers.aboutUser();
          if (typeof about==='string' && about.trim()) job={...job,aboutUser:about};
        } catch { /* optional: a failing read leaves the prompt untouched */ }
      }
      // S347 图片附件：只有 Claude / Codex 能看图。主进程 providers.attachmentContent(id) 用本地服务的
      // 附件端点取回原图字节（≤ MAX_IMAGE_BYTES），转成 base64 的 data 挂到该附件上，providers.mjs
      // 再把它做成 Claude 的 image content block 或 Codex 的 --image / localImage。其余伙伴（Gemini、
      // DeepSeek、自定义 API）不支持图片，不取字节，提示词照旧只给档名并明说「这张图你看不到」。
      // 没有钩子、读取失败、格式不对或超过上限：当作没取到，提示词同样留「这张图你看不到」。
      if (job.kind!=='summary' && (job.partnerId==='claude' || job.partnerId==='codex') &&
          Array.isArray(job.attachments) && job.attachments.length>0 &&
          typeof providers.attachmentContent==='function') {
        try {
          let changed=false;
          const attachments=await Promise.all(job.attachments.map(async (raw)=>{
            if (!raw || typeof raw!=='object' || raw.kind!=='image') return raw;
            const mime=imageMimeOf(raw);
            if (!mime || typeof raw.id!=='string' || !raw.id) return raw;
            try {
              const bytes=await providers.attachmentContent(raw.id);
              if (!bytes || typeof bytes.length!=='number' || bytes.length===0 || bytes.length>MAX_IMAGE_BYTES) return raw;
              changed=true;
              return {...raw,mime,data:Buffer.from(bytes).toString('base64')};
            } catch { return raw; }
          }));
          if (changed) job={...job,attachments};
        } catch { /* optional: a failing read keeps the text-only「这张图你看不到」note */ }
      }
      // S219 (#29): API partners in team channels get in-process team tools (team_system_status,
      // list_teams, send_team_message). Desktop tasks keep their control lease tools.
      let tools=lease?.tools;
      if (!tools && typeof providers.apiTeamTools==='function') {
        try {
          const built=await providers.apiTeamTools(job,signal);
          if (built && typeof built==='object' && typeof built.tools==='function' && typeof built.run==='function') tools=built;
        } catch { /* optional tools: a setup failure leaves the run text-only */ }
      }
      // Only an explicit desktop preference for this team's actual model can spend extra quota.
      // Never mutate the shared provider record or trust a tier supplied by the job.
      if (job.partnerId==='codex' && cfg && typeof cfg==='object') {
        const model=job.model??cfg.model;
        let fast=false;
        if (job.kind==='reply' && typeof model==='string' && model &&
            typeof job.teamId==='string' && job.teamId && typeof providers.codexFast==='function') {
          try { fast=(await providers.codexFast(model,job.teamId))===true; } catch { /* standard speed */ }
        }
        cfg={...cfg,codexFast:fast};
        signal.throwIfAborted();
      }
      if (reporting && cfg && typeof cfg==='object') cfg={...cfg,onWork:work};
      if (reporting && tools && !lease) {
        const original=tools;
        tools={
          beforeRequest:original.beforeRequest,
          tools:()=>original.tools(), get stopped(){return original.stopped;}, stop:()=>original.stop(),
          async run(calls,active) {
            work({type:'tool',key:'batch',value:''});
            try { return await original.run(calls,active); }
            finally { work({type:'end',key:'batch'}); }
          },
        };
      }
      // Only the trusted main process can grant @ dispatch. Neither model output nor a
      // persisted job can opt in. Reports, cross-team messages and desktop leases stay inert.
      const canMention=async ()=>{
        if (lease || !job.teamChannel || job.kind!=='reply' || job.crossTeam || job.peer?.kind==='report' ||
            typeof providers.allowPeerMentions!=='function') return false;
        try { return (await providers.allowPeerMentions(job.partnerId))===true; }
        catch { return false; }
      };
      const mentions=await canMention();
      signal.throwIfAborted();
      const reply=await provide({...job,peerMentions:mentions},cfg,profile,signal,tools,runner);
      clearInterval(timer); await progress;
      const completed={...reply,phase:'completed',steps:[...steps,'provider.reply']};
      delete completed.peerMentions;
      if (mentions && /[@＠]/u.test(reply.text) && await canMention()) completed.peerMentions=true;
      signal.throwIfAborted();
      // S409b: provide 已正常返回，写 completed 失败只能重试同一份内容，绝不改写成 failed；
      // 只有 60 秒都写不进去才标失败（标失败的那次写入同样重试）。
      if (await updateFinal(completed)==='failed' && !closed) {
        await updateFinal({phase:'failed',steps:[...steps,'provider.failed']});
      }
    } catch(e) {
      clearInterval(timer);await progress;
      if (closed || e.status===409) return;
      const interrupted=controller.signal.aborted && !progressStop;
      const step=progressStop?'failed':interrupted?'interrupted':signal.aborted?(workspace?'workspaceTimeout':'timeout'):
        e.signedOut===true || (/^(CLI_FAILED|PROVIDER_FAILED)$/.test(e.message) &&
          /^(?:error:\s*)?(?:not logged in|please (?:log|sign) in|authentication required|not authenticated)(?:[.!]|\s*·.*)?$/i.test(String(e.detail??'').trim()))?'signedOut':
        e.message==='WORKSPACE_MISSING'?'workspaceMissing':e.message==='WORKSPACE_INVALID'?'workspaceInvalid':
        e.message==='NOT_CONFIGURED'?'notConfigured':['BAD_MODEL','BAD_EFFORT'].includes(e.message)?'badModel':
        e.message==='ULTRACODE_UNAVAILABLE'?'ultracodeUnavailable':
        e.message==='TRUST_REQUIRED'?'trustRequired':'failed';
      // A.8 (S160a): an interrupted run keeps the assistant text received so far.
      const partialText=partial.trim();
      let limit=interrupted ? null : failedQuotaLimit(rateLimitInfo,e);
      // S404: this run used up an account the user has already switched away from. The service
      // sends the message again on the new account instead of making the partner wait.
      if (limit && typeof providers.accountEnv==='function' && (job.partnerId==='claude' || job.partnerId==='codex')) {
        try {
          const current=sanitizeAccountEnv(job.partnerId,await providers.accountEnv(job.partnerId));
          if (JSON.stringify(current ?? null)!==JSON.stringify(quotaAccount)) limit={...limit,accountChanged:true};
        } catch { /* unknown account: keep the ordinary wait */ }
      }
      // S409b: 最后状态写失败也要重试，免得服务端一直停在「进行中」。
      await updateFinal({
        phase:interrupted?'interrupted':'failed',
        steps:interrupted && controller.signal.reason===connectionLost
          ? [...steps,'provider.interrupted'].slice(0,63).concat('interrupted.connection')
          : [...steps,'provider.'+step],
        ...(interrupted && partialText ? {text:partialText} : {}),
        ...(limit ? {limit} : {}),
      });
    } finally {
      if (workspace) {
        signal.removeEventListener('abort',closePermissions);
        closePermissions();
      }
      work({type:'close'});
      reporting=false;
      if (steer) steer.accepting=false;
      if (activeRuns.get(job.runId)) activeRuns.delete(job.runId);
      desktopRuns.delete(controller);
      lease?.close();
      if (quotaReport && typeof quota.reportCliQuota==='function') {
        try {
          await quota.reportCliQuota(quotaReport,quotaPath,quotaAccount);
        } catch { /* quota is best-effort; never affects the run */ }
      }
    }
  }
  const stream=subscribe(initialSeq,e=>{
    const a=e.activity;
    if (a?.phase==='interrupted') running.get(a.runId)?.abort();
    if (a?.queued) wake();
  });
  const disconnect=()=>{
    // Record why we stopped before revoking permissions. Ordinary chat runs
    // survive stream reconnection. A pre-existing stop keeps its own reason.
    for(const controller of desktopRuns) controller.abort(connectionLost);
    providers.onCommandDisconnect?.();
  };
  stream.addEventListener('error',disconnect);
  stream.addEventListener('close',disconnect);
  const poll=setInterval(wake,2500);
  wake();
  return ()=>{
    closed=true;
    providers.onCommandDisconnect?.();
    quota.stop();
    clearInterval(poll);
    if (stream.readyState<2) stream.close();
    for (const controller of running.values()) controller.abort();
  };
}
