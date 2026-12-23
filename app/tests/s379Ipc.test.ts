// @vitest-environment node
import { it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mock = vi.hoisted(() => ({
  path:'', handlers:new Map<string,(...args:unknown[]) => any>(), quit:vi.fn(),
}));
vi.mock('electron',() => ({
  app:{isPackaged:true,getPath:() => mock.path,once:mock.quit},
  ipcMain:{handle:(key:string,fn:(...args:unknown[])=>unknown) => mock.handlers.set(key,fn)},
}));
vi.mock('../src/main/programRuntime',() => ({windowsPrograms:()=>({}), execute:vi.fn()}));
vi.mock('../src/main/providers',() => ({providerStore:()=>({providers:{}})}));
vi.mock('../src/main/service',() => ({serviceClient:()=>null}));
it.runIf(process.platform === 'win32')('limits updates to the main frame and persists opt-out and interruption',async () => {
  mock.path = mkdtempSync(join(tmpdir(),'s379ipc-'));
  vi.stubEnv('TELLURION_SMOKE','');
  try {
    const { registerProgramUpdates } = await import('../src/main/programIpc');
    const sender = {mainFrame:{},isDestroyed:()=>false,send:vi.fn()};
    const event = {sender,senderFrame:sender.mainFrame};
    const register = () => registerProgramUpdates(() => ({webContents:sender,isDestroyed:()=>false}) as never);
    const invoke = (action:string,...args:unknown[]) => mock.handlers.get('programUpdates:'+action)!(event,...args);
    register();
    expect(invoke('state').automatic).toBe(true);
    expect(mock.handlers.get('programUpdates:check')!({...event,senderFrame:{}},'codex')).toBeNull();
    expect(invoke('check','other.exe')).toBeNull();
    expect(invoke('check','claude','--help')).toBeNull();
    expect(invoke('setAutomatic',1)).toBeNull();
    expect(invoke('setAutomatic',false).automatic).toBe(false);
    expect((await invoke('check','claude')).rows.claude.phase).toBe('missing');
    const path = join(mock.path,'partner-updates.json');
    const saved = JSON.parse(readFileSync(path,'utf8'));
    saved.rows.codex = {phase:'updating',previous:'1.2.3'};
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path,JSON.stringify(saved));
    register();
    expect(invoke('state').automatic).toBe(false);
    expect(invoke('state').rows.codex).toMatchObject({phase:'paused',paused:true,previous:'1.2.3'});
  } finally {
    mock.quit.mock.calls.forEach(([,stop]) => stop());
    vi.unstubAllEnvs();
    rmSync(mock.path,{recursive:true,force:true});
  }
});
