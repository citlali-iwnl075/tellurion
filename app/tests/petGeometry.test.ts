import { describe, expect, it } from 'vitest';
import { dockInArea, fitInArea } from '../src/main/petGeometry';

const area = { x: 0, y: 0, width: 1280, height: 720 };

describe('docking a capsule', () => {
  it.each([[-1226, 182], [-1226, 450], [-1, 182], [-1, 705]])('keeps the capsule at %d, %d on a negative-coordinate monitor', (right, bottom) => {
    const display = { ...area, x: -1280 };
    const start = dockInArea({ right, bottom }, 54, 180, 180, display);
    const open = dockInArea({ right, bottom }, 350, 512, 180, display);
    expect(open.bounds.y + open.dock.top).toBe(start.bounds.y);
    expect(open.dock.left).toBe(right < -640);
    expect(open.bounds.x + (open.dock.left ? 0 : open.bounds.width - 54)).toBe(start.bounds.x);
    expect(open.bounds.y).toBeGreaterThanOrEqual(0);
    expect(open.bounds.y + open.bounds.height).toBeLessThanOrEqual(720);
  });
});

describe('fitInArea', () => {
  it('opens up and to the left from the corner when there is room', () => {
    expect(fitInArea({ right: 1256, bottom: 696 }, 284, 380, area)).toEqual({ x: 972, y: 316, width: 284, height: 380 });
  });

  it('keeps the whole panel on screen when the corner sits near the top-left (龙娘 review case)', () => {
    // Corner at (100, 100), panel 284×380 would start at (-184, -280).
    expect(fitInArea({ right: 100, bottom: 100 }, 284, 380, area)).toEqual({ x: 0, y: 0, width: 284, height: 380 });
  });

  it('pulls a window dropped past the right and bottom edges back in', () => {
    expect(fitInArea({ right: 1400, bottom: 900 }, 96, 96, area)).toEqual({ x: 1184, y: 624, width: 96, height: 96 });
  });

  it('works on a second monitor with a negative origin', () => {
    const left = { x: -1920, y: 0, width: 1920, height: 1040 };
    expect(fitInArea({ right: -1800, bottom: 200 }, 284, 380, left)).toEqual({ x: -1920, y: 0, width: 284, height: 380 });
  });
});
