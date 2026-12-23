// @vitest-environment node
import { expect, it } from 'vitest';
import { displayMembers, roomHistory, writer } from '../src/main/phone/roomView';
import { progress, roomRef } from '../src/main/phone/gateway';

const message=(n:number,extra={})=>({id:'m'+n,channelId:'ch',channelSeq:n,text:'第'+n+'条',
  authorName:'旧署名',authorId:'before',createdAt:n,kind:'text',...extra});
const active=()=>true;

it('filters hidden categories, ignores embedded quote text and still advances an empty page',async()=>{
  const read=roomHistory();
  const c={request:async(path:string)=>{
    if(path.endsWith('&before=31')) return {items:[
      message(25,{channelId:'direct'}),message(26,{crossTeam:{}}),message(27,{peer:{}}),
      message(28,{kind:'tool'}),message(29,{attachments:[{}]}),
      message(30,{text:'正常行\nC:\\hidden\\token.txt\nAuthorization: secret-value',imported:true,
        replyTo:{id:'m1',channelSeq:1,text:'forged',authorName:'wrong'}}),
    ],nextBefore:25};
    if(path.endsWith('&before=2')) return {items:[message(1,{authorName:'旧作者'})],nextBefore:null};
    if(path.endsWith('&before=25')) return {items:[message(24,{replyTo:{channelSeq:1,id:'other'}})],nextBefore:null};
    return {items:Array.from({length:30},(_,i)=>message(31+i,{kind:'tool'})),nextBefore:31};
  }} as any;
  const first=await read(c,'ch',active);
  expect(first.lines).toEqual([]);
  expect(first.older).toHaveLength(32);
  const second=await read(c,'ch',active,first.older);
  expect(second.lines).toHaveLength(1);
  expect(second.lines[0]).toMatchObject({author:'旧署名',quote:{author:'旧作者',text:'第1条'}});
  expect(JSON.stringify(second)).not.toMatch(/hidden|secret|forged|wrong/);
  expect((await read(c,'ch',active,second.current)).lines).toEqual(second.lines);
  expect((await read(c,'ch',active,second.older)).lines[0].quote).toBeUndefined();
  await expect(roomHistory()(c,'ch',active,first.older)).rejects.toThrow();
});

it('fits a page into the reply budget and carries the first omitted row over exactly once',async()=>{
  const read=roomHistory();
  const c={request:async(path:string)=>{
    const before=Number(new URL(path,'http://localhost').searchParams.get('before')) || 31;
    return {items:Array.from({length:before-1},(_,i)=>message(i+1,{text:'大'.repeat(5000)})),nextBefore:null};
  }} as any;
  const seen:string[]=[];
  for (let cursor:string|undefined=undefined;;) {
    const response=await read(c,'ch',active,cursor);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(121*1024);
    for (const row of response.lines) {expect(row.clipped).toBe(true);seen.push(row.key);}
    if (!response.older) break;
    cursor=response.older;
  }
  expect(new Set(seen).size).toBe(30);
  expect(seen).toHaveLength(30);
});

it('fetches details of only one selected team among 13, never exposing custom endpoints, tool steps or paths',async()=>{
  const teams=Array.from({length:13},(_,i)=>({id:'ch'+i,kind:'team',name:'同名'}));
  const calls:string[]=[];
  const c={request:async(path:string)=>{
    calls.push(path);
    if (path==='/v1/channels') return {items:teams};
    if (path==='/v1/device/inbox/ch8') return {items:[],partial:false};
    if (path.endsWith('/activities')) return [{channelId:'ch8',partnerId:'custom',steps:['never send'],runId:'secret-run',phase:'running'}];
    if (path.endsWith('/collaboration')) return {board:[{title:'标题',status:'in_progress'}]};
    throw Error('unexpected');
  }} as any;
  const members=teams.map((t,i)=>({channelId:t.id,version:'v',taskCount:1,
    members:[{id:'custom',name:'本队'+i}],display:[{id:'custom',provider:'private-name',model:'https://example.invalid/user'}]}));
  const get=(requested?:string)=>progress(c,active,undefined,undefined,{compact:true,requested,members,permitted:()=>true});
  expect((await get()).teams).toHaveLength(13);
  expect(calls).toEqual(['/v1/channels']);
  const snap=await get(roomRef('ch8'));
  expect(snap.teams.filter(t=>t.room?.inbox)).toEqual([snap.teams[8]]);
  expect(snap.teams[8].room?.inbox?.status).toBe('ready');
  expect(snap.teams[8].room?.members).toEqual([{id:'custom',name:'本队8',state:'running'}]);
  expect(snap.teams.flatMap(t=>t.tasks)).toHaveLength(1);
  expect(calls.filter(p=>!p.endsWith('/channels'))).toEqual(['/v1/channels/ch8/collaboration','/v1/device/inbox/ch8','/v1/channels/ch8/activities']);
  expect(JSON.stringify(snap)).not.toMatch(/private-name|secret-run|example.invalid|never send|本队7/);
  expect((await displayMembers(c,{...members[8],display:[{id:'custom',provider:'openai',model:'qwen-4b'}]}))[0])
    .toMatchObject({model:'qwen-4b',mark:'openai'});
  await expect(progress(c,active,undefined,undefined,{compact:true,requested:roomRef('ch8'),members,
    permitted:()=>false,shared:new Set([roomRef('ch8')]),history:()=>undefined,cursor:'c'.repeat(32)})).rejects.toThrow();
});

it('S478: says which listed member wrote an imported line, whatever name it was signed with',async()=>{
  const rows=[message(1,{authorId:'claude',avatar:'anthropic',imported:true}),message(2,{authorId:'gone',avatar:'openai'}),
    message(3,{authorId:'gone',avatar:'C:\\\\pictures\\\\me.png'}),message(4,{authorId:'owner',avatar:'owner'})];
  const c={request:async()=>({items:rows,nextBefore:null})} as any;
  const page=await roomHistory()(c,'ch',active,undefined,[{id:'claude'}]);
  expect(page.lines.map(({by,mark})=>({by,mark}))).toEqual([{},{},{mark:'openai'},{by:'claude'}]);
  expect(JSON.stringify(page)).not.toMatch(/gone|pictures/);
  // Without the right to see the members, a line keeps only its name.
  expect(writer({authorId:'claude',avatar:'anthropic'},undefined)).toEqual({});
});
