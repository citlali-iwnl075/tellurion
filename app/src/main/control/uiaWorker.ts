import { WINDOW_CHECKS } from './windowsScene';
import { WINDOWS_UIA_LOCATOR } from './windowsHelper';

// Single-use UIA worker. It never raises windows or synthesizes input. A point
// derived from the private rectangle is only used to check the actual hit and
// retrieve the element, never to choose a fallback or dispatch mouse events.
export const NAMED_ACTION = String.raw`
public sealed class NamedAction {
  public IntPtr target,main;
  public int pid,mainPid,x,y,w,h;
  public long until;
  public string stamp,title,operation,role,name,runtime;

  [DllImport("user32.dll", CharSet=CharSet.Unicode)]
  static extern int GetWindowText(IntPtr handle, System.Text.StringBuilder buf,int max);

  bool SameTitle() {
    var value=new System.Text.StringBuilder(514);
    return GetWindowText(target,value,value.Capacity)>0 && value.ToString()==title;
  }
  bool Belongs(AutomationElement element) {
    var root=AutomationElement.FromHandle(target);
    if (root==null || root.Current.ProcessId!=pid) return false;
    var walker=TreeWalker.ControlViewWalker;
    for (int i=0; i<48 && element!=null; i++) {
      var c=element.Current;
      if (c.ProcessId!=pid || c.IsPassword || !c.IsEnabled || c.IsOffscreen) return false;
      if (Automation.Compare(element,root)) return true;
      element=walker.GetParent(element);
    }
    return false;
  }
  bool Matches(AutomationElement element) {
    if (element==null || UiaLocator.Runtime(element)!=runtime || UiaLocator.Label(element,pid,role)!=name) return false;
    var r=element.Current.BoundingRectangle;
    return !r.IsEmpty && (int)r.X==x && (int)r.Y==y && (int)r.Width==w && (int)r.Height==h;
  }

  bool Verify(ControlScene expected,out object pattern) {
    pattern=null;
    if (expected==null || expected.cover!="clear" || w<2 || h<2 ||
        String.IsNullOrWhiteSpace(name) || String.IsNullOrEmpty(runtime) ||
        !ScreenTarget.Validate(target,pid,stamp,main,mainPid,expected,until) || !SameTitle()) return false;
    int cx=checked(x+w/2),cy=checked(y+h/2);
    if (!ScreenTarget.Hit(target,pid,cx,cy)) return false;
    var element=AutomationElement.FromPoint(new System.Windows.Point(cx,cy));
    if (element==null || !Belongs(element) || !Matches(element)) return false;
    if (operation=="desktop_click" && role=="button") {
      if (!element.TryGetCurrentPattern(InvokePattern.Pattern,out pattern) || !(pattern is InvokePattern)) return false;
    } else if (operation=="desktop_type" && role=="textbox") {
      if (!element.TryGetCurrentPattern(ValuePattern.Pattern,out pattern) || !(pattern is ValuePattern)) return false;
    } else return false;
    // UIA calls may block or pump messages. Check the hit, caption, ancestry,
    // ownership, foreground, focus, last input and deadline again afterwards.
    var latest=AutomationElement.FromPoint(new System.Windows.Point(cx,cy));
    if (latest==null || !Automation.Compare(element,latest) || !Belongs(latest) || !Matches(latest)) return false;
    if (pattern is ValuePattern) {
      var field=(ValuePattern)pattern;
      // Check locally only. Never return a value, copy it or log it. No
      // replacement/append fallback, keyboard fallback or automatic submit.
      if (field.Current.IsReadOnly || field.Current.Value!=String.Empty) return false;
    }
    return SameTitle() && ScreenTarget.Hit(target,pid,cx,cy) &&
      ScreenTarget.Validate(target,pid,stamp,main,mainPid,expected,until);
  }
  public bool Ready(ControlScene expected) {
    object unused;
    try { return Verify(expected,out unused); } catch { return false; }
  }
  bool used;
  public string Commit(ControlScene expected,string text) {
    if (used) return "stale";
    used=true;
    bool attempted=false;
    try {
      if (operation=="desktop_click" && !String.IsNullOrEmpty(text)) return "stale";
      if (operation=="desktop_type") {
        if (String.IsNullOrWhiteSpace(text) || text.Length>4096) return "stale";
        int count=0;
        for (int i=0; i<text.Length; i++) {
          var category=System.Globalization.CharUnicodeInfo.GetUnicodeCategory(text,i);
          if (++count>2048 || Char.IsControl(text[i]) || category==System.Globalization.UnicodeCategory.Format ||
              category==System.Globalization.UnicodeCategory.LineSeparator ||
              category==System.Globalization.UnicodeCategory.ParagraphSeparator) return "stale";
          if (Char.IsSurrogatePair(text,i)) i++;
          else if (Char.IsSurrogate(text[i])) return "stale";
        }
      }
      object pattern;
      if (!Verify(expected,out pattern)) return "stale";
      attempted=true;
      if (operation=="desktop_click") ((InvokePattern)pattern).Invoke();
      else ((ValuePattern)pattern).SetValue(text);
      return "done";
    } catch { return attempted ? "unknown" : "stale"; }
  }
}
`;

export const UIA_WORKER = String.raw`
param($rd,$wr)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$q=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($rd.ReadLine()))|ConvertFrom-Json
$wpf=[IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(),'WPF')
$refs=@()
foreach ($lib in @('WindowsBase','UIAutomationTypes','UIAutomationClient')) {
  $file=[IO.Path]::Combine($wpf,$lib+'.dll')
  [void][Reflection.Assembly]::LoadFrom($file)
  $refs+=$file
}
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System.Windows.Automation;
${WINDOW_CHECKS}
${WINDOWS_UIA_LOCATOR}
${NAMED_ACTION}
'@
if (![ScreenTarget]::Init()) {return}
$t=$q.target
$c=$q.control
$a=[NamedAction]::new()
$a.target=[IntPtr]([long]$t.hwnd)
$a.pid=$t.pid
$a.stamp=$t.stamp
$a.title=$t.title
$a.main=[IntPtr]([long]$q.main)
$a.mainPid=$q.mainPid
$a.until=$q.until
$a.operation=$q.operation
$a.role=$c.role
$a.name=$c.name
$a.runtime=$c.runtime
$a.x=$c.x
$a.y=$c.y
$a.w=$c.w
$a.h=$c.h
$scene=[ScreenTarget]::Capture($a.target,$a.main,$a.mainPid)
if (!$scene) {return}
foreach ($key in $scene.PSObject.Properties.Name) {
  if (![object]::Equals([string]$scene.$key,[string]$q.expected.$key)) {return}
}
if (!$a.Ready($scene)) {return}
if (!$q.commit) { $wr.WriteLine('true'); return }
$wr.WriteLine('READY')
$line=$rd.ReadLine()
$text=''
if ($a.operation -ceq 'desktop_type') {
  if (!$line -or !$line.StartsWith('CONFIRM ') -or $line.Length -gt 12000) {return}
  $text=[Text.UTF8Encoding]::new($false,$true).GetString([Convert]::FromBase64String($line.Substring(8)))
} elseif ($line -cne 'CONFIRM') {return}
$outcome=$a.Commit($scene,$text)
$wr.WriteLine(($outcome|ConvertTo-Json -Compress))
`;
