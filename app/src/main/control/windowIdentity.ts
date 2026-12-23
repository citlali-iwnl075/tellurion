// Native IDs never cross the model boundary. A Windows handle and PID can
// both be recycled. Keep the exact .NET UTC start ticks as a decimal string.
export interface HelperIdentity {
  hwnd: string;
  pid: number;
  stamp: string;
}

export const validHandle = (v: unknown): v is string =>
  typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v) && BigInt(v) <= 18446744073709551615n;

export function readIdentity(raw: unknown): HelperIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const keys = Object.keys(raw);
  if (keys.length !== 3 || !keys.includes('hwnd') || !keys.includes('pid') || !keys.includes('stamp')) return;
  const { hwnd, pid, stamp } = raw as Record<string, unknown>;
  if (!validHandle(hwnd) || typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 || pid > 2147483647 ||
      typeof stamp !== 'string' || !/^[1-9]\d{0,18}$/.test(stamp) || BigInt(stamp) > 3155378975999999999n) return;
  return Object.freeze({ hwnd, pid, stamp });
}

export function sameIdentity(a: HelperIdentity | undefined, b: HelperIdentity): boolean {
  return !!a && a.hwnd === b.hwnd && a.pid === b.pid && a.stamp === b.stamp;
}

// Shared by the read-only UIA helper, the input guard, and the final native
// check. Never trust a Process object cached when the user picked the window.
export const WINDOWS_IDENTITY = String.raw`
public static class ControlIdentity {
  [System.Runtime.InteropServices.DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(System.IntPtr hwnd, out int pid);
  public static bool Matches(System.IntPtr hwnd, int pid, string stamp) {
    int actual;
    if (pid<=0 || hwnd==System.IntPtr.Zero || GetWindowThreadProcessId(hwnd,out actual)==0 || actual!=pid) return false;
    try {
      using (var p=System.Diagnostics.Process.GetProcessById(pid)) {
        return p.StartTime.ToUniversalTime().Ticks.ToString(System.Globalization.CultureInfo.InvariantCulture)==stamp &&
          !p.HasExited && GetWindowThreadProcessId(hwnd,out actual)!=0 && actual==pid;
      }
    } catch { return false; }
  }
}
`;
