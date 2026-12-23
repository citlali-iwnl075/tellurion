// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { test,expect } from 'vitest';
import { NAMED_ACTION, UIA_WORKER } from '../../src/main/control/uiaWorker';
import { WINDOW_CHECKS } from '../../src/main/control/windowsScene';
import { HELPER_BOOTSTRAP, helperScriptLine, WINDOWS_POWERSHELL } from '../../src/main/control/windowsHelper';

// Compile the real locator, ownership, pattern, validation and single-action
// code against in-memory controls. Replace *all* OS and framework entry points
// before spawning. The test does not attach to or inspect a Windows desktop.
const doubles=String.raw`
using System;
public class ControlScene {public string cover="clear";}
public static class Mock {
  public static int n, actions, hits, validations;
  public static string received;
  public static bool Is(int mode) {return n==mode;}
  public static void Reset(int mode) {n=mode;actions=hits=validations=0;received=null;}
}
public static class ScreenTarget {
  public static bool Init(){return true;}
  public static ControlScene Capture(IntPtr target,IntPtr main,int host) {
    return new ControlScene{cover=Mock.Is(2)?"main":"clear"};
  }
  public static bool Validate(IntPtr target,int pid,string stamp,IntPtr main,int mainPid,ControlScene expected,long until){
    Mock.validations++;
    return !Mock.Is(3) && !(Mock.Is(4)&&Mock.validations>1) && pid==9 && stamp=="123" && mainPid==5 &&
      target.ToInt32()==18 && main.ToInt32()==11 && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()<until;
  }
  public static bool Hit(IntPtr target,int pid,int x,int y) {
    return x==-20 && y==30 && !Mock.Is(5) && !(Mock.Is(6) && Mock.hits>0);
  }
}
namespace System.Windows {
  public struct Point {public Point(int x,int y){}}
}
namespace System.Windows.Automation {
  public static class ControlType {public const int Button=1,Edit=2,Text=3;}
  public class Rectangle {
    public bool IsEmpty=false;
    public int X=Mock.Is(7)?-59:-60,Y=20,Width=80,Height=20;
  }
  public class AutomationElement {
    public static object IsPasswordProperty=new object();
    public int id;
    public int ProcessId=9, ControlType;
    public bool IsPassword,IsEnabled=true,IsOffscreen;
    public string Name;
    public Rectangle BoundingRectangle=new Rectangle();
    public AutomationElement Current {get{return this;}}
    public AutomationElement LabeledBy {
      get {
        if (Mock.Is(8)) return null;
        return new AutomationElement{id=3,ControlType=Mock.Is(9)?2:3,Name=Mock.Is(10)?"Other":"Label",
          IsPassword=Mock.Is(11),IsOffscreen=Mock.Is(12),ProcessId=Mock.Is(13)?77:9};
      }
    }
    public object GetCurrentPropertyValue(object key,bool strict) {return Mock.Is(14)?(object)null:IsPassword;}
    public int[] GetRuntimeId() {return Mock.Is(15)?null:new int[]{42,id};}
    public static AutomationElement FromPoint(System.Windows.Point p) {
      Mock.hits++;
      if (Mock.Is(16)) return null;
      return new AutomationElement{
        id=Mock.Is(17) || (Mock.Is(18)&&Mock.hits>1)?7:2,
        ControlType=Mock.Is(1)?1:Mock.Is(19)?3:2,Name=Mock.Is(1)?"Button":"hidden",
        IsPassword=Mock.Is(20),IsOffscreen=Mock.Is(21),IsEnabled=!Mock.Is(22),ProcessId=Mock.Is(23)?15:9};
    }
    public static AutomationElement FromHandle(IntPtr handle) {return new AutomationElement{id=1};}
    public bool TryGetCurrentPattern(int requested,out object p) {
      p=requested==1?(object)new InvokePattern():new ValuePattern();
      if(Mock.Is(24)) return false;
      if(Mock.Is(25)) p=new object();
      return true;
    }
  }
  public static class Automation {
    public static bool Compare(AutomationElement a,AutomationElement b) {return a.id==b.id;}
  }
  public class TreeWalker {
    public static TreeWalker ControlViewWalker=new TreeWalker();
    public AutomationElement GetParent(AutomationElement e) {
      if(Mock.Is(26)) return null;
      if(Mock.Is(27)) return e;
      return new AutomationElement{id=1,IsPassword=Mock.Is(28)};
    }
  }
  public class InvokePattern {
    public const int Pattern=1;
    public void Invoke(){Mock.actions++;}
  }
  public class ValuePattern {
    public const int Pattern=2;
    public ValuePattern Current {get{return this;}}
    public bool IsReadOnly=Mock.Is(29);
    public string Value {get{return Mock.Is(30)?"existing":Mock.Is(31)?null:"";}}
    public void SetValue(string s) {
      Mock.actions++;
      if (Mock.Is(32)) throw new InvalidOperationException("no retry");
      Mock.received=s;
    }
  }
}
`;
const testScript=UIA_WORKER.replace(WINDOW_CHECKS,doubles)
  .replace(/  \[DllImport\([\s\S]*?(?=  bool SameTitle\(\))/,`  static int GetWindowText(IntPtr h,System.Text.StringBuilder b,int n){
    b.Append(Mock.Is(33)?"Other":"Draft");return b.Length;
  }
`)
  .replace(/\$wpf=[\s\S]*?Add-Type -ReferencedAssemblies \$refs -TypeDefinition/,'Add-Type -TypeDefinition');
const unsafe=/DllImport|extern |LoadFrom|GetProcessById|Get-Process|Start-Process|UIAutomationClient|UIAutomationTypes|System\.Diagnostics/;
const cases=[
  'empty labelled field','single button','covered','invalid scene','late scene change','failed hit','late obstruction',
  'element moved','no external label','incorrect label role','label changed','password label','offscreen label',
  'foreign label','unknown password property','unknown runtime','no element','new runtime','replaced while checking',
  'role changed','password','offscreen','disabled','another PID','pattern missing','pattern mismatch','detached',
  'parent cycle','password ancestor','read-only','nonempty','value unknown','outcome lost','title changed',
];

test('the UIA worker has no mouse, keyboard, screenshot, focus, clipboard or arbitrary process access',()=>{
  expect(UIA_WORKER).not.toMatch(/SendInput|SendKeys|SetCursorPos|PostMessage|SendMessage|CopyFromScreen|Clipboard|SetForegroundWindow|\.SetFocus\(|Start-Process|Invoke-Expression/);
  expect(NAMED_ACTION.match(/\.SetValue\(/g)).toHaveLength(1);
  expect(NAMED_ACTION.match(/\.Invoke\(/g)).toHaveLength(1);
  expect(testScript).not.toMatch(unsafe);
});

function runSim(script:string) {
  if (unsafe.test(script)) throw Error('Native code not stubbed');
  const encoded=helperScriptLine(script);
  if (!encoded) throw Error('Test script too long');
  const r=spawnSync(WINDOWS_POWERSHELL,['-NonInteractive','-NoProfile','-WindowStyle','Hidden','-Command',HELPER_BOOTSTRAP],
    {shell:false,windowsHide:true,input:encoded,encoding:'utf8',timeout:15_000});
  expect(r.status,r.stderr).toBe(0);
  return r.stdout.trim().split(/\r?\n/);
}

const addCode=testScript.slice(testScript.indexOf('Add-Type -TypeDefinition'),testScript.indexOf('if (![ScreenTarget]::Init()'));
const operation=testScript.replace(addCode,'');
const setup=`param($rd,$wr)
$ErrorActionPreference='Stop'
`+addCode+`
function Invoke-Synthetic {
`+operation+`
}
`;
test.skipIf(process.platform!=='win32')('actual UIA checks, dispatch and single use with synthetic elements',()=>{
  const out=runSim(setup+`
0..`+(cases.length-1)+` | ForEach-Object {
  [Mock]::Reset($_)
  $a=[NamedAction]::new()
  $a.target=[IntPtr]18
  $a.main=[IntPtr]11
  $a.pid=9
  $a.mainPid=5
  $a.stamp='123'
  $a.title='Draft'
  $a.until=[long]4102444800000
  $a.operation='desktop_type'
  $a.role='textbox'
  $a.name='Label'
  $a.runtime='42.2'
  $a.x=-60
  $a.y=20
  $a.w=80
  $a.h=20
  $text='中文样例'
  if ($_ -eq 1) { $a.role='button'; $a.operation='desktop_click'; $a.name='Button'; $text='' }
  $scene=[ScreenTarget]::Capture($a.target,$a.main,5)
  $first=$a.Commit($scene,$text)
  $duplicate=$a.Commit($scene,$text)
  $wr.WriteLine(($first+' '+$duplicate+' '+[Mock]::actions))
}
`);
  expect(out).toHaveLength(cases.length);
  cases.forEach((label,i)=>expect(out[i],label).toBe(i<2?'done stale 1':i===32?'unknown stale 1':'stale stale 0'));
},20000);

test.skipIf(process.platform!=='win32')('the production private-pipe handshake uses literal Unicode and never submits, replays or writes during a probe',()=>{
  const literal='  文字 🐋 $(literal) "quoted"  ';
  const messages=['type','button','probe','cancel','eof','wrong','expired','stale','newline','double','malformed','bad utf8','known value'];
  const encode=(s:string)=>Buffer.from(s,'utf8').toString('base64');
  const steps=messages.map(k=>{
    const click=k==='button';
    const req={
      target:{hwnd:'18',pid:9,stamp:'123',title:'Draft'},main:'11',mainPid:5,until:k==='expired'?1:4102444800000,
      control:{role:click?'button':'textbox',name:click?'Button':'Label',runtime:k==='stale'?'42.51':'42.2',x:-60,y:20,w:80,h:20},
      operation:click?'desktop_click':'desktop_type',commit:k!=='probe',expected:{cover:'clear'},
    };
    let line='CONFIRM '+encode(literal);
    if (click) line='CONFIRM';
    if (k==='cancel') line='CANCEL';
    if (k==='eof') line='';
    if (k==='wrong') line='CONFIRM';
    if (k==='newline') line='CONFIRM '+encode('a\nb');
    if (k==='malformed') line='CONFIRM %?';
    if (k==='bad utf8') line='CONFIRM /w==';
    if (k==='double') line+='\n'+line;
    return `
[Mock]::Reset(`+(click?1:k==='known value'?30:0)+`)
$stdin=[IO.StringReader]::new([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('`+encode(encode(JSON.stringify(req))+'\n'+line+'\n')+`')))
$stdout=[IO.StringWriter]::new()
try { Invoke-Synthetic $stdin $stdout } catch {}
$wr.WriteLine(($stdout.ToString().Trim().Replace([Environment]::NewLine,'/')+'|'+[Mock]::actions+'|'+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string][Mock]::received))))
`;
  });
  const out=runSim(setup+steps.join('\n'));
  expect(out).toHaveLength(messages.length);
  messages.forEach((mode,i)=>{
    const expected=mode==='button'?'READY/"done"|1|'
      : mode==='type'||mode==='double'?'READY/"done"|1|'+encode(literal)
      : mode==='probe'?'true|0|'
      : mode==='expired'||mode==='stale'||mode==='known value'?'|0|'
      : mode==='newline'?'READY/"stale"|0|':'READY|0|';
    expect(out[i],mode).toBe(expected);
  });
},20000);
