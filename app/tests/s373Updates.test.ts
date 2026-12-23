// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { updateFlow } from '../src/main/updateFlow';
import type { UpdateState } from '../src/shared/updates';

const update = {isUpdateAvailable:true,updateInfo:{version:'1.2.3',files:[{url:'Tellurion-Setup-1.2.3.exe',sha512:'a'.repeat(86)+'=='}]}};
function setup(availability:'idle'|'unsupported'|'unconfigured'='idle',automatic=false) {
  const events = new EventEmitter();
  const client = Object.assign(events,{
    autoDownload:true,autoInstallOnAppQuit:true,allowDowngrade:true,allowPrerelease:true,
    checkForUpdates:vi.fn(async()=>update),
    downloadUpdate:vi.fn(async()=>['mock.exe']),
    quitAndInstall:vi.fn(),
  });
  const states:UpdateState[]=[];
  const engine=vi.fn(async()=>client);
  const confirm=vi.fn(async()=>false);
  const persist=vi.fn();
  const latest=vi.fn(async():Promise<{version:string;tag:string}|null>=>({version:'1.2.3',tag:'v1.2.3'}));
  const flow=updateFlow({availability,preferences:{automatic},persist,engine,latest,changed:s=>states.push(s),confirm});
  return {flow,client,states,engine,confirm,persist,latest};
}
afterEach(()=>vi.useRealTimers());
it.each(['unsupported','unconfigured'] as const)('never initializes the engine if %s',async status=>{
  vi.useFakeTimers();
  const {flow,engine,persist}=setup(status,true);
  flow.setAutomatic(true);
  await vi.advanceTimersByTimeAsync(60000);
  await flow.check(); await flow.download(); await flow.install();
  expect(flow.state()).toEqual({phase:status,automatic:false});
  expect(engine).not.toHaveBeenCalled();
  expect(persist).not.toHaveBeenCalled();
});
it('checks once after startup, never auto-downloads or installs on exit',async()=>{
  vi.useFakeTimers();
  const {flow,engine,client,latest}=setup('idle',true);
  await vi.advanceTimersByTimeAsync(29999);
  expect(latest).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(latest).toHaveBeenCalledOnce();
  expect(engine).not.toHaveBeenCalled();
  expect(flow.state().phase).toBe('available');
  expect(client.downloadUpdate).not.toHaveBeenCalled();
  await flow.download();
  expect(client.checkForUpdates).toHaveBeenCalledOnce();
  expect(client.quitAndInstall).not.toHaveBeenCalled();
  expect(client).toMatchObject({autoDownload:false,autoInstallOnAppQuit:false,allowDowngrade:false,allowPrerelease:false});
});
it('cancels pending checks and retains the actual preference on a failed save',async()=>{
  vi.useFakeTimers();
  const {flow,engine,persist}=setup('idle',true);
  flow.setAutomatic(false);
  persist.mockImplementationOnce(()=>{throw Error('private path');});
  expect(flow.setAutomatic(true)).toMatchObject({automatic:false,issue:'settings'});
  await vi.advanceTimersByTimeAsync(35000);
  expect(engine).not.toHaveBeenCalled();
});
it('coalesces clicks, reports monotone progress and requires fresh consent after Later',async()=>{
  const {flow,client,states,confirm,latest}=setup();
  await flow.install(); await flow.download();
  await Promise.all([flow.check(),flow.check()]);
  expect(latest).toHaveBeenCalledOnce();
  client.downloadUpdate.mockImplementationOnce(async()=>{
    for (const percent of [46.2,12,NaN,104]) client.emit('download-progress',{percent});
    return ['mock.exe'];
  });
  await Promise.all([flow.download(),flow.download()]);
  expect(client.checkForUpdates).toHaveBeenCalledOnce();
  expect(client.downloadUpdate).toHaveBeenCalledOnce();
  expect(states.filter(s=>s.phase==='downloading').map(s=>s.percent)).toEqual([0,46,100]);
  expect(confirm).toHaveBeenCalledWith('1.2.3');
  expect(flow.state().phase).toBe('ready');
  expect(client.quitAndInstall).not.toHaveBeenCalled();
  confirm.mockResolvedValue(true);
  await Promise.all([flow.install(),flow.install()]);
  expect(client.quitAndInstall).toHaveBeenCalledOnce();
  client.emit('error',Error('sensitive'));
  expect(flow.state()).toEqual({phase:'failed',issue:'install',automatic:false});
});
it('ignores confirmation arriving after quit',async()=>{
  const {flow,client,confirm}=setup();
  await flow.check();
  confirm.mockImplementationOnce(async()=>{flow.stop();return true;});
  await flow.download();
  expect(client.quitAndInstall).not.toHaveBeenCalled();
});
it('rejects missing checksums, handles network failures without exposing errors, and retries',async()=>{
  const {flow,client,latest}=setup();
  client.checkForUpdates.mockResolvedValueOnce({...update,updateInfo:{version:'1.2.3',files:[]}});
  await flow.check();
  expect(await flow.download()).toMatchObject({issue:'integrity'});
  expect(client.downloadUpdate).not.toHaveBeenCalled();
  latest.mockRejectedValueOnce(Error('net:: private url')).mockResolvedValueOnce(null);
  expect(await flow.check()).toEqual({phase:'failed',issue:'network',automatic:false});
  expect(await flow.check()).toMatchObject({phase:'current'});
  await flow.check();
  client.downloadUpdate.mockRejectedValueOnce(Error('checksum mismatch'));
  expect(await flow.download()).toMatchObject({phase:'failed',issue:'integrity'});
  expect(client.quitAndInstall).not.toHaveBeenCalled();
});
