import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PhoneLink } from '@/components/PhoneLink';
import { MobileRoot } from '@/mobile/MobileRoot';
import type { WriteAccess, Progress } from '../src/shared/phone/wire';
import { pair, readProgress, remember, remembered, type PhoneBridge, failureCode } from '@/mobile/link';

const uuid = 'b437389f-71cd-477b-9886-28424437f8e5';
const pc = { address: '100.70.1.3', pin: 'a'.repeat(32) };
const binding = { ...pc, fingerprint: 'f'.repeat(64), deviceId: 'device-' + uuid, generation: 1 };
const page = (title: string) => ({ teams: [{ name: '开发组', tasks: [{ title, status: 'in_progress' }] }], truncated: false });
function fixture() {
  const ops: string[] = [];
  let approved = false;
  let read: () => Promise<Progress> = async () => page('测试任务');
  let write = async (id: string)=>({requestId:id,duplicate:false});
  const expiresAt = Date.now()+120000;
  const bridge: PhoneBridge = {
    key: vi.fn(async () => ({ publicKey:'04'+'f'.repeat(128), platform:'ipados' as const, fingerprint:binding.fingerprint })),
    sign: vi.fn(async () => ({signature:'signature-data'})),
    async exchange({body,pin,address}) {
      if (pin !== pc.pin || address !== pc.address) throw Error();
      const input = JSON.parse(body);
      ops.push(input.op);
      if (input.op==='invitation') return {body: JSON.stringify({inviteId:uuid,expiresAt})};
      if (input.op==='pair' && input.code === '67890123') return {body: JSON.stringify({fingerprint:binding.fingerprint,expiresAt})};
      if (!approved) throw Error('not approved');
      if (input.op==='write') return {body:JSON.stringify(await write(input.requestId))};
      if (input.op==='challenge'||input.op==='writeChallenge') return {body: JSON.stringify({deviceId:binding.deviceId,generation:1,expiresAt,nonce:'a'.repeat(64)})};
      if (input.op==='progress') return {body: JSON.stringify(await read())};
      throw Error('not supported');
    },
  };
  vi.stubGlobal('Capacitor',{Plugins:{TellurionPhone:bridge}});
  return { ops,bridge, approve:()=>{approved=true;}, setRead:(fn:typeof read)=>{read=fn;}, setWrite:(fn:typeof write)=>{write=fn;} };
}

beforeEach(()=>{ vi.useFakeTimers(); });
afterEach(()=>{
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const tick = (ms=0) => act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
const click = (name: RegExp) => fireEvent.click(screen.getByRole('button',{name}));
function enter(){
  render(<MobileRoot locale="zh-CN" />);
  // A paired phone is already on its computer.
  if (screen.queryByRole('button',{name:/连电脑/})) click(/连电脑/);
}

it('only starts from the computer switch, spells out scope, and hides the pin when stopped', async()=>{
  const run = vi.fn(async(op: 'read' | 'start' | 'stop' | WriteAccess)=>({
    ok:true as const, data:op==='start' ? {enabled:true as const,...pc} : {enabled:false as const},
  }));
  await act(async()=>{render(<PhoneLink locale="zh-CN" run={run} />);});
  expect(run.mock.calls).toEqual([['read']]);
  expect(screen.queryByText(pc.address)).toBeNull();
  await act(async()=>{click(/开启手机连接/);});
  expect(screen.getByText(pc.address)).toBeTruthy();
  expect(screen.getByText(/所有团队名、任务标题和状态/)).toBeTruthy();
  await act(async()=>{click(/关闭手机连接/);});
  expect(screen.queryByText(pc.address)).toBeNull();
  expect(run.mock.calls).toEqual([['read'],['start'],['stop']]);
});

it('pairs through the native bridge only, waits for approval, remembers public fields, and forgets on request',async()=>{
  const f = fixture();
  enter();
  const input = (label: RegExp,value: string) => fireEvent.change(screen.getByLabelText(label),{target:{value}});
  input(/Tailscale IPv4/,'192.168.1.9');
  input(/电脑指纹/,pc.pin.toUpperCase().match(/.{4}/g)!.join(' '));
  input(/配对码/,'67890123');
  click(/申请配对/);
  expect(f.ops).toEqual([]);
  input(/Tailscale IPv4/,pc.address);
  await act(async()=>{click(/申请配对/);});
  await tick();
  expect(f.ops).toEqual(['invitation','pair','challenge']);
  expect(screen.getByText('ffff ffff ffff ffff')).toBeTruthy();
  expect(remembered()).toBeNull();
  f.approve();
  await tick(3000);
  expect(screen.getByText('测试任务')).toBeTruthy();
  expect(screen.getByText('进行中')).toBeTruthy();
  expect(remembered()).toEqual(binding);
  expect(localStorage.length).toBe(1);
  expect(localStorage.getItem(localStorage.key(0)!)).toBe(JSON.stringify(binding));
  await tick(9999);
  expect(f.ops.filter(op=>op==='progress')).toHaveLength(1);
  // S293: two-step forget — first tap only asks, nothing is cleared yet
  click(/忘记这台电脑/);
  expect(remembered()).toEqual(binding);
  expect(screen.getByText('忘记后要重新配对才能连回这台电脑。')).toBeTruthy();
  expect(screen.getByText('测试任务')).toBeTruthy();
  click(/^取消$/);
  expect(remembered()).toEqual(binding);
  expect(screen.queryByText('忘记后要重新配对才能连回这台电脑。')).toBeNull();
  expect(screen.getByText('测试任务')).toBeTruthy();
  // confirming really forgets
  click(/忘记这台电脑/);
  click(/^忘记$/);
  await tick(20000);
  expect(remembered()).toBeNull();
  expect(screen.queryByText('测试任务')).toBeNull();
  expect(f.ops.filter(op=>op==='progress')).toHaveLength(1);
});

it('S293: clamps long task titles to three lines and toggles them with aria-expanded', async()=>{
  const f = fixture();
  f.approve();
  remember(binding);
  const long = '非常长的任务标题，需要换行好几行才放得下。'.repeat(4);
  f.setRead(async()=>page(long));
  enter();
  await tick();
  const title = screen.getByText(long);
  const row = title.closest('button')!;
  expect(row.className).toContain('phone-task');
  expect(row.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('进行中')).toBeTruthy();
  fireEvent.click(row);
  expect(row.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('进行中')).toBeTruthy();
  fireEvent.click(row);
  expect(row.getAttribute('aria-expanded')).toBe('false');
});

it('S293: shows the updated zh-CN empty-task wording', async()=>{
  const f = fixture();
  f.approve();
  remember(binding);
  f.setRead(async()=>({teams:[{name:'开发组',tasks:[]}],truncated:false}));
  enter();
  await tick();
  expect(screen.getByText(/看板上还没有任务/)).toBeTruthy();
  expect(screen.queryByText('暂无任务')).toBeNull();
  click(/开发组.*频道消息/);
  expect(screen.getByText(/电脑端版本较早/)).toBeTruthy();
});

it('drops data on failure, resumes from a fresh snapshot and ignores responses after returning to local mode',async()=>{
  const f=fixture();
  f.approve();
  remember(binding);
  enter();
  await tick();
  expect(screen.getByText('测试任务')).toBeTruthy();
  f.setRead(async()=>{throw Error('private error');});
  await tick(10000);
  expect(screen.queryByText('测试任务')).toBeNull();
  expect(screen.getByRole('alert').textContent).not.toContain('private error');
  const visibility=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  fireEvent(document,new Event('visibilitychange'));
  const count=f.ops.length;
  await tick(25000);
  expect(f.ops.length).toBe(count);
  f.setRead(async()=>page('补读任务'));
  visibility.mockReturnValue(false);
  fireEvent(document,new Event('visibilitychange'));
  await tick();
  expect(screen.getByText('补读任务')).toBeTruthy();
  let resolve!: (data:ReturnType<typeof page>)=>void;
  f.setRead(()=>new Promise(r=>{resolve=r;}));
  await tick(10000);
  click(/返回选择模式/);
  click(/手机本机/);
  const end=f.ops.length;
  resolve(page('迟到任务'));
  await tick(30000);
  expect(f.ops.length).toBe(end);
  expect(screen.queryByText(/迟到任务|开发组|补读任务/)).toBeNull();
  expect(screen.getByText('还没开放')).toBeTruthy();
});

it('rejects invalid addresses and expired invitations before signing or releasing a code',async()=>{
  const f=fixture();
  await expect(pair(f.bridge,{...pc,address:'localhost'},'12345678',()=>true)).rejects.toThrow('INVALID');
  await tick(120000);
  await expect(pair(f.bridge,pc,'12345678',()=>true)).rejects.toThrow('EXPIRED');
  expect(f.ops).toEqual(['invitation']);
  expect(f.bridge.key).not.toHaveBeenCalled();
  expect(f.bridge.sign).not.toHaveBeenCalled();
});

function writer(){
  const f = fixture();
  f.approve();
  remember(binding);
  vi.stubGlobal('crypto',{randomUUID:()=>uuid,subtle:{digest:async()=>new Uint8Array(32).buffer}});
  f.setRead(async()=>({teams:[{name:'开发组',tasks:[],lanes:[{
    channelId:'general',partnerId:'codex',name:'伙伴甲',runId:'running',version:'a'.repeat(64)
  }]}],truncated:false}));
  enter();
  return f;
}

it('prevents a double click, reports a lost reply and only refreshes on reconnect',async()=>{
  const f=writer();
  let drop!:()=>void;
  f.setWrite(()=>new Promise((_r,reject)=>{drop=()=>reject(Error('lost'));}));
  await tick();
  fireEvent.click(screen.getByText('下达任务'));
  fireEvent.change(screen.getByLabelText('任务内容'),{target:{value:'处理工作'}});
  await act(async()=>{click(/发送任务/);click(/发送任务/);});
  expect(f.ops.slice(-2)).toEqual(['writeChallenge','write']);
  await tick(11000);
  expect(f.ops).toHaveLength(4);
  f.setRead(async()=>{throw Error('offline');});
  await act(async()=>drop());
  await tick();
  expect(screen.getByText(/不会自动重发/)).toBeTruthy();
  expect(screen.queryByText('发送任务')).toBeNull();
  await tick(21000);
  expect(f.ops.filter(op=>op==='write')).toHaveLength(1);
  expect(JSON.stringify(localStorage)).not.toContain('处理工作');
});

it('requires confirmation and closes the old stop prompt when the run changes',async()=>{
  const f=writer();
  await tick();
  click(/停止本轮/);
  expect(screen.getByText(/排队的任务也会停止/)).toBeTruthy();
  expect(f.ops).not.toContain('write');
  f.setRead(async()=>({teams:[{name:'开发组',tasks:[],lanes:[{
    channelId:'general',partnerId:'codex',name:'伙伴甲',runId:'new',version:'b'.repeat(64)
  }]}],truncated:false}));
  await tick(10000);
  expect(screen.queryByText('确认停止')).toBeNull();
  click(/停止本轮/);
  await act(async()=>{click(/确认停止/);});
  await tick();
  expect(screen.getByText('已停止本轮。')).toBeTruthy();
  expect(f.ops.filter(op=>op==='write')).toHaveLength(1);
});

it('drops a late signature after hiding the phone and never submits in the background',async()=>{
  const f=writer();
  await tick();
  let finish!:()=>void;
  f.bridge.sign=()=>new Promise(r=>{finish=()=>r({signature:'late'});});
  click(/停止本轮/);
  await act(async()=>{click(/确认停止/);});
  fireEvent(window,new Event('pagehide'));
  await act(async()=>finish());
  expect(f.ops).not.toContain('write');
  expect(screen.queryByText('伙伴甲')).toBeNull();
});

it('shows a definite rejection separately from an unconfirmed transport result',async()=>{
  const f=writer();
  const exchange=f.bridge.exchange;
  f.bridge.exchange=async args=>{
    const input=JSON.parse(args.body);
    if (input.op==='write') return {body:JSON.stringify({requestId:input.requestId,rejected:true})};
    return exchange(args);
  };
  await tick();
  click(/停止本轮/);
  await act(async()=>{click(/确认停止/);});
  await tick();
  expect(screen.getByText(/没送出去/)).toBeTruthy();
  expect(screen.queryByText(/不确定有没有生效/)).toBeNull();
});

it('opens one team by its stable reference, clears revoked text and keeps it out of storage', async()=>{
  const f = fixture();
  f.approve();
  remember(binding);
  const ids=['a'.repeat(24),'b'.repeat(24)];
  let shared = true;
  const asked: (string | undefined)[] = [];
  const original = f.bridge.exchange;
  f.bridge.exchange = async input => {
    const body = JSON.parse(input.body);
    if (body.op === 'progress') {
      asked.push(body.room);
      f.setRead(async()=>({teams:ids.map((ref,i)=>({name:'同名',tasks:[],room:{
        ref, shared:i===1 && shared, recent: i===1 && shared && body.room===ref
          ? [{author:'伙伴',time:100,own:false,text:'仅第二队的消息'}] : undefined,
      }})),truncated:false}));
    }
    return original(input);
  };
  enter();await tick();
  expect(screen.getByText(/可以看任务进度/)).toBeTruthy();
  expect(asked).toEqual([undefined]);
  const open = (i:number) => click(new RegExp('同名.*#' + ids[i].slice(-6)));
  open(0);await tick();
  expect(screen.getByText(/还不能看这个团队/)).toBeTruthy();
  click(/^切换团队/);
  fireEvent.click(document.querySelector(`.pt-sheet [data-room="${ids[1]}"]`)!);
  await tick();
  expect(screen.getByText('仅第二队的消息')).toBeTruthy();
  expect(asked).toEqual([undefined,ids[0],ids[1]]);
  expect(JSON.stringify(localStorage)).not.toContain('仅第二队');
  click(/^返回团队列表$|^新会话$/);
  expect(screen.queryByText('仅第二队的消息')).toBeNull();
  await tick();
  open(1);await tick();
  shared = false; await tick(3000);
  expect(screen.getByText(/还不能看这个团队/)).toBeTruthy();
  expect(screen.queryByText('仅第二队的消息')).toBeNull();
  expect(f.ops).not.toContain('write');
});

it('pages a shared room using opaque cursors, displays only approved profile fields and clears history on revoke',async()=>{
  const f=fixture();
  f.approve(); remember(binding);
  const ref='a'.repeat(24);
  let allowed=true;
  const exchanged=f.bridge.exchange;
  const seen:(string|undefined)[]=[];
  f.bridge.exchange=async input=>{
    const request=JSON.parse(input.body);
    if (request.op==='challenge') {
      const result=await exchanged(input);
      return {body:JSON.stringify({...JSON.parse(result.body),view:1})};
    }
    if (request.op==='progress') {
      expect(request.view).toBe(1);
      seen.push(request.cursor);
      const older=request.cursor==='b'.repeat(32);
      const open=request.room===ref && allowed;
      f.setRead(async()=>({truncated:false,teams:[{name:'文案组',tasks:[],room:{ref,shared:allowed,summary:{taskCount:4},
        ...(open ? {members:[{id:'m',name:'校对',model:'model-1',mark:'google' as const,state:'queued' as const}],
          inbox:{status:'ready' as const,items:[{id:'3'.repeat(64),kind:'notice' as const,version:'2'.repeat(64),body:'请核对数字'}]},
            history:{current:(older?'b':'a').repeat(32),older:older?undefined:'b'.repeat(32),
          lines:[{key:'d'.repeat(32),own:false,time:100,author:'历史署名',text:older?'早期内容':'新内容',
            quote:{author:'原作者',text:'引用的原文'}}]}} : {})
      }}]}));
    }
    return exchanged(input);
  };
  enter(); await tick(); click(/文案组/); await tick();
  click(/^连接说明$/);
  expect(screen.getByText('model-1')).toBeTruthy();
  click(/^连接说明$/);
  expect(screen.getByText('排队中')).toBeTruthy();
  expect(screen.getByText('历史署名')).toBeTruthy();
  expect(screen.getByText(/引用的原文/)).toBeTruthy();
    click(/给你的/);
    expect(screen.getByText('请核对数字')).toBeTruthy();
  click(/较早消息/); await tick();
  expect(seen.at(-1)).toBe('b'.repeat(32));
  expect(screen.getByText('早期内容')).toBeTruthy();
  expect(screen.queryByText('新内容')).toBeNull();
  click(/较新消息/); await tick();
  expect(seen.at(-1)).toBe('a'.repeat(32));
  click(/回到最新/); await tick();
  expect(seen.at(-1)).toBeUndefined();
  allowed=false; await tick(3000);
  expect(screen.queryByText('新内容')).toBeNull();
  expect(screen.queryByText('校对')).toBeNull();
    expect(screen.queryByText('请核对数字')).toBeNull();
    expect(JSON.stringify(localStorage)).not.toContain('请核对数字');
  expect(JSON.stringify(localStorage)).not.toContain('历史署名');
});

it('accepts a separate read grant for a single device and team, independent of task controls', async()=>{
  const device = {id:binding.deviceId,generation:3,name:'手机',pairedAt:0,platform:'android' as const,fingerprint:binding.fingerprint};
  const room='a'.repeat(24);
  const run=vi.fn(async(op: 'read'|'start'|'stop'|WriteAccess)=>({
    ok:true as const, data:{...pc,enabled:true as const,rooms:[{ref:room,name:'同名'},{ref:'b'.repeat(24),name:'同名'}],
      shared: typeof op==='object' && op.allow ? [{deviceId:device.id,generation:3,room}] : []},
  }));
  await act(async()=>{render(<PhoneLink locale="zh-CN" run={run} devices={[device]} />);});
  const boxes = within(screen.getByRole('group',{name:'分享频道消息'})).getAllByRole('checkbox') as HTMLInputElement[];
  expect(boxes.map(x=>x.checked)).toEqual([false,false]);
  await act(async()=>{fireEvent.click(boxes[0]!);});
  expect(boxes.map(x=>x.checked)).toEqual([true,false]);
  await act(async()=>{fireEvent.click(boxes[0]!);});
  expect(run.mock.calls).toEqual([['read'],[{deviceId:device.id,generation:3,allow:true,room}],[{deviceId:device.id,generation:3,allow:false,room}]]);
});

it('rejects unsolicited messages and wrong-room payloads', async()=>{
  const f=fixture(); f.approve();
  const ref = 'a'.repeat(24);
  f.setRead(async()=>({teams:[{name:'团队',tasks:[],room:{ref,shared:true,recent:[]}}],truncated:false}));
  for (const request of [undefined, 'b'.repeat(24), '../private']) {
    await expect(readProgress(f.bridge,binding,()=>true,request)).rejects.toThrow('INVALID');
  }
});

it('opts a single device generation into writes until access is switched off',async()=>{
  const device = {id:binding.deviceId, generation:2, name:'平板', pairedAt:0, platform:'ipados' as const, fingerprint:binding.fingerprint};
  const run = vi.fn(async(op:'read'|'start'|'stop'|WriteAccess)=>({
    ok:true as const,data:{...pc,enabled:true as const,writers:typeof op==='object' && op.allow ? [op.deviceId] : []}
  }));
  await act(async()=>{render(<PhoneLink locale="zh-CN" run={run} devices={[device]} />);});
  await act(async()=>{click(/允许派工、停止和审批/);});
  await act(async()=>{click(/恢复只读/);});
  expect(run.mock.calls).toEqual([['read'],[{deviceId:device.id,generation:2,allow:true}],[{deviceId:device.id,generation:2,allow:false}]]);
});

function approvalPage(expiresAt:number, version='a'):Progress {
  return {teams:[{name:'开发组',tasks:[],lanes:[{
    channelId:'general',partnerId:'codex',name:'伙伴甲',runId:'running',version:version.repeat(64),
    approvals:[{id:uuid,operation:'command',hint:'git-status',resourceVersion:'c'.repeat(64),
      summaryHash:'b'.repeat(64),expiresAt}],
  }]}],truncated:false};
}

it('shows only the fixed label and short id, confirms the current card and sends once',async()=>{
  const f=writer();
  const data=approvalPage(Date.now()+60000);
  f.setRead(async()=>data);
  const messages: any[]=[];
  const exchange=f.bridge.exchange;
  f.bridge.exchange=args=>{
    const body=JSON.parse(args.body);
    if(body.op==='write') messages.push(body);
    return exchange(args);
  };
  await tick();
  expect(screen.getByText('#b437389f')).toBeTruthy();
  expect(screen.getByText(/查看 Git 状态/)).toBeTruthy();
  expect(document.body.textContent).not.toContain('b'.repeat(64));
  click(/^允许一次$/);
  expect(screen.getByText(/请先在电脑核对/)).toBeTruthy();
  click(/已核对/);
  click(/取消/);
  expect(f.ops).not.toContain('writeChallenge');
  click(/^允许一次$/);
  await tick(600);
  f.setRead(async()=>page('已同步'));
  await act(async()=>{ click(/已核对/); click(/已核对/); });
  await tick();
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({action:'allow',text:'',runId:'running',approval:data.teams[0].lanes![0].approvals![0]});
  expect(screen.getByText('已允许一次。')).toBeTruthy();
  expect(screen.queryByText('等你决定')).toBeNull();
  expect(JSON.stringify(localStorage)).not.toContain('summaryHash');
});

it('resets confirmation after a version change and removes a desktop decision on refresh',async()=>{
  const f=writer();
  const end=Date.now()+60000;
  f.setRead(async()=>approvalPage(end));
  await tick();
  click(/^允许一次$/);
  f.setRead(async()=>approvalPage(end,'b'));
  await tick(10000);
  expect(screen.queryByText(/已核对/)).toBeNull();
  expect(screen.getByText('允许一次')).toBeTruthy();
  f.setRead(async()=>page('电脑处理'));
  await tick(10000);
  expect(screen.queryByText('等你决定')).toBeNull();
  expect(f.ops).not.toContain('writeChallenge');
});

it('expires locally during confirmation and stops a signature that came too late',async()=>{
  const f=writer();
  const end=Date.now()+1500;
  f.setRead(async()=>approvalPage(end));
  await tick();
  click(/^允许一次$/);
  await tick(600);
  let resolve!:()=>void;
  f.bridge.sign=()=>new Promise(r=>{resolve=()=>r({signature:'late'});});
  await act(async()=>{click(/已核对/);});
  await tick(1500);
  expect(screen.queryByText('等你决定')).toBeNull();
  await act(async()=>resolve());
  expect(f.ops).not.toContain('write');
  expect(screen.getByText(/没送出去/)).toBeTruthy();
});

it('denies only that request and does not replay a lost reply',async()=>{
  const f=writer();
  f.setRead(async()=>approvalPage(Date.now()+60000));
  const exchange=f.bridge.exchange;
  let action='';
  f.bridge.exchange=async args=>{
    const body=JSON.parse(args.body);
    if(body.op==='write') action=body.action;
    return exchange(args);
  };
  f.setWrite(async()=>{throw Error('lost');});
  await tick();
  f.setRead(async()=>page('已同步'));
  await act(async()=>{click(/拒绝/);});
  await tick(21000);
  expect(action).toBe('deny');
  expect(screen.getByText(/不会自动重发/)).toBeTruthy();
  expect(f.ops.filter(op=>op==='write')).toHaveLength(1);
});

it('renders long lists in local batches and keeps approval actions reachable in later teams', async()=>{
  const f=writer();
  const first=approvalPage(Date.now()+60000).teams[0].lanes![0];
  const last={...first,channelId:'later',name:'最后的伙伴'};
  const data: Progress={teams:[
    {name:'大组',tasks:Array.from({length:41},(_,i)=>({title:'工作 '+i,status:'pending'})),
      lanes:Array.from({length:17},(_,i)=>({...first,name:'成员 '+i,partnerId:'p'+i,approvals:[]}))},
    ...Array.from({length:4},(_,i)=>({name:'其他组 '+i,tasks:[]})),
    {name:'待审组',tasks:[{title:'后面的任务',status:'in_progress'}],lanes:[last]},
  ],truncated:true};
  f.setRead(async()=>data);
  await tick();
  expect(document.querySelectorAll('textarea')).toHaveLength(0);
  expect(document.querySelectorAll('.phone-actions')).toHaveLength(8);
  expect(document.querySelectorAll('.phone-link li')).toHaveLength(20);
  expect(screen.getByText('仅显示部分任务')).toBeTruthy();
  expect(screen.getByText('待审组')).toBeTruthy();
  expect(screen.getByText(/等你决定 1/)).toBeTruthy();
  expect(screen.queryByText('后面的任务')).toBeNull();
  click(/展开团队.*执行中 1/);
  expect(screen.getByText('#b437389f')).toBeTruthy();
  expect(screen.getByText('后面的任务')).toBeTruthy();
  click(/更多伙伴/); click(/更多伙伴/);
  click(/更多任务/); click(/更多任务/);
  expect(screen.getByText('成员 16')).toBeTruthy();
  expect(screen.getByText('工作 40')).toBeTruthy();
  expect(screen.queryByText(/更多任务|更多伙伴/)).toBeNull();
  expect(f.ops).toEqual(['challenge','progress']);
  click(/^允许一次$/);
  await tick(600);
  expect((screen.getByText('已核对，允许一次') as HTMLButtonElement).disabled).toBe(false);
  expect(f.ops).not.toContain('write');
});

it('retains a collapsed draft during polling but never reuses it for another channel',async()=>{
  const f=writer();
  await tick();
  const expand=()=>fireEvent.click(screen.getByText('下达任务'));
  const input=()=>screen.getByLabelText('任务内容') as HTMLTextAreaElement;
  expand();
  fireEvent.change(input(),{target:{value:'本频道的草稿'}});
  expand();
  expect(screen.queryByLabelText('任务内容')).toBeNull();
  await tick(10000);
  expand();
  expect(input().value).toBe('本频道的草稿');
  await tick(10000);
  expect(input().value).toBe('本频道的草稿');
  const other=approvalPage(Date.now()+60000);
  other.teams[0].lanes![0].channelId='different';
  f.setRead(async()=>other);
  await tick(10000);
  expect(screen.queryByLabelText('任务内容')).toBeNull();
  expand();
  expect(input().value).toBe('');
  expect(f.ops).not.toContain('write');
});

it('allows more approvals on demand without extending the original deadline',async()=>{
  const f=writer();
  const data=approvalPage(Date.now()+3000);
  const lane=data.teams[0].lanes![0];
  const original=lane.approvals![0];
  lane.approvals=Array.from({length:6},(_,i)=>({...original,id:String(i)+uuid.slice(1)}));
  f.setRead(async()=>data);
  await tick();
  expect(screen.getAllByText('等你决定')).toHaveLength(4);
  click(/更多审批/);
  expect(screen.getAllByText('等你决定')).toHaveLength(6);
  await tick(3001);
  expect(screen.queryByText('等你决定')).toBeNull();
  expect(f.ops).not.toContain('write');
});

function chatPage(dispatchEnabled = false): Progress {
  return {
    truncated:false,
    partners:[{id:'deepseek',name:'伙伴一',windows:[{windowMinutes:300,usedPercent:34,resetsAt:null,fresh:true}],
      balance:{text:'¥12.30',checkedAt:Date.now()}}],
    compose:{createVersion:'c'.repeat(64),dispatchEnabled},
    teams:[{name:'手机聊天测试',tasks:[],room:{ref:'a'.repeat(24),shared:false},
      chat:{channelId:'team-b',version:'1'.repeat(64),members:[{id:'deepseek',name:'频道成员'}]}}],
  };
}

it('sends a new conversation or a team reply with the selected roster and no model calls when dispatch is off',async()=>{
  const f=writer();
  const exchange=f.bridge.exchange;
  const writes:Record<string,unknown>[]=[];
  f.bridge.exchange=async input=>{
    const body=JSON.parse(input.body);
    if(body.op==='write')writes.push(body);
    return exchange(input);
  };
  f.setRead(async()=>chatPage());
  await tick();
  expect(screen.getByText(/已用 34%/)).toBeTruthy();
  expect(screen.getByText(/余额 ¥12.30/)).toBeTruthy();
  expect(screen.getByText(/已连接 · 可发消息/)).toBeTruthy();
  click(/^新会话$/);
  click(/^全体$/);
  fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), {target:{value:'手机草稿'}});
  await act(async()=>{click(/^发送$/);});
  await tick();
  expect(writes[0]).toMatchObject({action:'create',channelId:'',text:'手机草稿',dispatch:false,recipientIds:['deepseek']});
  expect(screen.getByText(/消息已送到，伙伴不会开工/)).toBeTruthy();
  expect(screen.queryByDisplayValue('手机草稿')).toBeNull();
  click(/手机聊天测试/);
  await tick();
  click(/^频道成员$/);
  const textarea=screen.getByPlaceholderText(/发消息/) as HTMLTextAreaElement;
  fireEvent.change(textarea,{target:{value:'只给频道成员'}});
  const field=textarea.closest('section')!;
  await act(async()=>{ fireEvent.click(field.querySelector('.phone-compose-send')!); });
  await tick();
  expect(writes[1]).toMatchObject({action:'chat',channelId:'team-b',text:'只给频道成员',dispatch:false,recipientIds:['deepseek']});
  expect(JSON.stringify(localStorage)).not.toMatch(/手机草稿|频道成员|12\.30/);
  f.setRead(async()=>({teams:[],truncated:false}));
  await tick(3100);
  expect(screen.queryByText(/余额 ¥12.30/)).toBeNull();
  expect(screen.queryByPlaceholderText(/发消息/)).toBeNull();
});

it('keeps the draft and original receipt for an explicit retry, without a polling resend',async()=>{
  const f=writer();
  let id=0;
  vi.stubGlobal('crypto',{randomUUID:()=>String(++id),subtle:{digest:async()=>new Uint8Array(32).buffer}});
  const ids:string[]=[];
  f.setRead(async()=>chatPage(true));
  f.setWrite(async requestId=>{ids.push(requestId);if(ids.length===1)throw Error('lost');return {requestId,duplicate:true};});
  await tick();
  click(/^新会话$/); click(/^全体$/);
  fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'), {target:{value:'不重复派工'}});
  await act(async()=>{click(/^发送$/);});
  await tick(12000);
  expect(ids).toEqual(['1']);
  expect(screen.getByDisplayValue('不重复派工')).toBeTruthy();
  await act(async()=>{click(/^发送$/);});
  expect(ids).toEqual(['1','1']);
  expect(screen.queryByDisplayValue('不重复派工')).toBeNull();
});

it('rejects invalid or unauthorized compose and quota data',async()=>{
  const f=fixture();f.approve();
  for (const mutate of [
    (data:Progress)=>{delete data.compose;},
    (data:Progress)=>{data.teams[0].chat!.version='bad';},
    (data:Progress)=>{data.teams[0].chat!.members.push(data.teams[0].chat!.members[0]);},
    (data:Progress)=>{data.partners![0].windows[0].usedPercent=101;},
    (data:Progress)=>{data.partners![0].balance!.text='raw-data';},
    (data:Progress)=>{data.partners![0].id='other';},
  ]) {
    const data=chatPage(); mutate(data);
    f.setRead(async()=>data);
    await expect(readProgress(f.bridge,binding,()=>true)).rejects.toThrow('INVALID');
  }
});

it('only offers a native file selection per eligible team and keeps the message and write switches unchanged',async()=>{
  const device={id:binding.deviceId,generation:3,name:'手机',pairedAt:0,platform:'android' as const,fingerprint:binding.fingerprint};
  const room='f'.repeat(24);
  const access={deviceId:device.id,generation:3,room};
  const run=vi.fn(async(op: 'read'|'start'|'stop'|WriteAccess)=>({
    ok:true as const, data:{...pc,enabled:true as const,rooms:[{ref:room,name:'同名',canShareFiles:true},{ref:'e'.repeat(24),name:'同名'}],
      fileShares:typeof op==='object' && op.allow ? [{...access,names:['文件.md']}] : []},
  }));
  await act(async()=>{render(<PhoneLink locale="zh-CN" run={run} devices={[device]} />);});
  fireEvent.click(screen.getByText(/分享团队文件/));
  expect(screen.getByText(/请先设置团队工作文件夹/)).toBeTruthy();
  await act(async()=>{click(/^选文件$/);});
  expect(screen.getByText('文件.md')).toBeTruthy();
  expect(screen.getAllByRole('checkbox').every(el=>!(el as HTMLInputElement).checked)).toBe(true);
  await act(async()=>{click(/^停止分享$/);});
  expect(screen.queryByText('文件.md')).toBeNull();
  expect(run.mock.calls).toEqual([['read'],[{...access,files:true,allow:true}],[{...access,files:true,allow:false}]]);
});

function filePhone() {
  const f=fixture();
  f.approve();
  remember(binding);
  const room='c'.repeat(24);
  const file={ref:'a'.repeat(32),bytes:7,name:'文件.md'};
  const large={ref:'b'.repeat(32),bytes:4194305,name:'图片.png'};
  const saveFile=vi.fn(async()=>({saved:true}));
  f.bridge.saveFile=saveFile;
  const original=f.bridge.exchange;
  let published=true;
  let wait=async()=>{};
  const calls:string[]=[];
  vi.stubGlobal('crypto',{subtle:{digest:async()=>new Uint8Array(32).buffer}});
  f.bridge.exchange=async input=>{
    const b=JSON.parse(input.body);
    calls.push(b.op);
    if(b.op==='progress') f.setRead(async()=>({truncated:false,teams:[{name:'试验',tasks:[],room:{
      ref:room,shared:false,...(published?{fileCount:2,...(b.room===room?{files:[file,large]}:{})}:{})
    }}]}));
    if(b.op==='fileChallenge') return original({...input,body:JSON.stringify({...b,op:'challenge'})});
    if(b.op==='file') {
      await wait();
      return {body:JSON.stringify({room,ref:file.ref,digest:'0'.repeat(64),content:btoa('abc<em>')})};
    }
    return original(input);
  };
  return {saveFile, calls, setWait:(fn:()=>Promise<void>)=>{wait=fn;}, revoke:()=>{published=false;}};
}

it('opens the selected list on demand, renders literal text, saves one copy, and forgets a withdrawn list',async()=>{
  const f=filePhone();
  enter();await tick();
  expect(screen.queryByText('文件.md')).toBeNull();
  fireEvent.click(screen.getByText('试验'));await tick();
  expect(screen.getByText('文件.md')).toBeTruthy();
  expect(screen.getByText('图片.png')).toBeTruthy();
  expect(screen.getByText(/超过 4 MiB/)).toBeTruthy();
  expect(screen.getByText('> 4 MiB')).toBeTruthy();
  expect(screen.queryByText(/看板上还没有任务/)).toBeNull();
  expect(f.calls).not.toContain('file');
  click(/预览文字/);await tick();
  expect(screen.getByText('abc<em>').tagName).toBe('PRE');
  expect(f.saveFile).not.toHaveBeenCalled();
  await tick(3000);
  expect(screen.getByText('abc<em>')).toBeTruthy();
  click(/保存副本/);await tick();
  expect(f.saveFile.mock.calls).toEqual([[{name:'文件.md',content:btoa('abc<em>')}]]);
  expect(screen.getByText(/副本已保存/)).toBeTruthy();
  expect(f.calls.filter(op=>op==='file')).toHaveLength(2);
  expect(JSON.stringify(localStorage)).not.toMatch(/文件\.md|abc|YWJjPGVtPg/);
  f.revoke();await tick(3000);
  expect(screen.queryByText('abc<em>')).toBeNull();
  expect(screen.queryByText('文件.md')).toBeNull();
  expect(f.calls).not.toContain('write');
});

it('drops a delayed transfer if the phone leaves the page before it can open the system picker',async()=>{
  const f=filePhone();
  enter();await tick();
  fireEvent.click(screen.getByText('试验'));await tick();
  let resolve!:()=>void;
  const pending=new Promise<void>(r=>{resolve=r;});
  f.setWait(()=>pending);
  click(/保存副本/);await tick();
  expect(screen.getByText(/正在读取/)).toBeTruthy();
  await act(async()=>{window.dispatchEvent(new Event('pagehide'));});
  resolve();await tick();
  expect(f.saveFile).not.toHaveBeenCalled();
  expect(screen.queryByText('文件.md')).toBeNull();
});

it('refuses unsolicited, path-bearing or ambiguous file lists even on an authenticated connection',async()=>{
  const f=fixture(); f.approve();
  const ref='a'.repeat(24);
  const file={ref:'b'.repeat(32),name:'ok.md',bytes:12};
  for(const [room,files,count] of [[undefined,[file],1],['f'.repeat(24),[file],1],[ref,[file,file],2],
    [ref,[{...file,path:'elsewhere'}],1],[ref,[file],2],[ref,[file],21],[ref,[{...file,name:'../x.md'}],1]] as const) {
    f.setRead(async()=>({teams:[{name:'团队',tasks:[],room:{ref,shared:false,files:[...files],fileCount:count}}],truncated:false}));
    await expect(readProgress(f.bridge,binding,()=>true,room)).rejects.toThrow('INVALID');
  }
});

it('shows each inbox action grant only for an opted-in room and writer',async()=>{
  const device={id:binding.deviceId,generation:1,name:'手机',pairedAt:0,platform:'android' as const,fingerprint:binding.fingerprint};
  const room='a'.repeat(24);
  const run=vi.fn(async(_op:'read'|'start'|'stop'|WriteAccess)=>({
    ok:true as const,data:{...pc,enabled:true as const,writers:[device.id],rooms:[{ref:room,name:'同名'},{ref:'b'.repeat(24),name:'同名'}],
      permissions:[{deviceId:device.id,generation:1,room,scope:'inbox' as const}]},
  }));
  await act(async()=>{render(<PhoneLink locale="zh-CN" run={run} devices={[device]}/>);});
  const block=screen.getByText(/查看「给你的」/).closest('details')!;
  block.open=true;
  const controls=within(block).getAllByRole('checkbox');
  expect(controls).toHaveLength(6);
  for (const [i,scope] of ['answer','dismiss','ackNote','readSummary'].entries()) {
    await act(async()=>{ fireEvent.click(controls[i+1]); });
    expect(run).toHaveBeenLastCalledWith({deviceId:device.id,generation:1,room,scope,allow:true});
  }
});

it('signs one deliberate reply, discards stale controls and preserves the channel draft',async()=>{
  const f=writer();
  const original=f.bridge.exchange;
  const ref='a'.repeat(24), id='f'.repeat(64);
  let v='d'.repeat(64), allowed=true;
  const writes:Record<string,unknown>[]=[];
  let n=0;
  vi.stubGlobal('crypto',{randomUUID:()=>String(++n),subtle:{digest:async()=>new Uint8Array(32).buffer}});
  f.bridge.exchange=async args=>{
    const q=JSON.parse(args.body);
    if (q.op==='challenge') {
      const response=await original(args);
      return {body:JSON.stringify({...JSON.parse(response.body),view:1})};
    }
    if (q.op==='write') writes.push(q);
    if (q.op==='progress') {
      const selected=q.room===ref;
      f.setRead(async()=>({teams:[{name:'提问组',tasks:[],chat:{channelId:'general',version:'e'.repeat(64),members:[{name:'甲',id:'codex'}]},
        room:{ref,shared:false,...(selected ? {inbox:{status:'ready' as const,items:allowed?[{
          body:'选一个',kind:'question' as const,options:['甲组','乙组'],canAnswer:true as const,id,version:v,
          name:'甲',actions:['answer' as const,'dismiss' as const]
        }]:[]}} : {})}}],truncated:false,compose:{createVersion:'b'.repeat(64),dispatchEnabled:true},
        partners:[{name:'甲',id:'codex',windows:[]}]}));
    }
    return original(args);
  };
  await tick();click(/提问组/);await tick();
  fireEvent.change(screen.getByPlaceholderText(/发消息/),{target:{value:'本地草稿'}});
  click(/给你的/);click(/^回复提问$/);click(/^乙组$/);
  expect(screen.getByRole('button',{name:'确认发送'})).toHaveProperty('disabled',true);
  v='c'.repeat(64);await tick(3100);
  expect(screen.queryByDisplayValue('乙组')).toBeNull();
  expect(writes).toHaveLength(0);
  click(/^回复提问$/);click(/^甲组$/);await tick(610);
  f.setWrite(async()=>{throw Error('lost');});
  const button=screen.getByRole('button',{name:'确认发送'});
  await act(async()=>{fireEvent.click(button);fireEvent.click(button);});
  await tick(6100);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({action:'answer',text:'甲组',channelId:'general',card:{id,room:ref},version:v});
  expect(screen.getByDisplayValue('本地草稿')).toBeTruthy();
  f.setWrite(async requestId=>{allowed=false;return {requestId,duplicate:true};});
  click(/^回复提问$/);click(/^甲组$/);await tick(610);
  await act(async()=>{click(/^确认发送$/);});await tick();
  expect(writes).toHaveLength(2);
  expect(writes[0].requestId).toBe(writes[1].requestId);
  expect(screen.queryByText('选一个')).toBeNull();
  expect(JSON.stringify(localStorage)).not.toMatch(/甲组|本地草稿/);
});

it('shows only a short reason for a failed pairing',()=>{
  expect(failureCode({code:'NET-1200',message:'OFFLINE'})).toBe('NET-1200');
  expect(failureCode({code:'KEY-34018',message:'OFFLINE'})).toBe('KEY-34018');
  expect(failureCode(Error('EXPIRED'))).toBe('EXPIRED');
  expect(failureCode(Error('connect 100.64.0.2 refused'))).toBe('APP');
  expect(failureCode(undefined)).toBe('APP');
});
