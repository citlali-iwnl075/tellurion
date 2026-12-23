// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { WINDOWS_IDENTITY } from '../../src/main/control/windowIdentity';
import { WINDOW_SCENE } from '../../src/main/control/windowsScene';
import { HELPER_BOOTSTRAP, helperScriptLine, WINDOWS_POWERSHELL } from '../../src/main/control/windowsHelper';

// Exercise the production C# geometry, focus and final commit logic. Replace all
// OS entry points before compiling. No real window enumeration, input or focus.
const identity = `public static class ControlIdentity {
  public static bool replaced;
  public static bool Matches(IntPtr h,int pid,string stamp) {return !replaced && h.ToInt32()==42 && pid==2 && stamp=="123";}
}`;
const api = `
  static int mode;
  static bool moved;
  static int actions;
  static IntPtr Host = new IntPtr(51), Target = new IntPtr(42), Other = new IntPtr(78);
  static IntPtr SetThreadDpiAwarenessContext(IntPtr d) {return d;}
  public static bool GetWindowRect(IntPtr h,out Rect r) {
    r=new Rect {left=0,top=0,right=100,bottom=100};
    if (h==Other) r=new Rect {left=98,top=98,right=105,bottom=105};
    if (h==Target && mode==5) r.left++;
    if (h==Host && mode==10) r.top++;
    return true;
  }
  public static uint GetDpiForWindow(IntPtr h) {return mode==6 && h==Target ? 144u : 96u;}
  public static bool IsWindowVisible(IntPtr h) {return mode!=13 || h!=Target;}
  public static bool IsIconic(IntPtr h) {return mode==14 && h==Target;}
  static bool IsWindowEnabled(IntPtr h) {return mode!=15 || h!=Target;}
  static IntPtr GetForegroundWindow() {return moved ? Target : (mode==1?Other:Host);}
  static bool SetForegroundWindow(IntPtr h) {actions++;moved=true;return h==Target;}
  static uint GetWindowThreadProcessId(IntPtr h,out int pid) {pid=h==Host?1:2;return (uint)h.ToInt32();}
  static bool GetGUIThreadInfo(uint thread, ref Gui g) {
    g.active=new IntPtr(thread);
    g.focus=thread==51?new IntPtr(mode==2?54:52):new IntPtr(mode==3?42:0);
    if (mode==9) g.capture=Host;
    if (mode==11) g.flags=4;
    return mode!=16;
  }
  static IntPtr GetAncestor(IntPtr h,uint flag) {return h==new IntPtr(52)||h==new IntPtr(54)?Host:h;}
  static IntPtr GetTopWindow(IntPtr unused) {return Host;}
  static IntPtr GetWindow(IntPtr h,uint flag) {
    if (mode==17) return Host;
    if (mode==23) ControlIdentity.replaced=true;
    if (mode==24) mode=5; // move the target during the z-order walk
    if (mode==25) mode=3; // change its focus during that same walk
    if (mode==26) mode=10;
    if ((mode==4 || mode==20) && h==Host) return Other;
    return Target;
  }
  static IntPtr WindowFromPoint(Point p) {return mode==7?Other:Host;}
  static IntPtr MonitorFromPoint(Point p,uint flag) {return mode==18?IntPtr.Zero:Host;}
  static bool GetLastInputInfo(ref Input i) {i.tick=mode==8?124u:123u;return mode!=19;}
  static int DwmGetWindowAttribute(IntPtr h,int key,out int value,int size) {value=mode==12?1:0;return 0;}
  static int Frame(IntPtr h,int key,out Rect frame,int size) {return GetWindowRect(h,out frame)?0:1;}
  public static bool Test(int scenario) {
    ControlIdentity.replaced=false;
    mode=scenario==20?20:0;
    moved=false;
    actions=0;
    var expected=Capture(Target,Host,1);
    if (expected==null || (scenario!=20 && expected.cover!="main") || (scenario==20 && expected.cover!="blocked")) return false;
    mode=scenario;
    long until=scenario==21 ? 0 : long.MaxValue;
    bool ok=Commit(Target,2,scenario==22?"1234":"123",Host,1,expected,until);
    return scenario==0 ? (ok && actions==1) : (!ok && actions==0);
  }
`;

const stub = WINDOW_SCENE.replace(WINDOWS_IDENTITY,identity)
  .replace('  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);','')
  .replace(/  \[DllImport\([\s\S]*?(?=  public static bool Init\(\))/,api);
const scenarios = [
  'confirmed foreground switch','wrong foreground','focus changed','target focus changed',
  'two-pixel corner overlap','target moved','DPI changed','center occluded','local input',
  'mouse capture','main moved','active menu','cloaked','hidden','minimized','disabled',
  'focus unavailable','cyclic z-order','off monitor','input unknown','already covered','expired','process replaced',
  'late process replacement','late target move','late target focus','late host move',
];

test('the simulation has no native entry points',()=>{
  expect(stub).not.toMatch(/DllImport|extern |GetProcessById/);
  expect(stub).toContain('static bool SetForegroundWindow(IntPtr h) {actions++');
  expect(stub).toContain('public static bool Commit(');
});

test.skipIf(process.platform!=='win32')('Windows final preflight accepts one safe scene and rejects every late change',()=>{
  if (/DllImport|extern |GetProcessById/.test(stub)) throw Error('Unstubbed native entry point');
  const script=`param($rd,$wr)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
`+stub+`
'@
0..`+(scenarios.length-1)+` | ForEach-Object { $wr.WriteLine([ScreenTarget]::Test($_)) }
`;
  const result=spawnSync(WINDOWS_POWERSHELL,['-NonInteractive','-NoProfile','-WindowStyle','Hidden','-Command',HELPER_BOOTSTRAP],
    {shell:false,windowsHide:true,input:helperScriptLine(script),encoding:'utf8',timeout:12_000});
  expect(result.status,result.stderr).toBe(0);
  const results=result.stdout.trim().split(/\r?\n/);
  expect(results).toHaveLength(scenarios.length);
  scenarios.forEach((label,i)=>expect(results[i],label).toBe('True'));
},15_000);
