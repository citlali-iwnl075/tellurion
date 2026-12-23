import { describe, expect, it, vi, afterEach } from 'vitest';
import { memberPermission } from '../src/main/memberPermission';
import { createCliApprovals } from '../src/main/cliApprovals';
import { validPermission, permissionFor } from '../src/shared/memberPermission';
import { displayMembers } from '../src/main/phone/roomView';
import type { LocalClient } from '../../protocol/local.mjs';

const scope = { root:'/demo', channelId:'team', partnerId:'codex' };
const channel = { id:'team', kind:'team', workspaceDir:'/demo', filePolicy:'auto-edit' };
const question = { runId:'r1', command:'npm test', operation:'command', cwd:'/demo', summary:'执行命令\nnpm test', scope };
afterEach(() => vi.useRealTimers());

describe('S399 per-member permissions stay on the main computer', () => {
  it('accepts only explicit modes and compatible durations', () => {
    for (const d of ['hour','today','always']) expect(validPermission('full-auto', d)).toBe(true);
    for (const m of ['ask','auto-edit','inherit']) {
      expect(validPermission(m,'none')).toBe(true);
      expect(validPermission(m,'always')).toBe(false);
    }
    for (const m of ['ALL','full','full-auto','auto','bypassPermissions','',null,{}])
      expect(validPermission(m,'none')).toBe(false);
    expect(validPermission('full-auto',0)).toBe(false);
  });
  it('evaluates the current roster again on every action within the same run and expires at the boundary', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const expiry = start + 3600_000;
    const member = {partnerId:'codex',nickname:null,permission:'full-auto',permissionUntil:expiry};
    const row = { ...channel, members:[member] };
    const api = { request:vi.fn(async () => ({items:[row]})) } as unknown as LocalClient;
    const check = () => memberPermission(() => api, scope);
    const record = vi.fn(async () => true);
    const cli = createCliApprovals({ record, send:async()=>true, pinned:()=>true });
    expect(await check()).toEqual({ edit:true,until:expiry });
    expect(await cli.ask(question,(await check()).until)).toBe('allowed');
    for(const command of ['git push','pwsh -c whoami','cat ../x.md']) {
      const pending=cli.ask({...question,command,callId:'high'},expiry);
      expect(cli.decided('high',false)).toBe(true);
      expect(await pending).toBe('denied');
    }
    vi.setSystemTime(expiry);
    expect(await check()).toEqual({edit:false,until:0});
    const pending = cli.ask({...question,callId:'expired'},expiry);
    expect(cli.decided('expired',false)).toBe(true);
    expect(await pending).toBe('denied');
    expect(record).toHaveBeenCalledTimes(1);
    member.permission='auto-edit';
    expect(await check()).toEqual({edit:true,until:0});
    member.permission='unknown';
    expect(await check()).toEqual({edit:false,until:0});
    const follow = {partnerId:'codex',nickname:null};
    expect(permissionFor(channel,follow,start)).toBe('auto-edit');
    expect(permissionFor({},follow,start)).toBe('ask');
    expect(permissionFor({}, {...member,permission:'full-auto',permissionUntil:null},start)).toBe('full-auto');
    expect(permissionFor({}, {...member,permission:'full-auto',permissionUntil:NaN},start)).toBe('ask');
    cli.dispose();
  });
  it('cannot carry an upgrade to a different member, workspace or disconnected run',async()=>{
    const request=async()=>({items:[{...channel,kind:'direct',partnerId:'codex',members:[
      {partnerId:'codex',permission:'full-auto'}, {partnerId:'claude',permission:'full-auto'},
    ]}]});
    const api={request} as unknown as LocalClient;
    const closed={edit:false,until:0};
    expect(await memberPermission(()=>api,scope)).toEqual({edit:true,until:Number.MAX_SAFE_INTEGER});
    for(const patch of [{partnerId:'claude'},{channelId:'else'},{root:'/other'},{partnerId:'api'}])
      expect(await memberPermission(()=>api,{...scope,...patch})).toEqual(closed);
    expect(await memberPermission(()=>null,scope)).toEqual(closed);
    expect(await memberPermission(()=>({...api}),scope)).toEqual(closed);
  });
  it('denies a command if its permission expires or is revoked while the audit is being saved',async()=>{
    vi.useFakeTimers();
    const expires = Date.now() + 5000;
    const cli = createCliApprovals({record:async()=>true,send:async()=>true,pinned:()=>true});
    const revoked = cli.ask(question,expires);
    cli.permissionChanged('codex',['team']);
    expect(await revoked).toBe('denied');
    const expired = cli.ask(question,expires);
    vi.setSystemTime(expires);
    expect(await expired).toBe('denied');
    cli.dispose();
  });
  it('the mobile projection includes just the recognized label',async()=>{
    const api={request:async()=>[]} as unknown as LocalClient;
    const member={id:'claude',name:'A'};
    const read=async(permission:string)=> displayMembers(api,{channelId:'a',version:'v',members:[member],
      display:[{id:'claude',provider:'x',model:null,permission}]});
    expect(await read('full-auto')).toEqual([{...member,permission:'full-auto'}]);
    expect(await read('/private/path')).toEqual([member]);
  });
});
