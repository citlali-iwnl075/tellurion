import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {serviceExe} from './exe.mjs';
const exe=serviceExe();

// Boot the service with --dispatch but with NO JS dispatch loop, so the test itself can
// call /v1/internal/claim and inspect the exact Job JSON (same wire the runner receives).
export async function boot(dir,{demo=true}={}){
  const child=spawn(exe,[dir,...(demo?['--demo']:[]),'--dispatch'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
  child.stdin.on('error',()=>{});
  const exited=once(child,'close').catch(()=>[]);
  const lines=createInterface({input:child.stdout});
  const secret=randomBytes(32).toString('hex');
  const line=once(lines,'line',{signal:AbortSignal.timeout(15000)});
  child.stdin.write(secret+'\n');
  const [hello]=await line;
  const {port}=JSON.parse(hello);
  const host='127.0.0.1:'+port;
  const session=await fetch(`http://${host}/v1/session`,{method:'POST',headers:{Authorization:'Bearer '+secret}});
  const {token}=await session.json();
  async function api(path,method='GET',body){
    const res=await fetch(`http://${host}${path}`,{method,body:body===undefined?undefined:JSON.stringify(body),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)});
    const data=await res.json().catch(()=>null);
    if(!res.ok) throw Object.assign(Error((data&&data.code)||('HTTP '+res.status)),{status:res.status,code:data&&data.code});
    return data;
  }
  async function stop(){
    lines.close();
    child.stdin.end();
    const timer=setTimeout(()=>child.kill(),3000);
    try{ await exited; } finally { clearTimeout(timer); }
  }
  return {api,request:api,stop};
}
