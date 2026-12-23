import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { spawnProvider } from '../../protocol/providers.mjs';
import { killTree } from '../../protocol/killTree.mjs';

const runner = fileURLToPath(new URL('../target/debug/tellurion-service', import.meta.url));
const cli = `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)']);
console.log(c.pid); setInterval(()=>{},1000);`;
function alive(pid) {
  try { process.kill(pid,0); return true; } catch { return false; }
}
async function tree(t, orphan) {
  const args = [process.execPath,['-e',cli],process.cwd(),undefined,'claude',runner];
  const child = orphan ? spawn(process.execPath, ['--input-type=module','-e',
    `import { spawnProvider } from '${new URL('../../protocol/providers.mjs',import.meta.url)}';
    spawnProvider(...${JSON.stringify(args)}.map(a=>a??undefined)).stdout.pipe(process.stdout);`]) : spawnProvider(...args);
  t.after(() => killTree(child));
  child.stderr.pipe(process.stderr);
  const pid = await new Promise((resolve,reject) => {
    child.once('exit',() => reject(Error('early exit')));
    child.stdout.once('data',b => resolve(Number(b.toString().trim())));
  });
  assert.ok(pid > 1 && alive(pid));
  return { child,pid };
}
test('Mac runner isolates each run and reaps grandchildren on stop and parent death',
  { skip: process.platform !== 'darwin', timeout: 15000 }, async t => {
    const other = await tree(t,false);
    for (const orphan of [false,true]) {
      const { child,pid } = await tree(t,orphan);
      if (orphan) child.kill('SIGKILL');
      else await killTree(child);
      for (let i=0;i<50 && alive(pid);i++) await sleep(100);
      assert.equal(alive(pid),false);
      assert.ok(alive(other.pid));
    }
  });
