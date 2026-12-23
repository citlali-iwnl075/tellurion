import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeCodexPath } from '../../protocol/codexPath.mjs';
import { provide } from '../../protocol/providers.mjs';
import { readCodexQuota } from '../../protocol/quota.mjs';

const root=fileURLToPath(new URL('../target/',import.meta.url));
test('Codex Windows npm layouts, CPU selection and no fallback to codex.js',()=>{
  const base=join(root,'node_modules','@openai','codex');
  const script=join(base,'bin','codex.js');
  for (const [arch,cpu] of [['x64','x86_64'],['arm64','aarch64']]) {
    const dep='codex-win32-'+arch;
    const vendor=join('vendor',cpu+'-pc-windows-msvc');
    for(const folder of [join(base,'node_modules','@openai',dep),join(dirname(base),dep),base]){
      const file=join(folder,vendor,'bin','codex.exe');
      assert.equal(nativeCodexPath(script,'win32',arch,p=>p===file),file);
    }
    assert.equal(nativeCodexPath(script,'win32',arch,()=>false),null);
  }
  assert.equal(nativeCodexPath(script,'linux'),script);
  assert.equal(nativeCodexPath(join(root,'codex.exe'),'win32'),join(root,'codex.exe'));
});

test('Codex quota and exec launch the same hidden native program directly', {skip:process.platform!=='win32'}, async t=>{
  const dir=await mkdtemp(join(root,'codex native-'));
  const script=join(dir,'bin','codex.js');
  const exe=join(dir,'vendor',(process.arch==='arm64'?'aarch64':'x86_64')+'-pc-windows-msvc','bin','codex.exe');
  t.after(async()=>{await rm(dir,{recursive:true,force:true});});
  for(const file of [script,exe]){
    await mkdir(dirname(file),{recursive:true});
    await writeFile(file,'');
  }
  // Intercept at the OS boundary. No real terminal, account or model is involved.
  const calls=[];
  const spy=t.mock.method(childProcess,'spawn',(file,args,options)=>{
    calls.push({file,args,options});
    throw Error('INTERCEPTED');
  });
  syncBuiltinESMExports();
  try {
    const signal=AbortSignal.timeout(5000);
    const quota=()=>readCodexQuota(script,dir,signal);
    const send=()=>provide({partnerId:'codex',text:'test',history:[]},{path:script},dir,signal);
    await assert.rejects(quota(),/INTERCEPTED/);
    await assert.rejects(send(),/INTERCEPTED/);
    await rm(exe);
    await assert.rejects(quota(),/NOT_CONFIGURED/);
    await assert.rejects(send(),/NOT_CONFIGURED/);
    assert.deepEqual(calls.map(c=>c.args[0]),['app-server','exec']);
    for(const {file,options} of calls){
      assert.equal(file,exe);
      assert.equal(options.windowsHide,true);
      assert.equal(options.shell,false);
      assert.deepEqual(options.stdio,['pipe','pipe','pipe']);
      assert.equal(options.env.ELECTRON_RUN_AS_NODE,undefined);
    }
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});
