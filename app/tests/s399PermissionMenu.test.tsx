import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Channel } from '../../protocol/index';
import { ApprovalCard } from '@/screens/team/TeamDrawer';
import { PermissionMenu } from '@/components/PermissionMenu';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';

const team = {id:'a',teamId:'one',revision:7,filePolicy:'ask',workspaceDir:'/test',name:'Lab',
  members:[{partnerId:'claude'},{partnerId:'codex',permission:'auto-edit'}]} as Channel;
afterEach(()=> {cleanup();setServiceBridge(undefined);});
function mount(only?:string) {
  const set = vi.fn(async()=>({ok:true,data:{}}));
  setServiceBridge({setMemberPermission:set,commandRecords:async()=>({ok:true,data:[
    {runId:'run',partnerId:'codex',command:'npm test',allowedAt:2},
  ]})} as unknown as ServiceBridge);
  render(<I18nProvider locale="zh-CN"><PermissionMenu team={team} partners={PARTNERS} only={only} /></I18nProvider>);
  return set;
}
it('S400 shows the scope of consent, and renders untrusted project text literally',()=>{
  const a={id:'x',partnerId:'deepseek',summary:'API · confirm\n[link](https://example.invalid)',resourceVersion:'v',expiresAt:Date.now()+10000};
  render(<I18nProvider locale="zh-CN"><ApprovalCard a={a} partners={PARTNERS}/></I18nProvider>);
  expect(screen.getByText('允许本轮发送')).toBeTruthy();
  expect(screen.queryByText('允许一次')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
});
it('S400 shows the file disclosure to API members and text only for local agents',()=>{
  const both = {...team,members:['gemini','deepseek'].map(partnerId=>({partnerId,nickname:null}))};
  render(<I18nProvider locale="zh-CN"><PermissionMenu team={both} partners={PARTNERS} /></I18nProvider>);
  fireEvent.click(screen.getByText('权限 · 每次都问'));
  expect(screen.getByText(/这位伙伴只能聊天/)).toBeTruthy();
  expect(screen.getByText(/文件名和内容会发给该 API 服务.*命令输出.*测试每次都要确认/)).toBeTruthy();
  expect(screen.getAllByRole('combobox')).toHaveLength(1);
});
it.each(['gemini','acp-qwen'])('S400 private column for %s has no ineffective control',id=>{
  mount(id);
  expect(screen.getByText('这位伙伴只能聊天，不能改项目文件。')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});
it('room lists the two independent modes and opens history on demand',async()=>{
  const set=mount();
  expect(screen.queryByText('npm test')).toBeNull();
  fireEvent.click(screen.getByText('权限 · 分别设置'));
  expect(screen.getAllByRole('combobox')).toHaveLength(2);
  expect(await screen.findByText('npm test')).toBeTruthy();
  fireEvent.click(screen.getByText('关闭'));
  expect(screen.queryByText('npm test')).toBeNull();
  expect(set).not.toHaveBeenCalled();
});
it.each(['hour','today','always'])('parallel mode upgrades only one selected partner after Apply (%s)',async duration=>{
  const set=mount('codex');
  fireEvent.click(screen.getByText('权限 · 自动改文件'));
  fireEvent.change(screen.getByRole('combobox'),{target:{value:'full-auto'}});
  expect(screen.getByText(/高风险.*放行后的命令也可能动到这个文件夹以外的东西/)).toBeTruthy();
  const expires=screen.getByLabelText('有效期') as HTMLSelectElement;
  expect(expires.value).toBe('hour');
  fireEvent.change(expires,{target:{value:duration}});
  expect(set).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('应用'));
  await waitFor(()=>expect(set).toHaveBeenCalledWith('one',expect.any(String),'codex','full-auto',duration,7));
});
