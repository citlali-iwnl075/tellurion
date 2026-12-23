import { spawn } from 'node:child_process';
import { HELPER_BOOTSTRAP, helperScriptLine, WINDOWS_POWERSHELL } from './windowsHelper';
import type { TouchpadExecutor } from '../../shared/control/remoteTouchpad';

// S408: moves the pointer for a phone that was given control. One worker per grant.
//  - A mouse hook only tells real mouse input from injected input (LLMHF_INJECTED). Nothing it
//    sees leaves the worker except the word TAKE. There is no keyboard hook: Esc is a hotkey that
//    exists only during the grant.
//  - Buttons never press on Tellurion's own windows: a phone must not be able to answer the cards
//    that are meant for someone at the computer.
//  - The button is let go when the pipe closes, whatever the reason.
export const TOUCH_WORKER = String.raw`
param($rd,$wr)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Concurrent;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class TouchWorker {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] struct Msg {
    public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public Point point; public uint reserved;
  }
  [StructLayout(LayoutKind.Sequential)] struct Hook { public Point point; public uint data,flags,time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct Mouse { public int dx,dy; public int data; public uint flags,time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Mouse mouse; }
  delegate IntPtr HookProc(int code,IntPtr w,IntPtr l);
  [DllImport("user32.dll",SetLastError=true)] static extern IntPtr SetWindowsHookEx(int id,HookProc proc,IntPtr module,uint thread);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook,int code,IntPtr w,IntPtr l);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h,int id,uint modifiers,uint key);
  [DllImport("user32.dll")] static extern int GetMessage(out Msg m,IntPtr h,uint from,uint to);
  [DllImport("user32.dll")] static extern uint SendInput(uint count,Input[] inputs,int size);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint pid);
  static HookProc keep;
  static bool held;
  static uint main;
  static TextWriter output;
  static readonly object gate=new object();
  static volatile bool taken;
  static readonly ManualResetEvent ready=new ManualResetEvent(false);
  static bool armed;
  static void Say(string line) { lock(gate) { output.WriteLine(line); } }
  static bool Send(uint flags,int dx,int dy,int data) {
    var input=new Input[1];
    input[0].type=0;
    input[0].mouse.dx=dx; input[0].mouse.dy=dy; input[0].mouse.data=data; input[0].mouse.flags=flags;
    return SendInput(1,input,Marshal.SizeOf(typeof(Input)))==1;
  }
  static bool Release() {
    if (!held) return true;
    if (!Send(4,0,0,0)) return false;
    held=false;
    return true;
  }
  // A resting mouse can twitch by a pixel. Only movement that adds up, a click or the wheel counts.
  static int drift; static uint driftAt;
  static bool Meant(uint message,Hook h) {
    if (message!=0x200) return true;
    Point p;
    if (!GetCursorPos(out p)) return true;
    if (h.time-driftAt>400) drift=0;
    driftAt=h.time;
    drift+=Math.Abs(h.point.x-p.x)+Math.Abs(h.point.y-p.y);
    return drift>=6;
  }
  static void Take() {
    if (taken) return;
    taken=true;
    // The hook must return at once; the pipe is written from another thread.
    ThreadPool.QueueUserWorkItem(delegate { try { Say("TAKE"); } catch {} });
  }
  static void Watch() {
    keep=delegate(int code,IntPtr w,IntPtr l) {
      if (code>=0 && !taken) {
        var h=(Hook)Marshal.PtrToStructure(l,typeof(Hook));
        if ((h.flags & 3)==0 && Meant((uint)w.ToInt64(),h)) Take();
      }
      return CallNextHookEx(IntPtr.Zero,code,w,l);
    };
    var hook=SetWindowsHookEx(14,keep,GetModuleHandle(null),0);
    armed=hook!=IntPtr.Zero && RegisterHotKey(IntPtr.Zero,1,0x4000,0x1b);
    ready.Set();
    if (!armed) return;
    Msg m;
    while (GetMessage(out m,IntPtr.Zero,0,0)>0) if (m.message==0x312) Take();
    UnhookWindowsHookEx(hook);
  }
  static bool OnOwnWindow() {
    Point p; uint pid;
    if (!GetCursorPos(out p)) return true;
    var h=WindowFromPoint(p);
    if (h==IntPtr.Zero) return false;
    GetWindowThreadProcessId(h,out pid);
    return pid==main;
  }
  static string Act(string[] a) {
    if (a[0]=="U") return Release() ? "OK" : "NO";
    if (taken) return "NO";
    if (a[0]=="M") return Send(1,int.Parse(a[1]),int.Parse(a[2]),0) ? "OK" : "NO";
    if (a[0]=="W") {
      int dy=int.Parse(a[1]), dx=int.Parse(a[2]);
      return (dy==0 || Send(0x800,0,0,dy)) && (dx==0 || Send(0x1000,0,0,dx)) ? "OK" : "NO";
    }
    if (OnOwnWindow()) return "OWN";
    if (a[0]=="D") { held=true; if (Send(2,0,0,0)) return "OK"; held=false; return "NO"; }
    if (a[0]=="L" || a[0]=="R") {
      uint down=a[0]=="L" ? 2u : 8u;
      for (int i=int.Parse(a[1]);i>0;i--) {
        if (!Send(down,0,0,0)) return "NO";
        if (!Send(down*2,0,0,0) && !Send(down*2,0,0,0)) return "NO";
      }
      return "OK";
    }
    return "NO";
  }
  public static void Run(TextReader reader,TextWriter writer,uint mainPid) {
    main=mainPid; output=writer;
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    var watch=new Thread(Watch);
    watch.IsBackground=true;
    watch.Start();
    ready.WaitOne(3000);
    if (!armed) return;
    Say("READY");
    try {
      string line;
      while ((line=reader.ReadLine())!=null) Say(Act(line.Split(' ')));
    } finally { if (!Release()) Release(); }
  }
}
'@
[TouchWorker]::Run($rd,$wr,[uint32]$rd.ReadLine())
`;

export type TouchWorker = TouchpadExecutor & { close(): Promise<void>; alive(): boolean };

const START_MS = 8000;
const REPLY_MS = 1500;

/** Resolves once real mouse input and Esc are being watched. `lost` fires once: taken back or worker gone. */
export function startTouchWorker(lost: (why: 'taken' | 'gone') => void, launch = spawnWorker): Promise<TouchWorker> {
  const child = launch();
  return new Promise((resolve, reject) => {
    let armed = false, ended = false, buffer = '';
    let answer: ((line: string | null) => void) | null = null;
    const gone = new Promise<void>((done) => { child.once('close', () => done()); });
    const end = (why: 'taken' | 'gone' | null) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      answer?.(null);
      if (!armed) reject(Error('UNAVAILABLE'));
      else if (why) lost(why);
      // End of input makes the worker let go of the button and leave; killing it first would not.
      child.stdin.end();
      setTimeout(() => { if (child.exitCode === null) child.kill(); }, REPLY_MS).unref();
    };
    const timer = setTimeout(() => end('gone'), START_MS);
    const ask = async (line: string) => {
      if (ended && line !== 'U') throw Error('CLOSED');
      const reply = await new Promise<string | null>((done) => {
        const wait = setTimeout(() => { done(null); end('gone'); }, REPLY_MS);
        answer = (value) => { clearTimeout(wait); answer = null; done(value); };
        child.stdin.write(`${line}\n`);
      });
      if (reply !== 'OK') throw Error(reply ?? 'CLOSED');
    };
    const worker: TouchWorker = {
      nudge: (dx, dy) => ask(`M ${dx} ${dy}`),
      wheel: (dy, dx) => ask(`W ${dy} ${dx}`),
      click: (button, count) => ask(`${button === 'left' ? 'L' : 'R'} ${count}`),
      button: (_button, down) => (ended && !down ? gone : ask(down ? 'D' : 'U')),
      alive: () => armed && !ended,
      close: async () => { end(null); await gone; },
    };
    child.on('error', () => end('gone')).on('exit', () => end('gone'));
    child.stdin.on('error', () => end('gone'));
    child.stderr.on('error', () => {}).resume();
    child.stdout.setEncoding('utf8').on('error', () => end('gone')).on('data', (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      if (buffer.length > 32) return end('gone');
      for (const raw of lines) {
        const line = raw.trimEnd();
        if (!armed) {
          if (line !== 'READY' || ended) return end('gone');
          armed = true;
          clearTimeout(timer);
          resolve(worker);
        } else if (line === 'TAKE') end('taken');
        else if (['OK', 'NO', 'OWN'].includes(line)) answer?.(line);
        else return end('gone');
      }
    });
  });
}

function spawnWorker() {
  const script = helperScriptLine(TOUCH_WORKER);
  if (!script || process.platform !== 'win32') throw Error('UNAVAILABLE');
  const child = spawn(WINDOWS_POWERSHELL, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', HELPER_BOOTSTRAP],
    { windowsHide: true, shell: false, stdio: 'pipe' });
  child.stdin.write(`${script}${process.pid}\n`);
  return child;
}
