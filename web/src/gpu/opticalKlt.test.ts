// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import {
  CpuOpticalKlt,
  FB_MAX,
  GRID_COLS,
  GRID_ROWS,
  MAX_POINTS,
  buildGlareMask,
  computePyramidDims,
  computeTrackedDimensions,
  filterForwardBackward,
  replenishPoints,
  type CornerCandidate,
} from './opticalKlt';

function makeTexturedFrame(w: number, h: number, shiftX: number, shiftY: number): Uint8Array {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const sy = y - shiftY;
    for (let x = 0; x < w; x += 1) {
      const sx = x - shiftX;
      // Rich multi-frequency smooth 2D texture with strong corners everywhere (and no saturation).
      const v =
        120 +
        38 * Math.sin(sx * 0.21) * Math.cos(sy * 0.19) +
        32 * Math.cos(sx * 0.11 + sy * 0.17) * Math.sin(sx * 0.08 - sy * 0.13) +
        24 * Math.sin((sx * 0.31 + sy * 0.27) * 0.9) * Math.cos((sx * 0.23 - sy * 0.29) * 0.9);
      out[y * w + x] = Math.max(0, Math.min(240, Math.round(v)));
    }
  }
  return out;
}

describe('computeTrackedDimensions', () => {
  it('downscales 4K and 1080p to maxWidth=960 with even aspect-preserving dimensions', () => {
    expect(computeTrackedDimensions(3840, 2160, 960)).toEqual({ width: 960, height: 540 });
    expect(computeTrackedDimensions(1920, 1080, 960)).toEqual({ width: 960, height: 540 });
    expect(computeTrackedDimensions(2704, 1520, 960)).toEqual({ width: 960, height: 540 });
  });

  it('preserves smaller videos while enforcing even dimensions', () => {
    expect(computeTrackedDimensions(640, 480, 960)).toEqual({ width: 640, height: 480 });
    expect(computeTrackedDimensions(641, 361, 960)).toEqual({ width: 640, height: 360 });
  });

  it('handles portrait and custom maxWidth cleanly', () => {
    const portrait = computeTrackedDimensions(2160, 3840, 960);
    expect(portrait.width).toBe(960);
    expect(portrait.width % 2).toBe(0);
    expect(portrait.height % 2).toBe(0);
    expect(portrait.height).toBe(1706);
  });
});

describe('computePyramidDims', () => {
  it('matches OpenCV ceil-halving pyrDown dimensions for 960x540 (levels=3)', () => {
    expect(computePyramidDims(960, 540, 3)).toEqual([
      { w: 960, h: 540 },
      { w: 480, h: 270 },
      { w: 240, h: 135 },
      { w: 120, h: 68 },
    ]);
  });

  it('stops before a level becomes as small as the 21x21 KLT window', () => {
    expect(computePyramidDims(80, 60, 3)).toEqual([
      { w: 80, h: 60 },
      { w: 40, h: 30 },
    ]);
  });
});

describe('buildGlareMask', () => {
  it('dilates compact saturated blobs >= 249 and ignores small glints and large flat walls', () => {
    const w = 960;
    const h = 540;
    const luma = new Uint8Array(w * h).fill(100);

    // Draw a compact sun disc of radius 10 at (200, 150) with value 255 (area ~314 >= 30).
    for (let y = 135; y <= 165; y += 1) {
      for (let x = 185; x <= 215; x += 1) {
        if ((x - 200) * (x - 200) + (y - 150) * (y - 150) <= 100) {
          luma[y * w + x] = 255;
        }
      }
    }

    // Draw a tiny 2x2 glint at (700, 300) (area 4 < 30 -> should NOT be masked).
    luma[300 * w + 700] = 255;
    luma[300 * w + 701] = 255;
    luma[301 * w + 700] = 255;
    luma[301 * w + 701] = 255;

    // Draw a huge white wall (250x250, radius 125 > 960/12=80 -> should NOT be masked).
    for (let y = 260; y < 510; y += 1) {
      luma.fill(255, y * w + 50, y * w + 300);
    }

    const mask = buildGlareMask(luma, w, h);

    // Sun center and dilated ring (radius ~25 px around 200,150) must be masked.
    expect(mask[150 * w + 200]).toBe(1);
    expect(mask[150 * w + 220]).toBe(1);
    // Far outside the dilated sun disc must be unmasked.
    expect(mask[150 * w + 240]).toBe(0);
    // Small glint must NOT be masked.
    expect(mask[300 * w + 700]).toBe(0);
    // Huge white wall must NOT be masked.
    expect(mask[400 * w + 150]).toBe(0);
  });
});

describe('replenishPoints', () => {
  it('balances selections across the 6x4 grid, enforces minDist & glare avoidance, and assigns monotonic u32 IDs', () => {
    const w = 480;
    const h = 360;
    const minDist = 10;
    const candidates: CornerCandidate[] = [];

    // Populate strong candidates in cell (0,0) and moderate (still well above noise floor) in all 24 cells.
    for (let r = 0; r < GRID_ROWS; r += 1) {
      const y0 = Math.trunc((h * r) / GRID_ROWS);
      const y1 = Math.trunc((h * (r + 1)) / GRID_ROWS);
      for (let c = 0; c < GRID_COLS; c += 1) {
        const x0 = Math.trunc((w * c) / GRID_COLS);
        const x1 = Math.trunc((w * (c + 1)) / GRID_COLS);
        const baseStrength = r === 0 && c === 0 ? 1.0 : 0.05;
        for (let y = y0 + 5; y < y1 - 5; y += 6) {
          for (let x = x0 + 5; x < x1 - 5; x += 6) {
            candidates.push({
              x,
              y,
              strength: baseStrength + ((x * 7 + y * 13) % 100) * 1e-5,
            });
          }
        }
      }
    }

    // Glare mask covering cell (2, 1).
    const glareMask = new Uint8Array(w * h);
    const gx0 = Math.trunc((w * 1) / GRID_COLS);
    const gx1 = Math.trunc((w * 2) / GRID_COLS);
    const gy0 = Math.trunc((h * 2) / GRID_ROWS);
    const gy1 = Math.trunc((h * 3) / GRID_ROWS);
    for (let y = gy0; y < gy1; y += 1) {
      glareMask.fill(1, y * w + gx0, y * w + gx1);
    }

    const noiseSamples = new Float32Array(100).fill(1e-4);
    const existingPoints: Array<[number, number]> = [[20, 20]];
    const existingIds = [42];

    const res = replenishPoints({
      width: w,
      height: h,
      existingPoints,
      existingIds,
      nextId: 100,
      candidates,
      noiseSamples,
      glareMask,
      maxPoints: 240,
      minDist,
    });

    expect(res.points.length).toBeLessThanOrEqual(240);
    expect(res.points.length).toBeGreaterThan(150);
    expect(res.ids.length).toBe(res.points.length);
    expect(res.added).toBe(res.points.length - 1);
    expect(res.nextId).toBe(100 + res.added);

    // Check monotonic IDs after existing point.
    expect(res.ids[0]).toBe(42);
    for (let i = 1; i < res.ids.length; i += 1) {
      expect(res.ids[i]).toBe(100 + i - 1);
    }

    // Check every newly added point avoids glare mask and obeys minDist against all points.
    for (let i = 1; i < res.points.length; i += 1) {
      const [px, py] = res.points[i];
      expect(glareMask[py * w + px]).toBe(0);
      for (let j = 0; j < i; j += 1) {
        const [qx, qy] = res.points[j];
        expect(Math.hypot(px - qx, py - qy)).toBeGreaterThanOrEqual(minDist - 1e-6);
      }
    }

    // Verify points were distributed across non-glare grid cells (not monopolized by cell 0,0).
    const populatedCells = new Set<number>();
    for (const [px, py] of res.points) {
      const c = Math.min(GRID_COLS - 1, Math.floor((px * GRID_COLS) / w));
      const r = Math.min(GRID_ROWS - 1, Math.floor((py * GRID_ROWS) / h));
      populatedCells.add(r * GRID_COLS + c);
    }
    expect(populatedCells.size).toBe(GRID_ROWS * GRID_COLS - 1);
  });

  it('caps total tracks at MAX_POINTS', () => {
    const w = 320;
    const h = 240;
    const candidates: CornerCandidate[] = [];
    for (let y = 4; y < h - 4; y += 5) {
      for (let x = 4; x < w - 4; x += 5) {
        candidates.push({ x, y, strength: 0.5 });
      }
    }
    const noiseSamples = new Float32Array(32).fill(1e-4);
    const res = replenishPoints({
      width: w,
      height: h,
      existingPoints: [],
      existingIds: [],
      nextId: 0,
      candidates,
      noiseSamples,
      maxPoints: MAX_POINTS,
      minDist: 4,
    });
    expect(res.points.length).toBeLessThanOrEqual(MAX_POINTS);
  });
});

describe('filterForwardBackward', () => {
  it('keeps only valid tracks with FB error <= 0.1 px inside [2, w-2] x [2, h-2]', () => {
    const prevPoints: Array<[number, number]> = [
      [50, 50], // good (FB error 0.05)
      [60, 60], // bad FB error (0.15 > 0.1)
      [70, 70], // fwd failed (status 0)
      [80, 80], // bwd failed (status 0)
      [90, 90], // out of bounds (fx = 1.5 < 2)
      [100, 100], // exact boundary (fx = 198, fy = 98, FB = 0.1)
    ];
    const prevIds = [10, 11, 12, 13, 14, 15];

    const fwd = new Float32Array([
      53.2, 48.7, 1, 5,
      63.0, 61.0, 1, 6,
      72.0, 72.0, 0, 10,
      82.0, 82.0, 1, 4,
      1.5, 90.0, 1, 4,
      198.0, 98.0, 1, 4,
    ]);
    const bwd = new Float32Array([
      50.03, 50.04, 1, 5, // hypot = 0.05 <= 0.1
      60.15, 60.0, 1, 6, // hypot = 0.15 > 0.1
      70.0, 70.0, 1, 5,
      80.0, 80.0, 0, 5,
      90.0, 90.0, 1, 4,
      100.1, 100.0, 1, 4, // hypot = 0.1 <= 0.1 (within float precision)
    ]);

    const res = filterForwardBackward(prevPoints, prevIds, fwd, bwd, 200, 100, FB_MAX);
    expect(Array.from(res.ids)).toEqual([10, 15]);
    expect(res.nextIds).toEqual([10, 15]);
    expect(res.coords.length).toBe(8);
    expect(res.coords[0]).toBeCloseTo(50, 5);
    expect(res.coords[1]).toBeCloseTo(50, 5);
    expect(res.coords[2]).toBeCloseTo(53.2, 5);
    expect(res.coords[3]).toBeCloseTo(48.7, 5);
    expect(res.nextPoints[0][0]).toBeCloseTo(53.2, 5);
    expect(res.nextPoints[0][1]).toBeCloseTo(48.7, 5);
  });
});

describe('CpuOpticalKlt', () => {
  it('accurately tracks a synthetic shifted textured pattern across frames', async () => {
    const w = 160;
    const h = 120;
    const dx = 3.25;
    const dy = -1.75;

    const frame0 = makeTexturedFrame(w, h, 0, 0);
    const frame1 = makeTexturedFrame(w, h, dx, dy);
    const frame2 = makeTexturedFrame(w, h, dx * 2, dy * 2);

    const tracker = new CpuOpticalKlt(w, h, 400);
    const res0 = await tracker.pushFrame(frame0);
    expect(res0.ids.length).toBe(0);
    expect(res0.coords.length).toBe(0);

    const res1 = await tracker.pushFrame(frame1);
    expect(res1.ids.length).toBeGreaterThan(40);
    expect(res1.coords.length).toBe(res1.ids.length * 4);

    const dxs1: number[] = [];
    const dys1: number[] = [];
    for (let i = 0; i < res1.ids.length; i += 1) {
      const o = i * 4;
      dxs1.push(res1.coords[o + 2] - res1.coords[o]);
      dys1.push(res1.coords[o + 3] - res1.coords[o + 1]);
    }
    dxs1.sort((a, b) => a - b);
    dys1.sort((a, b) => a - b);
    const medDx1 = dxs1[Math.floor(dxs1.length / 2)];
    const medDy1 = dys1[Math.floor(dys1.length / 2)];

    expect(Math.abs(medDx1 - dx)).toBeLessThan(0.08);
    expect(Math.abs(medDy1 - dy)).toBeLessThan(0.08);

    // Verify persistent track IDs survive into frame 2 with accurate displacement.
    const ids1 = new Set(res1.ids);
    const res2 = await tracker.pushFrame(frame2);
    let persistentCount = 0;
    const dxs2: number[] = [];
    const dys2: number[] = [];
    for (let i = 0; i < res2.ids.length; i += 1) {
      if (ids1.has(res2.ids[i])) persistentCount += 1;
      const o = i * 4;
      dxs2.push(res2.coords[o + 2] - res2.coords[o]);
      dys2.push(res2.coords[o + 3] - res2.coords[o + 1]);
    }
    dxs2.sort((a, b) => a - b);
    dys2.sort((a, b) => a - b);

    expect(persistentCount).toBeGreaterThan(30);
    expect(Math.abs(dxs2[Math.floor(dxs2.length / 2)] - dx)).toBeLessThan(0.08);
    expect(Math.abs(dys2[Math.floor(dys2.length / 2)] - dy)).toBeLessThan(0.08);

    tracker.dispose();
  });
});
