// 改写自旧版 process/resources/builtinMcp/desktopControl/windowsHelper.ts
/**
 * @license
 * The UI Automation approach (read the target window's named controls through the .NET Framework
 * client that ships with Windows PowerShell, outside the Node event loop) follows Opensky
 * (https://github.com/saadkamal/opensky, MIT, Copyright (c) Saad Kamal and Opensky contributors).
 *
 * Read-only Windows helper: window enumeration and a UIA control summary of one target window.
 * It never captures the screen, touches the clipboard, sends input, changes focus or starts a program.
 * The fixed script is never written to disk: it is sent as one base64 line on stdin to a fixed
 * bootstrap command; the same reader then carries the request lines.
 */

import * as path from 'node:path';
import { readIdentity, sameIdentity, WINDOWS_IDENTITY, type HelperIdentity } from './windowIdentity';
export type { HelperIdentity } from './windowIdentity';

/** Absolute system Windows PowerShell entry (never resolved through PATH). */
export const WINDOWS_POWERSHELL = (() => {
  const root = process.env.SystemRoot;
  const base = typeof root === 'string' && path.win32.isAbsolute(root) ? root : 'C:\\Windows';
  return path.win32.join(base, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
})();

/**
 * Fixed bootstrap passed to `powershell.exe -Command`. It decodes the first stdin line as the
 * UTF-8 helper script (base64) and runs it with the same reader/writer, so request input can
 * never be spliced into the script.
 */
export const HELPER_BOOTSTRAP =
  "$ErrorActionPreference='Stop';" +
  '$rd=[IO.StreamReader]::new([Console]::OpenStandardInput(),[Text.UTF8Encoding]::new($false));' +
  '$wr=[IO.StreamWriter]::new([Console]::OpenStandardOutput(),[Text.UTF8Encoding]::new($false));' +
  '$wr.AutoFlush=$true;' +
  '$s=$rd.ReadLine();' +
  'if($null -ne $s){& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)))) $rd $wr}';

// This identity stays in the main process. Re-read the same properties when
// resolving an action, including a separate static label for an edit control.
export const WINDOWS_UIA_LOCATOR = String.raw`
public static class UiaLocator {
  public static string Label(AutomationElement element,int pid,string role) {
    var c=element.Current;
    if (c.ProcessId!=pid || !c.IsEnabled || c.IsOffscreen || c.IsPassword) return null;
    string label;
    if (role=="button" && c.ControlType==ControlType.Button) {
      label=c.Name;
    } else if (role=="textbox" && c.ControlType==ControlType.Edit) {
      // An edit's accessible name may contain its value. Never use it as a
      // caption. Require an explicit, non-password label owned by this app.
      if (!Object.Equals(element.GetCurrentPropertyValue(AutomationElement.IsPasswordProperty,true),false)) return null;
      var source=c.LabeledBy;
      if (source==null || source.Current.ProcessId!=pid || source.Current.IsPassword ||
          source.Current.ControlType!=ControlType.Text || source.Current.IsOffscreen) return null;
      label=source.Current.Name;
    } else return null;
    if (String.IsNullOrWhiteSpace(label) || label.Length>80) return null;
    foreach(char ch in label) if (char.IsControl(ch)) return null;
    return label.Trim();
  }
  public static string Runtime(AutomationElement element) {
    var id=element.GetRuntimeId();
    if (id==null || id.Length==0 || id.Length>24) return null;
    return String.Join(".",Array.ConvertAll(id,i=>i.ToString(System.Globalization.CultureInfo.InvariantCulture)));
  }
}
`;

export const WINDOWS_HELPER_SCRIPT = String.raw`
param($rd, $wr)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$wpf = [IO.Path]::Combine([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory(), 'WPF')
$refs = @()
foreach ($lib in 'WindowsBase', 'UIAutomationTypes', 'UIAutomationClient') {
  $file = [IO.Path]::Combine($wpf, $lib + '.dll')
  [void][Reflection.Assembly]::LoadFrom($file)
  $refs += $file
}
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

${WINDOWS_IDENTITY}
${WINDOWS_UIA_LOCATOR}

public sealed class Ctl {
  public string role, name, runtime;
  public int x, y, w, h;
}

public sealed class WinInfo {
  public string hwnd;
  public string title, program, stamp;
  public int pid;
  public bool minimized;
}

public sealed class LookResult {
  public WinInfo window;
  public List<Ctl> controls;
}

public static class Desk {
  static readonly string[] SensitiveWords = new string[] {
    "user account control", "使用者帳戶控制", "用户账户控制", "windows security", "windows 安全性",
    "password", "passcode", "密码", "密碼", "credential", "payment", "checkout", "付款", "支付",
    "bank", "银行", "銀行", "alipay", "支付宝", "wallet", "钱包", "錢包", "approval", "审批", "審批", "consent"
  };
  static readonly string[] BadPrograms = new string[] {
    "tellurion.exe", "housemates.exe", "aionui.exe", "aionui plus.exe", "consent.exe"
  };

  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int v, int size);

  public static void Init() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
    SetProcessDPIAware();
  }

  static string HandleText(IntPtr h) { return unchecked((ulong)h.ToInt64()).ToString(); }

  static bool Cloaked(IntPtr h) {
    int cloaked;
    return DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0;
  }

  static string Title(IntPtr h) {
    var s = new StringBuilder(512);
    GetWindowText(h, s, s.Capacity);
    return s.ToString();
  }

  static string Program(int pid) {
    try { using (var p = Process.GetProcessById(pid)) return p.ProcessName + ".exe"; } catch { return ""; }
  }

  static bool Sensitive(string s) {
    if (string.IsNullOrEmpty(s)) return false;
    var lower = s.ToLowerInvariant();
    foreach (var word in SensitiveWords) if (lower.Contains(word)) return true;
    return false;
  }

  static bool BadProgram(string program) {
    if (string.IsNullOrEmpty(program)) return true;
    var p = program.Trim().ToLowerInvariant();
    foreach (var bad in BadPrograms) if (p == bad) return true;
    return Sensitive(p);
  }

  static bool ValidHwnd(string h) {
    if (string.IsNullOrEmpty(h) || h.Length > 20) return false;
    if (h[0] < '1' || h[0] > '9') return false;
    for (int i = 1; i < h.Length; i++) if (h[i] < '0' || h[i] > '9') return false;
    ulong value;
    return ulong.TryParse(h, out value) && value > 0;
  }

  static bool ParseKey(string key, out string hwnd, out int pid, out string stamp) {
    hwnd = stamp = "";
    pid = 0;
    if (string.IsNullOrEmpty(key)) return false;
    var parts = key.Split(':');
    if (parts.Length != 3 || !ValidHwnd(parts[0])) return false;
    hwnd = parts[0];
    stamp = parts[2];
    long ticks;
    return int.TryParse(parts[1], out pid) && pid > 0 && long.TryParse(stamp, out ticks) &&
      ticks > 0 && ticks <= DateTime.MaxValue.Ticks && ticks.ToString() == stamp;
  }

  static Dictionary<string,string> Scope(string[] allowed) {
    var set = new Dictionary<string,string>();
    if (allowed == null) return set;
    foreach (var item in allowed) {
      string h, stamp;
      int p;
      if (ParseKey(item, out h, out p, out stamp)) set.Add(h + ":" + p.ToString(),stamp);
    }
    return set;
  }

  /** Only allowed, recognised, titled, non-sensitive visible windows are inspected; no title is read before the scope check. */
  public static List<WinInfo> Windows(string[] allowed, int budgetMs) {
    var scope = Scope(allowed);
    var list = new List<WinInfo>();
    if (scope.Count == 0 || budgetMs <= 0) return list;
    var timer = Stopwatch.StartNew();
    EnumWindows((h, p) => {
      if (timer.ElapsedMilliseconds >= budgetMs) return false;
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true;
      if (Cloaked(h)) return true;
      int pid;
      GetWindowThreadProcessId(h, out pid);
      string hwnd = HandleText(h);
      string stamp;
      if (!scope.TryGetValue(hwnd + ":" + pid.ToString(),out stamp) || !ControlIdentity.Matches(h,pid,stamp)) return true;
      string program = Program(pid);
      if (BadProgram(program)) return true;
      string title = Title(h);
      if (string.IsNullOrWhiteSpace(title) || Sensitive(title)) return true;
      if (!ControlIdentity.Matches(h,pid,stamp)) return true;
      list.Add(new WinInfo { hwnd = hwnd, title = title, program = program, pid = pid, stamp = stamp, minimized = IsIconic(h) });
      return list.Count < 60;
    }, IntPtr.Zero);
    return list;
  }

  static string Role(ControlType t) {
    if (t == ControlType.Button || t == ControlType.SplitButton) return "button";
    if (t == ControlType.Hyperlink) return "link";
    if (t == ControlType.CheckBox) return "checkbox";
    if (t == ControlType.RadioButton) return "radio";
    if (t == ControlType.TabItem) return "tab";
    if (t == ControlType.MenuItem) return "menuitem";
    if (t == ControlType.ListItem) return "listitem";
    if (t == ControlType.TreeItem) return "treeitem";
    if (t == ControlType.Edit) return "textbox";
    if (t == ControlType.ComboBox) return "combobox";
    if (t == ControlType.Slider) return "slider";
    if (t == ControlType.DataItem) return "item";
    return null;
  }

  /** Named, enabled controls of one window within a time budget. Password fields are skipped and values are never read. */
  static List<Ctl> Controls(IntPtr h, int limit, int budgetMs) {
    var list = new List<Ctl>();
    int pid;
    if (!IsWindow(h) || GetWindowThreadProcessId(h,out pid)==0) return list;
    var timer = Stopwatch.StartNew();
    var cache = new CacheRequest();
    cache.Add(AutomationElement.ControlTypeProperty);
    cache.Add(AutomationElement.NameProperty);
    cache.Add(AutomationElement.BoundingRectangleProperty);
    cache.Add(AutomationElement.IsOffscreenProperty);
    cache.Add(AutomationElement.IsEnabledProperty);
    cache.Add(AutomationElement.IsPasswordProperty);
    cache.TreeFilter = Automation.ControlViewCondition;
    var walker = TreeWalker.ControlViewWalker;
    AutomationElement root;
    using (cache.Activate()) root = AutomationElement.FromHandle(h);
    var stack = new Stack<AutomationElement>();
    stack.Push(root);
    int visited = 0;
    while (stack.Count > 0 && list.Count < limit && visited < 4000 && timer.ElapsedMilliseconds < budgetMs) {
      var e = stack.Pop();
      visited++;
      try {
        var c = e.Cached;
        if (c.IsOffscreen && e != root) continue;
        if (c.IsPassword) continue;
        var role = Role(c.ControlType);
        var r = c.BoundingRectangle;
        if (role != null && c.IsEnabled && !r.IsEmpty && r.Width >= 2 && r.Height >= 2) {
          string label = null, runtime = null;
          if (role == "button" || role == "textbox") {
            try {
              label=UiaLocator.Label(e,pid,role);
              if (label!=null) runtime=UiaLocator.Runtime(e);
            } catch { label=null; runtime=null; }
          }
          string name = label ?? (role == "textbox" ? "" : (c.Name ?? "").Trim());
          if (name.Length > 80) name = name.Substring(0, 80);
          if (name.Length > 0 || role == "combobox")
            list.Add(new Ctl { role = role, name = name, runtime = runtime,
              x = (int)r.X, y = (int)r.Y, w = (int)r.Width, h = (int)r.Height });
        }
        var kids = new List<AutomationElement>();
        var k = walker.GetFirstChild(e, cache);
        while (k != null && kids.Count < 300) { kids.Add(k); k = walker.GetNextSibling(k, cache); }
        for (int i = kids.Count - 1; i >= 0; i--) stack.Push(kids[i]);
      } catch (ElementNotAvailableException) {
      } catch (InvalidOperationException) {
      }
    }
    return list;
  }

  /**
   * Checks scope, visibility, program and title before touching UIA, then re-checks identity and
   * title after reading controls so a recycled window handle can never be described.
   */
  public static LookResult Look(string target, string[] allowed, int limit, int budgetMs) {
    string targetHwnd, stamp, approved;
    int targetPid;
    if (!ParseKey(target, out targetHwnd, out targetPid, out stamp)) return null;
    var scope = Scope(allowed);
    if (!scope.TryGetValue(targetHwnd + ":" + targetPid.ToString(),out approved) || approved!=stamp) return null;
    ulong value;
    if (!ulong.TryParse(targetHwnd, out value) || value == 0) return null;
    var h = new IntPtr(unchecked((long)value));
    if (!IsWindow(h) || !IsWindowVisible(h) || Cloaked(h)) return null;
    int pid;
    GetWindowThreadProcessId(h, out pid);
    if (pid != targetPid || HandleText(h) != targetHwnd || !ControlIdentity.Matches(h,pid,stamp)) return null;
    string program = Program(pid);
    if (BadProgram(program)) return null;
    string title = Title(h);
    if (string.IsNullOrWhiteSpace(title) || Sensitive(title)) return null;
    List<Ctl> controls;
    try { controls = Controls(h, limit, budgetMs); } catch { return null; }
    if (!IsWindow(h) || !IsWindowVisible(h) || Cloaked(h)) return null;
    int pid2;
    GetWindowThreadProcessId(h, out pid2);
    if (pid2 != pid || HandleText(h) != targetHwnd) return null;
    if (!ControlIdentity.Matches(h,pid2,stamp)) return null;
    string program2 = Program(pid2);
    if (program2 != program) return null;
    string title2 = Title(h);
    if (string.IsNullOrWhiteSpace(title2) || title2 != title || Sensitive(title2)) return null;
    var result = new LookResult();
    if (!ControlIdentity.Matches(h,pid2,stamp)) return null;
    result.window = new WinInfo { hwnd = targetHwnd, title = title, program = program, pid = pid, stamp = stamp, minimized = IsIconic(h) };
    result.controls = controls;
    return result;
  }
}
'@
[Desk]::Init()
$wr.WriteLine('{"ready":true}')
while ($true) {
  $line = $rd.ReadLine()
  if ($null -eq $line) { break }
  $id = ''
  $fail = 'invalid'
  try {
    if ([Text.Encoding]::UTF8.GetByteCount($line) -gt 65536) { throw }
    $q = $line | ConvertFrom-Json
    if ($null -eq $q) { throw }
    $id = [string]$q.id
    if ([string]::IsNullOrEmpty($id)) { throw }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $deadline = [long]$q.deadline
    if ($deadline -le 0) { throw }
    if ($now -ge $deadline) { $fail = 'expired'; throw }
    $budget = [int]($deadline - $now)
    if ($budget -le 0) { $fail = 'expired'; throw }
    if ($budget -gt 3000) { $budget = 3000 }
    $allowed = New-Object System.Collections.Generic.List[string]
    foreach ($a in @($q.allowed)) {
      $h = [string]$a.hwnd
      $p = [int]$a.pid
      $u = [UInt64]0
      if ($h -notmatch '^[1-9][0-9]{0,19}$' -or (-not [UInt64]::TryParse($h, [ref]$u)) -or $p -le 0) { throw }
      $allowed.Add($h + ':' + $p + ':' + [string]$a.stamp)
    }
    if ($allowed.Count -eq 0) { $fail = 'denied'; throw }
    $scope = $allowed.ToArray()
    $r = @{}
    switch ($q.op) {
      'windows' {
        $r.windows = @([Desk]::Windows($scope, [Math]::Min(1500, $budget)).ToArray())
      }
      'look' {
        $t = $q.target
        $th = [string]$t.hwnd
        $tp = [int]$t.pid
        $u = [UInt64]0
        if ($th -notmatch '^[1-9][0-9]{0,19}$' -or (-not [UInt64]::TryParse($th, [ref]$u)) -or $tp -le 0) { throw }
        $key = $th + ':' + $tp + ':' + [string]$t.stamp
        $res = [Desk]::Look($key, $scope, 120, [Math]::Min(1500, $budget))
        if ($null -eq $res) { $fail = 'denied'; throw }
        $r.window = $res.window
        $r.controls = @($res.controls.ToArray())
      }
      default { throw }
    }
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $deadline) { $fail = 'expired'; throw }
    $r.id = $id
    $r.ok = $true
    $wr.WriteLine(($r | ConvertTo-Json -Compress -Depth 6))
  } catch {
    $wr.WriteLine((@{ id = $id; ok = $false; error = $fail } | ConvertTo-Json -Compress))
  }
}
`;

/** One visible top-level window as the helper reports it. `hwnd` is native identity and stays in the main process. */
export interface HelperWindow extends HelperIdentity {
  title: string;
  program: string;
  minimized: boolean;
}

/** One named control from the UIA tree. Values are never read or returned. */
export interface HelperControl {
  /** Private UIA locator, never sent to the model or persisted. */
  runtime?: string;
  role: string;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HelperLook {
  window: HelperWindow;
  controls: HelperControl[];
}

export const MAX_LINE_BYTES = 64 * 1024;
export const MAX_REQUEST_MS = 3000;

/** Base64 line for the fixed script, or undefined when it would exceed the 64 KiB line limit. */
export function helperScriptLine(script: string = WINDOWS_HELPER_SCRIPT): string | undefined {
  const line = `${Buffer.from(script, 'utf8').toString('base64')}\n`;
  return Buffer.byteLength(line, 'utf8') <= MAX_LINE_BYTES ? line : undefined;
}

const BLOCKED_PROGRAM = /^(?:tellurion|housemates|aionui|aionui plus|consent)\.exe$/i;
export const SENSITIVE_TEXT =
  /(?:user account control|使用者帳戶控制|用户账户控制|windows security|windows 安全性|password|passcode|密码|密碼|credential|payment|checkout|付款|支付|bank|银行|銀行|alipay|支付宝|wallet|钱包|錢包|approval|审批|審批|consent)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanText(value: string, max: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}

function integer(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : undefined;
}

function adaptWindow(raw: unknown): HelperWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const { hwnd, title, program, pid, stamp, minimized } = raw;
  const identity = readIdentity({hwnd,pid,stamp});
  if (!identity || typeof title !== 'string' || typeof program !== 'string' || typeof minimized !== 'boolean') return;
  return {
    ...identity,
    title: cleanText(title, 512),
    program: cleanText(program, 128),
    minimized,
  };
}

function adaptControl(raw: Record<string, unknown>): HelperControl | undefined {
  const role = raw.role;
  const name = raw.name;
  if (typeof role !== 'string' || typeof name !== 'string') return undefined;
  const x = integer(raw.x);
  const y = integer(raw.y);
  const w = integer(raw.w);
  const h = integer(raw.h);
  if (x === undefined || y === undefined || w === undefined || h === undefined) return undefined;
  const cleanRole = cleanText(role, 32);
  if (cleanRole.length === 0) return undefined;
  const cleanName = cleanText(name, 80);
  const runtime = typeof raw.runtime === 'string' && /^-?\d{1,10}(?:\.-?\d{1,10}){0,23}$/.test(raw.runtime) &&
    (role === 'button' || role === 'textbox') && cleanName === name && name.trim() !== '' &&
    [raw.x,raw.y,raw.w,raw.h].every(Number.isSafeInteger) ? raw.runtime : undefined;
  return { role: cleanRole, name: cleanName, x, y, w, h, ...(runtime ? {runtime} : {}) };
}

/** This app, its approval UI, UAC, password, payment and unrecognised windows are never described. */
export function isSensitiveWindow(window: Pick<HelperWindow, 'title' | 'program'>): boolean {
  if (window.program.trim().length === 0) return true;
  if (window.title.trim().length === 0) return true;
  if (BLOCKED_PROGRAM.test(window.program)) return true;
  if (SENSITIVE_TEXT.test(window.program) || SENSITIVE_TEXT.test(window.title)) return true;
  return false;
}

/**
 * Validate the helper's `windows` reply and keep only identities in scope (handle + pid + start ticks, so a
 * recycled handle is rejected), non-sensitive and non-empty. Returns undefined on a malformed reply.
 */
export function sanitizeWindows(
  raw: unknown,
  scope: ReadonlyMap<string, HelperIdentity>
): HelperWindow[] | undefined {
  if (!Array.isArray(raw) || raw.length > 200) return undefined;
  const out: HelperWindow[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const window = adaptWindow(item);
    if (!window) return undefined;
    if (!sameIdentity(scope.get(window.hwnd), window) || seen.has(window.hwnd)) continue;
    if (window.title.length === 0 || isSensitiveWindow(window)) continue;
    seen.add(window.hwnd);
    out.push(window);
    if (out.length >= 60) break;
  }
  return out;
}

/**
 * Validate the helper's `look` reply for the requested target identity (handle + pid) and scope.
 * Password controls are dropped and only whitelisted summary fields survive (no values).
 */
export function sanitizeLook(
  windowRaw: unknown,
  controlsRaw: unknown,
  target: HelperIdentity,
  scope: ReadonlyMap<string, HelperIdentity>
): HelperLook | undefined {
  const window = adaptWindow(windowRaw);
  if (!window) return undefined;
  if (!sameIdentity(window,target)) return undefined;
  if (!sameIdentity(scope.get(window.hwnd), window)) return undefined;
  if (!Array.isArray(controlsRaw) || controlsRaw.length > 400) return undefined;
  const controls: HelperControl[] = [];
  for (const item of controlsRaw) {
    if (!isRecord(item)) return undefined;
    if (item.password === true) continue;
    const control = adaptControl(item);
    if (!control) return undefined;
    controls.push(control);
    if (controls.length >= 200) break;
  }
  return { window, controls };
}
