import { WINDOWS_IDENTITY } from './windowIdentity';

// Code compiled only in the private Windows helper. These values stay on this
// machine. There are no pixel reads and the only action is a foreground switch.
export const WINDOW_CHECKS = String.raw`
using System;
using System.Runtime.InteropServices;
${WINDOWS_IDENTITY}
public sealed class ControlScene {
  public string main, foreground, focus, targetFocus, geometry, mainGeometry, cover;
  public uint inputTick;
  public bool Same(ControlScene other) {
    return other!=null && main==other.main && foreground==other.foreground &&
      focus==other.focus && targetFocus==other.targetFocus && geometry==other.geometry &&
      mainGeometry==other.mainGeometry && cover==other.cover && inputTick==other.inputTick;
  }
}
public static partial class ScreenTarget {
  [StructLayout(LayoutKind.Sequential)] public struct Rect {
    public int left,top,right,bottom;
    public bool Overlaps(Rect b) {
      return left<right && top<bottom && left<b.right && right>b.left && top<b.bottom && bottom>b.top;
    }
  }
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] struct Gui {
    public uint size,flags;
    public IntPtr active,focus,capture,menu,move,caret;
    public Rect caretRect;
  }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint size,tick; }
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr mode);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h,out Rect r);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out int pid);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread,ref Gui info);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h,uint flag);
  [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h,uint flag);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(Point p,uint flag);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref Input info);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h,int key,out int value,int size);
  [DllImport("dwmapi.dll",EntryPoint="DwmGetWindowAttribute")] static extern int Frame(IntPtr h,int key,out Rect value,int size);

  public static bool Init() { return SetThreadDpiAwarenessContext(new IntPtr(-4))!=IntPtr.Zero; }
  static string Id(IntPtr h) {return h.ToInt64().ToString();}
  static bool Usable(IntPtr h) {
    int hidden;
    return h!=IntPtr.Zero && IsWindowVisible(h) && !IsIconic(h) && IsWindowEnabled(h) &&
      DwmGetWindowAttribute(h,14,out hidden,4)==0 && hidden==0;
  }
  static string Bounds(IntPtr h,out Rect r) {
    uint dpi=GetDpiForWindow(h);
    if (!GetWindowRect(h,out r) || dpi==0 || r.left>=r.right || r.top>=r.bottom) return null;
    return r.left+","+r.top+","+(r.right-r.left)+","+(r.bottom-r.top)+","+dpi;
  }
  static string Focus(IntPtr root,bool foreground) {
    int pid;
    uint thread=GetWindowThreadProcessId(root,out pid);
    var gui=new Gui {size=(uint)Marshal.SizeOf(typeof(Gui))};
    // Ignore caret blink. A popup/menu, capture or resizing makes the scene ambiguous.
    if (thread==0 || !GetGUIThreadInfo(thread,ref gui) || (gui.flags & 0x1e)!=0 ||
        gui.menu!=IntPtr.Zero || gui.move!=IntPtr.Zero || gui.capture!=IntPtr.Zero) return null;
    if (gui.active!=root && (foreground || gui.active!=IntPtr.Zero)) return null;
    if (gui.focus==IntPtr.Zero) return foreground ? null : "0";
    return GetAncestor(gui.focus,2)==root ? Id(gui.focus) : null; // GA_ROOT
  }

  // Focus is special: the approving Tellurion window can obscure the selected
  // target. No other top-level overlap is trusted, even away from the center.
  // This exception does not authorize clicking or typing through Tellurion.
  static string Coverage(IntPtr target,IntPtr main,IntPtr foreground,Rect area) {
    // GetWindowRect includes invisible resize margins, particularly around
    // maximized windows adjacent to the taskbar. DWM reports the drawn frame.
    Rect frame;
    if (Frame(target,9,out frame,16)==0 && frame.Overlaps(area)) area=frame;
    var center=new Point {x=area.left+(area.right-area.left)/2,y=area.top+(area.bottom-area.top)/2};
    if (MonitorFromPoint(center,0)==IntPtr.Zero) return "blocked";
    var hit=GetAncestor(WindowFromPoint(center),2);
    if (hit!=target && (hit!=main || foreground!=main)) return "blocked";
    var next=GetTopWindow(IntPtr.Zero);
    bool covered=false;
    // Bounded traversal: fail closed on a destroyed or cycling window list.
    for (int i=0; i<512 && next!=IntPtr.Zero; i++) {
      if (next==target) return covered ? "main" : "clear";
      var h=next;
      next=GetWindow(h,2); // GW_HWNDNEXT
      if (!IsWindowVisible(h) || IsIconic(h)) continue;
      Rect r;
      if (Frame(h,9,out r,16)!=0 && !GetWindowRect(h,out r)) return "blocked";
      if (!r.Overlaps(area)) continue;
      int hidden;
      if (DwmGetWindowAttribute(h,14,out hidden,4)!=0) return "blocked";
      if (hidden!=0) continue;
      if (h!=main || foreground!=main) return "blocked";
      covered=true;
    }
    return "blocked";
  }

  public static ControlScene Capture(IntPtr target,IntPtr main,int mainPid) {
    var fg=GetForegroundWindow();
    int owner;
    if ((fg!=main && fg!=target) || main==target || GetWindowThreadProcessId(main,out owner)==0 ||
        owner!=mainPid || !Usable(main) || !Usable(target)) return null;
    Rect area,host;
    var scene=new ControlScene {main=Id(main),foreground=Id(fg),geometry=Bounds(target,out area),
      mainGeometry=Bounds(main,out host),focus=Focus(fg,true),targetFocus=Focus(target,fg==target)};
    if (scene.geometry==null || scene.mainGeometry==null || scene.focus==null || scene.targetFocus==null) return null;
    scene.cover=Coverage(target,main,fg,area);
    var last=new Input {size=(uint)Marshal.SizeOf(typeof(Input))};
    if (fg!=GetForegroundWindow() || !GetLastInputInfo(ref last)) return null;
    scene.inputTick=last.tick;
    return scene;
  }

  public static bool Hit(IntPtr target,int pid,int x,int y) {
    var p=new Point {x=x,y=y};
    var hit=WindowFromPoint(p);
    int owner;
    return MonitorFromPoint(p,0)!=IntPtr.Zero && hit!=IntPtr.Zero && GetAncestor(hit,2)==target &&
      GetWindowThreadProcessId(hit,out owner)!=0 && owner==pid;
  }

  public static bool Validate(IntPtr target,int pid,string stamp,IntPtr main,int mainPid,ControlScene expected,long until) {
    if (expected==null || expected.foreground!=Id(main) ||
        (expected.cover!="clear" && expected.cover!="main") || !ControlIdentity.Matches(target,pid,stamp)) return false;
    var current=Capture(target,main,mainPid);
    if (!expected.Same(current)) return false;
    var last=new Input {size=(uint)Marshal.SizeOf(typeof(Input))};
    // The z-order walk may span many windows. Recheck ownership and the
    // earlier parts of the snapshot immediately after it, before switching.
    Rect area,host;
    if (!ControlIdentity.Matches(target,pid,stamp) || main!=GetForegroundWindow() ||
        Bounds(target,out area)!=expected.geometry || Bounds(main,out host)!=expected.mainGeometry ||
        Focus(main,true)!=expected.focus || Focus(target,false)!=expected.targetFocus ||
        !GetLastInputInfo(ref last) || last.tick!=expected.inputTick ||
        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()>=until) return false;
    return true;
  }
}
`;

// Only the separate focus worker has the ability to raise another window.
export const WINDOW_SCENE = WINDOW_CHECKS + String.raw`
public static partial class ScreenTarget {
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  public static bool Commit(IntPtr target,int pid,string stamp,IntPtr main,int mainPid,ControlScene expected,long until) {
    if (!Validate(target,pid,stamp,main,mainPid,expected,until)) return false;
    return SetForegroundWindow(target) && GetForegroundWindow()==target && ControlIdentity.Matches(target,pid,stamp);
  }
}
`;
