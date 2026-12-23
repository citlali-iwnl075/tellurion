import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PhoneInbox } from '@/mobile/PhoneInbox';
import { readInbox } from '../src/main/phone/phoneInbox';
import type { PhoneInboxBatch } from '../../protocol/index';

afterEach(cleanup);
const item:PhoneInboxBatch['items'][number]={
  id:'a'.repeat(64),version:'b'.repeat(64),name:'小伙伴',kind:'question',
  options:['延后','现在做'],body:'请确认安排',canAnswer:true,
};
const props={locale:'zh-CN',saving:false,truncated:false,approvals:<div>命令确认</div>,approvalCount:0} as const;

it('projects just the authorized fields, groups independent approvals and leaves text inert',async()=>{
  const request=vi.fn().mockResolvedValue({partial:false,items:[
    {...item,access:'never expose'},
    {...item,kind:'proposal',id:'2'.repeat(64),options:null,body:'修改期限',payload:'never expose'},
    {...item,kind:'summary',id:'3'.repeat(64),options:null,body:'<a href="example">标题</a>'},
  ]});
  const view=await readInbox({request},'x');
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('/v1/device/inbox/x');
  expect(JSON.stringify(view)).not.toContain('never expose');
  expect(view.items.map(i=>i.canAnswer)).toEqual([true,undefined,undefined]);
  render(<PhoneInbox {...props} view={view} approvalCount={1} />);
  expect(screen.queryByText(item.body!)).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:/给你的.*待查看 3.*手机审批 1/}));
  expect(screen.getByText('现在做')).toBeTruthy();
  expect(screen.getByText('请在电脑上决定')).toBeTruthy();
  expect(screen.getByText('命令确认')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(request).toHaveBeenCalledOnce();
});

it('hides the whole card for unknown, incomplete or sensitive name, body or choice',async()=>{
  const items=[{kind:'future'},{body:'C:\\private\\x'},{name:'password: abc'},{body:'x'.repeat(1201)},
    {body:null},{options:['go','/usr/private']},{body:'\u202eok'},{body:'https://internal.example/'}]
    .map((data,i)=>({...item,...data,id:String(i).repeat(64)}));
  const view=await readInbox({request:vi.fn().mockResolvedValue({items,partial:true})},'team');
  expect(view).toEqual({items:items.map(({id})=>({id,kind:'unsupported'})),status:'partial'});
  render(<PhoneInbox {...props} view={view}/>);
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByText(/仅显示部分/)).toBeTruthy();
  expect(screen.queryByText('现在做')).toBeNull();
});

it('distinguishes a failed read, omission, expired approval, large page and an empty inbox',async()=>{
  const req=vi.fn().mockRejectedValueOnce(new Error('secret')).mockResolvedValueOnce({
    items:Array.from({length:29},(_,i)=>({...item,id:i.toString(16).padStart(64,'0'),body:'字'.repeat(1200)}))});
  const failed=await readInbox({request:req},'x');
  expect(failed).toEqual({status:'unavailable',items:[]});
  const bounded=await readInbox({request:req},'x');
  expect(bounded.status).toBe('partial');
  expect(bounded.items.length).toBeLessThan(29);
  const {rerender}=render(<PhoneInbox {...props} view={failed}/>);
  expect(screen.getByText('暂时读不到')).toBeTruthy();
  rerender(<PhoneInbox {...props} view={{status:'unshared',items:[]}} expired/>);
  expect(screen.getByText(/未分享.*已过期/)).toBeTruthy();
  rerender(<PhoneInbox {...props} view={{status:'ready',items:[]}}/>);
  expect(screen.getByText('已全部处理')).toBeTruthy();
  expect(screen.getByRole('button')).toHaveProperty('disabled',true);
});

it.each([['question','dismiss','无需回复'],['notice','ackNote','确认通知'],['summary','readSummary','标为已读']] as const)(
  'confirms a quiet %s without sending text or widening permissions',async(kind,action,label)=>{
    vi.useFakeTimers();
    try {
      const decide=vi.fn();
      const data={id:item.id,version:item.version,body:'仅此一条',kind,actions:[action]};
      const room='0'.repeat(24);
      render(<PhoneInbox {...props} room={room} decide={decide} view={{status:'ready',items:[data]}}/>);
      fireEvent.click(screen.getByRole('button',{name:/给你的/}));
      fireEvent.click(screen.getByRole('button',{name:label}));
      expect(screen.getByText(/不会唤醒/)).toBeTruthy();
      const confirm=screen.getByRole('button',{name:'确认 · '+label});
      expect(confirm).toHaveProperty('disabled',true);
      expect(screen.queryByRole('textbox')).toBeNull();
      act(()=>vi.advanceTimersByTime(610));
      fireEvent.click(confirm);
      expect(decide).toHaveBeenCalledWith({room,id:item.id,version:item.version,action,text:''});
    } finally {vi.useRealTimers();}
  });
