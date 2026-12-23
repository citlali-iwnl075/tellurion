// @vitest-environment node
import { it, expect, vi, afterEach } from 'vitest';
import { programFlow, type Runtime } from '../src/main/programFlow';
import { execute, handshake, windowsPrograms } from '../src/main/programRuntime';
import type { ProgramState } from '../src/shared/programUpdates';

const cleanups: (()=>void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(f => f()); vi.useRealTimers(); });

function fake(overrides: Partial<Runtime> = {}, timeout?: number) {
  const state: ProgramState = { automatic:true, rows:{
    claude:{phase:'idle'},codex:{phase:'idle'},gemini:{phase:'idle'},
  }};
  const versions = new Map<string,string>();
  const calls: string[] = [];
  const io: Runtime = {
    selected: id => id+'.exe',
    busy: async () => false,
    lease: async (_id,_token,acquire) => { calls.push(acquire?'lock':'unlock'); return true; },
    version: async exe => versions.get(exe) ?? '1.2.9',
    source: async id => id === 'codex' ? 'npm' : 'native',
    latest: async () => '1.2.10',
    install: async (exe,target) => { calls.push(exe+' '+(target ?? 'update')); versions.set(exe,target ?? '2.0.0'); },
    verify: async () => { calls.push('verify'); },
    refresh: () => calls.push('refresh'),
    save: () => {}, emit: () => {},
    ...overrides,
  };
  const flow = programFlow(state,io,timeout);
  cleanups.push(flow.stop);
  return { state, flow, calls };
}

it.each(['claude','gemini','codex'] as const)('verifies %s before refresh and releases',async id => {
  const { flow,calls,state } = fake();
  await flow.check(id);
  expect(calls).toEqual(['lock',id+'.exe '+(id==='codex'?'1.2.10':'update'),'verify','refresh','unlock']);
  expect(state.rows[id]).toMatchObject({previous:'1.2.9',phase:'updated',paused:false});
});
it('pins rollback to the saved version and validates it',async () => {
  const { flow,calls,state } = fake({verify:vi.fn().mockRejectedValueOnce(Error('private')).mockResolvedValue(undefined)});
  await flow.check('codex');
  expect(calls).toEqual(['lock','codex.exe 1.2.10','codex.exe 1.2.9','unlock']);
  expect(state.rows.codex).toMatchObject({phase:'restored',version:'1.2.9',paused:true});
  expect(JSON.stringify(state)).not.toContain('private');
});
it('does not try to revert a native installation or retry a failed rollback',async () => {
  const { flow,calls,state } = fake({verify:async () => { throw Error(); }});
  await flow.check('gemini');
  await flow.check('codex');
  expect(state.rows.codex.phase).toBe('paused');
  expect(state.rows.gemini.paused).toBe(true);
  expect(calls.filter(x => x.includes('gemini'))).toEqual(['gemini.exe update']);
  expect(calls).not.toContain('refresh');
});
it.each(['1.2.9','1.2.8','1.2.10 && other','2.0.0-beta'])('never installs %s',async latest => {
  const {flow,calls} = fake({latest:async () => latest});
  await flow.check('codex');
  expect(calls).toEqual(['lock','unlock']);
});
it('delays startup, retries busy, then runs daily until turned off',async () => {
  vi.useFakeTimers();
  const {flow,state,calls} = fake({busy:vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false)});
  flow.start();
  await vi.advanceTimersByTimeAsync(59999);
  expect(calls).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(state.rows.claude.phase).toBe('deferred');
  await vi.advanceTimersByTimeAsync(600000);
  expect(state.rows.claude.phase).toBe('updated');
  await vi.advanceTimersByTimeAsync(86400000);
  expect(calls.filter(c => c==='claude.exe update')).toHaveLength(2);
  flow.automatic(false);
  const count = calls.length;
  await vi.advanceTimersByTimeAsync(86400000);
  expect(calls.length).toBe(count);
  await flow.check('claude');
  expect(calls.length).toBeGreaterThan(count);
});
it('never installs an unknown program or a changed selection',async () => {
  const unknown = fake({source:async () => null});
  await unknown.flow.check('claude');
  expect(unknown.state.rows.claude.phase).toBe('manual');
  const changed = fake({selected:vi.fn().mockReturnValueOnce('old').mockReturnValue('new')});
  await changed.flow.check('codex');
  expect(changed.calls).toEqual(['lock','unlock']);
});
it('does not start an installer when the service refuses a lease',async () => {
  const {flow,state,calls} = fake({lease:async () => false});
  await flow.check('codex');
  expect(state.rows.codex.phase).toBe('deferred');
  expect(calls).toEqual([]);
});
it('times out a hung fake executable, releases the lane and stops automatic attempts',async () => {
  const {flow,state,calls} = fake({install:async (_exe,_target,signal) => {
    await execute(process.execPath,['-e','setInterval(()=>{},1000)'],signal,process.cwd());
  }},200);
  await flow.check('claude');
  expect(calls).toEqual(['lock','unlock']);
  expect(state.rows.claude.phase).toBe('paused');
});
it('exchanges initialization frames with a fake app server, no prompt',async () => {
  const script = "require('readline').createInterface({input:process.stdin}).on('line',l=>{const v=JSON.parse(l);if(v.id)console.log(JSON.stringify({id:v.id,result:v.method==='model/list'?{data:[{}]}:{}}))})";
  await execute(process.execPath,['-e',script],AbortSignal.timeout(4000),process.cwd(),handshake('codex'));
});
it('tests the native arguments and strict model handshake without running a provider',async () => {
  const run = vi.fn(async () => 'fake-high\tFake model');
  const io = windowsPrograms('.',run,{USERPROFILE:'.',LOCALAPPDATA:'.',APPDATA:'.',ProgramFiles:'.',SystemRoot:'.'});
  const signal = AbortSignal.timeout(4000);
  await io.install('fake.exe',null,signal,'claude');
  expect(run).toHaveBeenCalledWith('fake.exe',['update'],signal,'.');
  await io.verify('gemini','fake.exe',signal);
  expect(handshake('claude').accept({type:'control_response',response:{response:{models:[{value:'test',displayName:'Test'}]}}},vi.fn())).toBe(true);
});
