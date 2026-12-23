// Run outside the bundle on the disposable Actions host. No automation API in production.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const assert = require('node:assert/strict');
const dist = path.resolve(__dirname, '../../dist');
const report = path.join(dist, 'mac-walk');
const team = 'Mac Beta';
const message = 'Hello from Mac beta';
const alive = pid => { try { process.kill(pid,0); return true; } catch { return false; } };

async function until(fn, timeout = 15000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await fn();
    if (value) return value;
    await sleep(150);
  } while (Date.now() < deadline);
  throw Error('timeout');
}

function prepare(root) {
  const profile = path.join(root, 'profile');
  const workspace = path.join(root, 'workspace');
  for (const dir of [profile, workspace]) fs.mkdirSync(dir, { mode: 0o700 });
  const providers = { dispatchOnStart: true };
  // Override every detectable CLI. No real account, key, model or network required.
  for (const id of ['claude','codex','gemini']) {
    const file = path.join(root, id === 'gemini' ? 'agy' : id);
    fs.writeFileSync(file, '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"result","result":"Local test only"}\'\n', { mode:0o700, flag:'wx' });
    providers[id] = { path:file };
  }
  fs.writeFileSync(path.join(profile,'providers.json'), JSON.stringify(providers));
  fs.writeFileSync(path.join(profile,'update-check.json'), 'false');
  fs.writeFileSync(path.join(profile,'workspace.json'), JSON.stringify({version:1,root:workspace}));
  return { profile, workspace };
}

// Attach only to the ephemeral loopback inspector URL printed by our own child.
// Do not copy stderr, inspector endpoints or profile contents into the report.
async function inspector(child) {
  let buffer = '';
  child.stderr.on('data', b => { buffer = (buffer+b).slice(-8192); });
  const endpoint = await until(() => buffer.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]{36})/)?.[1]);
  const ws = new WebSocket(endpoint);
  await until(() => ws.readyState === 1);
  let id = 0;
  const evaluate = expression => new Promise((resolve,reject) => {
    const token = ++id;
    const finish = (err,value) => {
      clearTimeout(timer);
      ws.removeEventListener('message', listener);
      if (err) reject(err); else resolve(value);
    };
    const listener = event => {
      const r = JSON.parse(event.data);
      if (r.id !== token) return;
      if (r.error || r.result.exceptionDetails) finish(Error('evaluation'));
      else finish(null,r.result.result.value);
    };
    const timer = setTimeout(() => finish(Error('inspector timeout')), 12000);
    ws.addEventListener('message',listener);
    ws.send(JSON.stringify({ id:token, method:'Runtime.evaluate', params:{expression,awaitPromise:true,returnByValue:true} }));
  });
  return { evaluate, close:()=>ws.close() };
}

function servicePid(parent) {
  const rows = execFileSync('/bin/ps',['-axo','pid=,ppid=,comm='],{encoding:'utf8'}).trim().split('\n');
  const match = rows.map(s=>s.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(m=>m && Number(m[2])===parent && path.basename(m[3])==='tellurion-service');
  assert.ok(match.length <= 1);
  return Number(match[0]?.[1]) || null;
}

async function walk() {
  assert.equal(process.platform,'darwin');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  fs.mkdirSync(report);
  const log = text => fs.appendFileSync(path.join(report,'steps.txt'), new Date().toISOString()+' '+text+'\n');
  // Keep the test workspace off /private/var (a protected system path).
  const root = fs.realpathSync(fs.mkdtempSync(path.join(dist,'walk-profile-')));
  const { profile, workspace } = prepare(root);
  const bundles = fs.readdirSync(dist).filter(d=>d.startsWith('mac-build-')).flatMap(d=>
    fs.readdirSync(path.join(dist,d)).map(dir=>path.join(dist,d,dir,'Tellurion.app')).filter(f=>fs.existsSync(f)));
  assert.equal(bundles.length,1);
  const app = bundles[0];
  const exe = path.join(app,'Contents/MacOS/Tellurion');
  const child = spawn(exe,['--inspect=127.0.0.1:0','--user-data-dir='+profile],{
    cwd:root,stdio:['ignore','ignore','pipe'],
    env:{HOME:root, TMPDIR:root, PATH:'/usr/bin:/bin:/usr/sbin:/sbin', LANG:'en_US.UTF-8',
      TELLURION_USERDATA:profile, CODEX_HOME:path.join(root,'.codex'), CLAUDE_CONFIG_DIR:path.join(root,'.claude')},
  });
  let client, service, stage = 'startup';
  function step(name) { stage = name; log('start '+name); }
  try {
    log('start '+stage);
    client = await inspector(child);
    const main = code => client.evaluate('(()=>{const e=process.getBuiltinModule("module").createRequire(process.execPath)("electron");'+
      'const w=e.BrowserWindow.getAllWindows().find(b=>b.webContents.getURL().split("?")[0].endsWith("/renderer/index.html") && !b.webContents.getURL().includes("window="));return '+code+'})()');
    // The inspector answers before Node has set up its globals.
    await until(()=>client.evaluate('typeof process === "object" && typeof process.getBuiltinModule === "function"').catch(()=>false));
    await until(()=>main('!!w && w.isVisible() && !w.webContents.isLoading()').catch(()=>false));
    assert.equal(await main('e.app.getPath("userData")'),profile);
    service = await until(()=>servicePid(child.pid));
    const render = code => main('w.webContents.executeJavaScript('+JSON.stringify(code)+')');
    const ready = selector => until(()=>render('!!document.querySelector('+JSON.stringify(selector)+')'));
    const click = async selector => {
      await ready(selector);
      await render('document.querySelector('+JSON.stringify(selector)+').click()');
    };
    const fill = async (selector,value) => {
      await ready(selector);
      await render('('+function(selector,value) {
        const el = document.querySelector(selector);
        el.focus();
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);
        el.dispatchEvent(new Event('input',{bubbles:true}));
      }.toString()+')('+JSON.stringify(selector)+','+JSON.stringify(value)+')');
    };
    const shot = async name => {
      await sleep(450);
      const encoded = await main('w.webContents.capturePage().then(img=>img.toPNG().toString("base64"))');
      const png = Buffer.from(encoded,'base64');
      assert.ok(png.length > 5000 && png.readUInt32BE(0)===0x89504e47);
      fs.writeFileSync(path.join(report,name+'.png'),png);
      log('ok '+name);
    };
    await ready('.home-wrap');
    await render('localStorage.setItem("tellurion.locale","zh-CN");localStorage.setItem("tellurion.setupDone","1")');
    const first = await main('w.id');
    await main('new Promise(resolve=>{w.webContents.once("did-finish-load",()=>resolve(true));w.webContents.reload()})');
    await until(()=>render('document.documentElement.lang==="zh-CN" && !!document.querySelector(".home-wrap") && !document.querySelector(".sg-backdrop")'));
    const api = expr => render('window.tellurion.'+expr);
    assert.equal((await api('workspace.info()')).data.path,workspace);
    assert.equal((await api('providers.dispatchState()')).data.active,true);
    await shot('01-home');
    step('team');
    await click('.dock .dock-btn:nth-child(2)');
    await ready('.app[data-screen=team] :is(.team-textarea,.team-state button)');
    await shot('02-team');
    step('settings');
    await click('.topbar-settings');
    await ready('.app[data-screen=settings] [data-settings-category]');
    await shot('03-settings');
    step('new team');
    await click('.dock .dock-btn:first-child');
    await until(()=>render('(()=>{const b=[...document.querySelectorAll(".home-wrap button")].find(b=>!b.disabled && b.textContent.trim()==="+ 新建团队");if(!b)return false;b.click();return true})()'));
    await fill('form.modal input.modal-input',team);
    await ready('form.modal .target-chip.active');
    await render('[...document.querySelectorAll("form.modal .target-chip.active")].slice(1).forEach(b=>b.click())');
    await until(()=>render('document.querySelectorAll("form.modal .target-chip.active").length===1'));
    await shot('04-create');
    await click('form.modal button[type=submit]:enabled');
    await ready('.app[data-screen=team] .team-textarea');
    const channel = await until(async()=> (await api('service.channels()')).data.items.find(c=>c.kind==='team' && c.name===team));
    assert.ok(channel.workspaceDir.startsWith(workspace+'/') && channel.memberIds.length===1);
    await shot('05-created');
    step('send');
    await fill('.team-textarea',message);
    await click('.team-composer .spot-tools > button.primary:enabled');
    const delivered = async () => {
      const rows = (await api('service.messages('+JSON.stringify(channel.id)+',null,20)')).data.items;
      return rows.filter(r=>r.text===message).length===1;
    };
    await until(delivered);
    await until(()=>render('[...document.querySelectorAll("[data-seq]")].some(n=>n.innerText.includes("Hello from Mac beta"))'));
    await shot('06-sent');
    step('window close');
    await main('setTimeout(()=>w.close(),50) && true');
    await until(()=>main('!w'));
    assert.equal(servicePid(child.pid),service);
    log('ok window closed, original service alive');
    step('Dock reopen via LaunchServices');
    execFileSync('/usr/bin/open',['-a',app],{timeout:10000});
    await until(()=>main('!!w && w.id!=='+first+' && w.isVisible() && !w.webContents.isLoading()'));
    await ready('.app .topbar');
    await until(async()=> (await api('service.health()')).ok);
    assert.equal(servicePid(child.pid),service);
    assert.ok(await delivered());
    // A disposed attachment bridge would reject even this harmless no-op.
    assert.deepEqual(await api('attachments.discard("never-existed")'),{ok:true,data:{discarded:false}});
    log('ok original service, single message and attachment handler');
    await shot('07-reopened');
    await click('.dock .dock-btn:nth-child(2)');
    await ready('.app[data-screen=team] .team-textarea');
    await shot('08-team-after-reopen');
    step('Cmd+Q menu action');
    // Use the same Cocoa terminate: action as the system Quit menu without
    // granting Accessibility privileges or synthesizing global keystrokes.
    assert.equal(await main('e.Menu.getApplicationMenu().items.some(i=>i.submenu?.items.some(j=>j.role==="quit"))'),true);
    await main('setTimeout(()=>e.Menu.sendActionToFirstResponder("terminate:"),250) && true');
    client.close();
    await until(()=>child.exitCode!==null || child.signalCode!==null);
    assert.equal(child.exitCode,0);
    await until(()=>!alive(service));
    log('ok quit, app and original service exited');
  } catch (err) {
    log('failed '+stage+' '+err.name+' '+(['timeout','evaluation','inspector timeout'].includes(err.message) ? err.message : 'check'));
    throw Error('Failed '+stage);
  } finally {
    client?.close();
    if (child.pid && child.exitCode===null && child.signalCode===null) {
      child.kill('SIGTERM');
      await until(()=>child.exitCode!==null || child.signalCode!==null,4000).catch(()=>child.kill('SIGKILL'));
    }
  }
}
module.exports = { prepare, inspector, until };
if (require.main === module) walk().catch(err=>{ console.error(err.message); process.exitCode=1; });
