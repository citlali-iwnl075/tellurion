// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import {
  NVIDIA_SMI_ARGS,
  NVIDIA_TIMEOUT_MS,
  VRAM_FALLBACK_TOTAL_MIB,
  cpuPercentBetween,
  createSystemResourceSampler,
  memoryPercent,
  parseNvidiaSmi,
} from '../src/main/systemResources';

type Cpu = { times: { user: number; nice: number; sys: number; idle: number; irq: number } };

function cpu(busy: number, idle: number): Cpu {
  return { times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } };
}

describe('system resource helpers (S348)', () => {
  it('memoryPercent uses used/total and clamps bad numbers to null or 0–100', () => {
    expect(memoryPercent(100, 40)).toBe(60);
    expect(memoryPercent(3, 1)).toBe(66.7);
    expect(memoryPercent(100, 150)).toBe(0);
    expect(memoryPercent(100, -10)).toBe(100);
    expect(memoryPercent(0, 0)).toBeNull();
    expect(memoryPercent(-1, 0)).toBeNull();
    expect(memoryPercent(Number.NaN, 0)).toBeNull();
    expect(memoryPercent(100, Number.NaN)).toBeNull();
  });

  it('cpuPercentBetween uses idle vs total deltas across all cores', () => {
    const prev = [cpu(50, 900), cpu(100, 400)];
    const next = [cpu(80, 950), cpu(100, 450)];
    // busy delta 30+0=30, idle delta 50+50=100 → 130 total → 23.1% used
    expect(cpuPercentBetween(prev, next)).toBe(23.1);
    expect(cpuPercentBetween(prev, prev)).toBeNull();
    expect(cpuPercentBetween([], next)).toBeNull();
    // All time busy (idle unchanged) → 100%; idle only → 0%.
    expect(cpuPercentBetween([cpu(10, 10)], [cpu(110, 10)])).toBe(100);
    expect(cpuPercentBetween([cpu(10, 10)], [cpu(10, 110)])).toBe(0);
  });

  it('parseNvidiaSmi reads utilization / used / total, falling back to 12 GB when total is missing', () => {
    expect(parseNvidiaSmi('12, 1024, 12288\n')).toEqual({ gpuPercent: 12, vramPercent: 8.3 });
    expect(parseNvidiaSmi('5, 6144')).toEqual({ gpuPercent: 5, vramPercent: 50 });
    expect(VRAM_FALLBACK_TOTAL_MIB).toBe(12 * 1024);
    // First GPU line wins (multi-GPU output); decimals and CRLF tolerated.
    expect(parseNvidiaSmi('  37.5 , 3072 , 8192 \r\n99, 1, 1\r\n')).toEqual({ gpuPercent: 37.5, vramPercent: 37.5 });
    expect(parseNvidiaSmi('150, 99999, 1024')).toEqual({ gpuPercent: 100, vramPercent: 100 });
    expect(parseNvidiaSmi('')).toBeNull();
    expect(parseNvidiaSmi('   \n')).toBeNull();
    expect(parseNvidiaSmi('N/A, N/A, N/A')).toBeNull();
    expect(parseNvidiaSmi('5, N/A, 12288')).toEqual({ gpuPercent: 5, vramPercent: null });
  });

  it('sampler combines memory, CPU delta, nvidia-smi and C: free space (all injectable)', async () => {
    const samples: Cpu[][] = [
      [cpu(100, 900)], // baseline at creation
      [cpu(100, 900)], // first read: no time elapsed → null CPU
      [cpu(150, 950)], // second read: 50 busy / 100 total → 50%
    ];
    const calls: Array<{ file: string; args: readonly string[]; options: Record<string, unknown> }> = [];
    const execFile = vi.fn((file: string, args: readonly string[], options: object, cb: (e: Error | null, out: string) => void) => {
      calls.push({ file, args, options: options as Record<string, unknown> });
      cb(null, '34, 6144, 12288\r\n');
    });
    const statfs = vi.fn(async (_path: string) => ({ bsize: 1024, bavail: 2 * 1024 * 1024 })); // 2 GiB
    const sampler = createSystemResourceSampler({
      cpus: () => samples.shift() ?? [cpu(150, 950)],
      totalmem: () => 16 * 1024 ** 3,
      freemem: () => 8 * 1024 ** 3,
      execFile: execFile as never,
      statfs: statfs as never,
    });

    const first = await sampler.read();
    expect(first).toEqual({
      memoryPercent: 50,
      memoryFreeGb: 8,
      cpuPercent: null,
      gpuPercent: 34,
      vramPercent: 50,
      diskFreeGb: 2,
    });
    expect(calls[0]).toEqual({
      file: 'nvidia-smi',
      args: NVIDIA_SMI_ARGS,
      options: expect.objectContaining({ windowsHide: true, timeout: NVIDIA_TIMEOUT_MS }),
    });
    expect(NVIDIA_SMI_ARGS).toEqual([
      '--query-gpu=utilization.gpu,memory.used,memory.total',
      '--format=csv,noheader,nounits',
    ]);
    expect(NVIDIA_TIMEOUT_MS).toBe(2000);
    expect(statfs).toHaveBeenCalledWith('C:\\');

    const second = await sampler.read();
    expect(second.cpuPercent).toBe(50);
    expect(second.gpuPercent).toBe(34);
  });

  it('nvidia-smi failures / missing GPU / garbage output only null out GPU + VRAM', async () => {
    const base = {
      cpus: () => [cpu(1, 1)],
      totalmem: () => 100,
      freemem: () => 25,
      statfs: async () => ({ bsize: 1, bavail: 1024 ** 3 }),
    } as const;
    const failed = createSystemResourceSampler({
      ...base,
      execFile: ((_f: string, _a: readonly string[], _o: object, cb: (e: Error | null, out: string) => void) =>
        cb(new Error('nvidia-smi not found'), '')) as never,
    });
    expect(await failed.read()).toEqual({
      memoryPercent: 75,
      memoryFreeGb: 0,
      cpuPercent: null,
      gpuPercent: null,
      vramPercent: null,
      diskFreeGb: 1,
    });

    const threw = createSystemResourceSampler({
      ...base,
      execFile: (() => {
        throw new Error('spawn EACCES');
      }) as never,
    });
    expect((await threw.read()).gpuPercent).toBeNull();

    const garbage = createSystemResourceSampler({
      ...base,
      execFile: ((_f: string, _a: readonly string[], _o: object, cb: (e: Error | null, out: string) => void) =>
        cb(null, 'not, a, gpu')) as never,
    });
    expect(await garbage.read()).toMatchObject({ gpuPercent: null, vramPercent: null });
  });

  it('a broken os / statfs probe also degrades to null instead of throwing', async () => {
    const sampler = createSystemResourceSampler({
      cpus: () => {
        throw new Error('os broken');
      },
      totalmem: () => {
        throw new Error('os broken');
      },
      freemem: () => 0,
      execFile: ((_f: string, _a: readonly string[], _o: object, cb: (e: Error | null, out: string) => void) =>
        cb(null, '1, 1, 10')) as never,
      statfs: async () => {
        throw new Error('no statfs');
      },
    });
    await expect(sampler.read()).resolves.toEqual({
      memoryPercent: null,
      memoryFreeGb: null,
      cpuPercent: null,
      gpuPercent: 1,
      vramPercent: 10,
      diskFreeGb: null,
    });
  });

  it('default sampler (real os) returns the full snapshot shape without throwing', async () => {
    const sampler = createSystemResourceSampler();
    const snap = await sampler.read();
    expect(Object.keys(snap).sort()).toEqual(
      ['cpuPercent', 'diskFreeGb', 'gpuPercent', 'memoryFreeGb', 'memoryPercent', 'vramPercent'].sort()
    );
    expect(snap.memoryPercent === null || (snap.memoryPercent >= 0 && snap.memoryPercent <= 100)).toBe(true);
    expect(snap.cpuPercent === null || (snap.cpuPercent >= 0 && snap.cpuPercent <= 100)).toBe(true);
    expect(snap.gpuPercent === null || (snap.gpuPercent >= 0 && snap.gpuPercent <= 100)).toBe(true);
    expect(snap.vramPercent === null || (snap.vramPercent >= 0 && snap.vramPercent <= 100)).toBe(true);
    expect(snap.diskFreeGb === null || snap.diskFreeGb >= 0).toBe(true);
  });
});
