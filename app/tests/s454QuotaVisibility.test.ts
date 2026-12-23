// @vitest-environment node
import { expect, it } from 'vitest';
import { quotaOf } from '@/lib/partnerSettings';
import { phonePartners } from '../src/main/phone/gateway';

it('ages the Claude snapshot from the observation, on both desktop and phone', () => {
  const observedAt=Date.UTC(2026,11,22,7);
  const rows=[300,10080].map((windowMinutes,i)=>({
    partnerId:'claude',limitId:'claude',windowMinutes,usedPercent:i ? 13 : 66,
    observedAt,resetsAt:observedAt+5*3600000,
  }));
  const desktop=(age:number)=>quotaOf('claude',{kind:'h5',usedPercent:null},rows,observedAt+age);
  const mobile=(age:number)=>phonePartners([{id:'claude',name:'Claude'}],rows,observedAt+age)[0]!.windows;
  expect(desktop(0).usedPercent).toBe(66);
  expect(mobile(0).map(w=>w.usedPercent)).toEqual([66,13]);
  expect(desktop(3599999)).toMatchObject({usedPercent:66,staleMinutes:59});
  expect(mobile(3599999).map(w=>w.fresh)).toEqual([false,false]);
  expect(desktop(3600000).usedPercent).toBeNull();
  expect(mobile(3600000)).toEqual([]);
});
