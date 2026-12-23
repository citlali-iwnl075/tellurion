import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { decodeQR } from 'qr/decode.js';
import { PairingQr } from '@/components/PairingQr';
import { PhoneLink } from '@/components/PhoneLink';
import { ComputerLink } from '@/mobile/ComputerLink';
import { PhoneScan } from '@/mobile/PhoneScan';
import { pair, type PhoneBridge } from '@/mobile/link';
import { formatTicket, readTicket } from '../src/shared/phone/ticket';

const pc = {address:'100.70.1.1',pin:'a'.repeat(32)};
const ticket = { ...pc,code:'00700123',inviteId:'01234567-0123-4123-8abc-0123456789ab',expiresAt:Date.now()+120000 };
const fingerprint='f'.repeat(64);
const native = { key:vi.fn(async()=>({publicKey:'04'+'1'.repeat(128),fingerprint,platform:'android' as const})),
  sign:vi.fn(async()=>({signature:'proof'})),
  exchange:vi.fn(async({body}:{body:string})=>{
    const msg=JSON.parse(body);
    if(msg.op==='invitation')return {body:JSON.stringify({inviteId:ticket.inviteId,expiresAt:ticket.expiresAt})};
    if(msg.op==='pair')return {body:JSON.stringify({fingerprint,expiresAt:ticket.expiresAt})};
    throw Error('offline');
  })} satisfies PhoneBridge;

beforeEach(()=>{ vi.useFakeTimers(); vi.setSystemTime(ticket.expiresAt-60000); });
afterEach(()=>{ cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); });

// Read the actual rendered SVG modules, not a freshly encoded copy of its payload.
function frame(svg:HTMLElement) {
  const count=Number(svg.getAttribute('viewBox')!.split(' ').at(-1));
  const scale=8, width=scale*count;
  const data=new Uint8ClampedArray(width*width*4).fill(255);
  for(const m of svg.querySelector('path')!.getAttribute('d')!.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) {
    for(let y=0;y<scale;y++)for(let x=0;x<scale;x++){
      const i=4*((Number(m[2])*scale+y)*width+Number(m[1])*scale+x);
      data.fill(0,i,i+3);
    }
  }
  return {width,height:width,data};
}

function media(read:()=>Promise<unknown>) {
  const getUserMedia=vi.fn(read);
  vi.stubGlobal('navigator',{mediaDevices:{getUserMedia}});
  return getUserMedia;
}

it('only displays the one-use QR with an active listener and the current invitation',async()=>{
  const run=async()=>({ok:true as const,data:{enabled:true as const,...pc}});
  const view=render(<PhoneLink run={run} locale="zh-CN" />);
  await act(async()=>{});
  expect(screen.queryByRole('img')).toBeNull();
  view.rerender(<PhoneLink run={run} locale="zh-CN" invitation={ticket} />);
  const svg=screen.getByRole('img',{name:'手机配对二维码'});
  expect(svg.outerHTML).not.toContain(ticket.code);
  expect(readTicket(decodeQR(frame(svg)))).toEqual(ticket);
  view.rerender(<PhoneLink run={run} locale="zh-CN" invitation={null} />);
  expect(screen.queryByRole('img')).toBeNull();
});

it('rejects expired, malformed or non-Tailscale codes and non-canonical endpoints',()=>{
  const raw=formatTicket(ticket);
  expect(readTicket(raw)).toEqual(ticket);
  for(const value of [
    raw+'|extra',raw.replace('/1|','/2|'),raw.replace(ticket.code,'abc'),raw.replace(ticket.pin,'b'),
    raw.replace(ticket.inviteId,'invite'),raw.replace(ticket.address,'100.100.100.100'),
    raw.replace(ticket.address,'192.168.1.1'),raw.replace(ticket.address,'127.0.0.1'),
    raw.replace(ticket.address,'100.70.01.1'), 'https://example.com', raw+'\n',
  ]) expect(readTicket(value)).toBeNull();
  expect(readTicket(raw,ticket.expiresAt)).toBeNull();
  expect(readTicket(raw,ticket.expiresAt-300000)).toBeNull();
});

it('will not release the phone identity after the computer regenerates an invitation',async()=>{
  await expect(pair(native,pc,ticket.code,()=>true,{...ticket,inviteId:'different'})).rejects.toThrow('EXPIRED');
  await expect(pair(native,pc,ticket.code,()=>true,{...ticket,expiresAt:ticket.expiresAt+1})).rejects.toThrow('EXPIRED');
  expect(native.key).not.toHaveBeenCalled();
  expect(native.sign).not.toHaveBeenCalled();
});

it('scans a rendered code offline, stops the camera and waits for a button before requesting a pair',async()=>{
  const qr=render(<PairingQr ticket={ticket} locale="zh-CN" />);
  const image=frame(screen.getByRole('img'));
  qr.unmount();
  const stop=vi.fn();
  const get=media(async()=>({getTracks:()=>[{stop}]}));
  vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype,'readyState','get').mockReturnValue(4);
  vi.spyOn(HTMLVideoElement.prototype,'videoWidth','get').mockReturnValue(image.width);
  vi.spyOn(HTMLVideoElement.prototype,'videoHeight','get').mockReturnValue(image.height);
  vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue({drawImage:vi.fn(),getImageData:()=>image} as never);
  render(<ComputerLink locale="zh-CN" bridge={native} />);
  expect(get).not.toHaveBeenCalled();
  await act(async()=>fireEvent.click(screen.getByText('扫描电脑上的二维码')));
  expect(get).toHaveBeenCalledWith({audio:false,video:{facingMode:{ideal:'environment'},width:{ideal:1920},height:{ideal:1080}}});
  expect(stop).toHaveBeenCalledOnce();
  expect(screen.getByText(/已填好配对资料/)).toBeTruthy();
  expect(native.exchange).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue(ticket.code)).toBeTruthy();
  expect(JSON.stringify(localStorage)).not.toContain(ticket.code);
  await act(async()=>fireEvent.click(screen.getByText('申请配对')));
  expect(native.exchange.mock.calls.map(([i])=>JSON.parse(i.body).op)).toEqual(['invitation','pair']);
  expect(screen.queryByDisplayValue(ticket.code)).toBeNull();
});

it.each(['cancel','hidden','timeout','unmount'])('closes a late stream after %s',async reason=>{
  let ready!:(v:unknown)=>void;
  const stop=vi.fn(),receive=vi.fn();
  media(()=>new Promise(r=>{ready=r;}));
  const view=render(<PhoneScan locale="zh-CN" disabled={false} onRead={receive}/>);
  fireEvent.click(screen.getByText('扫描电脑上的二维码'));
  if(reason==='cancel')fireEvent.click(screen.getByText('取消扫码'));
  if(reason==='timeout')act(()=>vi.advanceTimersByTime(61000));
  if(reason==='unmount')view.unmount();
  if(reason==='hidden')act(()=>window.dispatchEvent(new Event('pagehide')));
  await act(async()=>ready({getTracks:()=>[{stop}]}));
  expect(stop).toHaveBeenCalledOnce();
  expect(receive).not.toHaveBeenCalled();
  expect(document.querySelector('video')).toBeNull();
});

it('leaves the manual form available if camera permission is denied',async()=>{
  media(async()=>{throw Error('private diagnostic')});
  render(<ComputerLink locale="zh-CN" bridge={native} />);
  await act(async()=>fireEvent.click(screen.getByText('扫描电脑上的二维码')));
  expect(screen.getByRole('alert').textContent).toMatch(/手动输入/);
  expect(document.body.textContent).not.toContain('private diagnostic');
  expect(screen.getByLabelText(/电脑指纹/)).toBeTruthy();
  expect(screen.getByLabelText(/配对码/)).toBeTruthy();
  expect(native.exchange).not.toHaveBeenCalled();
});
