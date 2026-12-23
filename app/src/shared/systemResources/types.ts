// S348: 团队栏「系统资源」面板的 IPC 契约（主进程取数，渲染端只读）。
// 每一项取不到都是 null（界面显示「—」），不报错。

/** 一次采样；百分比 0–100，保留一位小数。 */
export interface SystemResourcesSnapshot {
  /** 内存使用率 %（os.totalmem / os.freemem）。 */
  memoryPercent: number | null;
  /** 可用的物理内存（GB）。 */
  memoryFreeGb: number | null;
  /** CPU 使用率 %（os.cpus 两次采样差值）。 */
  cpuPercent: number | null;
  /** GPU 使用率 %（nvidia-smi）。 */
  gpuPercent: number | null;
  /** 显存使用率 %（nvidia-smi memory.used / memory.total，没回传总量就按 12 GB）。 */
  vramPercent: number | null;
  /** C 盘剩余空间（GB）。 */
  diskFreeGb: number | null;
}

/** 可用／总计，单位 GB。 */
export interface ResourceAmount { freeGb: number; totalGb: number }

/** 小条展开后才读的明细（仅 Windows）。 */
export interface SystemResourcesDetails {
  /** 物理内存。 */
  memory: ResourceAmount | null;
  /** 提交内存：物理内存加分页文件，用完后程序会开不起来。 */
  commit: ResourceAmount | null;
  /** 本机固定硬盘。 */
  disks: Array<ResourceAmount & { name: string }>;
  /** 专用内存占用最多的程序，同名的合在一起。 */
  processes: Array<{ name: string; gb: number }>;
}

export type SystemResourcesDetailsResult =
  | { ok: true; data: SystemResourcesDetails }
  | { ok: false; code: SystemResourcesErrorCode };

export type SystemResourcesErrorCode = 'FORBIDDEN' | 'INVALID' | 'UNAVAILABLE';

export type SystemResourcesResult =
  | { ok: true; data: SystemResourcesSnapshot }
  | { ok: false; code: SystemResourcesErrorCode };

export interface SystemResourcesBridge {
  read(): Promise<SystemResourcesResult>;
  /** 旧版预载没有这一项。 */
  details?(): Promise<SystemResourcesDetailsResult>;
}
