// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { grantableGit, projectCommand, type ProjectCommand } from '../src/main/teamTools/apiCommandPolicy';
import { planCommand, runProjectCommand } from '../src/main/teamTools/apiProjectCommand';

const runner=resolve('../service/target/debug/tellurion-service.exe');
const roots:string[]=[];
afterEach(()=>{
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root,{force:true,recursive:true,maxRetries:3});
});
function setup() {
  const tmp=mkdtempSync(join(tmpdir(),'s400b-'));
  roots.push(tmp);
  const root=join(tmp,'workspace with spaces');
  mkdirSync(root);
  const write=(name:string,value:string)=>writeFileSync(join(root,name),value);
  const controller=new AbortController();
  const spend=vi.fn<(n:number)=>void>();
  const run=(cmd:ProjectCommand,timeout?:number)=>runProjectCommand(planCommand(root,cmd,runner),
    controller.signal,16384,spend,timeout);
  const script=(text:string)=>{
    write('package.json',JSON.stringify({scripts:{test:'node check.cjs'}}));
    write('check.cjs',text);
  };
  function seed() {
    const git=(...args:string[])=>execFileSync('git',args,{cwd:root,windowsHide:true,
      env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(tmp,'empty')}});
    git('init','--quiet','--template=');
    write('doc.txt','before\n');
    git('add','--','doc.txt');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--quiet','--no-gpg-sign','-m','fixture');
    git('pack-refs','--all');
    write('doc.txt','changed\n');
  }
  return {tmp,root,write,controller,spend,run,seed,script};
}

describe('S400b exact command policy',()=>{
  it('allows standard Git reports and only the three test runners, with no free-form flags',()=>{
    for (const cmd of [['git','status'],['git','diff','--stat'],['git','log','--oneline'],
      ['cargo','test'],['cargo','test','--offline'],['pytest'],['npm','test']]) {
      expect(projectCommand({program:cmd[0],args:cmd.slice(1)})).toEqual(cmd);
      expect(grantableGit(cmd.join(' '))).toBe(cmd[0]==='git');
      expect(grantableGit(cmd.join(' ')+' ')).toBe(false);
      expect(projectCommand({program:cmd[0],args:[...cmd.slice(1),'other']})).toBeUndefined();
    }
  });
});
describe.skipIf(process.platform==='win32' && !existsSync(runner))('S400b real isolated executables',()=>{
  it('reads Git with no project configuration, pager, hooks, external filters or index updates',async()=>{
    const {seed,run,root,write}=setup();
    seed();
    const index=join(root,'.git/index');
    const old=readFileSync(index);
    write('.env','synthetic');
    write('.gitattributes','doc.txt filter=sample diff=sample\n');
    appendFileSync(join(root,'.git/config'),[
      '[core]','bare = true','fsmonitor = missing-monitor','hooksPath = missing-hooks','pager = missing-pager',
      '[alias]','status = missing-alias','[diff]','external = missing-diff',
      '[diff "sample"]','textconv = missing-textconv','[filter "sample"]','required = true','clean = missing-clean','',
    ].join('\n'));
    vi.stubEnv('GIT_DIR',join(root,'unrelated'));
    vi.stubEnv('GIT_EXTERNAL_DIFF','missing-diff');
    const status=await run(['git','status']);
    expect(status.stdout).toBe(' M doc.txt');
    expect(status.partial).toBe(true);
    expect((await run(['git','diff'])).stdout).toContain('+changed');
    expect((await run(['git','diff','--name-only'])).stdout).toBe('doc.txt');
    expect((await run(['git','diff','--stat'])).stdout).toBe('1\t1 doc.txt');
    expect((await run(['git','log'])).stdout).toMatch(/^[a-f0-9]+ fixture/);
    expect(readFileSync(index)).toEqual(old);
    write('doc.txt','password=example-only\n');
    await expect(run(['git','diff'])).rejects.toThrow('PROJECT_OUTPUT_BLOCKED');
    write('doc.txt','changed again\n');
    linkSync(join(root,'doc.txt'),join(root,'..','external.txt'));
    await expect(run(['git','diff'])).rejects.toThrow('PROJECT_OUTPUT_BLOCKED');
  },15000);

  it('rejects linked checkouts and external object stores',async()=>{
    const {run,seed,write}=setup();
    seed();
    write('.git/objects/info/alternates','../other-objects\n');
    await expect(run(['git','status'])).rejects.toThrow('PROJECT_UNAVAILABLE');
    const other=setup();
    other.write('.git','gitdir: ../different-worktree\n');
    await expect(other.run(['git','log'])).rejects.toThrow('PROJECT_UNAVAILABLE');
  });

  it('preserves only safe CRLF policy, with repository overrides before user defaults',async()=>{
    const {tmp,root,seed,run,write}=setup();
    seed();
    vi.stubEnv('HOME',tmp);
    vi.stubEnv('USERPROFILE',tmp);
    writeFileSync(join(tmp,'.gitconfig'),'[core]\n autocrlf = true\n[diff]\n external = missing-external\n');
    write('doc.txt','before\r\n');
    expect((await run(['git','diff','--stat'])).stdout).toBe('');
    appendFileSync(join(root,'.git/config'),'\n[core]\n autocrlf = false\n eol = lf\n');
    expect((await run(['git','diff','--stat'])).stdout).toContain('1\t1 doc.txt');
  },10000);

  it('finishes a verbose test and returns the tail, but cuts Git at the front',async()=>{
    const {script,run,seed,write}=setup();
    script("console.log('leading'); console.log('行'.repeat(20000)); console.error('final summary');process.exitCode=1");
    const test=await run(['npm','test']);
    expect(test).toMatchObject({exitCode:1,partial:true,truncated:'head'});
    expect(test.stdout).not.toContain('leading');
    expect(test.stderr).toContain('final summary');
    expect(Buffer.byteLength(JSON.stringify(JSON.stringify({ok:true,data:test})))).toBeLessThanOrEqual(16384);
    seed();
    write('doc.txt','first change\n'+'line\n'.repeat(6000)+'last change\n');
    const diff=await run(['git','diff']);
    expect(diff).toMatchObject({partial:true,truncated:'tail'});
    expect(diff.stdout).toContain('first change');
    expect(diff.stdout).not.toContain('last change');
  },10000);

  it('gives tests ten minutes but keeps the short Git deadline',async()=>{
    const {run,seed,script}=setup();
    seed();
    script("console.log('done')");
    const timer=vi.spyOn(globalThis,'setTimeout');
    try {
      await run(['npm','test']);
      await run(['git','status']);
      expect(timer).toHaveBeenCalledWith(expect.any(Function),600000);
      expect(timer).toHaveBeenCalledWith(expect.any(Function),15000);
    } finally {timer.mockRestore();}
  },10000);

  it('redacts stack paths without swallowing the diagnostic and still blocks credentials',async()=>{
    const {run,script}=setup();
    script("console.error('failed at (C:/Program Files/runtime/file.js:17:2) reason');console.log('trace /home/demo/src/a.ts:5 end')");
    const out=await run(['npm','test']);
    expect(out.stderr).toContain('failed at (<local>:17:2) reason');
    expect(out.stdout).toContain('trace <local>:5 end');
    expect(JSON.stringify(out)).not.toMatch(/Program Files|demo\/src/);
    script("console.log('password=synthetic-value');console.log('x'.repeat(20000))");
    await expect(run(['npm','test'])).rejects.toThrow('PROJECT_OUTPUT_BLOCKED');
  },10000);

  it('passes no parent secrets or Tellurion variables and redacts the workspace in test results',async()=>{
    const {run,root,script}=setup();
    vi.stubEnv('TELLURION_SENTINEL','synthetic');
    vi.stubEnv('OPENAI_API_KEY','synthetic');
    vi.stubEnv('NPM_TOKEN','synthetic');
    script("console.log(process.cwd(), Object.keys(process.env).some(k=>/^(TELLURION_|OPENAI_|NPM_TOKEN)/i.test(k))?'leak':'clean')");
    const result=await run(['npm','test']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('<local> clean');
    expect(result.stdout).not.toContain(root);
    script("console.error('Bearer synthetic-only')");
    await expect(run(['npm','test'])).rejects.toThrow('PROJECT_OUTPUT_BLOCKED');
  },15000);

  it('rechecks the test entry point after approval and limits stdout and stderr together',async()=>{
    const {root,write,controller,script,spend,run}=setup();
    script("console.log('x'.repeat(9000));console.error('y'.repeat(9000))");
    const plan=planCommand(root,['npm','test'],runner);
    write('package.json','{}');
    await expect(runProjectCommand(plan,controller.signal,16384,spend)).rejects.toThrow('PROJECT_UNAVAILABLE');
    expect(spend).not.toHaveBeenCalled();
    script("process.stdout.write('x'.repeat(4300000),()=>process.stderr.write('y'.repeat(4300000)))");
    await expect(run(['npm','test'])).rejects.toThrow('PROJECT_LIMIT');
    expect(spend).toHaveBeenCalledWith(16384);
  },10000);

  it('reaps both the running test and its child on stop, and releases a timed-out run',async()=>{
    const {controller,script,root,run}=setup();
    const pids=join(root,'test-pids');
    script([
      "const sub=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'})",
      "require('node:fs').writeFileSync('test-pids',JSON.stringify([process.pid,sub.pid]))",
      "setInterval(()=>{},1000)",
    ].join('\n'));
    const done=expect(run(['npm','test'],10000)).rejects.toThrow('PROJECT_CANCELLED');
    let ids:number[]=[];
    try {
      await vi.waitFor(()=>{
        ids=JSON.parse(readFileSync(pids,'utf8'));
        expect(ids).toHaveLength(2);
        ids.forEach(pid=>expect(process.kill(pid,0)).toBe(true));
      },{timeout:7000,interval:50});
    } finally {
      controller.abort();
      await done;
    }
    await vi.waitFor(()=>{
      ids.forEach(pid=>expect(()=>process.kill(pid,0)).toThrow());
    },{timeout:3000,interval:100});
    const timed=setup();
    timed.script('setInterval(()=>{},1000)');
    await expect(timed.run(['npm','test'],200)).rejects.toThrow('PROJECT_TIMEOUT');
  },18000);
});
