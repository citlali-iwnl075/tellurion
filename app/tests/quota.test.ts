// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { quotaOf, quotaWindowsOf } from '@/lib/partnerSettings';
import { createPulse, type Pulse } from '../src/main/petAsks';

const NOW = Date.UTC(2026, 11, 18, 3, 0);
const base = { kind: 'h5' as const, usedPercent: 34 };
const row = (over: Partial<{ partnerId: string; limitId: string; windowMinutes: number; usedPercent: number; resetsAt: number | null; observedAt: number }>) => ({
  partnerId: 'codex',
  limitId: 'codex',
  windowMinutes: 10080,
  usedPercent: 41.6,
  resetsAt: NOW + 86_400_000,
  observedAt: NOW - 60_000,
  ...over,
});

describe('quota shown on a partner card', () => {
  it('nothing observed: no number (never the sample)', () => {
    expect(quotaOf('codex', base, [], NOW)).toEqual({ kind: 'h5', usedPercent: null });
  });

  it('the 7-day window, rounded', () => {
    expect(quotaOf('codex', base, [row({})], NOW)).toEqual({ kind: 'week', usedPercent: 42 });
  });

  it('prefers the 5-hour window; other windows and other buckets are not used', () => {
    const rows = [row({}), row({ windowMinutes: 300, usedPercent: 80 }), row({ limitId: 'codex-other', windowMinutes: 300, usedPercent: 5 })];
    expect(quotaOf('codex', base, rows, NOW)).toEqual({ kind: 'h5', usedPercent: 80 });
    expect(quotaOf('codex', base, [row({ windowMinutes: 1440 })], NOW).usedPercent).toBeNull();
    expect(quotaOf('claude', base, [row({})], NOW).usedPercent).toBeNull();
  });

  it('past its reset time the old number is hidden', () => {
    expect(quotaOf('codex', base, [row({ resetsAt: NOW - 1 })], NOW).usedPercent).toBeNull();
  });

  it('expires unknown and hour-old readings in both card and team data, preserving real zero', () => {
    for (const observedAt of [NOW - 3600_000, NOW + 60_001, NaN, 0]) {
      const rows = [row({ observedAt })];
      expect(quotaOf('codex', base, rows, NOW).usedPercent).toBeNull();
      expect(quotaWindowsOf('codex', base, rows, NOW).week.usedPercent).toBeNull();
    }
    const rows = [row({ windowMinutes: 300, observedAt: NOW - 900_001 }), row({ usedPercent: 0, observedAt: NOW - 900_000 })];
    expect(quotaOf('codex', base, rows, NOW)).toEqual({ kind: 'week', usedPercent: 0 });
    expect(quotaWindowsOf('codex', base, rows, NOW).h5.staleMinutes).toBe(15);
  });

  it('older than 15 minutes is marked with its age', () => {
    expect(quotaOf('codex', base, [row({ observedAt: NOW - 20 * 60_000 })], NOW)).toEqual({ kind: 'week', usedPercent: 42, staleMinutes: 20 });
  });
});

describe('pulse carries the quota rows', () => {
  afterEach(() => vi.useRealTimers());

  it('reads /v1/quota with the pulse, rereads on quotaChanged, and keeps the last rows if a read fails', async () => {
    vi.useFakeTimers();
    let rows = [row({})];
    let quotaFails = false;
    const request = async (path: string) => {
      if (path === '/v1/channels') return { seq: 1, items: [] };
      if (path === '/v1/quota') {
        if (quotaFails) throw new Error('busy');
        return { seq: 1, items: rows };
      }
      throw new Error(path);
    };
    const sent: Pulse[] = [];
    const p = createPulse({ request: () => request, send: (x) => sent.push(x) });
    p.schedule(0);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.at(-1)?.quota).toEqual(rows);
    rows = [row({ usedPercent: 60 })];
    p.onEvent({ kind: 'quotaChanged', channelId: null, partnerId: 'codex' } as never);
    await vi.advanceTimersByTimeAsync(400);
    expect(sent.at(-1)?.quota[0]?.usedPercent).toBe(60);
    quotaFails = true;
    p.onEvent({ kind: 'quotaChanged', channelId: null, partnerId: 'codex' } as never);
    await vi.advanceTimersByTimeAsync(400);
    expect(p.current()?.quota[0]?.usedPercent).toBe(60);
    p.stop();
  });
});
