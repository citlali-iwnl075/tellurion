import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MobileRoot } from '@/mobile/MobileRoot';
import { remember, type PhoneBridge } from '@/mobile/link';
import type { Progress } from '../src/shared/phone/wire';
import type { Locale } from '@/i18n';

const binding = {
  address:'100.70.1.3', pin:'a'.repeat(32), fingerprint:'f'.repeat(64),
  deviceId:'device-b437389f-71cd-477b-9886-28424437f8e5', generation:1,
};
const ref = (i: number) => i.toString(16).padStart(24,'0');
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (name: RegExp) => fireEvent.click(screen.getByRole('button',{name}));
// Open a bottom sheet from its button and return it.
const sheet = (name:RegExp) => { click(name); return document.querySelector<HTMLDialogElement>('.pt-sheet')!; };
const change = (i:number) => fireEvent.click(sheet(/^切换团队/).querySelector(`[data-room="${ref(i)}"]`)!);

function directory(count = 13): Progress {
  return {
    truncated:false,
    partners:[{id:'author', name:'全局昵称', windows:[{usedPercent:23, windowMinutes:300, fresh:true, resetsAt:null}]}],
    compose:{createVersion:'f'.repeat(64),dispatchEnabled:true},
    teams:Array.from({length:count}, (_,n) => ({
      name:n < 2 ? '同名' : '小组 '+(n+1),
      tasks:[{title:'看板项 '+(n+1),status:'in_progress'}],
      room:{ref:ref(n+1),shared:true},
      chat:{channelId:'channel-'+(n+1),version:'d'.repeat(64),members:[{id:'author',name:'组内昵称 '+(n+1)}]},
    })),
  };
}

function connect(data:Progress, locale:Locale='zh-CN') {
  const reads: (string|undefined)[] = [];
  const writes: unknown[] = [];
  let afterRead = async () => {};
  const bridge: PhoneBridge = {
    key:async()=>({publicKey:'04'+'f'.repeat(128),platform:'ipados',fingerprint:binding.fingerprint}),
    sign:async()=>({signature:'test'}),
    async exchange({body}) {
      const input = JSON.parse(body);
      if (input.op==='challenge'||input.op==='writeChallenge') return {body:JSON.stringify({
        ...(data.teams.some(t=>t.room?.inbox) ? {view:1} : {}),
        deviceId:binding.deviceId,generation:1,expiresAt:Date.now()+100000,nonce:'a'.repeat(64),
      })};
      if (input.op==='progress') {
        reads.push(input.room);
        const snapshot = structuredClone(data);
        for (const team of snapshot.teams) {
          if (team.room && team.room.ref!==input.room) delete team.room.inbox;
          if (team.room?.shared && team.room.ref===input.room) {
            team.room.recent=[{author:'投稿人',own:false,time:1200,text:'只读原文 channel-'+parseInt(team.room.ref,16)}];
          }
        }
        await afterRead();
        return {body:JSON.stringify(snapshot)};
      }
      if (input.op==='write') {
        writes.push(input);
        return {body:JSON.stringify({requestId:input.requestId,duplicate:false})};
      }
      throw Error('unexpected exchange');
    },
  };
  vi.stubGlobal('Capacitor',{Plugins:{TellurionPhone:bridge}});
  remember(binding);
  render(<MobileRoot locale={locale}/>);
  return {reads,writes,delayNext:(fn:()=>Promise<void>)=>{afterRead=fn;}};
}

beforeEach(()=>{ vi.useFakeTimers(); });
afterEach(()=>{
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('starts with a searchable directory, disambiguates names, then mounts only the requested room', async()=>{
  const data = directory();
  const {reads,writes} = connect(data);
  await tick();
  const nav = screen.getByRole('navigation',{name:'团队列表'});
  expect(within(nav).getAllByRole('button')).toHaveLength(13);
  expect(within(nav).getByRole('button',{name:/同名.*#000001/})).toBeTruthy();
  expect(within(nav).getByRole('button',{name:/同名.*#000002/})).toBeTruthy();
  expect(screen.queryByText(/^看板项/)).toBeNull();
  // The home page has the new-conversation box; no team is open yet.
  expect(screen.getByRole('region',{name:'新会话'})).toBeTruthy();
  const search = screen.getByRole('searchbox',{name:'搜索团队'});
  fireEvent.change(search,{target:{value:'无结果'}});
  expect(screen.getByText('没有符合的团队')).toBeTruthy();
  fireEvent.change(search,{target:{value:'  小组 13 '}});
  expect(within(nav).getAllByRole('button')).toHaveLength(1);
  expect(reads).toEqual([undefined]);
  click(/小组 13/); await tick();
  expect(reads).toEqual([undefined, ref(13)]);
  expect(screen.getByText('只读原文 channel-13')).toBeTruthy();
  expect(document.querySelectorAll('textarea')).toHaveLength(1);
  expect(screen.queryByRole('region',{name:'新会话'})).toBeNull();
  click(/^组内昵称 13$/);
  fireEvent.change(screen.getByPlaceholderText(/发消息/),{target:{value:'这一队的草稿'}});
  click(/任务看板/);
  expect(screen.getByText('看板项 13')).toBeTruthy();
  expect(screen.queryByText('看板项 1')).toBeNull();
  click(/^团队频道$/);
  data.teams.reverse();
  await tick(3000);
  expect(screen.getByDisplayValue('这一队的草稿')).toBeTruthy();
  expect(screen.getByRole('button',{name:'组内昵称 13'}).getAttribute('aria-pressed')).toBe('true');
  change(1);
  expect(screen.queryByText('只读原文 channel-13')).toBeNull();
  await tick();
  expect(screen.getByText('只读原文 channel-1')).toBeTruthy();
  expect(screen.queryByDisplayValue('这一队的草稿')).toBeNull();
  expect(screen.getByRole('button',{name:'组内昵称 1'}).getAttribute('aria-pressed')).toBe('false');
  click(/^新会话$/);await tick();
  expect(screen.getByRole('searchbox')).toHaveProperty('value','  小组 13 ');
  expect(reads.at(-1)).toBeUndefined();
  expect(writes).toEqual([]);
  expect(localStorage.length).toBe(1);
  expect(JSON.stringify(localStorage)).not.toMatch(/草稿|只读原文|小组|昵称/);
});

it('drops late content on a fast switch, and does not reopen a removed room when its name returns',async()=>{
  const data = directory(2);
  const f = connect(data);await tick();
  let resolve!:()=>void;
  const wait = new Promise<void>(r=>{resolve=r;});
  f.delayNext(()=>wait);
  click(/同名.*#000001/); await tick();
  f.delayNext(async()=>{});
  change(2); await tick();
  resolve(); await tick();
  expect(screen.queryByText('只读原文 channel-1')).toBeNull();
  expect(screen.getByText('只读原文 channel-2')).toBeTruthy();
  data.teams.pop();
  await tick(3000); await tick();
  expect(screen.queryByText('只读原文 channel-2')).toBeNull();
  expect(screen.getByRole('navigation',{name:'团队列表'})).toBeTruthy();
  expect(f.reads.at(-1)).toBeUndefined();
  data.teams.push(directory(2).teams[1]);
  await tick(10000);
  expect(document.querySelector('.pt-room')).toBeNull();
  expect(f.reads.at(-1)).toBeUndefined();
});

it('does not infer a roster, a write grant, or an empty inbox from missing data',async()=>{
  const data=directory(1);
  delete data.compose;
  delete data.teams[0].chat;
  data.teams[0].room!.shared=false;
  data.truncated=true;
  connect(data);await tick();
  click(/同名/);await tick();
  expect(screen.getByText(/还不能看这个团队/)).toBeTruthy();
  expect(screen.getByText('仅显示部分任务')).toBeTruthy();
  expect(screen.queryByRole('list',{name:'伙伴'})).toBeNull();
  expect(within(screen.getByRole('region',{name:'同名'})).queryByText('全局昵称')).toBeNull();
  expect(document.querySelector('textarea')).toBeNull();
  expect(screen.queryByText(/暂无提问|暂无审批|当前没有/)).toBeNull();
  click(/任务看板/);
  expect(screen.getByText('看板项 1')).toBeTruthy();
});

it('shows the authorized roster quota by id, drops revoked fields and requires fresh recipients after a change',async()=>{
  const data = directory(1);
  data.partners!.push({id:'unrelated',name:'组内昵称 1',windows:[{windowMinutes:300,usedPercent:4,resetsAt:null,fresh:true}]});
  const f = connect(data);
  await tick();
  click(/同名/); await tick();
  const members = () => within(screen.getByRole('list',{name:'伙伴'}));
  expect(members().getByText(/已用 23%/)).toBeTruthy();
  expect(members().queryByText(/96%/)).toBeNull();
  click(/^组内昵称 1$/);
  fireEvent.change(screen.getByPlaceholderText(/发消息/),{target:{value:'不能误发'}});
  expect(screen.getByRole('button',{name:'发送'})).toHaveProperty('disabled',false);
  data.teams[0].chat!.version='a'.repeat(64);
  data.partners![0].windows[0].fresh=false;
  await tick(3000);
  expect(members().getByText('资料较旧')).toBeTruthy();
  expect(screen.getByRole('button',{name:'发送'})).toHaveProperty('disabled',true);
  delete data.teams[0].chat;
  delete data.compose;
  await tick(3000);
  expect(screen.queryByDisplayValue('不能误发')).toBeNull();
  expect(screen.queryByRole('list',{name:'伙伴'})).toBeNull();
  expect(screen.getByText('只读原文 channel-1')).toBeTruthy();
  expect(f.writes).toHaveLength(0);
});

it('keeps mobile approvals scoped to one team, excludes expired cards and cannot confirm an old stop',async()=>{
  const data=directory(2);
  const card={
    id:'b437389f-71cd-477b-9886-28424437f8e5',operation:'command',hint:'git-status',
    resourceVersion:'b'.repeat(64),summaryHash:'c'.repeat(64),expiresAt:Date.now()+1800,
  } as const;
  data.teams[1].lanes=[{channelId:'channel-2',partnerId:'author',name:'组内昵称 2',
    runId:'running-2',version:'1'.repeat(64),approvals:[card]}];
  const f=connect(data);await tick();
  expect(screen.queryByText('#b437389f')).toBeNull();
  click(/同名.*#000002.*手机审批 1/);await tick();
  expect(screen.queryByText('#b437389f')).toBeNull();
  click(/给你的.*手机审批 1/); click(/^允许一次$/);await tick(650);
  expect(screen.getByRole('button',{name:'已核对，允许一次'})).toHaveProperty('disabled',false);
  await tick(1160);
  expect(screen.queryByText('#b437389f')).toBeNull();
  expect(screen.queryByRole('button',{name:'已核对，允许一次'})).toBeNull();
  click(/^执行中 1/);click(/^停止本轮$/);
  expect(screen.getByRole('button',{name:'确认停止'})).toBeTruthy();
  change(1);await tick();
  expect(screen.queryByRole('button',{name:'确认停止'})).toBeNull();
  expect(screen.queryByText('给你的')).toBeNull();
  expect(f.writes).toHaveLength(0);
});

it('does not route to ambiguous ids and never sends to a team with an empty roster',async()=>{
  const data=directory(3);
  data.teams[1].room!.ref=ref(1);
  data.teams[2].chat!.members=[];
  const f=connect(data);await tick();
  const unavailable=screen.getAllByRole('button',{name:/团队编号重复/});
  expect(unavailable).toHaveLength(2);
  unavailable.forEach(button=>expect(button).toHaveProperty('disabled',true));
  click(/小组 3/);await tick();
  expect(screen.getByText('团队里还没有伙伴。')).toBeTruthy();
  expect(screen.queryByPlaceholderText(/发消息/)).toBeNull();
  expect(f.reads).toEqual([undefined,ref(3)]);
});

it('uses the same unambiguous labels in the directory, destination and switcher, including colliding short codes',async()=>{
  const data = directory(2);
  const refs=['1'.repeat(18)+'abcdef','2'.repeat(18)+'abcdef'];
  data.teams.forEach((team,i)=>{team.room!.ref=refs[i];});
  const f=connect(data);await tick();
  click(/^新会话$/);
  const dest=sheet(/^发到/);
  const names=refs.map(ref=>'#'+ref+' · 同名');
  expect(Array.from(dest.querySelectorAll('.pt-name')).slice(1).map(o=>o.textContent)).toEqual(names);
  fireEvent.click(dest);
  expect(document.querySelector('.pt-sheet')).toBeNull();
  fireEvent.change(screen.getByPlaceholderText('想让伙伴做什么？'),{target:{value:'新会话草稿'}});
  click(/^新会话$/);
  expect(screen.getByDisplayValue('新会话草稿')).toBeTruthy();
  click(new RegExp('同名.*#'+refs[1]));await tick();
  const rows=Array.from(sheet(/^切换团队/).querySelectorAll('.pt-entry'));
  expect(rows.map(o=>o.getAttribute('data-room'))).toEqual(refs);
  rows.forEach((row,i)=>expect(row.textContent).toContain('#'+refs[i]));
  expect(rows.map(o=>!!o.querySelector('.pt-tick'))).toEqual([false,true]);
  expect(screen.queryByDisplayValue('新会话草稿')).toBeNull();
  expect(f.reads).toEqual([undefined,refs[1]]);
  expect(f.writes).toHaveLength(0);
});

it('does not report an empty board when the desktop trimmed the snapshot',async()=>{
  const data=directory(1);
  data.truncated=true;
  data.teams[0].tasks=[];
  connect(data);await tick();
  click(/同名/);await tick();
  click(/任务看板/);
  expect(screen.queryByText(/看板上还没有任务/)).toBeNull();
  expect(screen.getByText('仅显示部分任务')).toBeTruthy();
});

it('S372c keeps a single hall draft and destination across split view and rotation',async()=>{
  vi.stubGlobal('innerHeight',900);
  vi.stubGlobal('innerWidth',820);
  const f=connect(directory(2));await tick();
  click(/^新会话$/);
  const draft=screen.getByPlaceholderText('想让伙伴做什么？');
  fireEvent.click(sheet(/^发到/).querySelectorAll('.pt-entry')[2]!);
  const dest=screen.getByRole('button',{name:/^发到/}).textContent;
  click(/^组内昵称 2$/);
  fireEvent.change(draft,{target:{value:'确认第二队'}});
  for (const width of [390,699,700,820,1100,1366]) {
    vi.stubGlobal('innerWidth',width);
    fireEvent(window,new Event('resize'));
    expect(document.querySelector('.phone-hub')?.getAttribute('data-sidebar')).toBe(String(width>=700));
    expect(screen.getByDisplayValue('确认第二队')).toBe(draft);
    expect(screen.getByRole('button',{name:/^发到/}).textContent).toBe(dest);
    expect(screen.getByRole('button',{name:'组内昵称 2'}).getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelectorAll('.phone-compose-quota')).toHaveLength(width>=700 ? 1 : 0);
  }
  expect(f.reads).toEqual([undefined]);
  expect(f.writes).toHaveLength(0);
  expect(JSON.stringify(localStorage)).not.toContain('确认第二队');
});

it('S372c keeps the authorized inbox scoped to one team when resized and restores focus',async()=>{
  vi.stubGlobal('innerWidth',820);
  vi.stubGlobal('innerHeight',900);
  const data=directory(2);
  data.teams[0].room!.inbox={status:'ready',items:[{
    kind:'proposal',id:'a'.repeat(64),version:'b'.repeat(64),body:'本队提议',
  }]};
  const f=connect(data);await tick();
  click(/同名.*#000001/);await tick();
  const open=screen.getByRole('button',{name:/给你的/});
  fireEvent.click(open);
  const panel=screen.getByRole('dialog',{name:'给你的'});
  expect(panel.getAttribute('data-panel')).toBe('drawer');
  vi.stubGlobal('innerWidth',1100);
  fireEvent(window,new Event('resize'));
  expect(panel.getAttribute('data-panel')).toBe('side');
  expect(within(panel).getByText('本队提议')).toBeTruthy();
  click(/^收起给你的面板$/);
  expect(document.activeElement).toBe(open);
  fireEvent.click(open);
  change(2);await tick();
  expect(screen.queryByText('本队提议')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(f.writes).toHaveLength(0);
});

it('S372 switches only the selected room, keeps one composer and signs one targeted send',async()=>{
  vi.stubGlobal('innerWidth',820);
  vi.stubGlobal('innerHeight',1000);
  const data=directory(2);
  const f=connect(data);await tick();
  click(/同名.*#000001/);await tick();
  const rail=()=>within(screen.getByRole('complementary',{name:'团队列表'}));
  expect(rail().getByText(/已用 23%/)).toBeTruthy();
  fireEvent.click(rail().getByRole('button',{name:/同名.*#000002/}));await tick();
  expect(f.reads).toEqual([undefined,ref(1),ref(2)]);
  click(/^组内昵称 2$/);
  const draft=screen.getByPlaceholderText(/发消息/);
  fireEvent.change(draft,{target:{value:'派给第二队'}});
  click(/^收起团队列表$/);
  expect(screen.queryByRole('complementary')).toBeNull();
  click(/^显示团队列表$/);
  expect(screen.getByDisplayValue('派给第二队')).toBe(draft);
  expect(f.reads).toHaveLength(3);
  click(/^发送$/);await tick();
  await vi.waitFor(()=>expect(f.writes).toHaveLength(1)); // signing is real crypto, slower on a busy machine
  expect(f.writes[0]).toMatchObject({channelId:'channel-2',recipientIds:['author'],dispatch:true,text:'派给第二队'});
});

it('S372 keeps the compact picker on short tablets and removes revoked quota rows',async()=>{
  vi.stubGlobal('innerWidth',820);
  vi.stubGlobal('innerHeight',540);
  const data=directory(1);
  delete data.compose;
  delete data.teams[0].chat;
  const f=connect(data);await tick();
  click(/同名/);await tick();
  expect(screen.queryByRole('complementary')).toBeNull();
  expect(screen.getByRole('button',{name:'显示团队列表'})).toBeTruthy();
  vi.stubGlobal('innerHeight',541);
  fireEvent(window,new Event('resize'));
  expect(within(screen.getByRole('complementary')).getAllByText('全局昵称')).toHaveLength(2);
  delete data.partners;
  await tick(3000);
  expect(screen.queryByText('全局昵称')).toBeNull();
  expect(document.querySelector('textarea')).toBeNull();
  expect(f.writes).toEqual([]);
});

it('retains the draft over rotation and local tabs, resets it on disconnect and closes on confirmed forget',async()=>{
  const data=directory(1);
  const f=connect(data);await tick();
  click(/同名/);await tick();
  fireEvent.change(screen.getByPlaceholderText(/发消息/),{target:{value:'留在本机'}});
  for (const width of [390,699,700,820,1099,1100,1366,390]) {
    vi.stubGlobal('innerWidth',width);
    fireEvent(window,new Event('resize'));
    expect(document.querySelectorAll('textarea')).toHaveLength(1);
    expect(screen.getByDisplayValue('留在本机')).toBeTruthy();
    expect(screen.queryByRole('navigation',{name:'团队列表'})!==null).toBe(width>=700);
  }
  expect(f.reads).toHaveLength(2);
  f.delayNext(async()=>{throw Error('offline');});
  await tick(3000);
  expect(screen.queryByDisplayValue('留在本机')).toBeNull();
  expect(screen.queryByText('只读原文 channel-1')).toBeNull();
  f.delayNext(async()=>{});await tick(3000);
  expect(screen.getByPlaceholderText(/发消息/)).toHaveProperty('value','');
  click(/^连接说明$/);click(/忘记这台电脑/);click(/^忘记$/);await tick();
  expect(screen.queryByText('只读原文 channel-1')).toBeNull();
  expect(screen.getByLabelText('配对码（8 位）')).toBeTruthy();
  expect(localStorage.length).toBe(0);
});

it.each([['zh-CN','电脑上还没有团队。'],['zh-TW','電腦上還沒有團隊。'],['en','No teams on the computer yet.'],['ja','パソコンにチームがありません。']] as const)(
  'handles an empty directory without fake teams (%s)',async(locale,hint)=>{
    connect({teams:[],truncated:false},locale);
    await tick();
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(document.querySelector('textarea')).toBeNull();
  },
);

it('S457 on a phone: the side panel lists partners and teams, and a partner tap starts a chat with only them',async()=>{
  vi.stubGlobal('innerWidth',390);
  vi.stubGlobal('innerHeight',844);
  const f=connect(directory(2));await tick();
  expect(screen.queryByRole('navigation',{name:'团队列表'})).toBeNull();
  click(/^显示团队列表$/);
  const panel=()=>within(document.querySelector('.pt-drawer') as HTMLElement);
  expect(panel().getAllByText('1 位成员')).toHaveLength(2);
  fireEvent.click(panel().getByText('全局昵称',{selector:'.pt-partner bdi'}));
  expect(document.querySelector('.pt-drawer')).toBeNull();
  const pill=()=>document.querySelector('.phone-compose-pick [data-member="author"]')!;
  expect(pill().getAttribute('aria-pressed')).toBe('true');
  click(/^显示团队列表$/);
  fireEvent.click(document.querySelector('.pt-drawer [data-room="'+ref(2)+'"]')!);await tick();
  expect(document.querySelector('.pt-drawer')).toBeNull();
  click(/^显示团队列表$/);
  fireEvent.click(document.querySelector('.pt-drawer .pt-side-new')!);await tick();
  expect(pill().getAttribute('aria-pressed')).toBe('false');
  click(/^显示团队列表$/);
  fireEvent.click(document.querySelector('.pt-drawer [data-room="'+ref(2)+'"]')!);await tick();
  // The row of partners is the recipient picker: nobody is chosen for you.
  const member=screen.getByRole('button',{name:'组内昵称 2'});
  expect(member.getAttribute('aria-pressed')).toBe('false');
  fireEvent.change(screen.getByPlaceholderText('先点上面的伙伴，再发消息'),{target:{value:'继续'}});
  expect(screen.getByText('点一下名字，选要发给谁。')).toBeTruthy();
  expect(screen.getByRole('button',{name:'发送'})).toHaveProperty('disabled',true);
  fireEvent.click(member);
  expect(screen.getByPlaceholderText('发消息给 组内昵称 2')).toBeTruthy();
  click(/^发送$/);await tick();
  await vi.waitFor(()=>expect(f.writes).toHaveLength(1));
  expect(f.writes[0]).toMatchObject({channelId:'channel-2',recipientIds:['author'],text:'继续'});
});

it('S457 opens a paired phone on its computer and still reaches the chooser',async()=>{
  connect(directory(1));await tick();
  expect(document.querySelector('.phone-hub')).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button',{name:'返回选择模式'})[0]);
  expect(document.querySelector('button[data-mode="computer"]')).toBeTruthy();
});
