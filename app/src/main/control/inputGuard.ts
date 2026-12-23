import { spawn } from 'node:child_process';
import { readIdentity, WINDOWS_IDENTITY, type HelperIdentity } from './windowIdentity';
import type { BrowserWindow, Input, MouseInputEvent } from 'electron';
import { HELPER_BOOTSTRAP, helperScriptLine, WINDOWS_POWERSHELL } from './windowsHelper';

// No keyboard hook. Register only Escape for this grant. WM_HOTKEY gives physical
// press times and MOD_NOREPEAT keeps a held key from becoming a double press.
// GetLastInputInfo is used *only* for activity outside our own input events.
// Neither pointer coordinates nor keys/text leave the desktop.
export const INPUT_GUARD = String.raw`
param($rd, $wr)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
${WINDOWS_IDENTITY}
public static class InputGuard {
  [StructLayout(LayoutKind.Sequential)] struct Point { public int x,y; }
  [StructLayout(LayoutKind.Sequential)] struct Msg {
    public IntPtr hwnd; public uint message; public UIntPtr wParam;
    public IntPtr lParam; public uint time; public Point point; public uint reserved;
  }
  [StructLayout(LayoutKind.Sequential)] struct LastInput { public uint size,tick; }
  [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h,int id,uint modifiers,uint key);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr h,int id);
  [DllImport("user32.dll")] static extern bool PeekMessage(out Msg msg,IntPtr h,uint from,uint to,uint remove);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LastInput last);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  public static void Run(TextReader reader, TextWriter writer, IntPtr main, IntPtr target, int pid, string stamp) {
    if (!ControlIdentity.Matches(target,pid,stamp)) return;
    const int Escape=0x1b;
    const uint NoRepeat=0x4000, HotKey=0x312;
    if (!RegisterHotKey(IntPtr.Zero,1,NoRepeat,Escape)) return;
    try {
      var closed=reader.ReadLineAsync();
      var timer=Stopwatch.StartNew();
      var input=new LastInput {size=(uint)Marshal.SizeOf(typeof(LastInput))};
      Point pointer;
      if (!GetCursorPos(out pointer) || !GetLastInputInfo(ref input) || GetForegroundWindow()!=main) return;
      writer.WriteLine("READY");
      bool held=false;
      long pulse=0;
      while (!closed.IsCompleted && timer.ElapsedMilliseconds<185000) {
        Point next;
        uint last=input.tick;
        if (!GetCursorPos(out next) || !GetLastInputInfo(ref input)) return;
        Msg m;
        bool pressed=false;
        while (PeekMessage(out m,IntPtr.Zero,HotKey,HotKey,1)) {
          if (m.message!=HotKey || m.wParam.ToUInt64()!=1) return;
          pressed=true;
          writer.WriteLine("ESC "+m.time);
        }
        bool down=GetAsyncKeyState(Escape)<0;
        if (next.x!=pointer.x || next.y!=pointer.y) writer.WriteLine("MOVE");
        // In Tellurion, before-input-event distinguishes typing from approval
        // navigation. After an approved handoff only the OS activity tick is needed.
        if (last!=input.tick && GetForegroundWindow()!=main && !pressed && !down && !held)
          writer.WriteLine("INPUT");
        held=down;
        pointer=next;
        if (timer.ElapsedMilliseconds>=pulse) {
          if (!ControlIdentity.Matches(target,pid,stamp)) {writer.WriteLine("STALE");return;}
          pulse=timer.ElapsedMilliseconds+250;
          writer.WriteLine("OK");
        }
        Thread.Sleep(15);
      }
    } finally { UnregisterHotKey(IntPtr.Zero,1); }
  }
}
'@
$a=$rd.ReadLine().Split(':')
[InputGuard]::Run($rd,$wr,[IntPtr]([long]$a[0]),[IntPtr]([long]$a[1]),[int]$a[2],$a[3])
`;

export type Interrupt = 'takeover' | 'emergency-stop' | 'disconnected' | 'target-changed';

export function doubleEscape() {
  let last: number | undefined;
  return (tick: number) => {
    // WM_HOTKEY uses the wrapping unsigned 32-bit OS tick, not wall time
    // or the moment a potentially delayed stdout chunk reaches Electron.
    const stop = last !== undefined && ((tick - last) >>> 0) <= 1000;
    last = stop ? undefined : tick;
    return stop;
  };
}

type GuardOptions = {
  win: BrowserWindow;
  target: HelperIdentity;
  signal: AbortSignal;
  interrupt: (reason: Interrupt) => void;
  awaitingApproval: () => boolean;
  handingOff: () => boolean;
  rejectVoice?: () => void;
};

export function guardDesktopInput({win, target, signal, interrupt, awaitingApproval, handingOff, rejectVoice}: GuardOptions) {
  const script = helperScriptLine(INPUT_GUARD);
  const identity = readIdentity({hwnd:target.hwnd, pid:target.pid, stamp:target.stamp});
  if (!script || !identity || signal.aborted || win.isDestroyed() || !win.isFocused()) throw Error('UNAVAILABLE');
  const handle = win.getNativeWindowHandle().readBigUInt64LE().toString();
  const contents = win.webContents;
  const child = spawn(WINDOWS_POWERSHELL, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', HELPER_BOOTSTRAP],
    {windowsHide: true, shell: false, stdio: 'pipe'});
  return new Promise<() => void>((resolve, reject) => {
    let armed = false, closed = false, buffer = '';
    const escape = doubleEscape();
    const waiting = () => awaitingApproval() && !win.isDestroyed() && win.isFocused();
    const stop = (reason: Interrupt) => {
      if (closed) return;
      try { interrupt(reason); } finally { close(); }
    };
    const failed = () => stop('disconnected');
    const blur = () => { if (!handingOff()) stop('takeover'); };
    const move = () => { if (!waiting()) stop('takeover'); };
    const mouse = (_: Electron.Event, e: MouseInputEvent) => {
      if (e.type === 'mouseDown' || e.type === 'mouseWheel' ||
          (e.type === 'mouseMove' && (e.movementX || e.movementY))) move();
    };
    const input = (event: Electron.Event, e: Input) => {
      if (e.type !== 'keyDown') return;
      // While the native registration is starting there is no grant. A local
      // Escape can still cancel startup. Once ready, plain Esc is OS-owned.
      if (e.key === 'Escape') {
        event.preventDefault();
        if (!armed) stop('emergency-stop');
        return;
      }
      if (['Alt', 'Control', 'Shift', 'Meta'].includes(e.key)) return;
      if (waiting() && !e.control && !e.alt && !e.meta && ['Tab','Enter',' '].includes(e.key)) return;
      stop('takeover');
    };
    let timeout = setTimeout(failed, 4000);
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', close);
      win.off('blur', blur);
      contents.off('before-input-event', input);
      contents.off('before-mouse-event', mouse);
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      if (!armed) reject(Error(signal.aborted && signal.reason !== 'disconnected' ? 'CANCELLED' : 'UNAVAILABLE'));
    }
    signal.addEventListener('abort', close, {once: true});
    win.on('blur', blur);
    contents.on('before-input-event', input);
    contents.on('before-mouse-event', mouse);
    child.on('error', failed).on('exit', failed);
    child.stdin.on('error', failed);
    child.stderr.on('error', failed).resume();
    child.stdout.on('error', failed).on('end', failed).setEncoding('utf8').on('data', (chunk: string) => {
      if (closed) return;
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      if (buffer.length > 32) return failed();
      for (const raw of lines) {
        if (closed) return;
        const line = raw.trimEnd();
        if (!armed) {
          if (line !== 'READY' || win.isDestroyed() || !win.isFocused()) return failed();
          armed = true;
          resolve(close);
        } else if (line === 'MOVE') move();
        else if (line === 'INPUT') stop('takeover');
        else if (line === 'STALE') stop('target-changed');
        else if (/^ESC \d{1,10}$/.test(line) && Number(line.slice(4)) <= 0xffffffff) {
          if (escape(Number(line.slice(4)))) stop('emergency-stop');
          else if (waiting()) rejectVoice?.();
        } else if (line !== 'OK') return failed();
        if (closed) return;
        clearTimeout(timeout);
        timeout = setTimeout(failed, 1500);
      }
    });
    child.stdin.write(script + [handle, identity.hwnd, identity.pid, identity.stamp].join(':') + '\n');
  });
}
