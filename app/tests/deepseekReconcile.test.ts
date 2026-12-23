// S401: DeepSeek 余额对账纯函数（余额实际少了多少 vs Tellurion 按高峰/低谷价算出的金额）。
import { describe, expect, it } from 'vitest';
import {
  RECONCILE_ABS_CNY,
  RECONCILE_ABS_USD,
  RECONCILE_RATIO,
  reconcileDeepseekBalance,
  type BalancePoint,
} from '../src/renderer/src/lib/deepseekReconcile';
import type { FxTable } from '../src/renderer/src/lib/usage';

// 1 USD = 8 CNY，方便把门槛算成整数。
const FX: FxTable = { USD: 1, CNY: 8, TWD: 32, JPY: 150 };

const midnight = (day: number) => new Date(2026, 2, day, 0, 0, 0, 0).getTime();
const dayKey = (day: number) => `2026-03-${String(day).padStart(2, '0')}`;
const pt = (day: number, currency: string, total: number): BalancePoint => ({ at: midnight(day), currency, total });

describe('S401 DeepSeek 余额对账', () => {
  it('门槛常数是指定值：人民币 1 元、美元 0.2、比例 20%', () => {
    expect(RECONCILE_ABS_CNY).toBe(1);
    expect(RECONCILE_ABS_USD).toBe(0.2);
    expect(RECONCILE_RATIO).toBe(0.2);
  });

  it('正常扣款：余额减少与 Tellurion 计价一致（跨币种换算：计价 USD，余额 CNY）', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(12, 'CNY', 84)],
      records: [
        { day: dayKey(10), valueUsd: 1 },
        { day: dayKey(11), valueUsd: 1 },
      ],
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: midnight(10),
      until: midnight(12),
      decrease: 16,
      tellurion: 16,
      excess: 0,
      warn: false,
    });
  });

  it('余额减少明显多于 Tellurion 计价：超过门槛才提示「可能有用量在 Tellurion 外面」', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(12, 'CNY', 80)],
      records: [
        { day: dayKey(10), valueUsd: 1 },
        { day: dayKey(11), valueUsd: 0.8 },
      ],
      fx: FX,
    });
    expect(r).toMatchObject({ kind: 'compared', decrease: 20, tellurion: 14.4, excess: 5.6, warn: true });
  });

  it('Tellurion 算出比余额减少还多：不是「用量在外面」，不提示', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(12, 'CNY', 92)],
      records: [{ day: dayKey(10), valueUsd: 2 }],
      fx: FX,
    });
    expect(r).toMatchObject({ kind: 'compared', decrease: 8, tellurion: 16, excess: -8, warn: false });
  });

  it('差额刚好在门槛（人民币 1 元，且比例 100%）：不提示', () => {
    for (const decrease of [1, 1]) {
      const r = reconcileDeepseekBalance({
        snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 100 - decrease)],
        records: [],
        fx: FX,
      });
      expect(r).toMatchObject({ kind: 'compared', decrease, tellurion: 0, excess: RECONCILE_ABS_CNY, warn: false });
    }
    // 只多一点就提示
    const over = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 98.75)],
      records: [],
      fx: FX,
    });
    expect(over).toMatchObject({ kind: 'compared', excess: 1.25, warn: true });
  });

  it('差额刚好在 20% 比例门槛（2/10）：不提示；超过 20% 且超过 1 元才提示', () => {
    const atRatio = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 90)], // 少 10 CNY
      records: [{ day: dayKey(10), valueUsd: 1 }], // 算 8 CNY → 差 2 CNY = 20%
      fx: FX,
    });
    expect(atRatio).toMatchObject({ kind: 'compared', decrease: 10, tellurion: 8, excess: 2, warn: false });
    expect((atRatio as { excess: number }).excess / 10).toBe(RECONCILE_RATIO);

    const overRatio = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 90)],
      records: [{ day: dayKey(10), valueUsd: 0.9 }], // 算 7.2 CNY → 差 2.8 CNY = 28%
      fx: FX,
    });
    expect(overRatio).toMatchObject({ kind: 'compared', decrease: 10, tellurion: 7.2, excess: 2.8, warn: true });
  });

  it('美元余额用 0.2 美元当绝对门槛', () => {
    const atAbs = reconcileDeepseekBalance({
      snapshots: [pt(10, 'USD', 10), pt(11, 'USD', 9)], // 少 1 USD
      records: [{ day: dayKey(10), valueUsd: 0.8 }], // 差 0.2 = 门槛，且刚好 20%
      fx: FX,
    });
    expect(atAbs).toMatchObject({ kind: 'compared', currency: 'USD', decrease: 1, tellurion: 0.8, warn: false });
    expect((atAbs as { excess: number }).excess).toBeCloseTo(0.2, 10);

    const overAbsUnderRatio = reconcileDeepseekBalance({
      snapshots: [pt(10, 'USD', 10), pt(11, 'USD', 8)], // 少 2 USD
      records: [{ day: dayKey(10), valueUsd: 1.65 }], // 差 0.35 USD > 0.2，但 17.5% < 20%
      fx: FX,
    });
    expect(overAbsUnderRatio).toMatchObject({ kind: 'compared', decrease: 2, tellurion: 1.65, warn: false });
    expect((overAbsUnderRatio as { excess: number }).excess).toBeCloseTo(0.35, 10);

    const overBoth = reconcileDeepseekBalance({
      snapshots: [pt(10, 'USD', 10), pt(11, 'USD', 8)],
      records: [{ day: dayKey(10), valueUsd: 1.6 }], // 差 0.4 但刚好 20%
      fx: FX,
    });
    expect(overBoth).toMatchObject({ kind: 'compared', warn: false });
    expect((overBoth as { excess: number }).excess).toBeCloseTo(0.4, 10);

    const clearlyOver = reconcileDeepseekBalance({
      snapshots: [pt(10, 'USD', 10), pt(11, 'USD', 8)],
      records: [{ day: dayKey(10), valueUsd: 1.5 }], // 差 0.5 → 25%
      fx: FX,
    });
    expect(clearlyOver).toMatchObject({ kind: 'compared', decrease: 2, tellurion: 1.5, warn: true });
    expect((clearlyOver as { excess: number }).excess).toBeCloseTo(0.5, 10);
    expect(RECONCILE_ABS_USD).toBe(0.2);
  });

  it('余额变多当作充值：从那一刻重新起算', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 130)],
      records: [{ day: dayKey(10), valueUsd: 1 }],
      unpricedRows: [{ day: dayKey(10) }], // 充值优先，不管中间用量
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'recharge',
      currency: 'CNY',
      since: midnight(10),
      until: midnight(11),
      increase: 30,
    });

    // 充值后再往下掉：只从充值那笔算起，充值前的用量不算进来
    const after = reconcileDeepseekBalance({
      snapshots: [pt(9, 'CNY', 200), pt(10, 'CNY', 100), pt(11, 'CNY', 130), pt(12, 'CNY', 128)],
      records: [
        { day: dayKey(9), valueUsd: 10 }, // 在充值前，不该算
        { day: dayKey(11), valueUsd: 0.25 }, // 8 CNY / 4 = 2 CNY
      ],
      fx: FX,
    });
    expect(after).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: midnight(11),
      until: midnight(12),
      decrease: 2,
      tellurion: 2,
      excess: 0,
      warn: false,
    });
  });

  it('跨币种：前后两笔快照币种不同就回「还不能比」', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'USD', 10)],
      records: [{ day: dayKey(10), valueUsd: 1 }],
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'not-comparable',
      reason: 'currency-mismatch',
      currency: 'USD',
      previousCurrency: 'CNY',
      since: midnight(10),
      until: midnight(11),
    });
  });

  it('同一笔快照里同时有 CNY 和 USD 时挑余额较大的币种来比', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [
        { at: midnight(10), currency: 'CNY', total: 500 },
        { at: midnight(10), currency: 'USD', total: 2 },
        { at: midnight(11), currency: 'CNY', total: 492 },
        { at: midnight(11), currency: 'USD', total: 2 },
      ],
      records: [{ day: dayKey(10), valueUsd: 1 }], // 8 CNY
      fx: FX,
    });
    expect(r).toMatchObject({ kind: 'compared', currency: 'CNY', decrease: 8, tellurion: 8, warn: false });
  });

  it('快照不足：没有快照或只有一笔都回「还不能比」', () => {
    expect(reconcileDeepseekBalance({ snapshots: [], records: [], fx: FX })).toEqual({
      kind: 'not-comparable',
      reason: 'no-snapshots',
    });
    expect(reconcileDeepseekBalance({ snapshots: [pt(10, 'CNY', 100)], records: [], fx: FX })).toEqual({
      kind: 'not-comparable',
      reason: 'one-snapshot',
      currency: 'CNY',
    });
  });

  it('有未定价用量：回「还不能比」，并说有几笔', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(12, 'CNY', 80)],
      records: [{ day: dayKey(10), valueUsd: 1 }],
      unpricedRows: [{ day: dayKey(11) }, { day: dayKey(11) }, { day: dayKey(20) }], // 最后一笔不在时段内
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'not-comparable',
      reason: 'unpriced-usage',
      currency: 'CNY',
      since: midnight(10),
      until: midnight(12),
      unpriced: 2,
    });

    // 时段外的未定价用量不挡
    const ok = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(12, 'CNY', 84)],
      records: [{ day: dayKey(10), valueUsd: 2 }],
      unpricedRows: [{ day: dayKey(9) }, { day: dayKey(12) }],
      fx: FX,
    });
    expect(ok).toMatchObject({ kind: 'compared', warn: false });
  });

  it('只在时段内的日子算进来；跨过时段边界的当地日按整日计入', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 84)],
      records: [
        { day: dayKey(9), valueUsd: 5 }, // 时段外
        { day: dayKey(10), valueUsd: 1 }, // 时段内
        { day: dayKey(11), valueUsd: 5 }, // 时段外
      ],
      fx: FX,
    });
    expect(r).toMatchObject({ kind: 'compared', decrease: 16, tellurion: 8, excess: 8, warn: true });

    // 短短十分钟的窗口落在同一天里：还没跨过当地午夜，回「还不能比」，原因不是 one-snapshot
    const t0 = new Date(2026, 2, 10, 10, 0, 0, 0).getTime();
    const t1 = t0 + 10 * 60_000;
    const short = reconcileDeepseekBalance({
      snapshots: [
        { at: t0, currency: 'CNY', total: 100 },
        { at: t1, currency: 'CNY', total: 99 },
      ],
      records: [{ day: dayKey(10), valueUsd: 1 }],
      fx: FX,
    });
    expect(short).toEqual({
      kind: 'not-comparable',
      reason: 'same-day',
      currency: 'CNY',
      since: t0,
      until: t1,
    });

    // 跨过当地午夜（当天 23:50 → 隔天 00:10）就可以比；两端两天仍整日计入
    const late = new Date(2026, 2, 10, 23, 50, 0, 0).getTime();
    const earlyNext = new Date(2026, 2, 11, 0, 10, 0, 0).getTime();
    const across = reconcileDeepseekBalance({
      snapshots: [
        { at: late, currency: 'CNY', total: 100 },
        { at: earlyNext, currency: 'CNY', total: 99 },
      ],
      records: [{ day: dayKey(10), valueUsd: 1 }],
      fx: FX,
    });
    expect(across).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: late,
      until: earlyNext,
      decrease: 1,
      tellurion: 8,
      excess: -7,
      warn: false,
    });
  });

  it('最多往回比 30 天：更早的快照不当起点', () => {
    const feb = (d: number) => new Date(2026, 1, d, 0, 0, 0, 0).getTime();
    const mar = (d: number) => new Date(2026, 2, d, 0, 0, 0, 0).getTime();
    const r = reconcileDeepseekBalance({
      snapshots: [
        { at: feb(1), currency: 'CNY', total: 200 },
        { at: feb(20), currency: 'CNY', total: 100 },
        { at: mar(20), currency: 'CNY', total: 84 },
      ],
      records: [
        { day: '2026-02-01', valueUsd: 5 }, // 记录涵盖得到，但离终点超过 30 天，不算
        { day: '2026-02-19', valueUsd: 5 }, // 在起点（2/20）之前，不算
        { day: '2026-03-10', valueUsd: 1 },
        { day: '2026-03-19', valueUsd: 1 },
      ],
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: feb(20),
      until: mar(20),
      decrease: 16,
      tellurion: 16,
      excess: 0,
      warn: false,
    });
  });

  it('起点＝最近一次充值之后的第一笔同币种快照（不从最早一笔，也不只比最近两笔）', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(2, 'CNY', 200), pt(5, 'CNY', 500), pt(10, 'CNY', 490), pt(12, 'CNY', 480)],
      records: [
        { day: dayKey(2), valueUsd: 10 }, // 充值前，不算
        { day: dayKey(5), valueUsd: 0.125 }, // 1 CNY
        { day: dayKey(10), valueUsd: 0.625 }, // 5 CNY
        { day: dayKey(11), valueUsd: 0.625 }, // 5 CNY
      ],
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: midnight(5),
      until: midnight(12),
      decrease: 20,
      tellurion: 11,
      excess: 9,
      warn: true,
    });
  });

  it('中间换过币种：从换币种之后重新起算，不报 currency-mismatch', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(1, 'CNY', 100), pt(3, 'CNY', 80), pt(5, 'USD', 10), pt(8, 'USD', 8)],
      records: [
        { day: dayKey(1), valueUsd: 5 }, // 换币种前，不算
        { day: dayKey(5), valueUsd: 1 }, // 1 USD
        { day: dayKey(7), valueUsd: 1 }, // 1 USD
      ],
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'compared',
      currency: 'USD',
      since: midnight(5),
      until: midnight(8),
      decrease: 2,
      tellurion: 2,
      excess: 0,
      warn: false,
    });
  });

  it('用量记录涵盖不到 30 天：以记录能涵盖的最早日期为起点', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(1, 'CNY', 100), pt(5, 'CNY', 95), pt(12, 'CNY', 90), pt(15, 'CNY', 85)],
      records: [
        { day: dayKey(10), valueUsd: 1 }, // 记录最早只到 3/10
        { day: dayKey(13), valueUsd: 0.25 }, // 2 CNY
      ],
      recordsFrom: dayKey(10),
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: midnight(12),
      until: midnight(15),
      decrease: 5,
      tellurion: 2,
      excess: 3,
      warn: true,
    });
  });

  it('没给 recordsFrom 时，以用量记录里最早的当地日为准', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(1, 'CNY', 100), pt(8, 'CNY', 90), pt(15, 'CNY', 80)],
      records: [{ day: dayKey(8), valueUsd: 1 }], // 记录最早只到 3/8 → 起点从 3/8 那笔算
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'compared',
      currency: 'CNY',
      since: midnight(8),
      until: midnight(15),
      decrease: 10,
      tellurion: 8,
      excess: 2,
      warn: false,
    });
  });

  it('不认识的币种：回「还不能比」，不硬换算', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'EUR', 10), pt(11, 'EUR', 9)],
      records: [],
      fx: FX,
    });
    expect(r).toEqual({
      kind: 'not-comparable',
      reason: 'unsupported-currency',
      currency: 'EUR',
      since: midnight(10),
      until: midnight(11),
    });
  });

  it('快照档坏掉（读进来是空数组或有烂数据）：回「还不能比」，不抛错', () => {
    const bad = [
      { at: Number.NaN, currency: 'CNY', total: 5 },
      { at: midnight(10), currency: 'cny', total: 5 },
      { at: midnight(10), currency: 'CNY', total: Number.POSITIVE_INFINITY },
      { at: midnight(10), currency: 'CNY', total: -3 },
    ] as unknown as BalancePoint[];
    expect(reconcileDeepseekBalance({ snapshots: bad, records: [], fx: FX })).toEqual({
      kind: 'not-comparable',
      reason: 'no-snapshots',
    });
    // 两笔里坏掉一笔：只剩一笔有效快照
    expect(
      reconcileDeepseekBalance({
        snapshots: [{ at: midnight(9), currency: 'CNY', total: Number.NaN } as BalancePoint, pt(10, 'CNY', 100)],
        records: [],
        fx: FX,
      })
    ).toEqual({ kind: 'not-comparable', reason: 'one-snapshot', currency: 'CNY' });
  });

  it('余额减少为 0 且 Tellurion 有计价：不提示「外面有用量」', () => {
    const r = reconcileDeepseekBalance({
      snapshots: [pt(10, 'CNY', 100), pt(11, 'CNY', 100)],
      records: [{ day: dayKey(10), valueUsd: 2 }],
      fx: FX,
    });
    expect(r).toMatchObject({ kind: 'compared', decrease: 0, tellurion: 16, excess: -16, warn: false });
  });
});
