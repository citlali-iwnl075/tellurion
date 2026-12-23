// S493: figures for the opened resource pill. Read-only, Windows only, and asked for only while the panel is open.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import type { ResourceAmount, SystemResourcesDetails } from '../shared/systemResources/types';

const SCRIPT = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$o=Get-CimInstance Win32_OperatingSystem
$d=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object Size | ForEach-Object { @{name=$_.DeviceID;free=$_.FreeSpace;total=$_.Size} })
$p=@(Get-Process | Group-Object ProcessName | ForEach-Object { @{name=$_.Name;bytes=($_.Group | Measure-Object PrivateMemorySize64 -Sum).Sum} } | Sort-Object { $_.bytes } -Descending | Select-Object -First 5)
@{memory=@{free=$o.FreePhysicalMemory*1024;total=$o.TotalVisibleMemorySize*1024};commit=@{free=$o.FreeVirtualMemory*1024;total=$o.TotalVirtualMemorySize*1024};disks=$d;processes=$p} | ConvertTo-Json -Depth 4 -Compress`;

const gb = (bytes: number) => Math.round((bytes / 1024 ** 3) * 10) / 10;

function amount(value: any): ResourceAmount | null {
  const free = value?.free, total = value?.total;
  if (!Number.isFinite(free) || !Number.isFinite(total) || free < 0 || total <= 0) return null;
  return { freeGb: gb(Math.min(free, total)), totalGb: gb(total) };
}

export function parseDetails(text: string): SystemResourcesDetails {
  const raw = JSON.parse(text);
  const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
  return {
    memory: amount(raw.memory),
    commit: amount(raw.commit),
    disks: list(raw.disks).flatMap((d) => {
      const size = amount(d);
      return size && /^[A-Z]:$/.test(d.name) ? [{ name: d.name, ...size }] : [];
    }),
    processes: list(raw.processes)
      .filter((p) => typeof p?.name === 'string' && Number.isFinite(p.bytes) && p.bytes > 0)
      .slice(0, 5)
      .map((p) => ({ name: p.name.slice(0, 80), gb: gb(p.bytes) })),
  };
}

function run(): Promise<string> {
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT],
      { windowsHide: true, timeout: 15000, maxBuffer: 256 * 1024, encoding: 'utf8' },
      (error, out) => (error ? reject(error) : resolve(out)));
  });
}

let pending: Promise<SystemResourcesDetails> | null = null;
/** Null where the figures cannot be read. Overlapping calls share one probe. */
export async function readSystemResourceDetails(probe = run, platform: string = process.platform) {
  if (platform !== 'win32') return null;
  pending ??= probe().then(parseDetails).finally(() => { pending = null; });
  return pending;
}
