import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from '../../protocol/index';
import type { BriefChange, DailyBrief } from '../../protocol/brief';
import { CronCard } from '@/components/CronCard';
import { I18nProvider } from '@/i18n';
import { BRIEF_STORAGE_KEY, briefNextAt, briefTimeOn, dateKeyOf, parseBriefTime, importBriefs, normalizeBriefs } from '@/lib/dailyBrief';
import { setServiceBridge, type ServiceBridge } from '@/lib/service';
import { useDailyBriefMigration } from '@/lib/useDailyBrief';
import { createDemoService } from '@/mock/memoryService';

const legacy = {channelId:'lab',time:'09:00',enabled:true,lastDate:'2026-12-17',lastAt:1797469200000,lastOutcome:'ok' as const};
afterEach(()=>{
  cleanup();
  localStorage.clear();
  setServiceBridge(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('S279 calendar hints and migration',()=>{
  it('validates local times and computes the next slot from the server date',()=>{
    expect(parseBriefTime('00:00')).toEqual({hour:0,minute:0});
    expect(parseBriefTime('23:59')).toEqual({hour:23,minute:59});
    for (const t of [' 7:30 ','24:00','09:60','','9am']) expect(parseBriefTime(t)).toBeNull();
    expect(briefTimeOn('2026-02-31','09:00')).toBeNull();
    const now=new Date(2026,11,18,8).getTime();
    const row:DailyBrief={...legacy,template:'',revision:'v'};
    expect(dateKeyOf(now)).toBe('2026-12-18');
    expect(briefNextAt(row,now)).toBe(new Date(2026,11,18,9).getTime());
    expect(briefNextAt({...row,lastDate:dateKeyOf(now)},now)).toBe(new Date(2026,11,19,9).getTime());
    expect(briefNextAt({...row,enabled:false},now)).toBeNull();
  });

  it('imports valid S189 rows once, keeps the backup and retries after failure',async()=>{
    const original=JSON.stringify([legacy,null,{},legacy,{...legacy,channelId:'bad',time:'27:03'}]);
    expect(normalizeBriefs(JSON.parse(original))).toEqual([legacy]);
    localStorage.setItem(BRIEF_STORAGE_KEY,original);
    const service=createDemoService();
    const save=vi.spyOn(service,'saveBrief').mockResolvedValueOnce({ok:false,code:'OFFLINE'});
    await importBriefs(service,localStorage);
    expect(localStorage.getItem(BRIEF_STORAGE_KEY+'.imported')).toBeNull();
    await importBriefs(service,localStorage);
    await importBriefs(service,localStorage);
    expect(localStorage.getItem(BRIEF_STORAGE_KEY)).toEqual(original);
    expect(save).toHaveBeenCalledTimes(2);
    expect(await service.briefs()).toMatchObject({data:[legacy]});
  });

  it('never requests a summary from the renderer after startup, focus or a timer',async()=>{
    vi.useFakeTimers();
    const service=createDemoService();
    vi.stubGlobal('tellurion',{service});
    localStorage.setItem(BRIEF_STORAGE_KEY,JSON.stringify([legacy]));
    const summary=vi.spyOn(service,'requestSummary');
    const save=vi.spyOn(service,'saveBrief');
    setServiceBridge(service);
    function Mount(){useDailyBriefMigration();return null;}
    render(<Mount/>);
    await act(async()=>{await vi.advanceTimersByTimeAsync(120000);});
    fireEvent(window,new Event('focus'));
    fireEvent(document,new Event('visibilitychange'));
    expect(save).toHaveBeenCalledTimes(1);
    expect(summary).not.toHaveBeenCalled();
  });
});

async function card(off=false){
  const service=createDemoService();
  const team:Channel={id:'lab',name:'开发组',kind:'team',responder:off?'off':'auto'} as Channel;
  const bridge={
    cronJobs:vi.fn(async()=>({ok:true,data:{items:[]}})),
    createCronJob:vi.fn(),updateCronJob:vi.fn(),deleteCronJob:vi.fn(),runCronJob:vi.fn(),
    channels:vi.fn(async()=>({ok:true,data:{items:[team,{...team,id:'dm',kind:'direct',name:'私聊'}]}})),
    partners:vi.fn(async()=>({ok:true,data:{items:[]}})),
    briefs:vi.fn(()=>service.briefs()),saveBrief:vi.fn((b:BriefChange)=>service.saveBrief(b)),
  };
  setServiceBridge(bridge as unknown as ServiceBridge);
  render(<I18nProvider locale="zh-CN"><CronCard/></I18nProvider>);
  const el=(await screen.findByRole('heading',{name:'每日简报'})).closest('.cron-brief') as HTMLElement;
  await within(el).findByText('还没有每日简报。');
  return {bridge,el,ui:within(el)};
}

it('creates, edits, pauses and removes on the service without mutating local storage',async()=>{
  const {bridge,el,ui}=await card();
  await ui.findByRole('option',{name:'开发组'});
  expect(ui.queryByRole('option',{name:'私聊'})).toBeNull();
  const click=async(name:string)=>{await act(async()=>{fireEvent.click(ui.getByRole('button',{name}));});};
  const box=()=>ui.getByLabelText(/简报模板/) as HTMLTextAreaElement;
  fireEvent.change(box(),{target:{value:'先列待办'}});
  await click('建立每日简报');
  expect(bridge.saveBrief).toHaveBeenCalledWith({channelId:'lab',time:'09:00',template:'先列待办',enabled:true,revision:null,remove:false});
  expect(box().value).toBe('先列待办');
  await act(async()=>{fireEvent.click(ui.getByRole('switch'));});
  expect(ui.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  fireEvent.change(el.querySelector('input[type=time]')!,{target:{value:'12:30'}});
  fireEvent.change(box(),{target:{value:''}});
  await click('更新每日简报');
  expect(ui.getByText('每天 12:30')).toBeTruthy();
  expect(bridge.saveBrief.mock.calls[2][0]).toMatchObject({template:'',enabled:false});
  await click('删除');
  expect(ui.queryByRole('switch')).toBeNull();
  expect(localStorage.getItem(BRIEF_STORAGE_KEY)).toBeNull();
  expect(bridge.createCronJob).not.toHaveBeenCalled();
});

it('reloads on a stale revision and leaves the authoritative schedule untouched',async()=>{
  const {bridge,ui}=await card();
  bridge.saveBrief.mockResolvedValueOnce({ok:false,status:409,code:'REVISION_CONFLICT'});
  fireEvent.click(ui.getByRole('button',{name:'建立每日简报'}));
  await ui.findByRole('alert');
  await waitFor(()=>expect(bridge.briefs).toHaveBeenCalledTimes(2));
  expect(ui.queryByRole('switch')).toBeNull();
});

it('disables creation when the responder is off',async()=>{
  const {ui}=await card(true);
  expect(await ui.findByText(/关掉了回话模型/)).toBeTruthy();
  expect((ui.getByRole('button',{name:'建立每日简报'}) as HTMLButtonElement).disabled).toBe(true);
});
