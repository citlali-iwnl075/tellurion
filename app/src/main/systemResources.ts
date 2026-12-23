/**
 * S348: system resource sampler for the team sidebar「系统资源」panel.
 *
 * Main process only. Every value is optional: anything that cannot be read is
 * reported as `null` (the renderer shows「—」) and never throws.
 *  - memory: os.totalmem / os.freemem
 *  - CPU:    os.cpus() snapshot delta against the previous sample
 *  - GPU:    `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total
 *            --format=csv,noheader,nounits` (execFile, windowsHide, 2s timeout).
 *            No NVIDIA tool / no GPU → null. VRAM falls back to a 12 GB total
 *            when nvidia-smi does not report memory.total; otherwise the real
 *            total is used.
 *  - disk:   free space on C: via fs.statfs.
 */
import { execFile as nodeExecFile } from 'node:child_process';
import { statfs as nodeStatfs } from 'node:fs/promises';
import * as nodeOs from 'node:os';
import type { SystemResourcesSnapshot } from '../shared/systemResources/types';

/** VRAM total used when nvidia-smi does not report memory.total (12 GB). */
export const VRAM_FALLBACK_TOTAL_MIB = 12 * 1024;
export const NVIDIA_TIMEOUT_MS = 2000;
const NVIDIA_MAX_BUFFER = 64 * 1024;
export const NVIDIA_SMI_ARGS = [
  '--query-gpu=utilization.gpu,memory.used,memory.total',
  '--format=csv,noheader,nounits',
] as const;

export type CpuInfo = Pick<nodeOs.CpuInfo, 'times'>;

export interface ExecFileOptions {
  windowsHide?: boolean;
  timeout?: number;
  maxBuffer?: number;
}

/** Callback-style execFile seam (defaults to node:child_process.execFile). */
export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
  callback: (error: Error | null, stdout: string) => void
) => unknown;

export interface StatfsResult {
  bsize: number | bigint;
  bavail: number | bigint;
}

export interface SystemResourceSamplerOptions {
  platform?: NodeJS.Platform;
  cpus?: () => readonly CpuInfo[];
  totalmem?: () => number;
  freemem?: () => number;
  execFile?: ExecFileFn;
  statfs?: (path: string) => Promise<StatfsResult>;
}

export interface SystemResourceSampler {
  read(): Promise<SystemResourcesSnapshot>;
}

export interface GpuSample {
  gpuPercent: number;
  vramPercent: number | null;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

/** Used memory percentage from byte totals; null when totals are unusable. */
export function memoryPercent(totalBytes: number, freeBytes: number): number | null {
  if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) return null;
  const used = Math.min(Math.max(totalBytes - freeBytes, 0), totalBytes);
  return round1(clampPercent((used / totalBytes) * 100));
}

function cpuTimes(cpus: readonly CpuInfo[]): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = cpu?.times;
    if (!t) continue;
    const sum = t.user + t.nice + t.sys + t.idle + t.irq;
    if (!Number.isFinite(sum)) continue;
    idle += t.idle;
    total += sum;
  }
  return { idle, total };
}

/** CPU used percentage between two os.cpus() snapshots; null if no time elapsed. */
export function cpuPercentBetween(prev: readonly CpuInfo[], next: readonly CpuInfo[]): number | null {
  if (!prev || !next || prev.length === 0 || next.length === 0) return null;
  const a = cpuTimes(prev);
  const b = cpuTimes(next);
  const totalDelta = b.total - a.total;
  if (!(totalDelta > 0)) return null;
  const idleDelta = Math.max(b.idle - a.idle, 0);
  const used = totalDelta - idleDelta;
  return round1(clampPercent((used / totalDelta) * 100));
}

/**
 * Parses `nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total
 * --format=csv,noheader,nounits`. Takes the first GPU line. `memory.total` is
 * optional (older/odd outputs) and falls back to 12 GB.
 */
export function parseNvidiaSmi(stdout: string): GpuSample | null {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .find((entry) => entry.trim().length > 0);
  if (!line) return null;
  const parts = line.split(',').map((entry) => entry.trim());
  const util = Number(parts[0]);
  if (!Number.isFinite(util) || util < 0) return null;
  const usedRaw = parts.length > 1 ? Number(parts[1]) : Number.NaN;
  const totalRaw = parts.length > 2 ? Number(parts[2]) : Number.NaN;
  const total = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : VRAM_FALLBACK_TOTAL_MIB;
  const vramPercent =
    Number.isFinite(usedRaw) && usedRaw >= 0 ? round1(clampPercent((usedRaw / total) * 100)) : null;
  return { gpuPercent: round1(clampPercent(util)), vramPercent };
}

function runNvidiaSmi(execFile: ExecFileFn): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      execFile(
        'nvidia-smi',
        NVIDIA_SMI_ARGS,
        { windowsHide: true, timeout: NVIDIA_TIMEOUT_MS, maxBuffer: NVIDIA_MAX_BUFFER },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(String(stdout ?? ''));
        }
      );
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function readDiskFreeGb(platform: NodeJS.Platform, statfs: (path: string) => Promise<StatfsResult>): Promise<number | null> {
  try {
    const stats = await statfs(platform === 'darwin' ? nodeOs.homedir() : 'C:\\');
    const avail = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(avail) || avail < 0) return null;
    return round1(avail / 1024 ** 3);
  } catch {
    return null;
  }
}

/**
 * Creates a sampler that remembers the previous os.cpus() snapshot so each
 * read returns the CPU usage of the interval since the last read (the first
 * read measures from sampler creation).
 */
export function createSystemResourceSampler(options: SystemResourceSamplerOptions = {}): SystemResourceSampler {
  const cpus = options.cpus ?? (() => nodeOs.cpus());
  const totalmem = options.totalmem ?? (() => nodeOs.totalmem());
  const freemem = options.freemem ?? (() => nodeOs.freemem());
  const execFile = options.execFile ?? (nodeExecFile as unknown as ExecFileFn);
  const statfs =
    options.statfs ?? ((path: string) => nodeStatfs(path) as unknown as Promise<StatfsResult>);

  const safeCpus = (): readonly CpuInfo[] | null => {
    try {
      const value = cpus();
      return Array.isArray(value) && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  };

  let previous = safeCpus();

  const readGpu = async (): Promise<GpuSample | null> => {
    try {
      return parseNvidiaSmi(await runNvidiaSmi(execFile));
    } catch {
      return null;
    }
  };

  const readFreeGb = (): number | null => {
    try {
      const free = freemem();
      return totalmem() > 0 && Number.isFinite(free) && free >= 0 ? round1(free / 1024 ** 3) : null;
    } catch {
      return null;
    }
  };

  const readMemory = (): number | null => {
    try {
      return memoryPercent(totalmem(), freemem());
    } catch {
      return null;
    }
  };

  return {
    async read(): Promise<SystemResourcesSnapshot> {
      const next = safeCpus();
      let cpuPercent: number | null = null;
      if (next && previous) cpuPercent = cpuPercentBetween(previous, next);
      if (next) previous = next;

      const memory = readMemory();
      const platform = options.platform ?? process.platform;
      const gpu = platform === 'darwin' ? null : await readGpu();
      const diskFreeGb = await readDiskFreeGb(platform, statfs);
      return {
        memoryPercent: memory,
        memoryFreeGb: readFreeGb(),
        cpuPercent,
        gpuPercent: gpu ? gpu.gpuPercent : null,
        vramPercent: gpu ? gpu.vramPercent : null,
        diskFreeGb,
      };
    },
  };
}
