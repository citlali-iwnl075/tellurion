// S350 手机扫码镜头选择（纯逻辑，方便测试）：
// Android 上 getUserMedia({facingMode:{ideal:'environment'}}) 只会挑第一个后镜头，有的手机第一个是长焦。
// 拿一次权限后用 enumerateDevices 列出的 videoinput 标签来挑主镜头，并给「换镜头」按钮提供后镜头清单。

export type LensOption = { deviceId: string; label: string };

export type DeviceInfoLike = { kind?: string; deviceId?: string; label?: string };

export type CameraChoice = { lens: LensOption | null; rear: LensOption[] };

const REAR = /back|rear|后|後|背面/i;
const NOT_MAIN = /tele|telephoto|长焦|長焦|zoom|ultra|wide|广角|廣角|macro|微距/i;
const CAMERA2 = /camera2\s*(\d+)/i;
const FACING_BACK = /facing\s+back/i;

/** 所有可用的视频输入设备（去重、去掉没有 deviceId 的）。kind 缺失时也当作候选。 */
export function videoInputOptions(devices: readonly DeviceInfoLike[] | null | undefined): LensOption[] {
  const list = Array.isArray(devices) ? devices : [];
  const seen = new Set<string>();
  const out: LensOption[] = [];
  for (const device of list) {
    if (!device || typeof device.deviceId !== 'string' || !device.deviceId) continue;
    if (device.kind && device.kind !== 'videoinput') continue;
    if (seen.has(device.deviceId)) continue;
    seen.add(device.deviceId);
    out.push({ deviceId: device.deviceId, label: typeof device.label === 'string' ? device.label : '' });
  }
  return out;
}

/** 后镜头：标签含 back／rear／后／背面 的 videoinput（label 为空时认不出任何后镜头，返回空数组）。 */
export function rearLensOptions(options: readonly LensOption[]): LensOption[] {
  return options.filter(lens => REAR.test(lens.label));
}

/** 从视频输入清单里挑主镜头；一个后镜头都认不出（label 为空）时退回第一个 videoinput。 */
export function chooseLens(devices: readonly DeviceInfoLike[] | null | undefined): CameraChoice {
  const all = videoInputOptions(devices);
  const rear = rearLensOptions(all);
  return { lens: pickMainRearLens(rear.length ? rear : all), rear };
}

/**
 * 从后镜头里挑主镜头：
 * - 排除标签含 tele／telephoto／长焦／zoom／ultra／wide／广角／macro／微距 的；
 * - 有 camera2 N 的优先，编号最小的那个；其次是 ", facing back" 的第一个；
 * - 判断不出来就选第一个后镜头。
 */
export function pickMainRearLens(rearOptions: readonly LensOption[]): LensOption | null {
  if (!rearOptions.length) return null;
  const clean = rearOptions.filter(lens => !NOT_MAIN.test(lens.label));
  const pool = clean.length ? clean : rearOptions;
  const numbered = pool
    .map((lens, index) => ({ lens, index, number: camera2Number(lens.label) }))
    .filter(entry => entry.number !== null)
    .sort((a, b) => (a.number as number) - (b.number as number) || a.index - b.index);
  if (numbered.length) return numbered[0]!.lens;
  return pool.find(lens => FACING_BACK.test(lens.label)) ?? pool[0]!;
}

export function camera2Number(label: string): number | null {
  const match = CAMERA2.exec(label);
  return match ? Number(match[1]) : null;
}
