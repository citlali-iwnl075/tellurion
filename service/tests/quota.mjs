import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startLocal } from '../../protocol/local.mjs';
import { spawnProvider } from '../../protocol/providers.mjs';
import { readCodexQuota, watchQuota, windowsFrom } from '../../protocol/quota.mjs';
import { claudeBlockedLimit, claudeCliReport, claudeCliWindows, claudeWindows, geminiWindows, partnerPoll, quotaLimitFromText, readClaudeQuota, readGeminiSnapshot } from '../../protocol/partnerQuota.mjs';
import { serviceExe } from './support/exe.mjs';

const root = fileURLToPath(new URL('../target/', import.meta.url));
const exe = serviceExe();
const future = Math.floor(Date.now() / 1000) + 3600;
const primary = { windowDurationMins: 300, usedPercent: 0, resetsAt: future };
const secondary = { windowDurationMins: 10080, usedPercent: 82 };
const row = { limitId:'codex', windowMinutes:300, usedPercent:0, resetsAt:future * 1000 };

test('multi-bucket data wins, real durations, epoch ms, no credits or account details', () => {
  const rows = windowsFrom({
    rateLimits: { primary: { ...primary, usedPercent: 98 } },
    rateLimitsByLimitId: {
      codex: { primary, secondary, credits:{balance:'private'} },
      other: { primary:{...primary, windowDurationMins:15} },
    }
  });
  assert.deepEqual(rows, [row, {limitId:'codex',windowMinutes:10080,usedPercent:82,resetsAt:null},
    {...row,limitId:'other',windowMinutes:15}]);
  assert.deepEqual(windowsFrom({rateLimits:{primary}}), [row]);
});

test('expired, missing, malformed and ambiguous windows do not turn into percentages', () => {
  for (const patch of [{usedPercent:null},{usedPercent:101},{usedPercent:-1},{windowDurationMins:0},
    {windowDurationMins:null},{resetsAt:1},{resetsAt:'9999999999'}]) {
    assert.deepEqual(windowsFrom({rateLimits:{primary:{...primary,...patch}}}), []);
  }
  assert.deepEqual(windowsFrom({rateLimits:{primary, secondary:primary}}), []);
  assert.throws(() => windowsFrom({}));
});

test('coalesce requests, preserve age after errors, ignore stale or stopped reads', async t => {
  let now = 1_000_000, tick, reads = 0;
  const providers = {codex:{path:'one'}};
  const writes = [];
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return undefined;});
  const pending = Promise.withResolvers();
  const watcher = watchQuota(async (url, method, body) => writes.push(body), root, providers, async () => {
    reads++;
    if (reads === 1) return [row];
    if (reads === 2) throw Error('offline');
    if (reads === 3) return pending.promise;
    watcher.stop();
    return [row];
  });
  await wait(0);
  watcher.refresh();
  watcher.refresh();
  now+=59_999;
  await tick();
  assert.equal(reads,1);
  now++;
  await tick();
  assert.equal(reads,2);
  assert.deepEqual(writes,[[row]]);
  now+=300_000;
  const inFlight = tick();
  await tick();
  assert.equal(reads,3);
  providers.codex.path='two';
  pending.resolve([row]);
  await inFlight;
  await tick();
  assert.deepEqual(writes,[[row],[]]);
  assert.equal(reads,4);
});

test('S388 counters follow the selected account and a switch clears the old numbers first', async t => {
  let tick;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return undefined;});
  const home = name => ({CODEX_HOME:join(root,name)});
  let env = null, during;
  const providers = {codex:{path:'one'}, accountEnv: async id => id==='codex' ? env : null};
  const writes = [], seen = [];
  const watcher = watchQuota(async (url, method, body) => writes.push(body), root, providers, async (_p,_d,_s,account) => {
    seen.push(account);
    during?.();
    return [row];
  });
  t.after(()=>watcher.stop());
  await wait(20);
  await tick();
  assert.deepEqual([seen,writes],[[null],[[row]]]);
  env = home('work');
  await tick();
  assert.deepEqual(seen,[null,home('work')]);
  assert.deepEqual(writes,[[row],[],[row]]);
  // Switched again while the reading was on its way: that answer is about the wrong account.
  env = home('third');
  during = () => { env = null; during = undefined; };
  await tick();
  assert.deepEqual(writes,[[row],[],[row],[]]);
  await tick();
  assert.deepEqual(writes,[[row],[],[row],[],[],[row]]);
  // A hook that throws means the default login.
  providers.accountEnv = async () => { throw Error('x'); };
  await tick();
  assert.equal(seen.length,4);
});

test('S388 another Claude account clears the old numbers and ignores the default login snapshot', async t => {
  let tick, env = null;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return undefined;});
  const dir = await sandbox(t);
  const providers = {claude:{path:'claude'}, accountEnv: async id => id==='claude' ? env : null};
  const writes = [];
  const watcher = watchQuota(async (url, method, body) => writes.push(body), dir, providers, async () => []);
  t.after(()=>watcher.stop());
  await wait(20);
  assert.deepEqual(writes,[]);
  env = {CLAUDE_CONFIG_DIR:join(root,'other')};
  await tick();
  await tick();
  assert.equal(writes.length,1);
  assert.deepEqual({...writes[0],observedAt:0},{partnerId:'claude',observedAt:0,items:[]});
});

test('S388 a run that outlives an account switch cannot bring the old numbers back; a failed clear is retried', async t => {
  let tick, fail = false, env = null;
  t.mock.method(globalThis,'setInterval',fn=>{tick=fn;return undefined;});
  const dir = await sandbox(t);
  const other = {CLAUDE_CONFIG_DIR:join(root,'other')};
  const providers = {claude:{path:'claude'}, accountEnv: async id => id==='claude' ? env : null};
  const writes = [];
  const watcher = watchQuota(async (url, method, body) => {
    if (fail) throw Error('offline');
    writes.push(body.items.map(w=>w.usedPercent));
  }, dir, providers, async () => []);
  t.after(()=>watcher.stop());
  const report = usedPercent => ({partnerId:'claude',observedAt:Date.now(),
    items:[{limitId:'claude',windowMinutes:300,usedPercent,resetsAt:null}]});
  await wait(20);
  assert.equal(await watcher.reportCliQuota(report(80),'claude',null),true);
  env = other;
  // The old run ends before the poll has even seen the switch.
  assert.equal(await watcher.reportCliQuota(report(81),'claude',null),false);
  assert.deepEqual(writes,[[80],[]]);
  await wait(5);
  assert.equal(await watcher.reportCliQuota(report(5),'claude',other),true);
  env = null;
  fail = true;
  await tick();
  fail = false;
  await tick();
  assert.deepEqual(writes,[[80],[],[5],[]]);
});

async function sandbox(t) {
  const dir = await mkdtemp(join(root,'quota-'));
  t.after(() => rm(dir, {recursive:true,force:true,maxRetries:5}));
  return dir;
}

test('Claude local opt-in snapshot uses the file timestamp and only account windows', async t => {
  const dir=await sandbox(t);
  const file=join(dir,'usage.json');
  await assert.rejects(readClaudeQuota(dir));
  await writeFile(join(dir,'quota-sources.json'),JSON.stringify({claude:file}));
  const reset=new Date(Date.now()+120_000).toISOString();
  const body={five_hour:{utilization:12.6,resets_at:reset},seven_day:{utilization:0},
    seven_day_opus:{utilization:91},private:'ignore'};
  await writeFile(file,JSON.stringify(body));
  const result=await readClaudeQuota(dir);
  assert.deepEqual(result.items,[
    {limitId:'claude',windowMinutes:300,usedPercent:13,resetsAt:Date.parse(reset)},
    {limitId:'claude',windowMinutes:10080,usedPercent:0,resetsAt:null}
  ]);
  await wait(12);
  assert.deepEqual(await readClaudeQuota(dir),result);
  assert.deepEqual(claudeWindows({five_hour:{utilization:'1'},seven_day:{utilization:10,resets_at:'invalid'}}),[]);
  await writeFile(file,'x'.repeat(256*1024+1));
  await assert.rejects(readClaudeQuota(dir));
});

test('only agy gets the literal auto-update opt-out, even with a conflicting inherited value', async t => {
  const key = 'AGY_CLI_DISABLE_AUTO_UPDATE';
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  process.env[key] = 'false';
  const dir = await mkdtemp(join(root, 'agy-env-'));
  t.after(() => rm(dir, {recursive:true, maxRetries:5, force:true}));
  const stub = join(dir, 'usage.mjs');
  await writeFile(stub, "if (process.argv.slice(2).join(' ') !== 'usage --json') process.exit(1); process.stdout.write(process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? 'absent');");
  async function read(provider) {
    const child = spawnProvider(stub, ['usage','--json'], dir, AbortSignal.timeout(8000), provider);
    child.stdin.end();
    child.stderr.resume();
    let result = '';
    child.stdout.on('data', chunk => { result += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0);
    return result;
  }
  assert.equal(await read('gemini'), 'true');
  assert.equal(process.env[key], 'false');
  assert.equal(await read('claude'), 'false');
});

test('agy filters by exact Gemini bucket, never switching to another model group',()=>{
  const valid={id:'gemini-5h',window:'5h',remaining_fraction:0.71};
  const data=buckets=>({status:'SUCCESS',command:{name:'usage',data:{groups:[
    {buckets:[{...valid,id:'claude-5h',remaining_fraction:0}]},{buckets}
  ]}}});
  const reset=new Date(Date.now()+120_000).toISOString();
  assert.deepEqual(geminiWindows(data([valid,
    {id:'gemini-weekly',window:'weekly',remaining_fraction:1,reset_time:reset}])),[
    {limitId:'gemini',windowMinutes:300,usedPercent:29,resetsAt:null},
    {limitId:'gemini',windowMinutes:10080,usedPercent:0,resetsAt:Date.parse(reset)}
  ]);
  for (const bad of [{window:'weekly'},{remaining_fraction:null},{remaining_fraction:-1},
    {remaining_fraction:1.2},{reset_time:'2000-01-01T00:00:00Z'}]) {
    assert.deepEqual(geminiWindows(data([{...valid,...bad}])),[]);
  }
  assert.deepEqual(geminiWindows(data([valid,valid])),[]);
});

test('S268: Gemini backup is opt-in and uses the source time, not time of copying', async t => {
  const dir = await sandbox(t);
  const file = join(dir, 'usage_state.json');
  const settings = join(dir,'quota-sources.json');
  const now = Date.UTC(2026,11,20,6);
  const sync = new Date(now - 120_000).toISOString();
  const reset = new Date(now + 3600_000).toISOString();
  const data = { five_hour_pct: 0, weekly_pct: 82.3, last_synced_iso: sync,
    five_hour_reset_iso: reset, ignored: 'private' };
  const snapshot = async patch => writeFile(file, JSON.stringify({...data, ...patch}));
  await snapshot({});
  await assert.rejects(readGeminiSnapshot(dir,now));
  await writeFile(settings,JSON.stringify({gemini:'relative.json'}));
  await assert.rejects(readGeminiSnapshot(dir,now));
  await writeFile(settings,JSON.stringify({gemini:file}));
  const items = [{limitId:'gemini',windowMinutes:300,usedPercent:0,resetsAt:now+3600_000},
    {limitId:'gemini',windowMinutes:10080,usedPercent:82,resetsAt:null}];
  assert.deepEqual(await readGeminiSnapshot(dir,now),{partnerId:'gemini', observedAt:now-120_000, items});
  for (const last_synced_iso of [null, 'bad', '2026-02-30T10:00:00Z', new Date(now+60_001).toISOString(), new Date(now-3600_000).toISOString()]) {
    await snapshot({last_synced_iso});
    await assert.rejects(readGeminiSnapshot(dir,now));
  }
  await snapshot({last_synced_iso:undefined, five_hour_reset_iso:sync, weekly_pct:'55'});
  await utimes(file,now/1000,now/1000);
  assert.deepEqual(await readGeminiSnapshot(dir,now), {partnerId:'gemini',observedAt:now,items:[]});
  await snapshot({weekly_reset_iso:'invalid'});
  assert.deepEqual((await readGeminiSnapshot(dir,now)).items,[items[0]]);
});

test('S268: official reading wins, fallback only on missing data, no replay of older snapshots', async t => {
  let now = 1_810_000_000_000;
  t.mock.method(Date,'now',()=>now);
  const report = {partnerId:'gemini',observedAt:now,items:[{...row,limitId:'gemini',resetsAt:null}]};
  let calls = 0, backups = 0;
  const writes = [];
  const tick = partnerPoll('gemini', async (_,__,body)=>writes.push(body), root,
    {gemini:{path:'fake'}}, new AbortController().signal, async () => {
      if (++calls === 1) return report;
      if (calls === 2) throw Error('offline');
      return {items:[]};
    }, async () => ({...report, observedAt:++backups===1 ? report.observedAt-1 : now}));
  await tick();
  assert.equal(backups,0);
  now+=60_000;
  await tick();
  assert.deepEqual(writes,[report]);
  now+=60_000;
  await tick();
  assert.equal(backups,2);
  assert.deepEqual(writes,[report,{...report,observedAt:now}]);
});

test('S268: changing provider clears the previous path before a chat event, ignores old snapshots', async t => {
  let now = 1_810_000_000_000;
  t.mock.method(Date,'now',()=>now);
  const providers = {claude:{path:'one'}};
  const writes = [];
  const original = {partnerId:'claude', observedAt:now, items:[{...row,limitId:'claude',resetsAt:null}]};
  const tick = partnerPoll('claude',async (_,__,body)=>writes.push(body),root,providers,
    new AbortController().signal,async()=>original);
  await tick();
  providers.claude.path='two';
  now+=1000;
  await tick();
  assert.deepEqual(writes.map(r=>r.items),[original.items,[]]);
  providers.claude.path='three';
  now+=1000;
  assert.equal(await tick.report({...original,observedAt:now},'three'),true);
  assert.equal(await tick.report({...original,observedAt:now+1},'one'),false);
  await tick();
  assert.deepEqual(writes.map(r=>r.items),[original.items,[],[],original.items]);
});

test('S268: signal path, publishing order, retry and equal percentages refreshing after one minute', async t => {
  let now = 1_810_000_000_000;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setInterval',()=>undefined);
  const dir = await sandbox(t);
  const writes = [], providers = {claude:{path:'fake'}};
  const watcher = watchQuota(async (_,__,body)=>{
    if (!writes.length) { writes.push(null); throw Error('busy'); }
    writes.push(body);
  }, dir, providers);
  t.after(()=>watcher.stop());
  const report = {partnerId:'claude',observedAt:now,items:[{...row,limitId:'claude',resetsAt:null}]};
  await assert.rejects(watcher.reportCliQuota(report));
  assert.equal(await watcher.reportCliQuota(report),true);
  now+=59_999;
  assert.equal(await watcher.reportCliQuota({...report,observedAt:now}),false);
  now++;
  assert.equal(await watcher.reportCliQuota({...report,observedAt:now}),true);
  assert.equal(await watcher.reportCliQuota({...report,observedAt:now+60_001}),false);
  assert.equal(await watcher.reportCliQuota({...report,observedAt:now+1,items:[...report.items,...report.items]}),false);
  providers.claude.path='replacement';
  assert.equal(await watcher.reportCliQuota({...report,observedAt:now+1},'fake'),false);
  assert.deepEqual(writes,[null,report,{...report,observedAt:now}]);
});

test('partner polling coalesces reads and discards old paths without refreshing cached snapshots',async t=>{
  let now=1000000;
  t.mock.method(Date,'now',()=>now);
  const pending=Promise.withResolvers(), writes=[], providers={claude:{path:'before'}};
  const abort=new AbortController();
  let reads=0;
  const report={partnerId:'claude',observedAt:now,items:[{...row,limitId:'claude'}]};
  const tick=partnerPoll('claude',async (_,__,body)=>writes.push(body),root,providers,abort.signal,
    async()=>++reads===1?pending.promise:report);
  const stale=tick();
  await tick();
  providers.claude.path='new';
  pending.resolve(report);
  await stale;
  assert.equal(writes.length,0);
  await tick();
  now+=59_999;
  await tick();
  assert.equal(reads,2);
  now++;
  await tick();
  assert.equal(reads,3);
  assert.deepEqual(writes.map(v=>v.items),[[],report.items]);
  abort.abort();
  now+=60_000;
  await tick();
  assert.equal(reads,3);
});

test('catalog-only desktop has the real roster and counters, no dispatch endpoints or demo data', async t => {
  const dir = await mkdtemp(join(root, 'catalog-'));
  let c;
  t.after(async () => {
    await c?.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const invalid of [{ demo: true }, { providers: {} }, { control: () => null }]) {
    await assert.rejects(startLocal(exe, dir, { quotaOnly: {}, ...invalid }), /Incompatible/);
  }
  c = await startLocal(exe, dir, { quotaOnly: {} });
  const roster = async () => (await c.request('/v1/partners')).items.map(p => p.id).sort();
  const ids = ['claude', 'codex', 'deepseek', 'gemini'];
  assert.deepEqual(await roster(), ids);
  assert.deepEqual((await c.request('/v1/channels')).items.map(ch => ch.id), ['general']);
  assert.equal((await c.request('/v1/channels/general/messages')).items.length, 0);
  assert.deepEqual(c.activePartners('general'), []);
  for (const path of ['claim', 'briefs/claim', 'control/claim', 'approvals/propose']) {
    await assert.rejects(c.request('/v1/internal/' + path, 'POST', {}), e => e.status === 404);
  }
  await c.request('/v1/internal/quota', 'POST', [row]);
  assert.equal((await c.request('/v1/quota')).items.length, 1);
  const team = await c.request('/v1/teams', 'POST', {
    requestId: 'trial-catalog', name: 'Offline', memberIds: ['codex'], firstMessage: null,
  });
  await c.stop();
  c = await startLocal(exe, dir, { providers: {} });
  assert.deepEqual(await roster(), ids);
  assert.ok((await c.request('/v1/channels')).items.some(ch => ch.id === team.team.id));
  await c.stop();
  c = await startLocal(exe, dir, { quotaOnly: {} });
  assert.deepEqual(await roster(), ids);
  assert.ok((await c.request('/v1/channels')).items.some(ch => ch.id === team.team.id));
});

test('three independent snapshots, isolated replace, timestamps and replay',async t=>{
  const dir=await mkdtemp(join(root,'quota-'));
  let c;
  t.after(async()=>{
    await c?.stop();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  c=await startLocal(exe,dir,{providers:{}});
  const post=body=>c.request('/v1/internal/quota','POST',body);
  const start=await post([row]);
  const observedAt=Date.now()-20*60_000;
  const report=partnerId=>({partnerId,observedAt,items:[{...row,limitId:partnerId}]});
  await post(report('claude'));
  await post(report('gemini'));
  const page=await c.request('/v1/quota');
  assert.deepEqual(page.items.map(x=>x.partnerId),['claude','codex','gemini']);
  assert.equal(page.items[0].observedAt,observedAt);
  const invalid=report('claude');
  for(const bad of [{partnerId:'gemini'},{partnerId:'other'},{observedAt:Date.now()+120000},
    {items:[{...invalid.items[0],windowMinutes:12}]},{items:[...invalid.items,...invalid.items]}]){
    await assert.rejects(post({...invalid,...bad}),{status:400});
  }
  assert.deepEqual(await c.request('/v1/quota'),page);
  await post({...invalid,items:[]});
  await post([]);
  assert.deepEqual((await c.request('/v1/quota')).items,[page.items[2]]);
  const events=await c.request('/v1/events?after='+start);
  assert.deepEqual(events.items.map(e=>e.partnerId),['claude','gemini','claude','codex']);
  assert.ok(events.items.every(e=>e.kind==='quotaChanged' && e.channelId===null));
});

test('authenticated snapshot, atomic validation, expiry and cursor replay, session isolation', async t => {
  const dir = await sandbox(t);
  let c = await startLocal(exe,dir,{providers:{}});
  try {
    const before = await c.request('/v1/quota');
    assert.deepEqual(before.items,[]);
    const report = items => c.request('/v1/internal/quota','POST',items);
    const seq = await report([row,{...row,limitId:'expired',resetsAt:1}]);
    assert.equal(seq,before.seq+1);
    const page = await c.request('/v1/quota');
    const observedAt = page.items[0].observedAt;
    assert.ok(Math.abs(observedAt-Date.now())<5000);
    assert.deepEqual(page,{seq,items:[{...row,partnerId:'codex',observedAt}]});
    for (const bad of [row,{...row,usedPercent:101},{...row,extra:'private'},{...row,limitId:'a b'}]) {
      await assert.rejects(report([row,bad]),{status:400});
      assert.deepEqual(await c.request('/v1/quota'),page);
    }
    const events = await c.request('/v1/events?after='+before.seq);
    const [ev] = events.items;
    assert.equal(ev.kind,'quotaChanged');
    assert.equal(ev.channelId,null);
    assert.equal(ev.partnerId,'codex');
    assert.equal(ev.seq,seq);
    assert.ok(!JSON.stringify(ev).includes('usedPercent'));
    const stream = await new Promise((resolve,reject) => {
      const ws = c.subscribe(before.seq, e => { clearTimeout(timer); ws.close(); resolve(e); });
      const timer = setTimeout(() => {ws.close();reject(Error('missing replay'));},3000);
    });
    assert.deepEqual(stream,ev);
    await c.stop();
    c = await startLocal(exe,dir);
    assert.deepEqual(await c.request('/v1/quota'),{items:[],seq});
    await assert.rejects(report([row]),{status:404});
  } finally { await c.stop(); }
});

test('CLI handshake reads only rate limits, path replacement drops the previous snapshot', async t => {
  const dir = await sandbox(t);
  const path = join(dir,'stub.mjs');
  await writeFile(path, [
    "import {createInterface} from 'node:readline';",
    "if(process.argv.slice(2).join(' ')!=='app-server --listen stdio://')process.exit(2);",
    "const expected=['initialize','initialized','account/rateLimits/read'];",
    "for await(const line of createInterface({input:process.stdin})){",
    "const m=JSON.parse(line); if(m.method!==expected.shift())process.exit(3);",
    "if(m.id===1)console.log(JSON.stringify({id:1,result:{}}));",
    "if(m.id===2){console.log(JSON.stringify({method:'notice',params:{}}));",
    "console.log(JSON.stringify({id:2,result:{rateLimits:{primary:"+JSON.stringify(primary)+"}}}));}}"
  ].join('\n'));
  const providers = {codex:{path}};
  const c = await startLocal(exe,dir,{providers});
  try {
    async function expectCount(n) {
      for(let i=0;i<100;i++){
        const page=await c.request('/v1/quota');
        if(page.items.length===n)return page;
        await wait(50);
      }
      assert.fail('quota count did not reach '+n);
    }
    const page=await expectCount(1);
    assert.equal(page.items[0].windowMinutes,300);
    delete providers.codex;
    assert.equal((await expectCount(0)).seq,page.seq+1);
    await assert.rejects(readCodexQuota(path,dir,AbortSignal.abort()));
  } finally {await c.stop();}
});

test('S226: Claude CLI rate_limit_event → windows (resetsAt seconds, utilization 0..1) and bad shapes ignored', () => {
  const now = 1797590000000;
  const info = { status: 'allowed', resetsAt: 1797602400, rateLimitType: 'five_hour', utilization: 0.46,
    unifiedWindows: { five_hour: { utilization: 0.46, resetsAt: 1797602400 }, seven_day: { utilization: 0.2, resetsAt: 1797861600 } } };
  const expected = [
    { limitId: 'claude', windowMinutes: 300, usedPercent: 46, resetsAt: 1797602400000 },
    { limitId: 'claude', windowMinutes: 10080, usedPercent: 20, resetsAt: 1797861600000 },
  ];
  assert.deepEqual(claudeCliWindows(info, now), expected);
  assert.deepEqual(claudeCliReport(info, now), { partnerId: 'claude', observedAt: now, items: expected });
  for (const bad of [null, undefined, 'x', [], {}, { unifiedWindows: null }, { unifiedWindows: [] },
    { five_hour: { utilization: 0.4, resetsAt: 1797602400 } }]) {
    assert.deepEqual(claudeCliWindows(bad, now), []);
    assert.equal(claudeCliReport(bad, now), null);
  }
  for (const patch of [{ utilization: -0.01 }, { utilization: 1.01 }, { utilization: '0.5' }, { utilization: null },
    { resetsAt: 1797602400000 }, { resetsAt: '1797602400' }, { resetsAt: 1797000000 }, { resetsAt: null },
    { resetsAt: 4102444801 }, { resetsAt: 1797602400.5 }]) {
    assert.deepEqual(claudeCliWindows({ unifiedWindows: { five_hour: { utilization: 0.46, resetsAt: 1797602400, ...patch } } }, now), []);
  }
  // one bad window does not drop the other; utilization 1 → 100%
  assert.deepEqual(
    claudeCliWindows({ unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1797602400 }, seven_day: { utilization: 2, resetsAt: 1797861600 } } }, now),
    [{ limitId: 'claude', windowMinutes: 300, usedPercent: 100, resetsAt: 1797602400000 }]);
});

test('S226: CLI reports dedupe, bad/older reports ignored, older pet snapshot never overwrites newer CLI data', async (t) => {
  let now = 1_800_000_000_000;
  t.mock.method(Date, 'now', () => now);
  let tick;
  t.mock.method(globalThis, 'setInterval', (fn) => { tick = fn; return undefined; });
  const dir = await mkdtemp(join(root, 'quota-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshot = join(dir, 'last_usage.json');
  const reset = new Date(now + 3 * 3600_000).toISOString();
  await writeFile(snapshot, JSON.stringify({ five_hour: { utilization: 10, resets_at: reset }, seven_day: { utilization: 5, resets_at: reset } }));
  const oldSec = Math.floor((now - 600_000) / 1000);
  await utimes(snapshot, oldSec, oldSec);
  await writeFile(join(dir, 'quota-sources.json'), JSON.stringify({ claude: snapshot }));
  const writes = [];
  const providers = { claude: { path: 'stub' } };
  const watcher = watchQuota(async (url, method, body) => { writes.push({ url, method, body }); }, dir, providers);
  t.after(() => watcher.stop());
  assert.equal(typeof watcher.reportCliQuota, 'function');

  // 1) the old pet snapshot is posted once (fallback still works)
  for (let i = 0; i < 100 && writes.length < 1; i++) await wait(10);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, '/v1/internal/quota');
  assert.equal(writes[0].method, 'POST');
  assert.equal(writes[0].body.partnerId, 'claude');
  assert.equal(writes[0].body.items[0].usedPercent, 10);
  assert.equal(writes[0].body.observedAt, oldSec * 1000);

  const info = (h5, d7) => ({ unifiedWindows: {
    five_hour: { utilization: h5, resetsAt: Math.floor((now + 2 * 3600_000) / 1000) },
    seven_day: { utilization: d7, resetsAt: Math.floor((now + 5 * 86400_000) / 1000) },
  } });
  // 2) first CLI report wins over the older snapshot
  const first = claudeCliReport(info(0.46, 0.2), now);
  assert.equal(await watcher.reportCliQuota(first), true);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].body, first);

  // 3) identical items are not re-posted, even with a newer observedAt
  assert.equal(await watcher.reportCliQuota({ ...first, observedAt: now + 5000 }), false);
  assert.equal(writes.length, 2);

  // 4) a pet snapshot older than the newest CLI observation does not overwrite it
  now += 61_000;
  await tick();
  assert.equal(writes.length, 2);

  // 5) bad reports are ignored
  const cliAt = first.observedAt + 5000;
  for (const bad of [null, undefined, {}, { ...first, partnerId: 'gemini' }, { ...first, items: [] },
    { ...first, items: [{ ...first.items[0], windowMinutes: 12 }] },
    { ...first, items: [{ ...first.items[0], usedPercent: 150 }] },
    { ...first, items: [{ ...first.items[0], limitId: 'codex' }] },
    { ...first, observedAt: 0 }, { ...first, observedAt: 'x' },
    { ...first, observedAt: cliAt - 1 }]) {
    assert.equal(await watcher.reportCliQuota(bad), false);
  }
  assert.equal(writes.length, 2);

  // 6) changed items from a newer CLI run are posted
  now += 1000;
  const changed = claudeCliReport(info(0.55, 0.21), now);
  assert.equal(await watcher.reportCliQuota(changed), true);
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[2].body, changed);

  // 7) a pet snapshot newer than the last CLI report is allowed through again
  now += 61_000;
  const freshSec = Math.floor((now - 1000) / 1000);
  await utimes(snapshot, freshSec, freshSec);
  await tick();
  assert.equal(writes.length, 4);
  assert.equal(writes[3].body.partnerId, 'claude');
  assert.equal(writes[3].body.items[0].usedPercent, 10);
  assert.ok(writes[3].body.observedAt > changed.observedAt);
});

test('S226b: claudeBlockedLimit only fires on blocked statuses and prefers the blocked window resetsAt', () => {
  const allowed = { status: 'allowed', overageStatus: 'rejected', resetsAt: 4000000000,
    unifiedWindows: { five_hour: { utilization: 0.47, status: 'allowed', resetsAt: 4000000000 },
      seven_day: { utilization: 0.2, status: 'allowed', resetsAt: 4000000001 } } };
  assert.equal(claudeBlockedLimit(null), null);
  assert.equal(claudeBlockedLimit({}), null);
  assert.equal(claudeBlockedLimit(allowed), null); // overageStatus:"rejected" alone is not a block

  const windowBlocked = { ...allowed, unifiedWindows: { ...allowed.unifiedWindows,
    five_hour: { ...allowed.unifiedWindows.five_hour, status: 'rejected' } } };
  assert.deepEqual(claudeBlockedLimit(windowBlocked), { resetsAt: 4000000000000 });

  const sevenDayBlocked = { status: 'allowed', unifiedWindows: {
    five_hour: { utilization: 0.2, status: 'allowed', resetsAt: 4000000000 },
    seven_day: { utilization: 1, status: 'exceeded', resetsAt: 4000000001 } } };
  assert.deepEqual(claudeBlockedLimit(sevenDayBlocked), { resetsAt: 4000000001000 });

  const topBlocked = { status: 'rejected', resetsAt: 1797602400, unifiedWindows: {} };
  assert.deepEqual(claudeBlockedLimit(topBlocked), { resetsAt: 1797602400000 });
  assert.deepEqual(claudeBlockedLimit({ rejected: true, unifiedWindows: { five_hour: { resetsAt: 4000000000 } } }), { resetsAt: 4000000000000 });
  // blocked but no usable resetsAt → null time, still a limit
  assert.deepEqual(claudeBlockedLimit({ status: 'rejected', resetsAt: null, unifiedWindows: {} }), { resetsAt: null });
  assert.deepEqual(claudeBlockedLimit({ status: 'blocked', resetsAt: 4000000000000, unifiedWindows: {} }), { resetsAt: null }); // ms value rejected
});

test('S226b: quotaLimitFromText parses timezone clocks / ISO / epoch and ignores non-quota text', () => {
  const iso = Date.parse('2099-01-01T00:00:00Z');
  assert.deepEqual(quotaLimitFromText("You've hit your usage limit · resets at 2099-01-01T00:00:00Z", 0), { resetsAt: iso });
  assert.deepEqual(quotaLimitFromText('Claude AI usage limit reached|1797602400', 0), { resetsAt: 1797602400000 });

  // 2026-12-19 08:00 in Asia/Taipei (UTC+8) → resets 12:50pm today = 2026-12-19T04:50:00Z
  const morning = Date.parse('2026-12-19T00:00:00Z');
  assert.deepEqual(quotaLimitFromText('Rate limit reached. Resets 12:50pm (Asia/Taipei)', morning),
    { resetsAt: Date.parse('2026-12-19T04:50:00Z') });
  // 2026-12-19 14:00 in Asia/Taipei → that clock time already passed → tomorrow
  const afternoon = Date.parse('2026-12-19T06:00:00Z');
  assert.deepEqual(quotaLimitFromText('Rate limit reached. Resets 12:50pm (Asia/Taipei)', afternoon),
    { resetsAt: Date.parse('2026-12-20T04:50:00Z') });
  // "resets at" wording + UTC + am/pm
  assert.deepEqual(quotaLimitFromText('usage limit hit, resets at 5:30am (UTC)', Date.parse('2026-12-19T01:00:00Z')),
    { resetsAt: Date.parse('2026-12-19T05:30:00Z') });
  assert.deepEqual(quotaLimitFromText('rate limit exceeded, resets at 5pm (UTC)', Date.parse('2026-12-19T01:00:00Z')),
    { resetsAt: Date.parse('2026-12-19T17:00:00Z') });

  // quota words without a usable time → null resetsAt
  assert.deepEqual(quotaLimitFromText('Claude AI usage limit reached. Please try again later.', 0), { resetsAt: null });
  assert.deepEqual(quotaLimitFromText('rate limit reached, resets at 25:00 (Asia/Taipei)', 0), { resetsAt: null });
  assert.deepEqual(quotaLimitFromText('rate limit reached, resets 12:50pm (Mars/Olympus)', 0), { resetsAt: null });
  // not a quota error at all → null (no limit field)
  assert.equal(quotaLimitFromText('upstream exploded unexpectedly', 0), null);
  assert.equal(quotaLimitFromText('', 0), null);
  assert.equal(quotaLimitFromText(null, 0), null);
});
