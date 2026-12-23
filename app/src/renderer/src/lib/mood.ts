import type { PartnerStatus, QuotaWindow } from '@/mock/data';

/**
 * #49 F5 角色状态动画：成员标签头像依额度与状态显示心情。
 * - 'sleeping' 打瞌睡：额度用完了（100%）且不在工作中；
 * - 'tired' 流汗：额度快用完了（≥90%），工作中也显示。
 * 资料过期（staleMinutes > 0）、按量计费或还没有数字时不显示。
 */
export type PartnerMood = 'sleeping' | 'tired';

export const MOOD_TIRED_AT = 90;
export const MOOD_SLEEPING_AT = 100;

export function partnerMood(status: PartnerStatus, quota: QuotaWindow | null | undefined): PartnerMood | null {
  if (!quota || quota.kind === 'metered' || quota.usedPercent === null) return null;
  if (quota.staleMinutes) return null;
  if (quota.usedPercent >= MOOD_SLEEPING_AT) return status === 'working' ? null : 'sleeping';
  if (quota.usedPercent >= MOOD_TIRED_AT) return 'tired';
  return null;
}
