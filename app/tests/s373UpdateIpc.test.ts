// @vitest-environment node
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(()=>({
  handlers: new Map<string, (...args:unknown[])=>unknown>(),
  invoke: vi.fn(), expose: vi.fn(), add: vi.fn(), remove: vi.fn(),
}));
vi.mock('electron',()=>({
  app:{isPackaged:false,getPath:()=>'/nonexistent-updater-test',once:vi.fn()},
  dialog:{showMessageBox:vi.fn()},
  ipcMain:{handle:(key:string,fn:(...args:unknown[])=>unknown)=>mocks.handlers.set(key,fn)},
  ipcRenderer:{invoke:mocks.invoke,on:mocks.add,removeListener:mocks.remove},
  contextBridge:{exposeInMainWorld:mocks.expose},
}));
it('exposes only fixed controls and unsubscribes the exact event handler',async()=>{
  await import('../src/preload/index');
  const bridge=mocks.expose.mock.calls.find(([name])=>name==='tellurion')![1].updates;
  expect(Object.keys(bridge).sort()).toEqual(['check','download','ignore','install','onChange','setAutomatic','state']);
  for (const name of ['state','check','download','install']) {
    expect(await bridge[name]('https://example.invalid')).toEqual({ok:false,code:'INVALID'});
    await bridge[name]();
  }
  await bridge.ignore('1.2.3');
  await bridge.setAutomatic(true);
  expect(mocks.invoke.mock.calls).toEqual([['updates:state'],['updates:check'],['updates:download'],['updates:install'],['updates:ignore','1.2.3'],['updates:setAutomatic',true]]);
  const cb=vi.fn();
  const off=bridge.onChange(cb);
  const [key,fn]=mocks.add.mock.calls.at(-1)!;
  expect(key).toBe('updates:changed');
  fn({}, {phase:'ready'});
  expect(cb).toHaveBeenCalledWith({phase:'ready'});
  off();
  expect(mocks.remove).toHaveBeenCalledWith(key,fn);
});
it('blocks subframes, auxiliary windows, feed URLs and malformed preferences',async()=>{
  const {registerUpdates}=await import('../src/main/updateIpc');
  const sender={mainFrame:{}};
  const event={sender,senderFrame:sender.mainFrame};
  registerUpdates(()=>({webContents:sender,isDestroyed:()=>false}) as never);
  const state=mocks.handlers.get('updates:state')!;
  expect(state(event)).toEqual({phase:'unsupported',automatic:false});
  expect(state({...event,senderFrame:{}})).toBeNull();
  expect(state({...event,sender:{}})).toBeNull();
  expect(mocks.handlers.get('updates:install')!(event,true)).toBeNull();
  expect(mocks.handlers.get('updates:check')!(event,'https://example.invalid')).toBeNull();
  expect(mocks.handlers.get('updates:setAutomatic')!(event,1)).toBeNull();
  expect(mocks.handlers.get('updates:ignore')!(event,'1.2.3/../../')).toBeNull();
  expect(mocks.handlers.get('updates:ignore')!(event,'1.2.3','extra')).toBeNull();
});
it('ships without a feed and collects all runtime licenses',()=>{
  const packaging=createRequire(import.meta.url)('../scripts/package-config.cjs');
  expect(packaging.loadBuilderYml().publish).toBeNull();
  const notices=packaging.runtimeNotices().join('\n');
  expect(notices).toContain('electron-updater 6.8.3');
  expect(notices).toContain('lazy-val 1.0.5');
});
