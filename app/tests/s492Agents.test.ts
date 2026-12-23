// @vitest-environment node
// S492: updates for ACP agents. Nothing here runs a real agent, npm or PowerShell.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAgent, windowsAgents, withAgents } from '../src/main/agentUpdates';
import { programFlow, type Runtime } from '../src/main/programFlow';
import type { ProgramState } from '../src/shared/programUpdates';
import { findAgent } from '../../protocol/acpAgents.mjs';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(f => f()); vi.useRealTimers(); });
const signal = AbortSignal.timeout(60000);

function computer() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'agents-')));
  cleanups.push(() => rmSync(root,{ recursive:true, force:true }));
  const prefix = join(root,'npm');
  mkdirSync(prefix);
  const env = { APPDATA:root, ProgramFiles:join(root,'pf'), SystemRoot:join(root,'win') };
  const file = (path: string, text = '') => { mkdirSync(dirname(path),{ recursive:true }); writeFileSync(path,text); return path; };
  const pkg = (name: string, version: string, bin: Record<string,string>) => {
    const at = join(prefix,'node_modules',...name.split('/'));
    for (const b of Object.values(bin)) file(join(at,b),'#!/usr/bin/env node\n');
    file(join(at,'package.json'),JSON.stringify({ name, version, bin }));
    return join(at,Object.values(bin)[0]);
  };
  const calls: string[][] = [];
  const answers = { newest:'1.1.0', greet:true, busy:'free', policy:'ok', prefix };
  const run = vi.fn(async (exe: string, args: string[], _signal: AbortSignal, _cwd: string, exchange?: unknown) => {
    if (exe.endsWith('powershell.exe')) return args.at(-1)!.includes('Win32_Process') ? answers.busy : answers.policy;
    if (exchange) { calls.push(['greet']); if (!answers.greet) throw Error(); return ''; }
    const npm = args[0]?.endsWith('npm-cli.js') ? args.slice(1) : null;
    if (!npm) { calls.push(args); return 'tool 2.3.4 (build 9)'; }
    if (npm[0] === 'prefix') return answers.prefix;
    calls.push(npm);
    if (npm[0] === 'view') return JSON.stringify(answers.newest);
    const [, name, version] = /^(.+)@([^@]+)$/.exec(npm[2])!;
    pkg(name,version,{ [name === 'pi-acp' ? 'pi-acp' : 'opencode']: name === 'pi-acp' ? 'dist/index.js' : 'bin/opencode.exe' });
    return '';
  });
  return { root, prefix, env, file, pkg, calls, answers, run, io: windowsAgents(root,run as never,env as never) };
}
function flowOf(pc: ReturnType<typeof computer>, id: string, exe: string) {
  const state: ProgramState = { automatic:true, rows:{ [id]:{ phase:'idle' } } };
  const io: Runtime = { ...pc.io, selected: () => exe, lease: async () => true, refresh() {}, save() {}, emit() {} };
  const flow = programFlow(state,io);
  cleanups.push(flow.stop);
  return { state, flow };
}

const win = describe.runIf(process.platform === 'win32');
win('npm agents', () => {
  it('installs a pinned version of the package this program belongs to and greets it again',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    const { flow, state } = flowOf(pc,'pi',exe);
    await flow.check('pi');
    expect(pc.calls).toEqual([['view','pi-acp','version','--json'],['greet'],['install','-g','pi-acp@1.1.0'],['greet']]);
    expect(state.rows.pi).toMatchObject({ phase:'updated', version:'1.1.0', previous:'1.0.9', paused:false });
  });
  it('puts the old version back when the new one no longer answers',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    const { flow, state } = flowOf(pc,'pi',exe);
    const install = pc.run.getMockImplementation()!;
    pc.run.mockImplementation(async (...args) => {
      const out = await install(...args);
      if (args[1][1] === 'install') pc.answers.greet = String(args[1][3]).endsWith('@1.0.9');
      return out;
    });
    await flow.check('pi');
    expect(pc.calls.filter(c => c[0] === 'install').map(c => c[2])).toEqual(['pi-acp@1.1.0','pi-acp@1.0.9']);
    expect(state.rows.pi).toMatchObject({ phase:'restored', version:'1.0.9', paused:true });
  });
  it('does not blame a new version for an agent that never answered',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    pc.answers.greet = false;
    const { flow, state } = flowOf(pc,'pi',exe);
    await flow.check('pi');
    expect(state.rows.pi).toMatchObject({ phase:'updated', version:'1.1.0' });
    expect(pc.calls.filter(c => c[0] === 'greet')).toHaveLength(1);
  });
  it('keeps an installation under its old package name on that package',async () => {
    const pc = computer(), exe = pc.pkg('opencode-ai','1.0.0',{ opencode:'bin/opencode.exe' });
    expect(findAgent('opencode',pc.prefix)).toBe(exe);
    expect(await pc.io.source('opencode',exe,signal)).toBe('npm');
    await pc.io.latest(signal,'opencode',exe);
    expect(pc.calls).toEqual([['view','opencode-ai','version','--json']]);
    // Both installed, the new one without its program: the old one is still the one in use.
    pc.file(join(pc.prefix,'node_modules','@opencode','cli','package.json'),'{"name":"@opencode/cli","version":"2.0.0"}');
    expect(findAgent('opencode',pc.prefix)).toBe(exe);
    await pc.io.latest(signal,'opencode',exe);
    expect(pc.calls.at(-1)?.[1]).toBe('opencode-ai');
    const renamed = pc.pkg('@opencode/cli','2.0.0',{ opencode:'bin/opencode.exe' });
    expect(findAgent('opencode',pc.prefix)).toBe(renamed);
  });
  it('leaves another prefix, an elevated session and a foreign package alone',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    pc.answers.prefix = join(pc.root,'elsewhere');
    expect(await pc.io.source('pi',exe,signal)).toBeNull();
    pc.answers.prefix = pc.prefix;
    pc.answers.policy = '';
    expect(await pc.io.source('pi',exe,signal)).toBeNull();
    pc.answers.policy = 'ok';
    expect(await pc.io.source('kimi',exe,signal)).toBeNull();
    expect(await pc.io.source('pi',exe,signal)).toBe('npm');
  });
  it('pauses, without touching anything else, when a failed install leaves no program behind',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    const state: ProgramState = { automatic:true, rows:{ pi:{ phase:'idle' } } };
    const run = pc.run.getMockImplementation()!;
    pc.run.mockImplementation(async (...args) => {
      if (args[1][1] !== 'install') return run(...args);
      pc.calls.push(args[1].slice(1));
      rmSync(join(pc.prefix,'node_modules'),{ recursive:true });
      throw Error();
    });
    const flow = programFlow(state,{ ...pc.io, selected: () => findAgent('pi',pc.prefix) ?? undefined, lease: async () => true, refresh() {}, save() {}, emit() {} });
    cleanups.push(flow.stop);
    expect(findAgent('pi',pc.prefix)).toBe(exe);
    await flow.check('pi');
    expect(state.rows.pi).toMatchObject({ phase:'paused', paused:true });
    expect(pc.calls.filter(c => c[0] === 'install')).toHaveLength(1);
  });
  it('counts a node process with a hidden path as busy',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    await pc.io.busy('pi',exe,signal);
    expect(pc.run.mock.calls.at(-1)![1].at(-1)).toContain("@('index.js','node.exe') -contains $_.Name");
  });
  it('waits while the agent runs',async () => {
    const pc = computer(), exe = pc.pkg('pi-acp','1.0.9',{ 'pi-acp':'dist/index.js' });
    pc.answers.busy = 'busy';
    const { flow, state } = flowOf(pc,'pi',exe);
    await flow.check('pi');
    expect(state.rows.pi.phase).toBe('deferred');
    expect(pc.calls).toEqual([]);
  });
});
win('other installations', () => {
  it('uses only a documented command that asks nothing',async () => {
    const pc = computer(), goose = pc.file(join(pc.root,'bin','goose.exe'));
    const { flow, state } = flowOf(pc,'goose',goose);
    await flow.check('goose');
    expect(pc.calls).toEqual([['greet'],['--version'],['greet'],['update'],['--version'],['greet']]);
    expect(state.rows.goose).toMatchObject({ phase:'current', version:'2.3.4' });
    expect(await pc.io.source('hermes',pc.file(join(pc.root,'bin','hermes.exe')),signal)).toBeNull();
    expect(await pc.io.source('goose',pc.file(join(pc.root,'scoop','apps','goose.exe')),signal)).toBeNull();
  });
  it('never runs the update command of a stranger with the same file name',async () => {
    const pc = computer(), exe = pc.file(join(pc.root,'bin','goose.exe'));
    pc.answers.greet = false;
    const { flow, state } = flowOf(pc,'goose',exe);
    await flow.check('goose');
    expect(state.rows.goose.phase).toBe('manual');
    expect(pc.calls).toEqual([['greet']]);
  });
  it('only shows the version of a program that updates itself',async () => {
    const pc = computer(), exe = pc.file(join(pc.root,'bin','devin.exe'));
    const { flow, state } = flowOf(pc,'devin',exe);
    await flow.check('devin');
    expect(pc.calls).toEqual([['version']]);
    expect(state.rows.devin).toMatchObject({ phase:'self', version:'2.3.4' });
  });
});

it('sends the three own programs and the agents to their own code',async () => {
  const io = (name: string) => ({ source:vi.fn(async () => name) }) as never;
  const both = withAgents(io('own'),io('agent'));
  expect(await both.source('claude','x',signal)).toBe('own');
  expect(await both.source('goose','x',signal)).toBe('agent');
  expect(['codex','deepseek','api-x','nope'].some(isAgent)).toBe(false);
});
it.each([['before the check',[false]],['during the check',[true,false]]])('changes nothing when the partner was removed %s',async (_when,answers) => {
  const install = vi.fn(async () => {}), left = [...answers];
  const state: ProgramState = { automatic:true, rows:{ pi:{ phase:'idle' } } };
  const flow = programFlow(state,{ selected: () => 'pi.js', wanted: async () => left.shift()!, lease: async () => true, busy: async () => false,
    source: async () => 'npm', version: async () => '1.0.0', latest: async () => '1.1.0', install, verify: async () => {}, refresh() {}, save() {}, emit() {} });
  cleanups.push(flow.stop);
  await flow.check('pi');
  expect(state.rows.pi.phase).toBe('deferred');
  expect(install).not.toHaveBeenCalled();
});
it('drops a row removed in the middle of its check, and an unreadable partner list means wait',async () => {
  const install = vi.fn(async () => {});
  const state: ProgramState = { automatic:true, rows:{ pi:{ phase:'idle' } } };
  const io: Runtime = { selected: () => 'pi.js', wanted: async () => true, lease: async () => true, busy: async () => false,
    source: async () => 'npm', version: async () => '1.0.0', latest: async () => { flow.track([]); return '1.1.0'; }, install, verify: async () => {}, refresh() {}, save() {}, emit() {} };
  const flow = programFlow(state,io);
  cleanups.push(flow.stop);
  await flow.check('pi');
  expect(state.rows.pi).toBeUndefined();
  flow.track([{ id:'pi', name:'Pi', url:'https://pi.example' }]);
  io.wanted = async () => { throw Error(); };
  await flow.check('pi');
  expect(state.rows.pi.phase).toBe('deferred');
  expect(install).not.toHaveBeenCalled();
});
it('follows agents as they are added and removed, and keeps their pause',async () => {
  vi.useFakeTimers();
  const state: ProgramState = { automatic:true, rows:{ claude:{phase:'idle'}, codex:{phase:'idle'}, gemini:{phase:'idle'}, goose:{phase:'paused',paused:true} } };
  const seen: string[] = [];
  const flow = programFlow(state,{ selected: (id: string) => { seen.push(id); return undefined; }, save() {}, emit() {} } as unknown as Runtime);
  cleanups.push(flow.stop);
  flow.start();
  const goose = { id:'goose', name:'Goose', url:'https://goose.example' }, pi = { id:'pi', name:'Pi', url:'https://pi.example' };
  flow.track([goose,pi]);
  expect(state.rows.goose).toMatchObject({ paused:true, name:'Goose' });
  flow.track([goose]);
  expect(state.rows.pi).toBeUndefined();
  await vi.advanceTimersByTimeAsync(200000);
  expect(seen).toEqual(['claude','codex','gemini']);
  flow.track([goose,pi]);
  await vi.advanceTimersByTimeAsync(60000);
  expect(seen.at(-1)).toBe('pi');
  expect(await flow.check('unknown')).toBe(state);
});
