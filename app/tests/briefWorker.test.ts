// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { startLocal } from '../../protocol/local.mjs';
import { startBriefWorker } from '../src/main/briefs';
import { resetResponderState, type ResponderCallRequest } from '../src/main/responder';

beforeEach(()=>{vi.useFakeTimers();});
afterEach(()=>{vi.useRealTimers();resetResponderState();});

const job={channelId:'general',claimId:'claim',prompt:'讨论和模板',custom:true,responder:'deepseek'};
function start(){
  const enabled=vi.fn(()=>true);
  const request=vi.fn(async (_path:string,_method:string,_body:unknown):Promise<unknown>=>null)
    .mockResolvedValueOnce(job);
  const call=vi.fn(async (_req:ResponderCallRequest)=>'测试简报');
  const selection=vi.fn(async()=>({views:[{id:'deepseek' as const,kind:'api' as const,path:null,hasKey:true,billing:'api' as const}]}));
  const stop=startBriefWorker({client:{request:request as never},enabled,call,selection});
  return {enabled,call,selection,stop,request};
}
it('does not claim or spend when dispatch is disabled',async()=>{
  const f=start();
  f.enabled.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(45000);
  expect(f.request).not.toHaveBeenCalled();
  expect(f.call).not.toHaveBeenCalled();
  f.stop();
});
it('checks dispatch again between selection and a paid call',async()=>{
  const f=start();
  f.enabled.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(100);
  expect(f.selection).toHaveBeenCalled();
  expect(f.call).not.toHaveBeenCalled();
  f.stop();
});
it('uses the custom format and never repeats a provider call on lost acknowledgement',async()=>{
  const f=start();
  f.request.mockRejectedValueOnce(Error('lost'));
  await vi.advanceTimersByTimeAsync(30000);
  expect(f.call).toHaveBeenCalledTimes(1);
  const req=f.call.mock.calls[0][0];
  expect(req.messages[0].content).toContain('模板');
  expect(req.messages[1].content).toBe(job.prompt);
  expect(f.request.mock.calls[1]).toEqual(['/v1/internal/briefs/finish','POST',
    {claimId:'claim',result:{provider:'deepseek',body:'测试简报'}}]);
  f.stop();
});
it('does not echo provider errors to the service',async()=>{
  const f=start();
  f.call.mockRejectedValue(Error('private'));
  await vi.advanceTimersByTimeAsync(10);
  expect(f.request.mock.calls[1][2]).toEqual({claimId:'claim',result:null});
  f.stop();
});
it('serializes work, aborts on shutdown and drops late results',async()=>{
  const f=start();
  let release!:()=>void;
  f.call.mockImplementation(async()=>new Promise(resolve=>{release=()=>resolve('late');}));
  await vi.advanceTimersByTimeAsync(2);
  const signal=f.call.mock.calls[0][0].signal;
  expect(signal.aborted).toBe(false);
  f.stop();
  expect(signal.aborted).toBe(true);
  release();
  await vi.advanceTimersByTimeAsync(60000);
  expect(f.request).toHaveBeenCalledTimes(1);
});

const exe = resolve('../service/target/debug/tellurion-service.exe');
it.skipIf(!existsSync(exe))('posts through the Rust timer and main worker with no renderer or live provider',async()=>{
  vi.useRealTimers();
  const dir=await mkdtemp(join(tmpdir(),'tellurion-brief-'));
  vi.stubEnv('TELLURION_CRON_TICK_MS','30');
  const client=await startLocal(exe,dir,{demo:true,providers:{}});
  let stop:(()=>void)|undefined;
  try {
    const room='/v1/channels/lab/messages';
    await client.request(room,'POST',{requestId:'note',text:'本轮讨论',note:true,draftRevision:null});
    await client.request('/v1/cron/briefs','POST',{channelId:'lab',time:'00:00',template:'按进度分组',
      revision:null,enabled:true,remove:false});
    const call=vi.fn(async (_req:ResponderCallRequest)=>'离线生成的简报');
    // Start the consumer only after several service ticks have elapsed.
    await new Promise(r=>setTimeout(r,300));
    stop=startBriefWorker({client,enabled:()=>true,call,
      selection:async()=>({views:[{id:'deepseek',kind:'api',path:null,hasKey:true,billing:'api'}]})});
    await vi.waitFor(async()=>{
      expect((await client.request('/v1/cron/briefs'))[0].lastOutcome).toBe('ok');
    },{timeout:4000,interval:60});
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].messages[1].content).toContain('按进度分组');
    const page=await client.request(room);
    expect(page.items.filter(m=>m.kind==='summary').map(m=>m.text)).toEqual(['离线生成的简报']);
  } finally {
    stop?.();
    vi.unstubAllEnvs();
    await client.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  }
},10000);
