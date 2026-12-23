import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { setDesktopTaskBridge, type DesktopTaskBridge } from '@/lib/desktopTask';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { ApprovalCard } from '@/screens/team/TeamDrawer';
import type { PendingApproval } from '../../protocol/index';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setServiceBridge(undefined);
  setDesktopTaskBridge(undefined);
});
const proposed = (): PendingApproval => ({ id:'id', operation:'desktop_type', summary:'填写空白输入框「主题」',
  resourceVersion:'v1', partnerId:'deepseek', expiresAt:Date.now()+30_000 });
const card = (a:PendingApproval) => <I18nProvider locale="zh-CN"><ApprovalCard a={a} partners={[]} /></I18nProvider>;
const allow = () => screen.getByRole<HTMLButtonElement>('button', { name:'允许一次' });
function install(pendingInput?: DesktopTaskBridge['pendingInput']) {
  setDesktopTaskBridge({ send:vi.fn(), stop:vi.fn(), pendingInput });
  const decide = vi.fn(async () => ({ok:true,data:{}}));
  setServiceBridge({decide} as unknown as ServiceBridge);
  return decide;
}

test('typed text remains literal and is shown before a single, versioned decision', async () => {
  const a=proposed(), text='  <b>示例</b> **内容** 👋  ';
  const preview=vi.fn(async()=>({text,expiresAt:a.expiresAt}));
  const decide=install(preview);
  const {container}=render(card(a));
  expect(allow().disabled).toBe(true);
  await waitFor(()=>expect(allow().disabled).toBe(false));
  expect(preview).toHaveBeenCalledWith(a.id,a.resourceVersion);
  expect(container.querySelector('pre')?.textContent).toBe(text);
  expect(container.querySelector('pre b')).toBeNull();
  await act(async()=>{fireEvent.click(allow());});
  expect(decide).toHaveBeenCalledWith(a.id,expect.any(String),true,a.resourceVersion);
  expect(JSON.stringify(decide.mock.calls)).not.toContain(text);
});

test.each(['unavailable','expired','mismatch','failed','absent'])('cannot approve without a live local preview (%s), denial remains available',async mode=>{
  const a=proposed();
  if (mode==='expired') a.expiresAt=Date.now()-1;
  const decide=install(mode==='absent'?undefined:async()=>{
    if (mode==='failed') throw Error();
    return mode==='unavailable'?null:{text:'隐藏内容',expiresAt:a.expiresAt+(mode==='mismatch'?1:0)};
  });
  await act(async()=>{render(card(a));});
  expect(screen.queryByText('隐藏内容')).toBeNull();
  expect(allow().disabled).toBe(true);
  fireEvent.click(allow());
  expect(decide).not.toHaveBeenCalled();
  await act(async()=>{ fireEvent.click(screen.getByRole('button',{name:'拒绝'})); });
  expect(decide).toHaveBeenCalledWith(a.id,expect.any(String),false,a.resourceVersion);
});

test('late preview cannot appear on a replaced card, old text is removed on expiry',async()=>{
  vi.useFakeTimers();
  const a=proposed();
  let late!:(v:{text:string;expiresAt:number})=>void;
  install(async (_id,version)=>version==='v1'?new Promise(resolve=>{late=resolve;}):{text:'当前值',expiresAt:a.expiresAt});
  const {rerender}=render(card(a));
  await act(async()=>{rerender(card({...a,resourceVersion:'v2'}));});
  expect(screen.getByText('当前值')).toBeTruthy();
  await act(async()=>{late({text:'旧值',expiresAt:a.expiresAt});});
  expect(screen.queryByText('旧值')).toBeNull();
  expect(allow().disabled).toBe(false);
  act(()=>{vi.advanceTimersByTime(30_000);});
  expect(screen.queryByText('当前值')).toBeNull();
  expect(allow().disabled).toBe(true);
});

test('switching away clears an already loaded preview and a button never requests one',async()=>{
  const a=proposed(),preview=vi.fn(async()=>({text:'仅本卡可见',expiresAt:a.expiresAt}));
  install(preview);
  const {rerender}=render(card(a));
  await screen.findByText('仅本卡可见');
  rerender(card({...a,id:'other',operation:'desktop_click'}));
  expect(screen.queryByText('仅本卡可见')).toBeNull();
  expect(allow().disabled).toBe(false);
  expect(preview).toHaveBeenCalledOnce();
});
