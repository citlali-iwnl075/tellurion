// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { parseControl, parseUiaControl, uiaControlTools } from '../../../protocol/control.mjs';
import type { UiaWriteCall } from '../../../protocol/control.mjs';
import { createUiaTools } from '../../src/main/control/apiTools';
import { acceptsUia, bindUiaAction, listUiaControls, safeLiteral, uiaSummary } from '../../src/main/control/uiaControls';
import { sanitizeLook, WINDOWS_HELPER_SCRIPT } from '../../src/main/control/windowsHelper';

const target={hwnd:'84',pid:4821,stamp:'638412345678900001',title:'Draft',program:'Editor.exe',
  minimized:false,x:-300,y:0,width:280,height:400,dpi:144};
const button={role:'button',name:'下一页',runtime:'42.-142.3456',x:-210,y:42,w:50,h:20};
const field={...button,role:'textbox',name:'项目名称',runtime:'42.123.27',y:70};
const write=(controlId:string,text='春季新项目'):UiaWriteCall=>({name:'desktop_type',arguments:{viewId:'v',controlId,text}});
const click=(controlId:string):UiaWriteCall=>({name:'desktop_click',arguments:{viewId:'v',controlId}});
const coordinate={viewId:'v',x:1,y:2,button:'left'};

test('text-only catalog rejects missing, injected or coordinate arguments; legacy catalog unchanged',()=>{
  expect(uiaControlTools.map(t=>t.name)).toEqual(['desktop_windows','desktop_look','desktop_focus','desktop_click','desktop_type']);
  expect(Object.isFrozen(uiaControlTools[3].inputSchema)).toBe(true);
  expect(Object.keys(uiaControlTools[3].inputSchema.properties as object)).toEqual(['viewId','controlId']);
  expect(Object.keys(uiaControlTools[4].inputSchema.properties as object)).toEqual(['viewId','controlId','text']);
  expect(parseControl('desktop_click',coordinate).arguments).toEqual(coordinate);
  for(const item of [click('c'),write('c')]){
    const parsed=parseUiaControl(item.name,item.arguments);
    expect(parsed).toEqual(item);
    expect(Object.isFrozen(parsed.arguments)).toBe(true);
    for (const extra of [{x:1},{hwnd:'84'},{pid:42},{runtime:field.runtime},{allowed:true},{controlId:'x/1'}])
      expect(()=>parseUiaControl(item.name,{...item.arguments,...extra})).toThrow();
  }
  expect(()=>parseUiaControl('desktop_click',coordinate)).toThrow();
  expect(()=>parseUiaControl('desktop_type',{text:'a',viewId:'v'})).toThrow();
  for (const name of ['desktop_keys','desktop_scroll','desktop_open']) expect(()=>parseUiaControl(name,{})).toThrow();
});

test('the UIA profile still serializes, deduplicates identical calls and refuses mismatched retries',async()=>{
  const invoke=vi.fn(async()=>({ok:true as const,kind:'done' as const}));
  const tools=createUiaTools({permitted:true,invoke});
  const run=async(args:unknown)=>JSON.parse((await tools.run([{id:'x',function:{name:'desktop_type',arguments:JSON.stringify(args)}}]))[0].content);
  expect(tools.tools()).toHaveLength(5);
  expect(await Promise.all([run(write('c').arguments),run(write('c').arguments)])).toEqual([{ok:true,kind:'done'},{ok:true,kind:'done'}]);
  expect((await run(write('c','other').arguments)).ok).toBe(false);
  expect((await run(write('b').arguments)).ok).toBe(false);
  expect(invoke).toHaveBeenCalledOnce();
  expect(createUiaTools({invoke}).tools()).toEqual([]);
});

test('locator requires exact, named, non-password same-process controls and no fields leaked in model text',()=>{
  const raw=[button,field,{...button,name:'hidden',password:true},{...button,name:'read',role:'tab',runtime:'1.2'}];
  const controls=sanitizeLook(target,raw,target,new Map([[target.hwnd,target]]))!.controls;
  expect(controls).toHaveLength(3);
  expect(controls[2].runtime).toBeUndefined();
  const view=listUiaControls(target,controls,true);
  const [b,f,tab]=JSON.parse(view.controls);
  expect(b).toEqual({role:'button',name:button.name,controlId:expect.any(String),action:'desktop_click'});
  expect(f).toEqual({role:'textbox',name:field.name,controlId:expect.any(String),action:'desktop_type'});
  expect(tab).toEqual({role:'tab',name:'read'});
  for (const token of [target.title,target.stamp,button.runtime,field.runtime,'hidden','-210','"x"','"value"']) expect(view.controls).not.toContain(token);
  expect(bindUiaAction(view,click(b.controlId))).toMatchObject({operation:'desktop_click',control:button});
  expect(bindUiaAction(view,click(f.controlId))).toBeNull();
  expect(bindUiaAction(view,write(b.controlId))).toBeNull();
  const action=bindUiaAction(view,write(f.controlId))!;
  expect(action).toMatchObject({operation:'desktop_type',control:field,text:'春季新项目'});
  expect(Object.isFrozen(action.control)).toBe(true);
  expect(uiaSummary(target,action)).toContain('5 个字');
  expect(uiaSummary(target,action)).not.toContain('春季新项目');
  expect(listUiaControls(target,controls,true).resolve(b.controlId)).toBeUndefined();
  expect(listUiaControls(target,controls,false).controls).not.toMatch(/controlId|textbox/);
  expect(WINDOWS_HELPER_SCRIPT).toContain('c.LabeledBy');
  expect(WINDOWS_HELPER_SCRIPT).toContain('source.Current.ControlType!=ControlType.Text');
  expect(WINDOWS_HELPER_SCRIPT).not.toMatch(/\.SetValue\(|\.Invoke\(|\.SetFocus\(/);
});

test('the public list cannot resolve ambiguous, truncated or out-of-window controls',()=>{
  for(const raw of [[button,{...button,runtime:'4.9'}],[button,{...button,name:'other'}],
    [{...button,runtime:''}],[{...button,x:-301}],[{...button,y:381}],[{...button,w:0}],
    [{...button,x:0.1}],[{...button,role:'checkbox'}],[{...button,runtime:'42.x'}]]){
    expect(listUiaControls(target,raw,true).controls).not.toContain('controlId');
  }
  const raw=[{...button,name:'X'.repeat(81)},{...button,name:'a\nb'},{...button,w:1.1}];
  const result=sanitizeLook(target,raw,target,new Map([[target.hwnd,target]]))!;
  expect(result.controls.every(c=>!c.runtime)).toBe(true);
  const more=Array.from({length:61},(_,i)=>({...button,name:'b'+i,runtime:'42.'+i}));
  more.push({...button,name:'b0',runtime:'42.999'});
  const list=JSON.parse(listUiaControls(target,more,true).controls);
  expect(list).toHaveLength(60);
  expect(list[0].controlId).toBeUndefined();
});

test.each(['Password','PaＳsword','银行','转账','信用卡','私钥','api key','使用者帳戶控制','验证码','otp','命令','Terminal','支付','承認','a\u202eb'])(
  'sensitive name withheld · %s',name=>{
    expect(listUiaControls(target,[{...field,name},{...button,name}],true).controls).toBe('[]');
  });

test.each(['Tellurion.exe','powershell.exe','cmd.exe','WindowsTerminal.exe','Consent.exe','bitwarden.exe','regedit.exe'])(
  'no actions in protected program · %s',program=>{
    expect(acceptsUia({...target,program})).toBe(false);
    expect(listUiaControls({...target,program},[field,button],true).controls).not.toMatch(/controlId|textbox/);
  });

test('input is one literal, no control, credential, path, pasted URL or command',()=>{
  for(const s of ['','  ','a\nb','foo\r','𠮷'.repeat(2049),'a\u2028b','a\u202eb','a\u2069b','a\u0000','\ud800',
    'cmd.exe /c','powershell -File','https://example.test','file:///local','javascript:something','C:\\example',
    '\\\\server','~/other','/home/any','../other','token=example','sk-ABCDEFGHJK','<script>'])
    expect(safeLiteral(s),s.slice(0,12)).toBe(false);
  for(const s of ['  内部测试  ','123','Test #3','資料核對','🐋'.repeat(2048)]) expect(safeLiteral(s)).toBe(true);
});
