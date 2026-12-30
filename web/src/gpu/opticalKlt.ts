// SPDX-License-Identifier: GPL-3.0-or-later
// WebGPU pyramidal KLT tracker + pure-JS CPU fallback matching upstream Gyroflow
// `src/core/synchronization/optical_motion/{gpu_klt.rs, gpu_klt.wgsl, tracker.rs}`.

import kltShaderCode from './klt.wgsl?raw';

// ── Upstream KLT & Tracker Constants ──────────────────────────────────────────────────────────────

export const KLT_WINDOW = 21;
export const KLT_HALF_WIN = 10;
export const KLT_LEVELS = 3;
export const KLT_ITERATIONS = 50;
export const KLT_EPS = 0.001;
export const KLT_MIN_EIG = 1e-4;
export const FB_MAX = 0.1;
export const MAX_POINTS = 1500;
export const GRID_ROWS = 6;
export const GRID_COLS = 4;
export const QUALITY = 0.002;
export const NOISE_MULTIPLE = 8.0;
export const GLARE_RADII = 2.5;
export const GLARE_MIN_AREA = 30.0;
export const GLARE_LEVEL = 249;

const PIXELS_PER_CANDIDATE = 4;
const TILE = 16;
const NPIX = KLT_WINDOW * KLT_WINDOW; // 441
const FLT_SCALE = 1.0 / 1048576.0;

// ── Public Types ──────────────────────────────────────────────────────────────────────────────────

export interface PyramidDim {
  w: number;
  h: number;
}

export interface CornerCandidate {
  x: number;
  y: number;
  strength: number;
}

export interface GlareBlob {
  cx: number;
  cy: number;
  r: number;
}

export interface ReplenishOptions {
  width: number;
  height: number;
  existingPoints: ReadonlyArray<[number, number]>;
  existingIds: ReadonlyArray<number>;
  nextId: number;
  candidates: ReadonlyArray<CornerCandidate>;
  noiseSamples: Float32Array | ReadonlyArray<number>;
  glareMask?: Uint8Array;
  maxPoints?: number;
  minDist?: number;
}

export interface ReplenishResult {
  points: Array<[number, number]>;
  ids: number[];
  nextId: number;
  added: number;
}

export interface FilteredTracks {
  ids: Uint32Array;
  /** Packed [ax, ay, bx, by, ...] of length count * 4 */
  coords: Float32Array;
  nextPoints: Array<[number, number]>;
  nextIds: number[];
}

export interface OpticalKltFrameResult {
  ids: Uint32Array;
  coords: Float32Array;
}

export interface OpticalKltTracker {
  readonly width: number;
  readonly height: number;
  readonly backend: 'webgpu' | 'cpu';
  pushFrame(luma: Uint8Array): Promise<OpticalKltFrameResult>;
  reset(): void;
  dispose(): void;
}

// ── Pure Geometry & Feature Helpers (Unit-Testable Without GPU) ───────────────────────────────────

function evenFloor(value: number): number {
  if (!Number.isFinite(value) || value <= 2) return 2;
  const floored = Math.floor(value);
  return Math.max(2, floored - (floored % 2));
}

function evenRound(value: number): number {
  if (!Number.isFinite(value) || value <= 2) return 2;
  const rounded = Math.round(value);
  return Math.max(2, rounded - (rounded % 2));
}

/**
 * Computes even, aspect-preserving tracking dimensions with `width <= maxWidth`.
 */
export function computeTrackedDimensions(
  videoW: number,
  videoH: number,
  maxWidth = 960
): { width: number; height: number } {
  const safeW = Number.isFinite(videoW) && videoW > 0 ? videoW : 2;
  const safeH = Number.isFinite(videoH) && videoH > 0 ? videoH : 2;
  const safeMaxW = Number.isFinite(maxWidth) && maxWidth >= 2 ? evenFloor(maxWidth) : 960;

  if (safeW <= safeMaxW) {
    return { width: evenRound(safeW), height: evenRound(safeH) };
  }

  const width = safeMaxW;
  const height = evenRound((safeH * width) / safeW);
  return { width, height };
}

/**
 * Computes pyramid level dimensions matching OpenCV's `pyrDown` (`((prev + 1) >> 1)`) and
 * upstream `gpu_klt.rs` (stopping before any level shrinks to or below `KLT_WINDOW = 21`).
 */
export function computePyramidDims(w: number, h: number, levels = KLT_LEVELS): PyramidDim[] {
  const safeW = Math.max(1, Math.floor(w));
  const safeH = Math.max(1, Math.floor(h));
  const maxLevels = Math.max(0, Math.floor(levels));

  const dims: PyramidDim[] = [{ w: safeW, h: safeH }];
  while (dims.length <= maxLevels) {
    const prev = dims[dims.length - 1];
    const nextW = (prev.w + 1) >> 1;
    const nextH = (prev.h + 1) >> 1;
    if (nextW <= KLT_WINDOW || nextH <= KLT_WINDOW) break;
    dims.push({ w: nextW, h: nextH });
  }
  return dims;
}

/**
 * Clears (sets to `val`) all pixels strictly closer than `r` to `(cx, cy)`.
 * Matches upstream `tracker.rs::clear_disc`.
 */
function fillDisc(
  mask: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  val: number
): void {
  if (r <= 0) return;
  const yStart = Math.max(0, Math.floor(cy - r) + 1);
  const yEnd = Math.min(h - 1, Math.ceil(cy + r) - 1);
  const r2 = r * r;
  for (let y = yStart; y <= yEnd; y += 1) {
    const dy = y - cy;
    const rem = r2 - dy * dy;
    if (rem <= 0) continue;
    const half = Math.sqrt(rem);
    const x0 = Math.max(0, Math.floor(cx - half) + 1);
    const x1 = Math.min(w - 1, Math.ceil(cx + half) - 1);
    if (x0 <= x1) {
      mask.fill(val, y * w + x0, y * w + x1 + 1);
    }
  }
}

/**
 * Detects compact saturated blobs (`>= 249` luma, area >= 30 px scaled to width^2 / 960^2)
 * using 8-connected row runs + union-find, matching upstream `tracker.rs::glare`.
 */
export function findGlareBlobs(luma: Uint8Array, w: number, h: number): GlareBlob[] {
  if (w <= 0 || h <= 0 || luma.length < w * h) return [];

  const minArea = GLARE_MIN_AREA * (w / 960) * (w / 960);
  const rowCounts = new Uint32Array(h);
  let totalBright = 0;

  for (let y = 0; y < h; y += 1) {
    const rowOff = y * w;
    let count = 0;
    for (let x = 0; x < w; x += 1) {
      if (luma[rowOff + x] >= GLARE_LEVEL) count += 1;
    }
    rowCounts[y] = count;
    totalBright += count;
  }

  if (totalBright < minArea) return [];

  // Row runs: (y, x0, x1) where [x0, x1) is a maximal saturated run.
  const runY: number[] = [];
  const runX0: number[] = [];
  const runX1: number[] = [];
  const parent: number[] = [];

  const findRoot = (idx: number): number => {
    let i = idx;
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };

  let aboveStart = 0;
  let aboveEnd = 0;

  for (let y = 0; y < h; y += 1) {
    const start = runY.length;
    if (rowCounts[y] > 0) {
      const rowOff = y * w;
      let x = 0;
      while (x < w) {
        while (x < w && luma[rowOff + x] < GLARE_LEVEL) x += 1;
        if (x >= w) break;
        const x0 = x;
        while (x < w && luma[rowOff + x] >= GLARE_LEVEL) x += 1;
        const x1 = x;

        const i = runY.length;
        runY.push(y);
        runX0.push(x0);
        runX1.push(x1);
        parent.push(i);

        // 8-connected to runs in the row above overlapping [x0 - 1, x1] -> a0 <= x1 && x0 <= a1.
        for (let j = aboveStart; j < aboveEnd; j += 1) {
          if (runX0[j] <= x1 && x0 <= runX1[j]) {
            const ri = findRoot(i);
            const rj = findRoot(j);
            if (ri !== rj) {
              if (ri < rj) parent[rj] = ri;
              else parent[ri] = rj;
            }
          }
        }
      }
    }
    aboveStart = start;
    aboveEnd = runY.length;
  }

  const nRuns = runY.length;
  if (nRuns === 0) return [];

  const blobArea = new Float64Array(nRuns);
  const blobMinX = new Int32Array(nRuns).fill(0x7fffffff);
  const blobMinY = new Int32Array(nRuns).fill(0x7fffffff);
  const blobMaxX = new Int32Array(nRuns);
  const blobMaxY = new Int32Array(nRuns);

  for (let i = 0; i < nRuns; i += 1) {
    const r = findRoot(i);
    const y = runY[i];
    const x0 = runX0[i];
    const x1 = runX1[i];
    blobArea[r] += x1 - x0;
    if (x0 < blobMinX[r]) blobMinX[r] = x0;
    if (y < blobMinY[r]) blobMinY[r] = y;
    if (x1 > blobMaxX[r]) blobMaxX[r] = x1;
    if (y + 1 > blobMaxY[r]) blobMaxY[r] = y + 1;
  }

  const blobs: GlareBlob[] = [];
  for (let i = 0; i < nRuns; i += 1) {
    const area = blobArea[i];
    if (area <= 0) continue;
    const bx = blobMinX[i];
    const by = blobMinY[i];
    const bw = blobMaxX[i] - bx;
    const bh = blobMaxY[i] - by;
    const cut = bx <= 0 || by <= 0 || bx + bw >= w || by + bh >= h;
    const maxSide = Math.max(bw, bh);
    const minSide = Math.min(bw, bh);
    const compact = area >= 0.5 * bw * bh && maxSide <= (cut ? 3.0 : 2.0) * minSide;
    const radius = maxSide / 2.0;
    if (area >= minArea && compact && radius <= w / 12.0) {
      blobs.push({
        cx: Math.trunc(bx + bw / 2.0),
        cy: Math.trunc(by + bh / 2.0),
        r: Math.trunc(GLARE_RADII * radius),
      });
    }
  }

  return blobs;
}

/**
 * Builds a dilated binary glare mask (`1` = masked glare region, `0` = valid region)
 * around compact saturated sun/glare blobs, matching upstream `tracker.rs`.
 */
export function buildGlareMask(luma: Uint8Array, w: number, h: number): Uint8Array {
  const mask = new Uint8Array(Math.max(0, w * h));
  if (w <= 0 || h <= 0 || luma.length < w * h) return mask;

  const blobs = findGlareBlobs(luma, w, h);
  for (const blob of blobs) {
    fillDisc(mask, w, h, blob.cx, blob.cy, blob.r, 1);
  }
  return mask;
}

/**
 * 10th percentile of positive corner strength samples (flat-area noise floor),
 * matching upstream `tracker.rs::noise_level`.
 */
export function computeNoiseLevel(samples: Float32Array | ReadonlyArray<number>): number | null {
  const positive: number[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i];
    if (Number.isFinite(v) && v > 0) {
      positive.push(v);
    }
  }
  if (positive.length === 0) return null;
  positive.sort((a, b) => a - b);
  return positive[Math.floor(positive.length / 10)];
}

/**
 * Exact upstream 6x4 grid Shi-Tomasi corner selection from local-maxima candidates + noise floor
 * (`QUALITY = 0.002`, `NOISE_MULTIPLE = 8.0`), enforcing minimum spacing, avoiding glare mask and
 * existing points, and topping up to `maxPoints = 1500` with monotonic u32 track IDs.
 */
export function replenishPoints(options: ReplenishOptions): ReplenishResult {
  const {
    width: w,
    height: h,
    existingPoints,
    existingIds,
    candidates,
    noiseSamples,
    glareMask,
    maxPoints = MAX_POINTS,
    minDist = Math.max(8, Math.round(Math.min(w, h) / 48)),
  } = options;

  const points: Array<[number, number]> = existingPoints.map((p) => [p[0], p[1]]);
  const ids: number[] = existingIds.slice();
  let nextId = options.nextId >>> 0;
  const initialCount = points.length;

  if (points.length >= maxPoints || w <= 2 || h <= 2 || candidates.length === 0) {
    return { points, ids, nextId, added: 0 };
  }

  const free = new Uint8Array(w * h);
  free.fill(1);

  if (glareMask && glareMask.length >= w * h) {
    for (let i = 0; i < w * h; i += 1) {
      if (glareMask[i] !== 0) free[i] = 0;
    }
  }

  for (let i = 0; i < points.length; i += 1) {
    fillDisc(free, w, h, points[i][0], points[i][1], minDist, 0);
  }

  // Ensure candidates are sorted descending by strength (tie-break by y, x desc).
  let isSorted = true;
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i].strength > candidates[i - 1].strength) {
      isSorted = false;
      break;
    }
  }
  const sorted = isSorted
    ? candidates
    : candidates.slice().sort((a, b) => b.strength - a.strength || b.y - a.y || b.x - a.x);

  const isOpen = (c: CornerCandidate): boolean => {
    const x = c.x | 0;
    const y = c.y | 0;
    return x >= 0 && y >= 0 && x < w && y < h && free[y * w + x] !== 0;
  };

  const findStrongest = (list: ReadonlyArray<CornerCandidate>): number | null => {
    for (let i = 0; i < list.length; i += 1) {
      if (isOpen(list[i])) return list[i].strength;
    }
    return null;
  };

  const strongestAll = findStrongest(sorted);
  if (strongestAll === null || strongestAll <= 0) {
    return { points, ids, nextId, added: 0 };
  }

  const threshold = QUALITY * strongestAll;
  const noise = computeNoiseLevel(noiseSamples);
  if (noise === null) {
    return { points, ids, nextId, added: 0 };
  }
  const floor = NOISE_MULTIPLE * noise;
  const numCells = GRID_ROWS * GRID_COLS;
  const share = Math.max(1, Math.floor(maxPoints / numCells));

  // Map every x and y to its exact [0..GRID_COLS-1], [0..GRID_ROWS-1] cell matching tracker.rs.
  const colOf = new Int32Array(w);
  for (let c = 0; c < GRID_COLS; c += 1) {
    const x0 = Math.trunc((w * c) / GRID_COLS);
    const x1 = Math.trunc((w * (c + 1)) / GRID_COLS);
    for (let x = x0; x < x1; x += 1) colOf[x] = c;
  }
  const rowOf = new Int32Array(h);
  for (let r = 0; r < GRID_ROWS; r += 1) {
    const y0 = Math.trunc((h * r) / GRID_ROWS);
    const y1 = Math.trunc((h * (r + 1)) / GRID_ROWS);
    for (let y = y0; y < y1; y += 1) rowOf[y] = r;
  }

  const cells: CornerCandidate[][] = Array.from({ length: numCells }, () => []);
  for (let i = 0; i < sorted.length; i += 1) {
    const cand = sorted[i];
    const x = cand.x | 0;
    const y = cand.y | 0;
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    cells[rowOf[y] * GRID_COLS + colOf[x]].push(cand);
  }

  // Pass 1: per-cell balanced replenishment across the 6x4 grid.
  for (let r = 0; r < GRID_ROWS && points.length < maxPoints; r += 1) {
    const y0 = Math.trunc((h * r) / GRID_ROWS);
    const y1 = Math.trunc((h * (r + 1)) / GRID_ROWS);
    for (let c = 0; c < GRID_COLS && points.length < maxPoints; c += 1) {
      const x0 = Math.trunc((w * c) / GRID_COLS);
      const x1 = Math.trunc((w * (c + 1)) / GRID_COLS);

      let has = 0;
      for (let i = 0; i < points.length; i += 1) {
        const px = Math.trunc(points[i][0]);
        const py = Math.trunc(points[i][1]);
        if (px >= x0 && py >= y0 && px < x1 && py < y1) has += 1;
      }
      if (has >= share) continue;

      const list = cells[r * GRID_COLS + c];
      const cellStrongest = findStrongest(list);
      if (cellStrongest === null) continue;

      const cellThreshold = Math.min(threshold, Math.max(floor, QUALITY * cellStrongest));
      if (cellThreshold <= 0 || cellStrongest < cellThreshold) continue;

      let wanted = Math.min(share - has, maxPoints - points.length);
      for (let i = 0; i < list.length && wanted > 0; i += 1) {
        const cand = list[i];
        if (cand.strength <= cellThreshold) break;
        const x = cand.x | 0;
        const y = cand.y | 0;
        if (x === x0 || y === y0 || x === x1 - 1 || y === y1 - 1) continue;
        if (free[y * w + x] === 0) continue;

        fillDisc(free, w, h, x, y, minDist, 0);
        points.push([x, y]);
        ids.push(nextId);
        nextId = (nextId + 1) >>> 0;
        wanted -= 1;
      }
    }
  }

  // Pass 2: global top-up from remaining free candidates up to maxPoints.
  if (points.length < maxPoints) {
    const nowStrongest = findStrongest(sorted);
    if (nowStrongest !== null && nowStrongest > 0) {
      const globalThreshold = QUALITY * nowStrongest;
      for (let i = 0; i < sorted.length && points.length < maxPoints; i += 1) {
        const cand = sorted[i];
        if (cand.strength <= globalThreshold) break;
        if (!isOpen(cand)) continue;

        const x = cand.x | 0;
        const y = cand.y | 0;
        fillDisc(free, w, h, x, y, minDist, 0);
        points.push([x, y]);
        ids.push(nextId);
        nextId = (nextId + 1) >>> 0;
      }
    }
  }

  return { points, ids, nextId, added: points.length - initialCount };
}

/**
 * Forward-backward consistency filter: keeps only points where `fwdStatus == 1`, `bwdStatus == 1`,
 * `hypot(bx - ax, by - ay) <= fbMax` (default 0.1 px), and forward position lies in `[2, w-2] x [2, h-2]`.
 * Returns tightly-sized `Uint32Array` & `Float32Array` ready for zero-copy Worker transfer.
 */
export function filterForwardBackward(
  prevPoints: ReadonlyArray<[number, number]>,
  prevIds: ReadonlyArray<number>,
  fwd: Float32Array,
  bwd: Float32Array,
  width: number,
  height: number,
  fbMax = FB_MAX
): FilteredTracks {
  const n = Math.min(
    prevPoints.length,
    prevIds.length,
    Math.floor(fwd.length / 4),
    Math.floor(bwd.length / 4)
  );

  const maxX = width - 2;
  const maxY = height - 2;

  const keptIds: number[] = [];
  const keptCoords: number[] = [];
  const nextPoints: Array<[number, number]> = [];
  const nextIds: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const o = i * 4;
    const fx = fwd[o];
    const fy = fwd[o + 1];
    const fStatus = fwd[o + 2];
    const bx = bwd[o];
    const by = bwd[o + 1];
    const bStatus = bwd[o + 2];

    if (fStatus < 0.5 || bStatus < 0.5) continue;
    if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(bx) || !Number.isFinite(by)) {
      continue;
    }

    const [ax, ay] = prevPoints[i];
    if (Math.hypot(bx - ax, by - ay) > fbMax) continue;
    if (fx < 2 || fy < 2 || fx > maxX || fy > maxY) continue;

    const id = prevIds[i] >>> 0;
    keptIds.push(id);
    keptCoords.push(ax, ay, fx, fy);
    nextPoints.push([fx, fy]);
    nextIds.push(id);
  }

  return {
    ids: new Uint32Array(keptIds),
    coords: new Float32Array(keptCoords),
    nextPoints,
    nextIds,
  };
}

// ── Shared CPU Feature & Pyramid Math (Used by CpuOpticalKlt & GPU Overflow Fallback) ─────────────

function reflect101(p: number, n: number): number {
  if (n <= 1) return 0;
  let q = p;
  while (q < 0 || q >= n) {
    q = q < 0 ? -q : 2 * n - 2 - q;
  }
  return q;
}

/**
 * Computes corner strengths (OpenCV `cornerMinEigenVal`, Sobel 3, block 7) in O(W * H) using
 * exact integer running sums, matching upstream `tracker.rs::CornerStrengths`.
 */
export function computeCornerStrengths(luma: Uint8Array, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  if (w <= 0 || h <= 0 || luma.length < w * h) return out;

  const rx = new Int32Array(w + 6);
  for (let i = 0; i < w + 6; i += 1) rx[i] = reflect101(i - 3, w);
  const ry = new Int32Array(h + 6);
  for (let i = 0; i < h + 6; i += 1) ry[i] = reflect101(i - 3, h);

  const prodXX = new Int32Array(w);
  const prodXY = new Int32Array(w);
  const prodYY = new Int32Array(w);

  const rowXX = new Int32Array(w * h);
  const rowXY = new Int32Array(w * h);
  const rowYY = new Int32Array(w * h);

  for (let y = 0; y < h; y += 1) {
    const upOff = ry[y + 2] * w;
    const midOff = y * w;
    const dnOff = ry[y + 4] * w;

    for (let x = 0; x < w; x += 1) {
      const xl = rx[x + 2];
      const xr = rx[x + 4];
      const l0 = luma[upOff + xl];
      const l1 = luma[midOff + xl];
      const l2 = luma[dnOff + xl];
      const m0 = luma[upOff + x];
      const m2 = luma[dnOff + x];
      const r0 = luma[upOff + xr];
      const r1 = luma[midOff + xr];
      const r2 = luma[dnOff + xr];

      const dx = (r0 + 2 * r1 + r2) - (l0 + 2 * l1 + l2);
      const dy = (l2 + 2 * m2 + r2) - (l0 + 2 * m0 + r0);
      prodXX[x] = dx * dx;
      prodXY[x] = dx * dy;
      prodYY[x] = dy * dy;
    }

    let sxx = 0;
    let sxy = 0;
    let syy = 0;
    for (let i = 0; i < 7; i += 1) {
      const idx = rx[i];
      sxx += prodXX[idx];
      sxy += prodXY[idx];
      syy += prodYY[idx];
    }
    rowXX[midOff] = sxx;
    rowXY[midOff] = sxy;
    rowYY[midOff] = syy;

    for (let x = 1; x < w; x += 1) {
      const enter = rx[x + 6];
      const leave = rx[x - 1];
      sxx += prodXX[enter] - prodXX[leave];
      sxy += prodXY[enter] - prodXY[leave];
      syy += prodYY[enter] - prodYY[leave];
      rowXX[midOff + x] = sxx;
      rowXY[midOff + x] = sxy;
      rowYY[midOff + x] = syy;
    }
  }

  const colXX = new Int32Array(w);
  const colXY = new Int32Array(w);
  const colYY = new Int32Array(w);
  for (let j = 0; j < 7; j += 1) {
    const off = ry[j] * w;
    for (let x = 0; x < w; x += 1) {
      colXX[x] += rowXX[off + x];
      colXY[x] += rowXY[off + x];
      colYY[x] += rowYY[off + x];
    }
  }

  const scale = 1.0 / (4.0 * 7.0 * 255.0);
  const k = scale * scale;
  const halfK = 0.5 * k;

  for (let y = 0; y < h; y += 1) {
    if (y > 0) {
      const enterOff = ry[y + 6] * w;
      const leaveOff = ry[y - 1] * w;
      for (let x = 0; x < w; x += 1) {
        colXX[x] += rowXX[enterOff + x] - rowXX[leaveOff + x];
        colXY[x] += rowXY[enterOff + x] - rowXY[leaveOff + x];
        colYY[x] += rowYY[enterOff + x] - rowYY[leaveOff + x];
      }
    }
    const outOff = y * w;
    for (let x = 0; x < w; x += 1) {
      const a = colXX[x] * halfK;
      const b = colXY[x] * k;
      const c = colYY[x] * halfK;
      out[outOff + x] = a + c - Math.sqrt((a - c) * (a - c) + b * b);
    }
  }

  return out;
}

/**
 * Extracts 3x3 local maxima with positive corner strength, sorted strongest-first.
 */
export function extractLocalMaxima(eig: Float32Array, w: number, h: number): CornerCandidate[] {
  const cands: CornerCandidate[] = [];
  for (let y = 1; y < h - 1; y += 1) {
    const up = (y - 1) * w;
    const mid = y * w;
    const dn = (y + 1) * w;
    for (let x = 1; x < w - 1; x += 1) {
      const v = eig[mid + x];
      if (
        v > 0 &&
        eig[mid + x - 1] <= v &&
        eig[mid + x + 1] <= v &&
        eig[up + x - 1] <= v &&
        eig[up + x] <= v &&
        eig[up + x + 1] <= v &&
        eig[dn + x - 1] <= v &&
        eig[dn + x] <= v &&
        eig[dn + x + 1] <= v
      ) {
        cands.push({ x, y, strength: v });
      }
    }
  }
  cands.sort((a, b) => b.strength - a.strength || b.y - a.y || b.x - a.x);
  return cands;
}

function extractNoiseSamples(eig: Float32Array, w: number, h: number): Float32Array {
  const nx = (w + 7) >> 3;
  const ny = (h + 7) >> 3;
  const out = new Float32Array(nx * ny);
  let idx = 0;
  for (let y = 0; y < h; y += 8) {
    const rowOff = y * w;
    for (let x = 0; x < w; x += 8) {
      out[idx++] = eig[rowOff + x];
    }
  }
  return out;
}

// ── WebGPU Pyramidal KLT Implementation ───────────────────────────────────────────────────────────

function divCeil(n: number, d: number): number {
  return Math.ceil(n / d);
}

function nextMultipleOf(n: number, align: number): number {
  return Math.ceil(n / align) * align;
}

function makeBindGroupLayout(
  device: GPUDevice,
  label: string,
  entries: GPUBindGroupLayoutEntry[]
): GPUPipelineLayout {
  const bgl = device.createBindGroupLayout({ label, entries });
  return device.createPipelineLayout({ label, bindGroupLayouts: [bgl] });
}

const UNIFORM_ENTRY = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: 'uniform' },
});

const STORAGE_RO_ENTRY = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: 'read-only-storage' },
});

const STORAGE_RW_ENTRY = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  buffer: { type: 'storage' },
});

const TEX_UNFILTERABLE_ENTRY = (binding: number): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  texture: { sampleType: 'unfilterable-float', viewDimension: '2d', multisampled: false },
});

const STORAGE_TEX_ENTRY = (
  binding: number,
  format: GPUTextureFormat
): GPUBindGroupLayoutEntry => ({
  binding,
  visibility: GPUShaderStage.COMPUTE,
  storageTexture: { access: 'write-only', format, viewDimension: '2d' },
});

/**
 * Browser WebGPU pyramidal KLT tracker implementing the exact shader, buffer layouts,
 * mip-level ping-pong textures, and bidirectional Lucas-Kanade tracking of upstream `gpu_klt.rs`.
 */
export class WebGpuOpticalKlt implements OpticalKltTracker {
  readonly backend = 'webgpu' as const;
  readonly width: number;
  readonly height: number;

  private readonly maxPoints: number;
  private readonly stride: number;
  private readonly dims: PyramidDim[];
  private readonly capacity: number;
  private readonly noiseLen: number;
  private readonly noiseOff: number;
  private readonly fwdOff: number;
  private readonly bwdOff: number;
  private readonly candsOff: number;
  private readonly rawPaddedBytes: number;

  private readonly device: GPUDevice;
  private readonly level0Pipelines: GPUComputePipeline[];
  private readonly downPipeline: GPUComputePipeline;
  private readonly lkPipeline: GPUComputePipeline;

  private readonly rawBuf: GPUBuffer;
  private readonly ptsBuf: GPUBuffer;
  private readonly outFwdBuf: GPUBuffer;
  private readonly outBwdBuf: GPUBuffer;
  private readonly workBuf: GPUBuffer;
  private readonly candsBuf: GPUBuffer;
  private readonly stagingBuf: GPUBuffer;
  private readonly uniformBufs: GPUBuffer[];

  private readonly imgTex: [GPUTexture, GPUTexture];
  private readonly gradTex: [GPUTexture, GPUTexture];
  private readonly rowsTex: GPUTexture;
  private readonly eigTex: GPUTexture;

  private readonly gLevel0: [GPUBindGroup[], GPUBindGroup[]];
  private readonly gDown: [GPUBindGroup[], GPUBindGroup[]];
  private readonly gFwd: [GPUBindGroup, GPUBindGroup];
  private readonly gBwd: [GPUBindGroup, GPUBindGroup];

  private readonly rawUploadScratch: Uint8Array;
  private readonly ptsUploadScratch: Float32Array;
  private readonly u32ToF32Buf = new ArrayBuffer(4);
  private readonly u32View = new Uint32Array(this.u32ToF32Buf);
  private readonly f32View = new Float32Array(this.u32ToF32Buf);

  private slot = 1;
  private hasPrevFrame = false;
  private points: Array<[number, number]> = [];
  private ids: number[] = [];
  private nextId = 0;
  private disposed = false;
  private deviceFailed = false;

  private constructor(init: {
    width: number;
    height: number;
    maxPoints: number;
    dims: PyramidDim[];
    capacity: number;
    noiseLen: number;
    noiseOff: number;
    fwdOff: number;
    bwdOff: number;
    candsOff: number;
    rawPaddedBytes: number;
    device: GPUDevice;
    level0Pipelines: GPUComputePipeline[];
    downPipeline: GPUComputePipeline;
    lkPipeline: GPUComputePipeline;
    rawBuf: GPUBuffer;
    ptsBuf: GPUBuffer;
    outFwdBuf: GPUBuffer;
    outBwdBuf: GPUBuffer;
    workBuf: GPUBuffer;
    candsBuf: GPUBuffer;
    stagingBuf: GPUBuffer;
    uniformBufs: GPUBuffer[];
    imgTex: [GPUTexture, GPUTexture];
    gradTex: [GPUTexture, GPUTexture];
    rowsTex: GPUTexture;
    eigTex: GPUTexture;
    gLevel0: [GPUBindGroup[], GPUBindGroup[]];
    gDown: [GPUBindGroup[], GPUBindGroup[]];
    gFwd: [GPUBindGroup, GPUBindGroup];
    gBwd: [GPUBindGroup, GPUBindGroup];
  }) {
    this.width = init.width;
    this.height = init.height;
    this.stride = init.width;
    this.maxPoints = init.maxPoints;
    this.dims = init.dims;
    this.capacity = init.capacity;
    this.noiseLen = init.noiseLen;
    this.noiseOff = init.noiseOff;
    this.fwdOff = init.fwdOff;
    this.bwdOff = init.bwdOff;
    this.candsOff = init.candsOff;
    this.rawPaddedBytes = init.rawPaddedBytes;
    this.device = init.device;
    this.level0Pipelines = init.level0Pipelines;
    this.downPipeline = init.downPipeline;
    this.lkPipeline = init.lkPipeline;
    this.rawBuf = init.rawBuf;
    this.ptsBuf = init.ptsBuf;
    this.outFwdBuf = init.outFwdBuf;
    this.outBwdBuf = init.outBwdBuf;
    this.workBuf = init.workBuf;
    this.candsBuf = init.candsBuf;
    this.stagingBuf = init.stagingBuf;
    this.uniformBufs = init.uniformBufs;
    this.imgTex = init.imgTex;
    this.gradTex = init.gradTex;
    this.rowsTex = init.rowsTex;
    this.eigTex = init.eigTex;
    this.gLevel0 = init.gLevel0;
    this.gDown = init.gDown;
    this.gFwd = init.gFwd;
    this.gBwd = init.gBwd;
    this.rawUploadScratch = new Uint8Array(init.rawPaddedBytes);
    this.ptsUploadScratch = new Float32Array(init.maxPoints * 4);

    this.device.addEventListener?.('uncapturederror', () => {
      this.deviceFailed = true;
    });
    this.device.lost?.then(() => {
      this.deviceFailed = true;
    });
  }

  static async create(
    width: number,
    height: number,
    maxPoints = MAX_POINTS
  ): Promise<WebGpuOpticalKlt> {
    if (typeof navigator === 'undefined' || !navigator.gpu) {
      throw new Error('WebGPU is not available in this browser.');
    }

    const w = Math.max(2, Math.floor(width));
    const h = Math.max(2, Math.floor(height));
    const maxPts = Math.max(1, Math.floor(maxPoints));

    let adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) {
      adapter = await navigator.gpu.requestAdapter();
    }
    if (!adapter) {
      throw new Error('No WebGPU adapter is available.');
    }

    const device = await adapter.requestDevice({ label: 'optical-klt' });

    device.pushErrorScope('validation');
    device.pushErrorScope('out-of-memory');
    device.pushErrorScope('internal');

    const cleanupOnError = (
      buffers: GPUBuffer[],
      textures: GPUTexture[]
    ): void => {
      for (const b of buffers) {
        try { b.destroy(); } catch { /* ignore */ }
      }
      for (const t of textures) {
        try { t.destroy(); } catch { /* ignore */ }
      }
      try { device.destroy(); } catch { /* ignore */ }
    };

    const createdBuffers: GPUBuffer[] = [];
    const createdTextures: GPUTexture[] = [];

    try {
      const module = device.createShaderModule({
        label: 'optical-klt-wgsl',
        code: kltShaderCode,
      });

      if (typeof module.getCompilationInfo === 'function') {
        const info = await module.getCompilationInfo();
        const errors = info.messages.filter((m) => m.type === 'error');
        if (errors.length > 0) {
          const detail = errors
            .map((e) => `L${e.lineNum}:${e.linePos} ${e.message}`)
            .join('; ');
          throw new Error(`KLT WGSL compilation failed: ${detail}`);
        }
      }

      const toImgPipeline = device.createComputePipeline({
        label: 'klt-to_img',
        layout: makeBindGroupLayout(device, 'klt-to_img', [
          UNIFORM_ENTRY(0),
          STORAGE_RO_ENTRY(1),
          STORAGE_TEX_ENTRY(3, 'r32float'),
        ]),
        compute: { module, entryPoint: 'to_img' },
      });

      const boxRowsPipeline = device.createComputePipeline({
        label: 'klt-box_rows',
        layout: makeBindGroupLayout(device, 'klt-box_rows', [
          UNIFORM_ENTRY(0),
          TEX_UNFILTERABLE_ENTRY(2),
          STORAGE_TEX_ENTRY(4, 'rgba32float'),
          STORAGE_TEX_ENTRY(15, 'rgba32float'),
        ]),
        compute: { module, entryPoint: 'box_rows' },
      });

      const boxColsPipeline = device.createComputePipeline({
        label: 'klt-box_cols',
        layout: makeBindGroupLayout(device, 'klt-box_cols', [
          UNIFORM_ENTRY(0),
          STORAGE_RW_ENTRY(5),
          TEX_UNFILTERABLE_ENTRY(16),
          STORAGE_TEX_ENTRY(17, 'r32float'),
        ]),
        compute: { module, entryPoint: 'box_cols' },
      });

      const nmsPipeline = device.createComputePipeline({
        label: 'klt-nms',
        layout: makeBindGroupLayout(device, 'klt-nms', [
          UNIFORM_ENTRY(0),
          STORAGE_RW_ENTRY(5),
          STORAGE_RW_ENTRY(6),
          TEX_UNFILTERABLE_ENTRY(18),
        ]),
        compute: { module, entryPoint: 'nms' },
      });

      const downPipeline = device.createComputePipeline({
        label: 'klt-down',
        layout: makeBindGroupLayout(device, 'klt-down', [
          UNIFORM_ENTRY(0),
          TEX_UNFILTERABLE_ENTRY(2),
          STORAGE_TEX_ENTRY(3, 'r32float'),
          STORAGE_TEX_ENTRY(4, 'rgba32float'),
        ]),
        compute: { module, entryPoint: 'down' },
      });

      const lkPipeline = device.createComputePipeline({
        label: 'klt-lk',
        layout: makeBindGroupLayout(device, 'klt-lk', [
          UNIFORM_ENTRY(7),
          STORAGE_RO_ENTRY(8),
          STORAGE_RW_ENTRY(9),
          TEX_UNFILTERABLE_ENTRY(10),
          TEX_UNFILTERABLE_ENTRY(11),
          TEX_UNFILTERABLE_ENTRY(12),
        ]),
        compute: { module, entryPoint: 'lk' },
      });

      const level0Pipelines = [toImgPipeline, boxRowsPipeline, boxColsPipeline, nmsPipeline];

      const dims = computePyramidDims(w, h, KLT_LEVELS);
      const nLevels = dims.length;
      const wh = w * h;
      const capacity = Math.max(1024, Math.floor(wh / PIXELS_PER_CANDIDATE));
      const noiseLen = divCeil(w, 8) * divCeil(h, 8);
      const rawPaddedBytes = nextMultipleOf(wh, 4);

      const createBuf = (label: string, size: number, usage: GPUBufferUsageFlags): GPUBuffer => {
        const buf = device.createBuffer({ label, size, usage });
        createdBuffers.push(buf);
        return buf;
      };

      const createUniform = (label: string, data: Uint32Array): GPUBuffer => {
        const buf = createBuf(label, data.byteLength, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(buf, 0, data.buffer, data.byteOffset, data.byteLength);
        return buf;
      };

      const rawBuf = createBuf('klt-raw', rawPaddedBytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const ptsBuf = createBuf('klt-pts', maxPts * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
      const outFwdBuf = createBuf('klt-out-fwd', maxPts * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const outBwdBuf = createBuf('klt-out-bwd', maxPts * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const workBuf = createBuf('klt-work', (wh + noiseLen) * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
      const candsBuf = createBuf(
        'klt-cands',
        8 + capacity * 8,
        GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST
      );

      const noiseOff = wh * 4;
      const fwdOff = nextMultipleOf(noiseLen * 4, 16);
      const bwdOff = fwdOff + maxPts * 16;
      const candsOff = bwdOff + maxPts * 16;
      const stagingSize = candsOff + 8 + capacity * 8;
      const stagingBuf = createBuf(
        'klt-staging',
        stagingSize,
        GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
      );

      // Mip-chain textures: size rounded up to a multiple of 2^(nLevels - 1) so every mip level
      // is at least as large as `dims[k]` (matching gpu_klt.rs).
      const unit = 1 << (nLevels - 1);
      const texW = nextMultipleOf(w, unit);
      const texH = nextMultipleOf(h, unit);

      const createPyrTex = (label: string, format: GPUTextureFormat): GPUTexture => {
        const tex = device.createTexture({
          label,
          size: { width: texW, height: texH, depthOrArrayLayers: 1 },
          mipLevelCount: nLevels,
          sampleCount: 1,
          dimension: '2d',
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
        createdTextures.push(tex);
        return tex;
      };

      const createStepTex = (label: string, format: GPUTextureFormat): GPUTexture => {
        const tex = device.createTexture({
          label,
          size: { width: w, height: h, depthOrArrayLayers: 1 },
          mipLevelCount: 1,
          sampleCount: 1,
          dimension: '2d',
          format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
        });
        createdTextures.push(tex);
        return tex;
      };

      const imgTex: [GPUTexture, GPUTexture] = [
        createPyrTex('klt-img-0', 'r32float'),
        createPyrTex('klt-img-1', 'r32float'),
      ];
      const gradTex: [GPUTexture, GPUTexture] = [
        createPyrTex('klt-grad-0', 'rgba32float'),
        createPyrTex('klt-grad-1', 'rgba32float'),
      ];
      const rowsTex = createStepTex('klt-rows', 'rgba32float');
      const eigTex = createStepTex('klt-eig', 'r32float');

      const mipView = (t: GPUTexture, k: number): GPUTextureView =>
        t.createView({ baseMipLevel: k, mipLevelCount: 1 });
      const allView = (t: GPUTexture): GPUTextureView => t.createView();

      const uniformBufs: GPUBuffer[] = [];
      // Params for level 0: w, h, sw, sh, stride, cap, eig_at, noise_at
      const p0 = createUniform('klt-p0', new Uint32Array([w, h, 0, 0, w, capacity, 0, wh]));
      uniformBufs.push(p0);

      const pDown: GPUBuffer[] = [];
      for (let k = 1; k < nLevels; k += 1) {
        const buf = createUniform(
          `klt-pdown-${k}`,
          new Uint32Array([dims[k].w, dims[k].h, dims[k - 1].w, dims[k - 1].h, 0, 0, 0, 0])
        );
        pDown.push(buf);
        uniformBufs.push(buf);
      }

      // LkParams uniform (160 bytes = 40 u32s)
      const lkWords = new ArrayBuffer(160);
      const lkU32 = new Uint32Array(lkWords);
      const lkF32 = new Float32Array(lkWords);
      lkU32[0] = maxPts;
      lkU32[1] = nLevels;
      lkU32[2] = KLT_ITERATIONS;
      lkU32[3] = 0;
      lkF32[4] = KLT_EPS * KLT_EPS;
      lkF32[5] = KLT_MIN_EIG;
      lkF32[6] = 0;
      lkF32[7] = 0;
      for (let k = 0; k < 8; k += 1) {
        lkU32[8 + k * 4] = k < nLevels ? dims[k].w : 0;
        lkU32[8 + k * 4 + 1] = k < nLevels ? dims[k].h : 0;
        lkU32[8 + k * 4 + 2] = 0;
        lkU32[8 + k * 4 + 3] = 0;
      }
      const lkUniform = createUniform('klt-lk-params', lkU32);
      uniformBufs.push(lkUniform);

      const rowsView = allView(rowsTex);
      const eigView = allView(eigTex);

      const makeBG = (
        pipeline: GPUComputePipeline,
        entries: GPUBindGroupEntry[]
      ): GPUBindGroup =>
        device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries,
        });

      const gLevel0: [GPUBindGroup[], GPUBindGroup[]] = [0, 1].map((s) => {
        const vi = mipView(imgTex[s], 0);
        const vg = mipView(gradTex[s], 0);
        return [
          makeBG(toImgPipeline, [
            { binding: 0, resource: { buffer: p0 } },
            { binding: 1, resource: { buffer: rawBuf } },
            { binding: 3, resource: vi },
          ]),
          makeBG(boxRowsPipeline, [
            { binding: 0, resource: { buffer: p0 } },
            { binding: 2, resource: vi },
            { binding: 4, resource: vg },
            { binding: 15, resource: rowsView },
          ]),
          makeBG(boxColsPipeline, [
            { binding: 0, resource: { buffer: p0 } },
            { binding: 5, resource: { buffer: workBuf } },
            { binding: 16, resource: rowsView },
            { binding: 17, resource: eigView },
          ]),
          makeBG(nmsPipeline, [
            { binding: 0, resource: { buffer: p0 } },
            { binding: 5, resource: { buffer: workBuf } },
            { binding: 6, resource: { buffer: candsBuf } },
            { binding: 18, resource: eigView },
          ]),
        ];
      }) as [GPUBindGroup[], GPUBindGroup[]];

      const gDown: [GPUBindGroup[], GPUBindGroup[]] = [0, 1].map((s) => {
        const groups: GPUBindGroup[] = [];
        for (let k = 1; k < nLevels; k += 1) {
          groups.push(
            makeBG(downPipeline, [
              { binding: 0, resource: { buffer: pDown[k - 1] } },
              { binding: 2, resource: mipView(imgTex[s], k - 1) },
              { binding: 3, resource: mipView(imgTex[s], k) },
              { binding: 4, resource: mipView(gradTex[s], k) },
            ])
          );
        }
        return groups;
      }) as [GPUBindGroup[], GPUBindGroup[]];

      const makeLkBG = (s: number, fromBuf: GPUBuffer, toBuf: GPUBuffer): GPUBindGroup =>
        makeBG(lkPipeline, [
          { binding: 7, resource: { buffer: lkUniform } },
          { binding: 8, resource: { buffer: fromBuf } },
          { binding: 9, resource: { buffer: toBuf } },
          { binding: 10, resource: allView(imgTex[s]) },
          { binding: 11, resource: allView(gradTex[s]) },
          { binding: 12, resource: allView(imgTex[1 - s]) },
        ]);

      const gFwd: [GPUBindGroup, GPUBindGroup] = [
        makeLkBG(0, ptsBuf, outFwdBuf),
        makeLkBG(1, ptsBuf, outFwdBuf),
      ];
      const gBwd: [GPUBindGroup, GPUBindGroup] = [
        makeLkBG(0, outFwdBuf, outBwdBuf),
        makeLkBG(1, outFwdBuf, outBwdBuf),
      ];

      // Pop error scopes in reverse push order.
      const internalErr = await device.popErrorScope();
      const oomErr = await device.popErrorScope();
      const validationErr = await device.popErrorScope();
      const firstErr = validationErr ?? oomErr ?? internalErr;
      if (firstErr) {
        throw new Error(`WebGPU KLT initialization failed: ${firstErr.message}`);
      }

      return new WebGpuOpticalKlt({
        width: w,
        height: h,
        maxPoints: maxPts,
        dims,
        capacity,
        noiseLen,
        noiseOff,
        fwdOff,
        bwdOff,
        candsOff,
        rawPaddedBytes,
        device,
        level0Pipelines,
        downPipeline,
        lkPipeline,
        rawBuf,
        ptsBuf,
        outFwdBuf,
        outBwdBuf,
        workBuf,
        candsBuf,
        stagingBuf,
        uniformBufs,
        imgTex,
        gradTex,
        rowsTex,
        eigTex,
        gLevel0,
        gDown,
        gFwd,
        gBwd,
      });
    } catch (err) {
      try { await device.popErrorScope(); } catch { /* ignore */ }
      try { await device.popErrorScope(); } catch { /* ignore */ }
      try { await device.popErrorScope(); } catch { /* ignore */ }
      cleanupOnError(createdBuffers, createdTextures);
      throw err;
    }
  }

  reset(): void {
    this.hasPrevFrame = false;
    this.points = [];
    this.ids = [];
  }

  async pushFrame(luma: Uint8Array): Promise<OpticalKltFrameResult> {
    if (this.disposed) {
      throw new Error('WebGpuOpticalKlt has been disposed.');
    }
    if (this.deviceFailed) {
      throw new Error('WebGPU device was lost during optical tracking.');
    }
    const frameBytes = this.width * this.height;
    if (luma.byteLength < frameBytes) {
      throw new RangeError(
        `Luma frame length (${luma.byteLength}) is smaller than ${this.width}x${this.height} (${frameBytes}).`
      );
    }

    const slot = 1 - this.slot;
    const prev = this.slot;

    // Upload 8-bit grayscale frame (4-byte padded).
    if (luma.byteLength >= this.rawPaddedBytes && (luma.byteOffset & 3) === 0) {
      this.device.queue.writeBuffer(
        this.rawBuf,
        0,
        luma.buffer,
        luma.byteOffset,
        this.rawPaddedBytes
      );
    } else {
      this.rawUploadScratch.set(luma.subarray(0, frameBytes), 0);
      if (this.rawPaddedBytes > frameBytes) {
        this.rawUploadScratch.fill(0, frameBytes, this.rawPaddedBytes);
      }
      this.device.queue.writeBuffer(
        this.rawBuf,
        0,
        this.rawUploadScratch.buffer,
        this.rawUploadScratch.byteOffset,
        this.rawPaddedBytes
      );
    }

    const trackedCount = this.hasPrevFrame ? Math.min(this.points.length, this.maxPoints) : 0;
    if (trackedCount > 0) {
      for (let i = 0; i < trackedCount; i += 1) {
        const o = i * 4;
        this.ptsUploadScratch[o] = this.points[i][0];
        this.ptsUploadScratch[o + 1] = this.points[i][1];
        this.ptsUploadScratch[o + 2] = 1.0;
        this.ptsUploadScratch[o + 3] = 0.0;
      }
      this.device.queue.writeBuffer(
        this.ptsBuf,
        0,
        this.ptsUploadScratch.buffer,
        0,
        trackedCount * 16
      );
    }

    const encoder = this.device.createCommandEncoder({ label: 'klt-frame' });
    encoder.clearBuffer(this.candsBuf, 0, 8);

    // Pass 1: build level 0 (to_img, box_rows, box_cols, nms) and downsample pyramid levels.
    {
      const pass = encoder.beginComputePass({ label: 'klt-levels' });
      const wg0x = divCeil(this.width, 8);
      const wg0y = divCeil(this.height, 8);
      for (let i = 0; i < this.level0Pipelines.length; i += 1) {
        pass.setPipeline(this.level0Pipelines[i]);
        pass.setBindGroup(0, this.gLevel0[slot][i]);
        pass.dispatchWorkgroups(wg0x, wg0y, 1);
      }
      pass.setPipeline(this.downPipeline);
      for (let k = 1; k < this.dims.length; k += 1) {
        pass.setBindGroup(0, this.gDown[slot][k - 1]);
        pass.dispatchWorkgroups(
          divCeil(this.dims[k].w, TILE),
          divCeil(this.dims[k].h, TILE),
          1
        );
      }
      pass.end();
    }

    // Pass 2: forward LK (prev -> curr) and backward LK (curr -> prev) in the same submission.
    if (trackedCount > 0) {
      const pass = encoder.beginComputePass({ label: 'klt-lk' });
      pass.setPipeline(this.lkPipeline);
      pass.setBindGroup(0, this.gFwd[prev]);
      pass.dispatchWorkgroups(trackedCount, 1, 1);
      pass.setBindGroup(0, this.gBwd[slot]);
      pass.dispatchWorkgroups(trackedCount, 1, 1);
      pass.end();
    }

    // Copy readback slices into staging buffer.
    encoder.copyBufferToBuffer(this.workBuf, this.noiseOff, this.stagingBuf, 0, this.noiseLen * 4);
    if (trackedCount > 0) {
      encoder.copyBufferToBuffer(
        this.outFwdBuf,
        0,
        this.stagingBuf,
        this.fwdOff,
        trackedCount * 16
      );
      encoder.copyBufferToBuffer(
        this.outBwdBuf,
        0,
        this.stagingBuf,
        this.bwdOff,
        trackedCount * 16
      );
    }
    encoder.copyBufferToBuffer(
      this.candsBuf,
      0,
      this.stagingBuf,
      this.candsOff,
      8 + this.capacity * 8
    );

    this.device.queue.submit([encoder.finish()]);

    // Overlap CPU glare detection while the GPU runs compute passes.
    const glareMask = buildGlareMask(luma, this.width, this.height);

    await this.stagingBuf.mapAsync(GPUMapMode.READ);
    if (this.disposed || this.deviceFailed) {
      try { this.stagingBuf.unmap(); } catch { /* ignore */ }
      throw new Error('WebGPU KLT aborted because device was lost or disposed.');
    }

    let noiseSamples: Float32Array;
    let fwdData: Float32Array;
    let bwdData: Float32Array;
    let candCount: number;
    let candidates: CornerCandidate[] = [];

    try {
      const mapped = this.stagingBuf.getMappedRange();
      noiseSamples = new Float32Array(mapped, 0, this.noiseLen).slice();
      fwdData =
        trackedCount > 0
          ? new Float32Array(mapped, this.fwdOff, trackedCount * 4).slice()
          : new Float32Array(0);
      bwdData =
        trackedCount > 0
          ? new Float32Array(mapped, this.bwdOff, trackedCount * 4).slice()
          : new Float32Array(0);

      const header = new Uint32Array(mapped, this.candsOff, 2);
      candCount = header[0];
      if (candCount <= this.capacity && candCount > 0) {
        const rawItems = new Uint32Array(mapped, this.candsOff + 8, candCount * 2);
        candidates = new Array<CornerCandidate>(candCount);
        for (let i = 0; i < candCount; i += 1) {
          const packedXY = rawItems[i * 2];
          this.u32View[0] = rawItems[i * 2 + 1];
          candidates[i] = {
            x: packedXY & 0xffff,
            y: (packedXY >>> 16) & 0xffff,
            strength: this.f32View[0],
          };
        }
      }
    } finally {
      this.stagingBuf.unmap();
    }

    // Rare flat/constant-strength overflow fallback (matches gpu_klt.rs::candidates_from_strengths).
    if (candCount > this.capacity) {
      candidates = await this.readCandidatesFromStrengths();
    }

    let resultIds: Uint32Array = new Uint32Array(0);
    let resultCoords: Float32Array = new Float32Array(0);

    if (trackedCount > 0) {
      const filtered = filterForwardBackward(
        this.points,
        this.ids,
        fwdData,
        bwdData,
        this.width,
        this.height,
        FB_MAX
      );
      resultIds = filtered.ids;
      resultCoords = filtered.coords;
      this.points = filtered.nextPoints;
      this.ids = filtered.nextIds;
    }

    // Replenish active tracks on the current frame ready for tracking into the next frame.
    const replenished = replenishPoints({
      width: this.width,
      height: this.height,
      existingPoints: this.points,
      existingIds: this.ids,
      nextId: this.nextId,
      candidates,
      noiseSamples,
      glareMask,
      maxPoints: this.maxPoints,
    });
    this.points = replenished.points;
    this.ids = replenished.ids;
    this.nextId = replenished.nextId;

    this.slot = slot;
    this.hasPrevFrame = true;

    return { ids: resultIds, coords: resultCoords };
  }

  private async readCandidatesFromStrengths(): Promise<CornerCandidate[]> {
    const bytes = this.width * this.height * 4;
    const tmp = this.device.createBuffer({
      label: 'klt-eig-fallback',
      size: bytes,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    try {
      const enc = this.device.createCommandEncoder({ label: 'klt-eig-copy' });
      enc.copyBufferToBuffer(this.workBuf, 0, tmp, 0, bytes);
      this.device.queue.submit([enc.finish()]);
      await tmp.mapAsync(GPUMapMode.READ);
      const eig = new Float32Array(tmp.getMappedRange()).slice();
      tmp.unmap();
      return extractLocalMaxima(eig, this.width, this.height);
    } finally {
      tmp.destroy();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const buffers = [
      this.rawBuf,
      this.ptsBuf,
      this.outFwdBuf,
      this.outBwdBuf,
      this.workBuf,
      this.candsBuf,
      this.stagingBuf,
      ...this.uniformBufs,
    ];
    for (const buf of buffers) {
      try { buf.destroy(); } catch { /* ignore */ }
    }
    const textures = [
      this.imgTex[0],
      this.imgTex[1],
      this.gradTex[0],
      this.gradTex[1],
      this.rowsTex,
      this.eigTex,
    ];
    for (const tex of textures) {
      try { tex.destroy(); } catch { /* ignore */ }
    }
    try {
      this.device.destroy();
    } catch {
      /* ignore */
    }
  }
}

// ── Pure-JS CPU Pyramidal KLT Fallback ────────────────────────────────────────────────────────────

interface CpuPyramidLevel {
  w: number;
  h: number;
  img: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
}

function computeScharrGradients(
  img: Float32Array,
  w: number,
  h: number
): { gx: Float32Array; gy: Float32Array } {
  const gx = new Float32Array(w * h);
  const gy = new Float32Array(w * h);

  for (let y = 0; y < h; y += 1) {
    const ym = reflect101(y - 1, h) * w;
    const y0 = y * w;
    const yp = reflect101(y + 1, h) * w;
    for (let x = 0; x < w; x += 1) {
      const xm = reflect101(x - 1, w);
      const xp = reflect101(x + 1, w);
      const a = img[ym + xm];
      const b = img[ym + x];
      const c = img[ym + xp];
      const d = img[y0 + xm];
      const f = img[y0 + xp];
      const g = img[yp + xm];
      const hv = img[yp + x];
      const k = img[yp + xp];

      const t00 = (a + g) * 3.0 + d * 10.0;
      const t02 = (c + k) * 3.0 + f * 10.0;
      gx[y0 + x] = t02 - t00;
      gy[y0 + x] = ((k - c) + (g - a)) * 3.0 + (hv - b) * 10.0;
    }
  }
  return { gx, gy };
}

function pyrDown(src: Float32Array, sw: number, sh: number, dw: number, dh: number): Float32Array {
  const tmp = new Float32Array(dw * sh);
  // Horizontal pass [1, 4, 6, 4, 1] at every second column.
  for (let y = 0; y < sh; y += 1) {
    const sRow = y * sw;
    const dRow = y * dw;
    for (let x = 0; x < dw; x += 1) {
      const sx = 2 * x;
      const c0 = src[sRow + reflect101(sx - 2, sw)];
      const c1 = src[sRow + reflect101(sx - 1, sw)];
      const c2 = src[sRow + reflect101(sx, sw)];
      const c3 = src[sRow + reflect101(sx + 1, sw)];
      const c4 = src[sRow + reflect101(sx + 2, sw)];
      tmp[dRow + x] = c0 + 4 * c1 + 6 * c2 + 4 * c3 + c4;
    }
  }
  // Vertical pass [1, 4, 6, 4, 1] at every second row, rounded like OpenCV 8-bit pyrDown.
  const dst = new Float32Array(dw * dh);
  for (let y = 0; y < dh; y += 1) {
    const sy = 2 * y;
    const r0 = reflect101(sy - 2, sh) * dw;
    const r1 = reflect101(sy - 1, sh) * dw;
    const r2 = reflect101(sy, sh) * dw;
    const r3 = reflect101(sy + 1, sh) * dw;
    const r4 = reflect101(sy + 2, sh) * dw;
    const dRow = y * dw;
    for (let x = 0; x < dw; x += 1) {
      const sum = tmp[r0 + x] + 4 * tmp[r1 + x] + 6 * tmp[r2 + x] + 4 * tmp[r3 + x] + tmp[r4 + x];
      dst[dRow + x] = Math.floor((sum + 128.0) / 256.0);
    }
  }
  return dst;
}

function buildCpuPyramid(luma: Uint8Array, dims: PyramidDim[]): CpuPyramidLevel[] {
  const levels: CpuPyramidLevel[] = [];
  const { w: w0, h: h0 } = dims[0];
  const img0 = new Float32Array(w0 * h0);
  for (let i = 0; i < w0 * h0; i += 1) img0[i] = luma[i];
  const g0 = computeScharrGradients(img0, w0, h0);
  levels.push({ w: w0, h: h0, img: img0, gx: g0.gx, gy: g0.gy });

  for (let k = 1; k < dims.length; k += 1) {
    const prev = levels[k - 1];
    const { w, h } = dims[k];
    const img = pyrDown(prev.img, prev.w, prev.h, w, h);
    const g = computeScharrGradients(img, w, h);
    levels.push({ w, h, img, gx: g.gx, gy: g.gy });
  }
  return levels;
}

function runCpuPyrLk(
  pyrI: CpuPyramidLevel[],
  pyrJ: CpuPyramidLevel[],
  ptsIn: Float32Array,
  nPoints: number
): Float32Array {
  const out = new Float32Array(nPoints * 4);
  const nLevels = pyrI.length;
  const eps2 = KLT_EPS * KLT_EPS;

  // Scratch template window buffers (21x21 = 441 floats).
  const tImg = new Float32Array(NPIX);
  const tGx = new Float32Array(NPIX);
  const tGy = new Float32Array(NPIX);

  for (let pid = 0; pid < nPoints; pid += 1) {
    const po = pid * 4;
    const sx = ptsIn[po];
    const sy = ptsIn[po + 1];
    if (ptsIn[po + 2] < 0.5) {
      out[po] = sx;
      out[po + 1] = sy;
      out[po + 2] = 0.0;
      out[po + 3] = 0.0;
      continue;
    }

    let status = true;
    let nextX = 0;
    let nextY = 0;
    let iters = 0;

    for (let li = 0; li < nLevels; li += 1) {
      const level = nLevels - 1 - li;
      const lvI = pyrI[level];
      const lvJ = pyrJ[level];
      const w = lvI.w;
      const h = lvI.h;
      const scale = 1.0 / (1 << level);

      if (li === 0) {
        nextX = sx * scale;
        nextY = sy * scale;
      } else {
        nextX *= 2.0;
        nextY *= 2.0;
      }

      const prevPtX = sx * scale - KLT_HALF_WIN;
      const prevPtY = sy * scale - KLT_HALF_WIN;
      const ipx = Math.floor(prevPtX);
      const ipy = Math.floor(prevPtY);

      if (ipx < -KLT_WINDOW || ipx >= w || ipy < -KLT_WINDOW || ipy >= h) {
        if (level === 0) status = false;
        continue;
      }

      const fpx = prevPtX - ipx;
      const fpy = prevPtY - ipy;
      const w00 = (1.0 - fpx) * (1.0 - fpy);
      const w10 = fpx * (1.0 - fpy);
      const w01 = (1.0 - fpx) * fpy;
      const w11 = fpx * fpy;

      const insideI = ipx >= 0 && ipy >= 0 && ipx + KLT_WINDOW < w && ipy + KLT_WINDOW < h;
      const imgI = lvI.img;
      const gxI = lvI.gx;
      const gyI = lvI.gy;

      let a00 = 0;
      let a01 = 0;
      let a11 = 0;
      let idx = 0;

      if (insideI) {
        for (let row = 0; row < KLT_WINDOW; row += 1) {
          const r0 = (ipy + row) * w + ipx;
          const r1 = r0 + w;
          for (let col = 0; col < KLT_WINDOW; col += 1) {
            const p00 = r0 + col;
            const p10 = p00 + 1;
            const p01 = r1 + col;
            const p11 = p01 + 1;
            tImg[idx] = w00 * imgI[p00] + w10 * imgI[p10] + w01 * imgI[p01] + w11 * imgI[p11];
            const gx = w00 * gxI[p00] + w10 * gxI[p10] + w01 * gxI[p01] + w11 * gxI[p11];
            const gy = w00 * gyI[p00] + w10 * gyI[p10] + w01 * gyI[p01] + w11 * gyI[p11];
            tGx[idx] = gx;
            tGy[idx] = gy;
            a00 += gx * gx;
            a01 += gx * gy;
            a11 += gy * gy;
            idx += 1;
          }
        }
      } else {
        for (let row = 0; row < KLT_WINDOW; row += 1) {
          const y0 = ipy + row;
          const y1 = y0 + 1;
          const ry0 = reflect101(y0, h) * w;
          const ry1 = reflect101(y1, h) * w;
          const y0In = y0 >= 0 && y0 < h;
          const y1In = y1 >= 0 && y1 < h;
          for (let col = 0; col < KLT_WINDOW; col += 1) {
            const x0 = ipx + col;
            const x1 = x0 + 1;
            const rx0 = reflect101(x0, w);
            const rx1 = reflect101(x1, w);
            tImg[idx] =
              w00 * imgI[ry0 + rx0] +
              w10 * imgI[ry0 + rx1] +
              w01 * imgI[ry1 + rx0] +
              w11 * imgI[ry1 + rx1];

            const x0In = x0 >= 0 && x0 < w;
            const x1In = x1 >= 0 && x1 < w;
            const g00x = y0In && x0In ? gxI[y0 * w + x0] : 0;
            const g10x = y0In && x1In ? gxI[y0 * w + x1] : 0;
            const g01x = y1In && x0In ? gxI[y1 * w + x0] : 0;
            const g11x = y1In && x1In ? gxI[y1 * w + x1] : 0;

            const g00y = y0In && x0In ? gyI[y0 * w + x0] : 0;
            const g10y = y0In && x1In ? gyI[y0 * w + x1] : 0;
            const g01y = y1In && x0In ? gyI[y1 * w + x0] : 0;
            const g11y = y1In && x1In ? gyI[y1 * w + x1] : 0;

            const gx = w00 * g00x + w10 * g10x + w01 * g01x + w11 * g11x;
            const gy = w00 * g00y + w10 * g10y + w01 * g01y + w11 * g11y;
            tGx[idx] = gx;
            tGy[idx] = gy;
            a00 += gx * gx;
            a01 += gx * gy;
            a11 += gy * gy;
            idx += 1;
          }
        }
      }

      a00 *= FLT_SCALE;
      a01 *= FLT_SCALE;
      a11 *= FLT_SCALE;

      const det = a00 * a11 - a01 * a01;
      const minEig =
        (a11 + a00 - Math.sqrt((a00 - a11) * (a00 - a11) + 4.0 * a01 * a01)) /
        (2.0 * NPIX);

      if (minEig < KLT_MIN_EIG || det < 1.1920929e-7) {
        if (level === 0) status = false;
        continue;
      }

      const invDet = 1.0 / det;
      let ntX = nextX - KLT_HALF_WIN;
      let ntY = nextY - KLT_HALF_WIN;
      let prevDx = 0;
      let prevDy = 0;
      const imgJ = lvJ.img;

      for (let j = 0; j < KLT_ITERATIONS; j += 1) {
        const inx = Math.floor(ntX);
        const iny = Math.floor(ntY);
        if (inx < -KLT_WINDOW || inx >= w || iny < -KLT_WINDOW || iny >= h) {
          if (level === 0) status = false;
          break;
        }

        const fnx = ntX - inx;
        const fny = ntY - iny;
        const k00 = (1.0 - fnx) * (1.0 - fny);
        const k10 = fnx * (1.0 - fny);
        const k01 = (1.0 - fnx) * fny;
        const k11 = fnx * fny;

        const insideJ = inx >= 0 && iny >= 0 && inx + KLT_WINDOW < w && iny + KLT_WINDOW < h;
        let bx = 0;
        let by = 0;
        let wIdx = 0;

        if (insideJ) {
          for (let row = 0; row < KLT_WINDOW; row += 1) {
            const r0 = (iny + row) * w + inx;
            const r1 = r0 + w;
            for (let col = 0; col < KLT_WINDOW; col += 1) {
              const p00 = r0 + col;
              const jVal =
                k00 * imgJ[p00] +
                k10 * imgJ[p00 + 1] +
                k01 * imgJ[r1 + col] +
                k11 * imgJ[r1 + col + 1];
              const diff = (jVal - tImg[wIdx]) * 32.0;
              bx += diff * tGx[wIdx];
              by += diff * tGy[wIdx];
              wIdx += 1;
            }
          }
        } else {
          for (let row = 0; row < KLT_WINDOW; row += 1) {
            const ry0 = reflect101(iny + row, h) * w;
            const ry1 = reflect101(iny + row + 1, h) * w;
            for (let col = 0; col < KLT_WINDOW; col += 1) {
              const rx0 = reflect101(inx + col, w);
              const rx1 = reflect101(inx + col + 1, w);
              const jVal =
                k00 * imgJ[ry0 + rx0] +
                k10 * imgJ[ry0 + rx1] +
                k01 * imgJ[ry1 + rx0] +
                k11 * imgJ[ry1 + rx1];
              const diff = (jVal - tImg[wIdx]) * 32.0;
              bx += diff * tGx[wIdx];
              by += diff * tGy[wIdx];
              wIdx += 1;
            }
          }
        }

        const sxSum = bx * FLT_SCALE;
        const sySum = by * FLT_SCALE;
        const dx = (a01 * sySum - a11 * sxSum) * invDet;
        const dy = (a01 * sxSum - a00 * sySum) * invDet;

        ntX += dx;
        ntY += dy;
        nextX = ntX + KLT_HALF_WIN;
        nextY = ntY + KLT_HALF_WIN;
        iters += 1;

        if (dx * dx + dy * dy <= eps2) break;
        if (j > 0 && Math.abs(dx + prevDx) < 0.01 && Math.abs(dy + prevDy) < 0.01) {
          nextX -= dx * 0.5;
          nextY -= dy * 0.5;
          break;
        }
        prevDx = dx;
        prevDy = dy;
      }
    }

    out[po] = nextX;
    out[po + 1] = nextY;
    out[po + 2] = status ? 1.0 : 0.0;
    out[po + 3] = iters;
  }

  return out;
}

/**
 * Pure-JS/CPU pyramidal Lucas-Kanade fallback implementing the exact same algorithm and
 * `OpticalKltTracker` interface as `WebGpuOpticalKlt` for browsers without WebGPU compute.
 */
export class CpuOpticalKlt implements OpticalKltTracker {
  readonly backend = 'cpu' as const;
  readonly width: number;
  readonly height: number;

  private readonly maxPoints: number;
  private readonly dims: PyramidDim[];
  private prevPyr: CpuPyramidLevel[] | null = null;
  private points: Array<[number, number]> = [];
  private ids: number[] = [];
  private nextId = 0;

  constructor(width: number, height: number, maxPoints = MAX_POINTS) {
    this.width = Math.max(2, Math.floor(width));
    this.height = Math.max(2, Math.floor(height));
    this.maxPoints = Math.max(1, Math.floor(maxPoints));
    this.dims = computePyramidDims(this.width, this.height, KLT_LEVELS);
  }

  reset(): void {
    this.prevPyr = null;
    this.points = [];
    this.ids = [];
  }

  async pushFrame(luma: Uint8Array): Promise<OpticalKltFrameResult> {
    const frameBytes = this.width * this.height;
    if (luma.byteLength < frameBytes) {
      throw new RangeError(
        `Luma frame length (${luma.byteLength}) is smaller than ${this.width}x${this.height} (${frameBytes}).`
      );
    }

    const currPyr = buildCpuPyramid(luma, this.dims);
    let resultIds: Uint32Array = new Uint32Array(0);
    let resultCoords: Float32Array = new Float32Array(0);

    if (this.prevPyr && this.points.length > 0) {
      const n = Math.min(this.points.length, this.maxPoints);
      const ptsIn = new Float32Array(n * 4);
      for (let i = 0; i < n; i += 1) {
        const o = i * 4;
        ptsIn[o] = this.points[i][0];
        ptsIn[o + 1] = this.points[i][1];
        ptsIn[o + 2] = 1.0;
        ptsIn[o + 3] = 0.0;
      }

      const fwd = runCpuPyrLk(this.prevPyr, currPyr, ptsIn, n);
      const bwd = runCpuPyrLk(currPyr, this.prevPyr, fwd, n);
      const filtered = filterForwardBackward(
        this.points,
        this.ids,
        fwd,
        bwd,
        this.width,
        this.height,
        FB_MAX
      );
      resultIds = filtered.ids;
      resultCoords = filtered.coords;
      this.points = filtered.nextPoints;
      this.ids = filtered.nextIds;
    }

    const eig = computeCornerStrengths(luma, this.width, this.height);
    const candidates = extractLocalMaxima(eig, this.width, this.height);
    const noiseSamples = extractNoiseSamples(eig, this.width, this.height);
    const glareMask = buildGlareMask(luma, this.width, this.height);

    const replenished = replenishPoints({
      width: this.width,
      height: this.height,
      existingPoints: this.points,
      existingIds: this.ids,
      nextId: this.nextId,
      candidates,
      noiseSamples,
      glareMask,
      maxPoints: this.maxPoints,
    });
    this.points = replenished.points;
    this.ids = replenished.ids;
    this.nextId = replenished.nextId;
    this.prevPyr = currPyr;

    return { ids: resultIds, coords: resultCoords };
  }

  dispose(): void {
    this.prevPyr = null;
    this.points = [];
    this.ids = [];
  }
}

/**
 * Creates a `WebGpuOpticalKlt` tracker when WebGPU compute is available, gracefully falling back
 * to `CpuOpticalKlt` otherwise.
 */
export async function createOpticalKltTracker(
  width: number,
  height: number,
  maxPoints = MAX_POINTS
): Promise<OpticalKltTracker> {
  try {
    return await WebGpuOpticalKlt.create(width, height, maxPoints);
  } catch {
    return new CpuOpticalKlt(width, height, maxPoints);
  }
}
