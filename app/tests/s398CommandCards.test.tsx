import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { ApprovalCard } from '@/screens/team/TeamDrawer';
import { CommandAccess, CommandHistory } from '@/components/CommandAccess';
import { PROJECT_COMMAND } from '../src/shared/memberPermission';
import type { Channel } from '../../protocol/index';

afterEach(() => { cleanup(); setServiceBridge(undefined); });
const card = { id:'id', resourceVersion:'v1', partnerId:'claude', summary:'执行命令\nnpm test', expiresAt:Date.now()+30000 };
const page = () => <I18nProvider locale="zh-CN"><ApprovalCard a={card} partners={[]} /></I18nProvider>;
test('S398 run option is a secondary action only for a bound eligible card', async () => {
  const allowRunCommands = vi.fn(async () => ({ ok:true, data:{} }));
  const decide = vi.fn();
  setServiceBridge({ allowRunCommands, decide, commandState:async () => ({ok:true,data:{active:[],eligible:[card]}}) } as unknown as ServiceBridge);
  render(page());
  expect(screen.getByText('允许一次').className).toContain('primary');
  fireEvent.click(await screen.findByText('这一轮的命令都允许'));
  await waitFor(() => expect(allowRunCommands).toHaveBeenCalledWith('id',expect.any(String),'v1'));
  expect(decide).not.toHaveBeenCalled();
});
test('S398 active notice can be revoked and the audit stays visible only in that team', async () => {
  const revokeCommands = vi.fn(async () => ({ ok:true, data:true }));
  const r = { channelId:'a',partnerId:'claude',runId:'run' };
  setServiceBridge({ revokeCommands, commandState:async () => ({ok:true,data:{active:[r,{...r,runId:'b',channelId:'other'}],eligible:[]}}),
    commandRecords:async () => ({ok:true,data:[{...r,command:'git status',allowedAt:5}]}) } as unknown as ServiceBridge);
  render(<I18nProvider locale="zh-CN"><CommandAccess team={{id:'a'} as Channel} partners={[]} /></I18nProvider>);
  fireEvent.click(await screen.findByText('收回'));
  expect(revokeCommands).toHaveBeenCalledWith('run');
  expect(screen.queryByText('git status')).toBeNull();
  render(<I18nProvider locale="zh-CN"><CommandHistory team={{ id: 'a' } as Channel} partners={[]} /></I18nProvider>);
  expect(await screen.findByText('git status')).toBeTruthy();
  expect(screen.getByText('最近自动放行的命令（1）')).toBeTruthy();
});

test('S400b only offers the scoped Git grant and keeps command details literal',async()=>{
  const item={...card,partnerId:'deepseek',summary:PROJECT_COMMAND+'git status\n[project](https://example.invalid)'};
  setServiceBridge({commandState:async()=>({ok:true,data:{active:[],eligible:[item]}})} as unknown as ServiceBridge);
  render(<I18nProvider locale="zh-CN"><ApprovalCard a={item} partners={[]} /></I18nProvider>);
  expect((await screen.findByText('本轮允许只读 Git 查询')).title).toContain('测试仍需每次确认');
  expect(screen.queryByText('这一轮的命令都允许')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});
