// S348: 团队栏「系统资源」面板的 IPC 契约（主进程取数，渲染端只读）。
// 每一项取不到都是 null（界面显示「—」），不报错。

/** 一次采样；百分比 0–100，保留一位小数。 */
export interface SystemResourcesSnapshot {
  /** 内存使用率 %（os.totalmem / os.freemem）。 */
  memoryPercent: number | null;
  /** CPU 使用率 %（os.cpus 两次采样差值）。 */
  cpuPercent: number | null;
  /** GPU 使用率 %（nvidia-smi）。 */
  gpuPercent: number | null;
  /** 显存使用率 %（nvidia-smi memory.used / memory.total，没回传总量就按 12 GB）。 */
  vramPercent: number | null;
  /** C 盘剩余空间（GB）。 */
  diskFreeGb: number | null;
}

export type SystemResourcesErrorCode = 'FORBIDDEN' | 'INVALID' | 'UNAVAILABLE';

export type SystemResourcesResult =
  | { ok: true; data: SystemResourcesSnapshot }
  | { ok: false; code: SystemResourcesErrorCode };

export interface SystemResourcesBridge {
  read(): Promise<SystemResourcesResult>;
}
