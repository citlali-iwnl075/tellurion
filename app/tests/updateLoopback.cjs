// Run after electron-vite build with Electron. No real installers or release endpoints.
const {app} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {createHash} = require('node:crypto');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'tellurion-updater-'));
app.setPath('userData',dir);
process.env.LOCALAPPDATA=dir;
process.env.XDG_CACHE_HOME=dir;
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('disable-background-networking');
const body=Buffer.from('Synthetic test payload only.\n'.repeat(4096));
const sha512=createHash('sha512').update(body).digest('base64');
const requests=[];
let corrupt=true;
const server=http.createServer((req,res)=>{
  const url=req.url.split('?')[0];
  requests.push(url);
  if(url==='/latest.yml') {
    res.end(JSON.stringify({version:'999.0.0',files:[{url:'test.exe',sha512,size:body.length}],
      path:'test.exe',sha512,releaseDate:'2026-01-01T00:00:00.000Z'}));
  } else if(url==='/test.exe') {
    res.writeHead(200,{'Content-Length':body.length});
    res.end(corrupt ? Buffer.alloc(body.length) : body);
  } else {res.writeHead(404);res.end();}
});
setTimeout(()=>app.exit(2),20000).unref();
app.whenReady().then(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const index=path.resolve(__dirname,'../out/main/index.js');
  const chunk=fs.readFileSync(index,'utf8').match(/require\("(\.\/chunks\/main-[\w-]+\.js)"\)/);
  assert.ok(chunk);
  const {NsisUpdater}=require(path.resolve(path.dirname(index),chunk[1])).main;
  const client=new NsisUpdater();
  client.logger=null;
  client.autoDownload=false;
  client.autoInstallOnAppQuit=false;
  client.forceDevUpdateConfig=true;
  client.disableDifferentialDownload=true;
  client.updateConfigPath=path.join(dir,'app-update.yml');
  fs.writeFileSync(path.join(dir,'app-update.yml'),JSON.stringify({provider:'generic',
    url:'http://127.0.0.1:'+server.address().port+'/',updaterCacheDirName:'mock-cache'}));
  const result=await client.checkForUpdates();
  assert.equal(result.isUpdateAvailable,true);
  assert.deepEqual(requests,['/latest.yml']);
  await assert.rejects(client.downloadUpdate(), /checksum|sha512/i);
  corrupt=false;
  const files=await client.downloadUpdate();
  assert.deepEqual(requests,['/latest.yml','/test.exe','/test.exe']);
  assert.deepEqual(fs.readFileSync(files[0]),body);
  console.log('Loopback metadata and synthetic payload verified. No installation.');
  server.close();
  app.exit(0);
}).catch(error=>{console.error(error.message);app.exit(1);});
