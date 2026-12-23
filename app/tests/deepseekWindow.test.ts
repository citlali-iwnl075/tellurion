// T4: DeepSeek 高峰／低谷窗口。时间是北京时间（UTC+8），传进 deepseekWindow 前换成 UTC 的 Date。
import { describe, expect, it } from 'vitest';
import { deepseekWindow } from '@/lib/deepseekWindow';

/** 2026-12-16 的北京时间 HH:MM → UTC 的 Date。 */
function beijing(hour: number, minute: number): Date {
  return new Date(Date.UTC(2026, 11, 16, hour - 8, minute));
}

describe('deepseekWindow：高峰／低谷', () => {
  const cases: Array<{ label: string; hour: number; minute: number; peak: boolean; minutesToSwitch?: number }> = [
    { label: '08:59 是低谷，还有 1 分转高峰', hour: 8, minute: 59, peak: false, minutesToSwitch: 1 },
    { label: '09:00 是高峰', hour: 9, minute: 0, peak: true },
    { label: '11:59 是高峰', hour: 11, minute: 59, peak: true },
    { label: '12:00 是低谷，还有 120 分转高峰', hour: 12, minute: 0, peak: false, minutesToSwitch: 120 },
    { label: '18:00 是低谷', hour: 18, minute: 0, peak: false },
    { label: '00:53 是低谷，还有 487 分转高峰', hour: 0, minute: 53, peak: false, minutesToSwitch: 487 },
  ];

  for (const c of cases) {
    it(c.label, () => {
      const state = deepseekWindow(beijing(c.hour, c.minute));
      expect(state.peak).toBe(c.peak);
      if (c.minutesToSwitch !== undefined) {
        expect(state.minutesToSwitch).toBe(c.minutesToSwitch);
      }
    });
  }

  it('测试用的 Date 确实是 UTC 时间（北京时间减 8 小时）', () => {
    expect(beijing(9, 0).toISOString()).toBe('2026-12-16T01:00:00.000Z');
    expect(beijing(0, 53).toISOString()).toBe('2026-12-15T16:53:00.000Z');
  });
});

describe('deepseekWindow：周末', () => {
  it('周六 10:00（北京）是低谷，要到周一 09:00 才转高峰', () => {
    const sat = new Date(Date.UTC(2026, 11, 19, 10 - 8, 0)); // 2026-12-19 是周六
    expect(deepseekWindow(sat)).toEqual({ peak: false, minutesToSwitch: 47 * 60 });
  });
});
